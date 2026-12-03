// tests/api/forgot-password.test.mjs
// api/forgot-password.js のテスト。
//
// 送信されるメール自体はResend(fetch)経由なので、グローバルfetchをスタブして
// 本文(text、?reset_token=...のリンクを含む)を捕捉する。purposeはサーバー側
// (password:{email}の有無)で決まるため、クライアントからは渡さない
// (api/forgot-password.jsの設計どおり)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import handler, { REQUEST_LIMIT_EMAIL } from '../../api/forgot-password.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, redisKey, __getTTLSeconds } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { hashPassword } from '../../lib/password.js';
import { setPasswordRecord } from '../../lib/passwordStore.js';
import { peekPasswordResetToken } from '../../lib/passwordReset.js';

const EMAIL = 'forgot-password-test@example.com';
const ADMIN_EMAIL = 'admin@example.com';
const IP = '203.0.113.40';

const REAL_FETCH = globalThis.fetch;

function req(body, ip = IP) {
  return fakeReq(body, { headers: { 'x-forwarded-for': ip } });
}

function tokenHashOf(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

let fetchCalls;

function stubFetchOk() {
  fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };
}

// Resendへ送った本文から生トークンを取り出す(?reset_token=...)。
function rawTokenFromLastMail() {
  const last = fetchCalls[fetchCalls.length - 1];
  const body = JSON.parse(last.options.body);
  const match = body.text.match(/reset_token=([a-f0-9]+)/);
  return match ? match[1] : null;
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  stubFetchOk();
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  delete process.env.VERCEL_ENV;
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

test('契約が有効なら200・ACCEPTED_RESPONSEと同じ文言で、実際にメールが送られる', async () => {
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.message);
  assert.equal(fetchCalls.length, 1);
});

test('契約が無い(Stripe顧客が見つからない)場合も200・同じ文言(メールは送られない)', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const activeRes = fakeRes();
  await handler(req({ email: EMAIL }), activeRes);
  const acceptedBody = activeRes.body;

  __resetFakeRedis();
  fakeStripe.__reset();
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
  stubFetchOk();

  const noContractRes = fakeRes();
  await handler(req({ email: 'no-contract@example.com' }), noContractRes);

  assert.equal(noContractRes.statusCode, 200);
  assert.deepEqual(noContractRes.body, acceptedBody);
  assert.equal(fetchCalls.length, 0, 'メールは送られていないはず');
});

test('ADMIN_EMAILSは契約チェックをスキップして200・メールが送られる', async () => {
  const res = fakeRes();
  await handler(req({ email: ADMIN_EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.message);
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fakeStripe.__getCallLog(), []);
});

test('password:{email}が既にある場合はpurpose:\'reset\'で発行される', async () => {
  await setPasswordRecord(EMAIL, await hashPassword('existing-password'));

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  const rawToken = rawTokenFromLastMail();
  assert.ok(rawToken);

  const record = await peekPasswordResetToken(rawToken);
  assert.equal(record.purpose, 'reset');
  assert.equal(record.email, EMAIL);
});

test('password:{email}が無い場合はpurpose:\'initial\'で発行される', async () => {
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  const rawToken = rawTokenFromLastMail();
  assert.ok(rawToken);

  const record = await peekPasswordResetToken(rawToken);
  assert.equal(record.purpose, 'initial');
});

test('この経路で発行されたトークンの有効期限は1時間(purposeがinitialでも7日間にはならない)', async () => {
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);
  assert.equal(res.statusCode, 200);

  const rawToken = rawTokenFromLastMail();
  const ttl = __getTTLSeconds(redisKey('pwreset', 'token', tokenHashOf(rawToken)));

  assert.ok(ttl !== null, 'TTLが設定されていない');
  // 1時間(3600秒)前後。テスト実行の遅延分を許容する。
  assert.ok(ttl > 3590 && ttl <= 3600, `TTLが1時間付近ではない: ${ttl}`);
});

test(`レート制限(email単位、1時間に${REQUEST_LIMIT_EMAIL}回まで)を超えると429になり、それ以上は送信されない`, async () => {
  for (let i = 0; i < REQUEST_LIMIT_EMAIL; i++) {
    const res = fakeRes();
    await handler(req({ email: EMAIL }), res);
    assert.equal(res.statusCode, 200);
  }

  const limitedRes = fakeRes();
  await handler(req({ email: EMAIL }), limitedRes);

  assert.equal(limitedRes.statusCode, 429);
  assert.equal(fetchCalls.length, REQUEST_LIMIT_EMAIL, `${REQUEST_LIMIT_EMAIL + 1}回目は送信されていないはず`);
});
