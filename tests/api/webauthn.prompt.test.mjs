// tests/api/webauthn.prompt.test.mjs
// api/webauthn/prompt.jsの回帰。requireAuth()はフェイク。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/prompt.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __setAuth, __reset as __resetAuth } from '../support/fakes/auth.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import { savePasskey } from '../../lib/passkeyStore.js';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

const EMAIL = 'prompt-api-tester@example.com';
const THIRTY_ONE_DAYS_MS = 1000 * 60 * 60 * 24 * 31;

beforeEach(() => {
  __resetFakeRedis();
  __resetAuth();
  __setAuth({ email: EMAIL });
});

test('GET: 未登録・未記録のアカウントはshow:true', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.show, true);
});

test('GET: パスキーを1件でも登録済みならshow:false(「今はしない」の記録に関わらず)', async () => {
  await savePasskey(EMAIL, 'cred-1', {
    publicKey: 'ZmFrZQ',
    counter: 0,
    transports: ['internal'],
    deviceLabel: 'iPhone',
    createdAt: 1,
    lastUsedAt: null,
    backedUp: false,
  });

  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.body.show, false);
});

test('POST→GET: 「今はしない」の直後はshow:false、31日後はshow:trueに戻る', async () => {
  const dismissRes = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), dismissRes);
  assert.equal(dismissRes.statusCode, 200);

  const immediateRes = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), immediateRes);
  assert.equal(immediateRes.body.show, false);

  // 31日経過をフェイクRedis上で直接シミュレートする(tests/lib/passkeyPrompt.test.mjsと同じ手法)。
  await redis.set(redisKey('passkeyPrompt', EMAIL), {
    dismissCount: 1,
    lastDismissedAt: Date.now() - THIRTY_ONE_DAYS_MS,
  });

  const laterRes = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), laterRes);
  assert.equal(laterRes.body.show, true);
});

test('GET: お試し確定中のアカウントはshow:false(パスキー未登録・「今はしない」未記録でも)(工程13)', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);

  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.body.show, false);
});

test('GET・POST以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'DELETE' }), res);
  assert.equal(res.statusCode, 405);
});
