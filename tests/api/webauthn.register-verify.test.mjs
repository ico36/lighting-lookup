// tests/api/webauthn.register-verify.test.mjs
// api/webauthn/register-verify.jsの回帰。requireAuth()・@simplewebauthn/serverは
// フェイク。Resend送信(lib/passkeyNotifyMail.js)はグローバルfetchのスタブで対応する
// (tests/lib/welcomeEmail.test.mjsと同じ方式)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/register-verify.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __setAuth, __reset as __resetAuth } from '../support/fakes/auth.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import * as fakeWebauthn from '../support/fakes/simplewebauthn-server.mjs';
import { saveRegistrationChallenge, getPasskeyRecord } from '../../lib/passkeyStore.js';

const EMAIL = 'register-verify-tester@example.com';
const REAL_FETCH = globalThis.fetch;
const REAL_CONSOLE_ERROR = console.error;

let fetchCalls;

function sampleResponse(overrides = {}) {
  return {
    id: 'cred-new-1',
    rawId: 'cred-new-1',
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: 'ZmFrZQ', attestationObject: 'ZmFrZQ' },
    ...overrides,
  };
}

beforeEach(() => {
  __resetFakeRedis();
  __resetAuth();
  fakeWebauthn.__reset();
  __setAuth({ email: EMAIL });
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  fetchCalls = [];
  console.error = () => {};
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  console.error = REAL_CONSOLE_ERROR;
});

test('正常系: 検証成功でパスキーが保存され、登録通知メールが1通送られる', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');

  const res = fakeRes();
  await handler(
    fakeReq({ response: sampleResponse(), deviceLabel: 'iPhone' }, { method: 'POST' }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.credentialID, 'cred-new-1');
  assert.equal(res.body.deviceLabel, 'iPhone');

  const record = await getPasskeyRecord(EMAIL, 'cred-new-1');
  assert.ok(record, 'passkeys:{email}に保存されているはず');
  assert.equal(record.deviceLabel, 'iPhone');

  assert.equal(fetchCalls.length, 1);
  const body = JSON.parse(fetchCalls[0].options.body);
  assert.equal(body.subject, '【照明サーチ】新しいパスキーが登録されました');
});

test('deviceLabel未指定・空文字なら既定の「パスキー」になる', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');

  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse() }, { method: 'POST' }), res);

  assert.equal(res.body.deviceLabel, 'パスキー');
});

test('deviceLabelは50文字に切り詰められる', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');

  const longLabel = 'あ'.repeat(80);
  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse(), deviceLabel: longLabel }, { method: 'POST' }), res);

  assert.equal(res.body.deviceLabel.length, 50);
});

test('チャレンジが保存されていない(期限切れ・未発行)場合は400 CHALLENGE_EXPIRED', async () => {
  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse() }, { method: 'POST' }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'CHALLENGE_EXPIRED');
});

test('verifyRegistrationResponse()がverified:falseを返したら400、パスキーは保存されない', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');
  fakeWebauthn.__setRegistrationVerifyResult({ verified: false });

  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse() }, { method: 'POST' }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(await getPasskeyRecord(EMAIL, 'cred-new-1'), null);
  assert.equal(fetchCalls.length, 0, '登録が失敗したので通知メールも送らない');
});

test('verifyRegistrationResponse()が例外を投げたら400', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');
  fakeWebauthn.__setRegistrationVerifyResult(new Error('boom'));

  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse() }, { method: 'POST' }), res);

  assert.equal(res.statusCode, 400);
});

test('通知メールの送信が失敗しても、登録自体は200のまま成功扱いになる', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });

  const res = fakeRes();
  await handler(fakeReq({ response: sampleResponse() }, { method: 'POST' }), res);

  assert.equal(res.statusCode, 200);
  assert.ok(await getPasskeyRecord(EMAIL, 'cred-new-1'));
});

test('responseが無い場合は400', async () => {
  const res = fakeRes();
  await handler(fakeReq({}, { method: 'POST' }), res);
  assert.equal(res.statusCode, 400);
});

test('POST以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});
