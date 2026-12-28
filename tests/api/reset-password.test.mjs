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
import { createPasswordResetToken, peekPasswordResetToken } from '../../lib/passwordReset.js';
import { getPasswordRecord } from '../../lib/passwordStore.js';
import { verifyPassword } from '../../lib/password.js';
import { getTosConsent } from '../../lib/legalConsent.js';
import { hasMemberNo } from '../../lib/memberNo.js';
import {
  getTrialRecord,
  createPendingTrial,
  confirmTrial,
  TRIAL_INDEX_KEY,
  TRIAL_DEVICE_COOKIE_NAME,
  generateTrialDeviceToken,
  markTrialDeviceUsed,
} from '../../lib/trial.js';
import { redis as fakeRedis } from '../support/fakes/redis.mjs';

const EMAIL = 'reset-password-test@example.com';
const NEW_PASSWORD = 'new-password-12345';

function getReq(token) {
  return fakeReq(undefined, { method: 'GET', query: { token } });
}

function postReq(token, password, overrides = {}) {
  return fakeReq({ token, password }, { method: 'POST', ...overrides });
}

function postReqWithCookie(token, password, cookieValue, ip = '203.0.113.60') {
  return postReq(token, password, { headers: { cookie: cookieValue, 'x-forwarded-for': ip } });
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

// ===== POST(consume): purpose:'trial' =====

const TRIAL_EMAIL = 'trial-reset-password@example.com';

function noStripeCustomer() {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
}

test('trial確定: Stripeに有効な契約が無ければお試しを確定し、trial:indexに追加、パスワードも保存される', async () => {
  noStripeCustomer();
  const rawToken = await createPasswordResetToken(TRIAL_EMAIL, { purpose: 'trial' });

  const res = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.loggedIn, true);
  assert.equal(res.body.trial, true);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(res.body.quota.remaining, 5);
  assert.equal(typeof res.body.token, 'string');

  const trial = await getTrialRecord(TRIAL_EMAIL);
  assert.equal(trial.status, 'confirmed');
  assert.deepEqual(await fakeRedis.smembers(TRIAL_INDEX_KEY), [TRIAL_EMAIL]);

  const record = await getPasswordRecord(TRIAL_EMAIL);
  assert.ok(await verifyPassword(NEW_PASSWORD, record.hash));

  // 端末Cookieが発行されている
  assert.match(res.headers['Set-Cookie'], new RegExp(`^${TRIAL_DEVICE_COOKIE_NAME}=`));
  assert.match(res.headers['Set-Cookie'], /HttpOnly/);
  assert.match(res.headers['Set-Cookie'], /Secure/);
});

test('trial確定: Stripeに有効な契約がある場合はconfirmTrialを呼ばず、通常の契約者としてログインする(決定事項1)', async () => {
  // 実際のapi/trial-signup.jsの流れ(createPendingTrial()済みの状態)を再現する。
  await createPendingTrial(TRIAL_EMAIL);
  // beforeEachのfakeStripe.__reset()後の既定値(price_light_test, status:active)が
  // そのまま「有効な契約がある」状態になる。
  const rawToken = await createPasswordResetToken(TRIAL_EMAIL, { purpose: 'trial' });

  const res = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.loggedIn, true);
  assert.equal(res.body.trial, undefined, 'trialフラグは立たないはず');
  assert.equal(res.body.quota.plan, 'light', '実際の契約プランの上限が使われるはず');

  const trial = await getTrialRecord(TRIAL_EMAIL);
  assert.equal(trial.status, 'pending', 'pendingのまま確定しないはず(決定事項1)');
  assert.deepEqual(await fakeRedis.smembers(TRIAL_INDEX_KEY), []);
});

test('trial確定: 端末Cookieが既に使用済みなら409で却下し、トークンは消費されずパスワードも保存されない', async () => {
  noStripeCustomer();
  const deviceToken = generateTrialDeviceToken();
  await markTrialDeviceUsed(deviceToken);

  const rawToken = await createPasswordResetToken(TRIAL_EMAIL, { purpose: 'trial' });
  const res = fakeRes();
  await handler(postReqWithCookie(rawToken, NEW_PASSWORD, `${TRIAL_DEVICE_COOKIE_NAME}=${deviceToken}`), res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'TRIAL_ALREADY_USED');
  assert.match(
    res.body.error,
    /無料お試しは、お一人様1回までです。続けてお使いになる場合は、お申し込みへお進みください。お心当たりのない場合は、お問い合わせください。/
  );

  // トークンは消費されていない(まだpeekできる)
  assert.ok(await peekPasswordResetToken(rawToken));
  assert.equal(await getPasswordRecord(TRIAL_EMAIL), null);
});

test('trial確定: Gmailの「+」違いで既に確定済みなら409で却下する', async () => {
  noStripeCustomer();
  const firstEmail = 'foo+first@gmail.com';
  const secondEmail = 'foo+second@gmail.com';
  await createPendingTrial(firstEmail);
  await createPendingTrial(secondEmail);

  const firstToken = await createPasswordResetToken(firstEmail, { purpose: 'trial' });
  const firstRes = fakeRes();
  await handler(postReq(firstToken, NEW_PASSWORD), firstRes);
  assert.equal(firstRes.statusCode, 200, '1人目は確定できる');

  const secondToken = await createPasswordResetToken(secondEmail, { purpose: 'trial' });
  const secondRes = fakeRes();
  await handler(postReq(secondToken, NEW_PASSWORD), secondRes);

  assert.equal(secondRes.statusCode, 409);
  assert.equal(secondRes.body.code, 'TRIAL_ALREADY_USED');
  assert.equal(await getTrialRecord(secondEmail).then((r) => r?.status), 'pending');
});

test('trial確定: 同じIPから30日で3件まで、4件目は409で却下する', async () => {
  noStripeCustomer();
  const ip = '203.0.113.70';

  for (let i = 1; i <= 3; i++) {
    const token = await createPasswordResetToken(`ip-limit-${i}@example.com`, { purpose: 'trial' });
    const res = fakeRes();
    await handler(postReqWithCookie(token, NEW_PASSWORD, '', ip), res);
    assert.equal(res.statusCode, 200, `${i}件目は確定できるはず`);
  }

  const fourthToken = await createPasswordResetToken('ip-limit-4@example.com', { purpose: 'trial' });
  const fourthRes = fakeRes();
  await handler(postReqWithCookie(fourthToken, NEW_PASSWORD, '', ip), fourthRes);

  assert.equal(fourthRes.statusCode, 409);
  assert.equal(fourthRes.body.code, 'TRIAL_ALREADY_USED');
});

test('trial確定: Stripeの確認に失敗したらトークンを消費せず、時間をおくよう案内する(予約していたIP・正規化メールは戻す)', async () => {
  const email = 'foo+stripe-fail@gmail.com';
  fakeStripe.__setHandler('customers.list', async () => {
    throw new Error('stripe unavailable (test)');
  });

  const rawToken = await createPasswordResetToken(email, { purpose: 'trial' });
  const res = fakeRes();
  await handler(postReq(rawToken, NEW_PASSWORD), res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'TRIAL_CONFIRM_UNAVAILABLE');

  // トークンは消費されていない
  assert.ok(await peekPasswordResetToken(rawToken));
  assert.equal(await getPasswordRecord(email), null);

  // 正規化メールの予約は戻っているので、同じ正規化キーで別の「+」違いがまだ使える
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
  const retryToken = await createPasswordResetToken('foo+stripe-retry@gmail.com', { purpose: 'trial' });
  const retryRes = fakeRes();
  await handler(postReq(retryToken, NEW_PASSWORD), retryRes);
  assert.equal(retryRes.statusCode, 200, '予約が戻っていれば別の+違いで確定できるはず');
});

test('trial確定: 同じトークンへの同時送信は1回だけ成立し、負けた側の予約(IP)は戻る', async () => {
  noStripeCustomer();
  // canonical対策の対象外ドメインを使い、トークン消費の競合自体で決着させる。
  const email = 'race-non-gmail@example.com';
  const ip = '203.0.113.80';
  const rawToken = await createPasswordResetToken(email, { purpose: 'trial' });

  const resultsA = fakeRes();
  const resultsB = fakeRes();
  await Promise.all([
    handler(postReqWithCookie(rawToken, NEW_PASSWORD, '', ip), resultsA),
    handler(postReqWithCookie(rawToken, NEW_PASSWORD, '', ip), resultsB),
  ]);

  const statuses = [resultsA.statusCode, resultsB.statusCode].sort();
  assert.deepEqual(statuses, [200, 400], '片方だけ成功し、もう片方はTOKEN_INVALIDになるはず');

  const invalidRes = resultsA.statusCode === 400 ? resultsA : resultsB;
  assert.equal(invalidRes.body.code, 'TOKEN_INVALID');

  // IPの枠は「成立した1件」だけが消費され、負けた側の予約は戻っている。
  const ipKey = redisKey('ratelimit', 'trial-confirm', 'ip', ip);
  assert.equal(await fakeRedis.get(ipKey), 1, '成立したのは1件のみ、負けた側の分は戻っているはず');
});

// ===== 修正1: お試し登録済みの人が「パスワードを忘れた方」から再設定する =====
// 登録(purpose:'trial') → 再設定要求(purpose:'reset', api/forgot-password.js相当) →
// 再設定の確定(purpose:'reset'、このファイルのconsume、trial以外の経路) →
// そのままログインできることを確認する。

test('登録→パスワードの再設定→自動ログイン: お試し登録済みの人も再設定後にloggedIn:trueになる(修正1)', async () => {
  noStripeCustomer();
  // 1. 登録(purpose:'trial')でお試しを確定する。
  const signupToken = await createPasswordResetToken(TRIAL_EMAIL, { purpose: 'trial' });
  const signupRes = fakeRes();
  await handler(postReq(signupToken, NEW_PASSWORD), signupRes);
  assert.equal(signupRes.statusCode, 200);
  assert.equal((await getTrialRecord(TRIAL_EMAIL)).status, 'confirmed', '前提: 登録が完了しているはず');

  // 2. 「パスワードを忘れた方」に相当する再設定トークン(purpose:'reset')を発行する
  // (api/forgot-password.jsはpassword:{email}の有無だけでpurposeを決めるため、
  // ここでは直接発行して確認・確定の経路だけを検証する)。
  const resetToken = await createPasswordResetToken(TRIAL_EMAIL, { purpose: 'reset' });
  const resetRes = fakeRes();
  await handler(postReq(resetToken, 'another-new-password-456'), resetRes);

  assert.equal(resetRes.statusCode, 200);
  assert.equal(resetRes.body.success, true);
  assert.equal(resetRes.body.loggedIn, true, 'お試し登録済みの人も再設定後にそのままログインできるはず(修正前はloggedIn:falseだった)');
  assert.equal(resetRes.body.trial, true);
  assert.equal(resetRes.body.quota.plan, 'trial');
  assert.equal(typeof resetRes.body.token, 'string');

  const record = await getPasswordRecord(TRIAL_EMAIL);
  assert.ok(await verifyPassword('another-new-password-456', record.hash), '再設定後のパスワードで照合できるはず');
});
