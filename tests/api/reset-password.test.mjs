// tests/api/reset-password.test.mjs
// api/reset-password.js のテスト。GET(peek、消費しない)とPOST(consume、確定)の
// 両方を対象にする。トークンはlib/passwordReset.jsのcreatePasswordResetToken()で
// 直接発行し(api/forgot-password.js経由のメール送信は対象外、そちらは
// tests/api/forgot-password.test.mjsで検証済み)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import handler from '../../api/reset-password.js';
import { decodeSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, __expireKey, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPasswordResetToken } from '../../lib/passwordReset.js';
import { getPasswordRecord } from '../../lib/passwordStore.js';
import { verifyPassword } from '../../lib/password.js';
import { getTosConsent } from '../../lib/legalConsent.js';
import { hasMemberNo } from '../../lib/memberNo.js';

const EMAIL = 'reset-password-test@example.com';
const NEW_PASSWORD = 'new-password-12345';

function getReq(token) {
  return fakeReq(undefined, { method: 'GET', query: { token } });
}

function postReq(token, password) {
  return fakeReq({ token, password }, { method: 'POST' });
}

function tokenHashOf(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  delete process.env.ADMIN_EMAILS;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
});

// ===== GET(peek) =====

test('peek: 有効なトークンは200・email・purposeを返し、何度呼んでも失効しない', async () => {
  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'reset' });

  for (let i = 0; i < 3; i++) {
    const res = fakeRes();
    await handler(getReq(rawToken), res);
    assert.equal(res.statusCode, 200, `${i + 1}回目のpeekが失敗した`);
    assert.equal(res.body.email, EMAIL);
    assert.equal(res.body.purpose, 'reset');
  }
});

test('peek: 存在しないトークンはTOKEN_INVALID', async () => {
  const res = fakeRes();
  await handler(getReq('not-a-real-token'), res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'TOKEN_INVALID');
});

test('peek: 期限切れのトークンはTOKEN_INVALID', async () => {
  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'reset' });
  __expireKey(redisKey('pwreset', 'token', tokenHashOf(rawToken)));

  const res = fakeRes();
  await handler(getReq(rawToken), res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'TOKEN_INVALID');
});

// ===== POST(consume) =====

test('consume: 成功後、同じトークンでの2回目はTOKEN_INVALID(消費済み)', async () => {
  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });

  const firstRes = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), firstRes);
  assert.equal(firstRes.statusCode, 200);

  const secondRes = fakeRes();
  await handler(postReq(rawToken, 'another-password-123'), secondRes);

  assert.equal(secondRes.statusCode, 400);
  assert.equal(secondRes.body.code, 'TOKEN_INVALID');
});

test('consume: 新しいトークンを発行すると、古いトークンは無効になる(同一アカウント)', async () => {
  const oldToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });
  const newToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });

  const oldRes = fakeRes();
  await handler(postReq(oldToken, NEW_PASSWORD), oldRes);
  assert.equal(oldRes.statusCode, 400);
  assert.equal(oldRes.body.code, 'TOKEN_INVALID');

  const newRes = fakeRes();
  await handler(postReq(newToken, NEW_PASSWORD), newRes);
  assert.equal(newRes.statusCode, 200);
});

test('consume: 成功時に新形式トークンが発行され、ToS同意検出・会員番号採番が行われる(非admin)', async () => {
  // Checkoutで同意済みのセッションがある状態を模す(CURRENT_TOS_EFFECTIVE_AT以降)。
  fakeStripe.__setHandler('checkout.sessions.list', async () => ({
    data: [{ id: 'cs_test_consented', consent: { terms_of_service: 'accepted' }, created: Math.floor(Date.now() / 1000) }],
  }));

  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });
  const res = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.loggedIn, true);
  assert.equal(typeof res.body.token, 'string');

  // 新形式(issuedAt付き)トークンであること。
  const decoded = decodeSessionToken(res.body.token);
  assert.equal(decoded.email, EMAIL);
  assert.ok(Number.isFinite(decoded.issuedAt), '新形式トークンにはissuedAtが数値で入っているはず');

  // パスワードが実際に保存されている。
  const record = await getPasswordRecord(EMAIL);
  assert.ok(record);
  assert.ok(await verifyPassword(NEW_PASSWORD, record.hash));

  // ToS同意が自動検出で記録されている。
  const consent = await getTosConsent(EMAIL);
  assert.ok(consent);
  assert.equal(consent.source, 'stripe_checkout');

  // 会員番号が採番されている。
  assert.equal(await hasMemberNo(EMAIL), true);
});

test('consume: 契約が確認できない場合はloggedIn:falseで、パスワードは保存されるがトークンは発行されない', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });
  const res = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.loggedIn, false);
  assert.equal(res.body.token, undefined);

  // パスワードの保存自体は契約の有無に関わらず成立する。
  const record = await getPasswordRecord(EMAIL);
  assert.ok(record);
  assert.ok(await verifyPassword(NEW_PASSWORD, record.hash));
});

test('consume: 8文字未満のパスワードは400', async () => {
  const rawToken = await createPasswordResetToken(EMAIL, { purpose: 'initial' });
  const res = fakeRes();
  await handler(postReq(rawToken, 'short'), res);

  assert.equal(res.statusCode, 400);
});
