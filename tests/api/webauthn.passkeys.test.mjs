// tests/api/webauthn.passkeys.test.mjs
// api/webauthn/passkeys.jsの回帰。requireAuth()はフェイク。
// 特に「本人のパスキーだけが対象になる」(一覧・削除とも)ことを重点的に検証する。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/passkeys.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __setAuth, __reset as __resetAuth } from '../support/fakes/auth.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import { savePasskey, getPasskeyRecord, getPasskeyOwnerEmail } from '../../lib/passkeyStore.js';

const EMAIL = 'passkeys-api-tester@example.com';
const OTHER_EMAIL = 'other-account@example.com';

function sampleRecord(overrides = {}) {
  return {
    publicKey: 'ZmFrZQ',
    counter: 0,
    transports: ['internal'],
    deviceLabel: 'iPhone',
    createdAt: 1,
    lastUsedAt: null,
    backedUp: false,
    ...overrides,
  };
}

beforeEach(() => {
  __resetFakeRedis();
  __resetAuth();
  __setAuth({ email: EMAIL });
});

test('GET: 本人の登録済みパスキーのみを返す(他人のものは混ざらない)', async () => {
  await savePasskey(EMAIL, 'cred-mine', sampleRecord({ deviceLabel: 'iPhone' }));
  await savePasskey(OTHER_EMAIL, 'cred-other', sampleRecord({ deviceLabel: '他人のPC' }));

  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.passkeys.length, 1);
  assert.equal(res.body.passkeys[0].credentialID, 'cred-mine');
  assert.equal(res.body.passkeys[0].deviceLabel, 'iPhone');
});

test('GET: 登録が無ければ空配列', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.passkeys, []);
});

test('DELETE: 本人のパスキーを削除できる(一覧・逆引きの両方から消える)', async () => {
  await savePasskey(EMAIL, 'cred-mine', sampleRecord());

  const res = fakeRes();
  await handler(fakeReq({ credentialID: 'cred-mine' }, { method: 'DELETE' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(await getPasskeyRecord(EMAIL, 'cred-mine'), null);
  assert.equal(await getPasskeyOwnerEmail('cred-mine'), null);
});

test('DELETE: 他人のcredentialIDを指定しても404になり、他人のデータは一切変更されない', async () => {
  await savePasskey(OTHER_EMAIL, 'cred-other', sampleRecord());

  const res = fakeRes();
  await handler(fakeReq({ credentialID: 'cred-other' }, { method: 'DELETE' }), res);

  assert.equal(res.statusCode, 404);
  // 他人のパスキーは一覧(passkeys:{email})・逆引き(passkeyOwner)とも無事なまま。
  assert.ok(await getPasskeyRecord(OTHER_EMAIL, 'cred-other'), '他人のパスキーが消えてはいけない');
  assert.equal(await getPasskeyOwnerEmail('cred-other'), OTHER_EMAIL, '他人の逆引きも消えてはいけない');
});

test('DELETE: 存在しないcredentialIDは404', async () => {
  const res = fakeRes();
  await handler(fakeReq({ credentialID: 'not-exist' }, { method: 'DELETE' }), res);
  assert.equal(res.statusCode, 404);
});

test('DELETE: credentialID未指定は400', async () => {
  const res = fakeRes();
  await handler(fakeReq({}, { method: 'DELETE' }), res);
  assert.equal(res.statusCode, 400);
});

test('GET・DELETE以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);
  assert.equal(res.statusCode, 405);
});
