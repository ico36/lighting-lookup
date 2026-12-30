// tests/api/webauthn.login-verify.test.mjs
// api/webauthn/login-verify.jsの回帰。`../_auth`はフェイクにせず本物を読み込む
// (finalizeSessionLogin()を本物のまま検証したいため、api/login.jsと同じ方針)。
// @simplewebauthn/serverはフェイク、Stripeもフェイク(契約確認の再現用)。

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/webauthn/login-verify.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import * as fakeWebauthn from '../support/fakes/simplewebauthn-server.mjs';
import { savePasskey, getPasskeyRecord, saveAuthenticationChallenge } from '../../lib/passkeyStore.js';
import { decodeSessionToken } from '../../api/_auth.js';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

const EMAIL = 'login-verify-tester@example.com';
const ADMIN_EMAIL = 'admin-login-verify@example.com';
const IP = '203.0.113.50';
const CREDENTIAL_ID = 'cred-login-1';

function req(body, ip = IP) {
  return fakeReq(body, { method: 'POST', headers: { 'x-forwarded-for': ip } });
}

function sampleResponse(overrides = {}) {
  return {
    id: CREDENTIAL_ID,
    rawId: CREDENTIAL_ID,
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: 'ZmFrZQ', authenticatorData: 'ZmFrZQ', signature: 'ZmFrZQ' },
    ...overrides,
  };
}

async function seedPasskey(email = EMAIL, credentialID = CREDENTIAL_ID, overrides = {}) {
  await savePasskey(email, credentialID, {
    publicKey: 'ZmFrZS1wdWJsaWMta2V5',
    counter: 0,
    transports: ['internal'],
    deviceLabel: 'iPhone',
    createdAt: 1,
    lastUsedAt: null,
    backedUp: false,
    ...overrides,
  });
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  fakeWebauthn.__reset();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
});

test('正常系(非admin): 200・token・quotaを返し、counter・lastUsedAtが更新される', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.admin, false);
  assert.equal(decodeSessionToken(res.body.token).email, EMAIL);
  assert.ok(res.body.quota);

  const record = await getPasskeyRecord(EMAIL, CREDENTIAL_ID);
  assert.equal(record.counter, 1); // フェイクのnewCounter = counter+1
  assert.ok(typeof record.lastUsedAt === 'number' && record.lastUsedAt > 0);
});

// 工程4: userIDをアカウントごとに固定する変更(api/webauthn/register-options.js)は
// login-verify.jsの検証には一切関与しない(credentialID・publicKey・counterだけを
// 見る)ことの回帰。userIDを固定する対応より前に登録された既存のパスキー
// (webauthnUserId:{email}キーがまだ無い状態)でも、ログインには影響しないことを
// 確認する(本番の既存利用者のパスキーが引き続き使えるかの確認)。
test('webauthnUserId:{email}キーが存在しない(userID固定より前に登録された想定)既存パスキーでもログインできる', async () => {
  await seedPasskey();
  assert.equal(await redis.get(redisKey('webauthnUserId', EMAIL)), null);

  const nonce = await saveAuthenticationChallenge('challenge-abc');
  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
});

test('正常系(admin): 200・admin:trueを返す(getSubscriptionStateCached()のADMIN_EMAILSバイパスにより、Stripeへの照会が一切発生しない)', async () => {
  await seedPasskey(ADMIN_EMAIL, 'cred-admin-1');
  const nonce = await saveAuthenticationChallenge('challenge-admin');

  const res = fakeRes();
  await handler(req({ response: sampleResponse({ id: 'cred-admin-1', rawId: 'cred-admin-1' }), nonce }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.admin, true);

  // api/login.jsのADMIN_EMAILSテスト(tests/api/login.test.mjs)と同じ確認。
  // getSubscriptionStateCached()がisAdminEmail()で即返すため、customers.list等が
  // 一切呼ばれていないはず(api/webauthn/login-verify.jsもapi/login.jsと同じ
  // getSubscriptionStateCached()をそのまま呼んでいるだけで、個別のバイパス処理は
  // 書いていない)。
  assert.deepEqual(fakeStripe.__getCallLog(), []);
});

test('チャレンジが無効(期限切れ・未発行・二重使用)な場合は401 PASSKEY_LOGIN_FAILED', async () => {
  await seedPasskey();

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce: 'not-a-real-nonce' }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_LOGIN_FAILED');
});

test('credentialIDが未登録・削除済みの場合も同じ401 PASSKEY_LOGIN_FAILEDになる(理由を区別しない)', async () => {
  const nonce = await saveAuthenticationChallenge('challenge-abc');

  const res = fakeRes();
  await handler(req({ response: sampleResponse({ id: 'cred-never-registered' }), nonce }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_LOGIN_FAILED');
  assert.equal(
    res.body.error,
    'パスキーでのログインに失敗しました。もう一度お試しいただくか、パスワードでログインしてください'
  );
});

test('verifyAuthenticationResponse()がverified:falseを返した場合も同じ401 PASSKEY_LOGIN_FAILEDになり、counterは更新しない', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');
  fakeWebauthn.__setAuthenticationVerifyResult({ verified: false, authenticationInfo: {} });

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_LOGIN_FAILED');

  const record = await getPasskeyRecord(EMAIL, CREDENTIAL_ID);
  assert.equal(record.counter, 0);
});

test('verifyAuthenticationResponse()が例外を投げた場合も同じ401 PASSKEY_LOGIN_FAILEDになる', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');
  fakeWebauthn.__setAuthenticationVerifyResult(new Error('boom'));

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_LOGIN_FAILED');
});

test('契約が確認できない場合は401 SUBSCRIPTION_INACTIVE(PASSKEY_LOGIN_FAILEDとは別コード)。本人確認は済んでいるのでcounterは更新済みのまま', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'SUBSCRIPTION_INACTIVE');

  const record = await getPasskeyRecord(EMAIL, CREDENTIAL_ID);
  assert.equal(record.counter, 1);
});

test('trial確定者: パスキーでも2日目以降ログインでき、Stripeには問い合わせない', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');

  const res = fakeRes();
  await handler(req({ response: sampleResponse(), nonce }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.admin, false);
  assert.equal(res.body.trial, true);
  assert.equal(res.body.quota.plan, 'trial');
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'Stripeへは一切問い合わせないはず');
});

test('response・nonceが無い/不正な場合も同じ401 PASSKEY_LOGIN_FAILEDになる', async () => {
  const res = fakeRes();
  await handler(req({}), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_LOGIN_FAILED');
});

// 工程4: 失敗段階はサーバーログにだけ残す(利用者への応答は上記までの通り変えない)。
// credential_idは全体を出さず先頭8文字までに絞る(特定のパスキーを狙い撃ちする
// 手がかりになり得るため)。

test('チャレンジが無効な場合、失敗段階と先頭8文字だけがconsole.errorに残り、credential_id全体は出ない', async () => {
  await seedPasskey();

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    await handler(req({ response: sampleResponse(), nonce: 'not-a-real-nonce' }), res);

    assert.equal(res.statusCode, 401);
    const logged = errorMock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /チャレンジ無効/);
    assert.match(logged, /cred-log/); // CREDENTIAL_IDの先頭8文字
    assert.ok(!logged.includes(CREDENTIAL_ID), 'credential_id全体をログに出してはいけない');
  } finally {
    errorMock.mock.restore();
  }
});

test('credentialIDが未登録(owner逆引き失敗)の場合、その旨が段階名としてログに残る', async () => {
  const nonce = await saveAuthenticationChallenge('challenge-abc');

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    await handler(req({ response: sampleResponse({ id: 'cred-never-registered' }), nonce }), res);

    assert.equal(res.statusCode, 401);
    const logged = errorMock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /credential_id未登録\(owner逆引き失敗\)/);
    assert.match(logged, /cred-nev/); // 'cred-never-registered'の先頭8文字
  } finally {
    errorMock.mock.restore();
  }
});

test('credentialIDがowner逆引きできてもpasskeyのrecordが削除済みの場合、別の段階名でログに残る', async () => {
  await seedPasskey();
  // deletePasskey()はownerKeyも一緒に消してしまうため、「owner逆引きだけ生き残って
  // record(Hashのフィールド)だけ無い」状況は、フェイクredis(tests/support/fakes/redis.mjs)
  // のhashesを直接操作して再現する(passkeyStore.jsの公開関数だけでは作れないため)。
  const { redis, redisKey } = await import('../support/fakes/redis.mjs');
  await redis.hdel(redisKey('passkeys', EMAIL), CREDENTIAL_ID);

  const nonce = await saveAuthenticationChallenge('challenge-abc');

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    await handler(req({ response: sampleResponse(), nonce }), res);

    assert.equal(res.statusCode, 401);
    const logged = errorMock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /credential_id未登録\(record削除済み\)/);
  } finally {
    errorMock.mock.restore();
  }
});

test('verifyAuthenticationResponse()がverified:falseの場合、「署名検証失敗」としてログに残る', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');
  fakeWebauthn.__setAuthenticationVerifyResult({ verified: false, authenticationInfo: {} });

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    await handler(req({ response: sampleResponse(), nonce }), res);

    assert.equal(res.statusCode, 401);
    const logged = errorMock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /署名検証失敗\(verified:false\)/);
  } finally {
    errorMock.mock.restore();
  }
});

test('verifyAuthenticationResponse()が例外を投げた場合、「署名検証エラー」とerr.name/err.messageがログに残る', async () => {
  await seedPasskey();
  const nonce = await saveAuthenticationChallenge('challenge-abc');
  fakeWebauthn.__setAuthenticationVerifyResult(new Error('boom'));

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    await handler(req({ response: sampleResponse(), nonce }), res);

    assert.equal(res.statusCode, 401);
    const logged = errorMock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /署名検証エラー/);
    assert.match(logged, /boom/);
  } finally {
    errorMock.mock.restore();
  }
});

test('同じIPから31回目は429になる(IP単位の緩い回数制限、30回/15分)', async () => {
  for (let i = 0; i < 30; i++) {
    const res = fakeRes();
    await handler(req({}), res);
    assert.notEqual(res.statusCode, 429, `${i + 1}回目は429になってはいけない`);
  }

  const lockedRes = fakeRes();
  await handler(req({}), lockedRes);
  assert.equal(lockedRes.statusCode, 429);
});

test('POST以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});
