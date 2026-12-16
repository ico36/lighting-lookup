// tests/api/webauthn.login-options.test.mjs
// api/webauthn/login-options.jsの回帰。未認証(ログイン前)エンドポイントのため
// requireAuthは関わらない。IP単位レート制限は`../lib/rateLimit.js`(既にフェイク
// Redis)経由、`../../lib/redis`(redisKeyの組み立て)も同じフェイクへ差し替え済み。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/login-options.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import * as fakeWebauthn from '../support/fakes/simplewebauthn-server.mjs';
import { consumeAuthenticationChallenge } from '../../lib/passkeyStore.js';

const IP = '203.0.113.40';

function req(ip = IP) {
  return fakeReq(undefined, { method: 'POST', headers: { 'x-forwarded-for': ip } });
}

beforeEach(() => {
  __resetFakeRedis();
  fakeWebauthn.__reset();
});

test('200でoptions・nonceを返し、nonceでチャレンジを1回だけ消費できる', async () => {
  const res = fakeRes();
  await handler(req(), res);

  assert.equal(res.statusCode, 200);
  assert.equal(typeof res.body.options.challenge, 'string');
  assert.equal(typeof res.body.nonce, 'string');

  assert.equal(await consumeAuthenticationChallenge(res.body.nonce), res.body.options.challenge);
  assert.equal(await consumeAuthenticationChallenge(res.body.nonce), null);
});

test('usernamelessのためallowCredentialsを指定せず、userVerification:requiredを指定する', async () => {
  const res = fakeRes();
  await handler(req(), res);

  const { authenticationOptionsCalls } = fakeWebauthn.__getCalls();
  assert.equal(authenticationOptionsCalls.length, 1);
  assert.equal(authenticationOptionsCalls[0].allowCredentials, undefined);
  assert.equal(authenticationOptionsCalls[0].userVerification, 'required');
  assert.equal(authenticationOptionsCalls[0].rpID, 'lighting.ma-system.co.jp');
});

test('同じIPから31回目は429になる(IP単位の緩い回数制限、30回/15分)', async () => {
  for (let i = 0; i < 30; i++) {
    const res = fakeRes();
    await handler(req(), res);
    assert.equal(res.statusCode, 200, `${i + 1}回目は200のはず`);
  }

  const lockedRes = fakeRes();
  await handler(req(), lockedRes);
  assert.equal(lockedRes.statusCode, 429);
});

test('別のIPからは制限の影響を受けない', async () => {
  for (let i = 0; i < 30; i++) {
    const res = fakeRes();
    await handler(req(), res);
    assert.equal(res.statusCode, 200);
  }

  const otherIpRes = fakeRes();
  await handler(req('203.0.113.41'), otherIpRes);
  assert.equal(otherIpRes.statusCode, 200);
});

test('POST以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});
