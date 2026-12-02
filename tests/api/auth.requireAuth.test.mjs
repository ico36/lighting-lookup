// tests/api/auth.requireAuth.test.mjs
// api/_auth.js の requireAuth()/authenticate() 自体の回帰。
//
// checkout.js・api/cases/*.js は tests/support/loader.mjs で `./_auth`(`../_auth`)を
// フェイクへ差し替えているため、requireAuth()の実コード(セッション検証→
// getSubscriptionStateCached()経由のStripe再チェック)を実際のフェイクStripe相手に
// 検証できるのはこのファイルだけ。api/_auth.js自体はどの差し替えルールにも
// 該当しないため、ここでは本物を読み込む。
//
// 目的: 照明サーチのPrice ID環境変数(STRIPE_PRICE_ID_LIGHT/STANDARD/PRO、
// lib/subscription.jsのgetLightingSearchPriceIds())が1つでも欠けたとき、
// セッション再チェック(getSubscriptionStateCached())は既存のフェイルオープン
// 機構(Stripe障害時に一時的に有効とみなす)にそのまま乗ってログイン済みユーザーを
// 通すが、必ずconsole.errorでログに残ること(気づけることが目的)を固定する。

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { requireAuth } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { setPasswordRecord, getPasswordRecord } from '../../lib/passwordStore.js';

const EMAIL = 'auth-test@example.com';
const SESSION_SECRET = 'test-session-secret';

// パスワードログイン方式移行前(OTP時代)に発行されていた旧形式(3パート、
// issuedAtを持たない)。api/_auth.jsのcreateSessionToken()は既に新形式(4パート)
// しか発行しないため、exportされていないこの組み立て方を複製して後方互換を検証する。
function makeToken(email, { expiresInMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const expiresAt = Date.now() + expiresInMs;
  const payload = `${email}:${expiresAt}`;
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}:${signature}`).toString('base64url');
}

// api/_auth.jsのcreateSessionToken()と同じ組み立て方(新形式、4パート)。
// issuedAtを指定して任意の発行時刻のトークンを作れるようにするため、
// (Date.now()固定の)本物のcreateSessionToken()ではなくここで複製する。
function makeNewFormatToken(email, issuedAt, { expiresInMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const expiresAt = issuedAt + expiresInMs;
  const payload = `${email}:${issuedAt}:${expiresAt}`;
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}:${signature}`).toString('base64url');
}

function reqWithToken(token) {
  return fakeReq(undefined, { headers: { authorization: `Bearer ${token}` } });
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  delete process.env.ADMIN_EMAILS;
});

test('正常系: 照明サーチの契約者はrequireAuthが通る', async () => {
  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(email, EMAIL);
  assert.equal(res.statusCode, null);
});

test('Price ID環境変数が1つ欠けていても、セッション再チェックはフェイルオープンで通り、console.errorに残る', async () => {
  delete process.env.STRIPE_PRICE_ID_STANDARD; // 3つのうち1つを欠如させる

  const errorMock = mock.method(console, 'error', () => {});
  try {
    const res = fakeRes();
    const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

    // フェイルオープン: ログイン済みセッションは通す(401/500を返さない)。
    assert.equal(email, EMAIL);
    assert.equal(res.statusCode, null);

    // 気づけることが目的: 必ずconsole.errorに残す。
    assert.ok(errorMock.mock.calls.length > 0, 'console.errorが呼ばれていません');
    const loggedMissingVar = errorMock.mock.calls.some((call) =>
      call.arguments.some((arg) => String(arg).includes('STRIPE_PRICE_ID_STANDARD'))
    );
    assert.ok(loggedMissingVar, '欠けている環境変数名がログに含まれていません');
  } finally {
    errorMock.mock.restore();
  }
});

test('旧形式トークン(issuedAtなし)は、password:{email}が存在していても無効化チェックをスキップしそのまま通る', async () => {
  // 旧形式はissuedAtを持たないため、パスワードが変更されていても
  // (=password:{email}.updatedAtが存在しても)authenticate()はこの比較自体を
  // 行わない(切り替え直後に既存ユーザー全員がログアウトされないための後方互換)。
  await setPasswordRecord(EMAIL, 'dummy-hash-not-checked-here');

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(email, EMAIL);
  assert.equal(res.statusCode, null);
});

test('新形式トークンは、issuedAtがpassword:{email}.updatedAtより前だと401になる(パスワード変更後に無効化される)', async () => {
  await setPasswordRecord(EMAIL, 'dummy-hash-not-checked-here');
  const { updatedAt } = await getPasswordRecord(EMAIL);

  const tokenIssuedBeforeChange = makeNewFormatToken(EMAIL, updatedAt - 1000);

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(tokenIssuedBeforeChange), res);

  assert.equal(email, null);
  assert.equal(res.statusCode, 401);
});

test('新形式トークンは、issuedAtがpassword:{email}.updatedAtと同時刻、または後に発行されたものなら通る(境界は">"であって">="ではない)', async () => {
  await setPasswordRecord(EMAIL, 'dummy-hash-not-checked-here');
  const { updatedAt } = await getPasswordRecord(EMAIL);

  // 同時刻(updatedAt > issuedAtがfalse)。設定直後に発行する新トークンが
  // 自分自身を誤って弾かないことを確認する(reset-password成功時の想定順序)。
  const tokenAtSameInstant = makeNewFormatToken(EMAIL, updatedAt);
  const sameInstantRes = fakeRes();
  const sameInstantEmail = await requireAuth(reqWithToken(tokenAtSameInstant), sameInstantRes);
  assert.equal(sameInstantEmail, EMAIL);
  assert.equal(sameInstantRes.statusCode, null);

  // 変更直後に発行されたトークン(issuedAtが明確に後)。
  const tokenIssuedAfterChange = makeNewFormatToken(EMAIL, updatedAt + 1000);
  const afterRes = fakeRes();
  const afterEmail = await requireAuth(reqWithToken(tokenIssuedAfterChange), afterRes);
  assert.equal(afterEmail, EMAIL);
  assert.equal(afterRes.statusCode, null);
});
