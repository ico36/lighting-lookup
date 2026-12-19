// tests/api/webauthn.register-options.test.mjs
// api/webauthn/register-options.jsの回帰。requireAuth()はフェイク(tests/support/
// fakes/auth.mjs)、@simplewebauthn/serverはフェイク(tests/support/fakes/
// simplewebauthn-server.mjs、tests/support/loader.mjsで丸ごと差し替え済み)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/register-options.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __setAuth, __reset as __resetAuth } from '../support/fakes/auth.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import * as fakeWebauthn from '../support/fakes/simplewebauthn-server.mjs';
import { isoBase64URL } from '../support/fakes/simplewebauthn-server-helpers.mjs';
import { savePasskey, consumeRegistrationChallenge, getOrCreateWebauthnUserId } from '../../lib/passkeyStore.js';

const EMAIL = 'register-options-tester@example.com';

beforeEach(() => {
  __resetFakeRedis();
  __resetAuth();
  fakeWebauthn.__reset();
  __setAuth({ email: EMAIL });
});

test('POST: 200でoptionsを返し、同じchallengeがRedisに保存される(その後1回だけ消費できる)', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(typeof res.body.options.challenge, 'string');

  const savedChallenge = await consumeRegistrationChallenge(EMAIL);
  assert.equal(savedChallenge, res.body.options.challenge);
  assert.equal(await consumeRegistrationChallenge(EMAIL), null); // 1回しか消費できない
});

test('rpName・rpID・userName・userDisplayNameを正しく渡し、residentKey:required・authenticatorAttachment:platformを指定する', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  assert.equal(res.statusCode, 200);
  const { registrationOptionsCalls } = fakeWebauthn.__getCalls();
  assert.equal(registrationOptionsCalls.length, 1);
  const opts = registrationOptionsCalls[0];
  assert.equal(opts.rpID, 'lighting.ma-system.co.jp');
  assert.equal(opts.userName, EMAIL);
  assert.equal(opts.userDisplayName, EMAIL);
  assert.deepEqual(opts.authenticatorSelection, {
    authenticatorAttachment: 'platform',
    residentKey: 'required',
    userVerification: 'preferred',
  });
});

test('登録済みのパスキーはexcludeCredentialsに含める(重複登録を防ぐ)', async () => {
  await savePasskey(EMAIL, 'cred-existing', {
    publicKey: 'ZmFrZQ',
    counter: 0,
    transports: ['internal'],
    deviceLabel: 'iPhone',
    createdAt: 1,
    lastUsedAt: null,
    backedUp: false,
  });

  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  const { registrationOptionsCalls } = fakeWebauthn.__getCalls();
  assert.deepEqual(registrationOptionsCalls[0].excludeCredentials, [
    { id: 'cred-existing', transports: ['internal'] },
  ]);
});

// 工程4: userIDをアカウントごとに固定する(KYノート側(ky-form)のPreview確認で
// 見つかった不具合の逆輸入。省略すると@simplewebauthn/serverが毎回ランダムに
// 生成してしまい、プラットフォーム認証器から見て再登録のたびに「別アカウント」
// 扱いになる)。

test('userIDはgetOrCreateWebauthnUserId()が保存した値をBufferにしたもの(呼び出しのたびにランダムにしない)', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  const { registrationOptionsCalls } = fakeWebauthn.__getCalls();
  const expected = isoBase64URL.toBuffer(await redis.get(redisKey('webauthnUserId', EMAIL)));
  assert.deepEqual(registrationOptionsCalls[0].userID, expected);
});

test('2回連続で呼んでも同じuserIDになる(登録し直しても端末側で「別アカウント」扱いにならない)', async () => {
  const res1 = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res1);
  const res2 = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res2);

  const { registrationOptionsCalls } = fakeWebauthn.__getCalls();
  assert.deepEqual(registrationOptionsCalls[0].userID, registrationOptionsCalls[1].userID);
});

test('userIDは事前にgetOrCreateWebauthnUserId()で生成済みの値を使い回す(呼び出し側が別経路で先に取得していても一致する)', async () => {
  const preGenerated = await getOrCreateWebauthnUserId(EMAIL);

  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  const { registrationOptionsCalls } = fakeWebauthn.__getCalls();
  assert.deepEqual(registrationOptionsCalls[0].userID, isoBase64URL.toBuffer(preGenerated));
});

test('POST以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});
