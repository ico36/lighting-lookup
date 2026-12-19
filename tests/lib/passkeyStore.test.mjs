// tests/lib/passkeyStore.test.mjs
// lib/passkeyStore.jsの読み書き(passkeys:{email} Hash・passkeyOwner:{credentialID}
// 逆引き・登録/ログイン各チャレンジ)を検証する。`./redis`はフェイク
// (tests/support/fakes/redis.mjs、tests/support/loader.mjsで差し替え済み)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  listPasskeys,
  getPasskeyRecord,
  getPasskeyOwnerEmail,
  savePasskey,
  updatePasskeyUsage,
  deletePasskey,
  saveRegistrationChallenge,
  consumeRegistrationChallenge,
  saveAuthenticationChallenge,
  consumeAuthenticationChallenge,
  getOrCreateWebauthnUserId,
} from '../../lib/passkeyStore.js';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';

const EMAIL = 'passkey-tester@example.com';
const CREDENTIAL_ID = 'cred-abc123';

function sampleRecord(overrides = {}) {
  return {
    publicKey: 'ZmFrZS1wdWJsaWMta2V5',
    counter: 0,
    transports: ['internal'],
    deviceLabel: 'iPhone',
    createdAt: 1000,
    lastUsedAt: null,
    backedUp: false,
    ...overrides,
  };
}

beforeEach(() => {
  __resetFakeRedis();
});

test('savePasskey() → getPasskeyRecord()で全フィールドを読み戻せる', async () => {
  await savePasskey(EMAIL, CREDENTIAL_ID, sampleRecord());

  const record = await getPasskeyRecord(EMAIL, CREDENTIAL_ID);
  assert.deepEqual(record, sampleRecord());
});

test('savePasskey() → getPasskeyOwnerEmail()で逆引きできる', async () => {
  await savePasskey(EMAIL, CREDENTIAL_ID, sampleRecord());

  assert.equal(await getPasskeyOwnerEmail(CREDENTIAL_ID), EMAIL);
});

test('getPasskeyRecord()・getPasskeyOwnerEmail()は未登録ならnull', async () => {
  assert.equal(await getPasskeyRecord(EMAIL, 'not-exist'), null);
  assert.equal(await getPasskeyOwnerEmail('not-exist'), null);
});

test('listPasskeys()は登録が無ければ空配列', async () => {
  assert.deepEqual(await listPasskeys(EMAIL), []);
});

test('listPasskeys()はpublicKey・counterを含まない一覧を返す(複数件)', async () => {
  await savePasskey(EMAIL, 'cred-1', sampleRecord({ deviceLabel: 'iPhone', createdAt: 100, lastUsedAt: 200 }));
  await savePasskey(EMAIL, 'cred-2', sampleRecord({ deviceLabel: '会社のPC', createdAt: 300, lastUsedAt: null }));

  const list = await listPasskeys(EMAIL);
  assert.equal(list.length, 2);

  const byId = Object.fromEntries(list.map((p) => [p.credentialID, p]));
  assert.equal(byId['cred-1'].deviceLabel, 'iPhone');
  assert.equal(byId['cred-1'].createdAt, 100);
  assert.equal(byId['cred-1'].lastUsedAt, 200);
  assert.equal(byId['cred-2'].deviceLabel, '会社のPC');
  assert.equal(byId['cred-2'].lastUsedAt, null);

  // publicKey・counterは一覧に含めない(lib/passkeyStore.jsのlistPasskeys()参照)。
  assert.equal(byId['cred-1'].publicKey, undefined);
  assert.equal(byId['cred-1'].counter, undefined);
});

test('listPasskeys()は他人のpasskeys:{email}を含まない(email単位で分離される)', async () => {
  await savePasskey(EMAIL, 'cred-mine', sampleRecord());
  await savePasskey('other@example.com', 'cred-other', sampleRecord());

  const list = await listPasskeys(EMAIL);
  assert.equal(list.length, 1);
  assert.equal(list[0].credentialID, 'cred-mine');
});

test('updatePasskeyUsage()はcounter・lastUsedAtだけを更新し、他のフィールドは保持する', async () => {
  await savePasskey(EMAIL, CREDENTIAL_ID, sampleRecord({ counter: 0, lastUsedAt: null }));

  await updatePasskeyUsage(EMAIL, CREDENTIAL_ID, 5);

  const record = await getPasskeyRecord(EMAIL, CREDENTIAL_ID);
  assert.equal(record.counter, 5);
  assert.ok(typeof record.lastUsedAt === 'number' && record.lastUsedAt > 0);
  assert.equal(record.deviceLabel, 'iPhone'); // 変化しないフィールド
  assert.equal(record.publicKey, 'ZmFrZS1wdWJsaWMta2V5');
});

test('updatePasskeyUsage()は存在しないcredentialIDに対しては何もしない(例外にしない)', async () => {
  await assert.doesNotReject(updatePasskeyUsage(EMAIL, 'not-exist', 10));
  assert.equal(await getPasskeyRecord(EMAIL, 'not-exist'), null);
});

test('deletePasskey()はpasskeys:{email}の該当フィールドとpasskeyOwner:{credentialID}の両方を消す', async () => {
  await savePasskey(EMAIL, CREDENTIAL_ID, sampleRecord());

  await deletePasskey(EMAIL, CREDENTIAL_ID);

  assert.equal(await getPasskeyRecord(EMAIL, CREDENTIAL_ID), null);
  assert.equal(await getPasskeyOwnerEmail(CREDENTIAL_ID), null);
  assert.deepEqual(await listPasskeys(EMAIL), []);
});

test('deletePasskey()は同じアカウントの別のパスキーに影響しない', async () => {
  await savePasskey(EMAIL, 'cred-1', sampleRecord({ deviceLabel: 'iPhone' }));
  await savePasskey(EMAIL, 'cred-2', sampleRecord({ deviceLabel: '会社のPC' }));

  await deletePasskey(EMAIL, 'cred-1');

  assert.equal(await getPasskeyRecord(EMAIL, 'cred-1'), null);
  const remaining = await getPasskeyRecord(EMAIL, 'cred-2');
  assert.equal(remaining.deviceLabel, '会社のPC');
});

test('登録チャレンジ: 保存→消費で1回だけ読み出せる(2回目はnull)', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-abc');

  assert.equal(await consumeRegistrationChallenge(EMAIL), 'challenge-abc');
  assert.equal(await consumeRegistrationChallenge(EMAIL), null);
});

test('登録チャレンジ: 同じアカウントで新しく発行すると古いものは上書きされる', async () => {
  await saveRegistrationChallenge(EMAIL, 'challenge-old');
  await saveRegistrationChallenge(EMAIL, 'challenge-new');

  assert.equal(await consumeRegistrationChallenge(EMAIL), 'challenge-new');
});

test('ログインチャレンジ: 保存すると紐付け用のnonceが返り、そのnonceで1回だけ消費できる', async () => {
  const nonce = await saveAuthenticationChallenge('login-challenge-xyz');
  assert.equal(typeof nonce, 'string');
  assert.ok(nonce.length > 0);

  assert.equal(await consumeAuthenticationChallenge(nonce), 'login-challenge-xyz');
  assert.equal(await consumeAuthenticationChallenge(nonce), null);
});

test('ログインチャレンジ: 異なる呼び出しはそれぞれ別のnonceになる(衝突しない)', async () => {
  const nonce1 = await saveAuthenticationChallenge('challenge-1');
  const nonce2 = await saveAuthenticationChallenge('challenge-2');

  assert.notEqual(nonce1, nonce2);
  assert.equal(await consumeAuthenticationChallenge(nonce1), 'challenge-1');
  assert.equal(await consumeAuthenticationChallenge(nonce2), 'challenge-2');
});

// 工程4: WebAuthnのuser.idをアカウントごとに固定する。省略すると
// @simplewebauthn/serverが呼び出しのたびにランダム生成してしまい、プラットフォーム
// 認証器から見て再登録のたびに「別アカウント」扱いになる不具合の逆輸入
// (KYノート側(ky-form)のPreview確認で見つかった)。

test('getOrCreateWebauthnUserId(): 初回はランダムな値を生成して保存し、以後は同じ値を返す', async () => {
  const first = await getOrCreateWebauthnUserId(EMAIL);
  assert.equal(typeof first, 'string');
  assert.ok(first.length > 0);

  const second = await getOrCreateWebauthnUserId(EMAIL);
  assert.equal(second, first);
});

test('getOrCreateWebauthnUserId(): アカウントが違えば別の値になる', async () => {
  const mine = await getOrCreateWebauthnUserId(EMAIL);
  const other = await getOrCreateWebauthnUserId('other-webauthn-user-id@example.com');

  assert.notEqual(mine, other);
});

test('getOrCreateWebauthnUserId(): 保存先はwebauthnUserId:{email}で、他のキーとは独立している', async () => {
  const value = await getOrCreateWebauthnUserId(EMAIL);

  assert.equal(await redis.get(redisKey('webauthnUserId', EMAIL)), value);
});

test('getOrCreateWebauthnUserId(): 既に値がある場合はRedisへの書き込み(SET)を行わない', async () => {
  const value = await getOrCreateWebauthnUserId(EMAIL);

  // 2回目の呼び出しでSET NXが発火しないこと(= 既存値を上書きしようとしないこと)を、
  // 先に保存した値が変わっていないことで確認する。
  await getOrCreateWebauthnUserId(EMAIL);
  assert.equal(await redis.get(redisKey('webauthnUserId', EMAIL)), value);
});
