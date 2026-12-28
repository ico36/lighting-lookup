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

import { requireAuth, requireAuthWithPlan } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, __makeGetFail, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { setPasswordRecord, getPasswordRecord } from '../../lib/passwordStore.js';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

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

// ===== 無料お試し確定者(trial:{email}.status === 'confirmed') =====

test('trial確定者: Stripeに問い合わせずrequireAuthが通る', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);
  await setPasswordRecord(EMAIL, 'dummy-hash');

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(email, EMAIL);
  assert.equal(res.statusCode, null);
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'Stripeへ一切問い合わせないはず');
});

test('trial確定者: requireAuthWithPlanはTRIAL_PLAN_LIMITS・period:nullを返す', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);

  const res = fakeRes();
  const auth = await requireAuthWithPlan(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(auth.email, EMAIL);
  assert.equal(auth.limits.plan, 'trial');
  assert.equal(auth.limits.searchLimit, 5);
  assert.equal(auth.limits.caseLimit, 5);
  assert.equal(auth.limits.retentionDays, 30);
  assert.equal(auth.period, null);
  assert.equal(auth.campaign, null);
});

test('trial確定者: 新形式トークンでも、パスワード変更後の無効化チェックは変わらず効く', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);
  await setPasswordRecord(EMAIL, 'dummy-hash');
  const { updatedAt } = await getPasswordRecord(EMAIL);

  const tokenIssuedBeforeChange = makeNewFormatToken(EMAIL, updatedAt - 1000);
  const res = fakeRes();
  const email = await requireAuth(reqWithToken(tokenIssuedBeforeChange), res);

  assert.equal(email, null);
  assert.equal(res.statusCode, 401);
});

test('pendingのまま(未確定)のトライアルは通常のStripe経路に進み、契約が無ければ401になる(決定事項1)', async () => {
  await createPendingTrial(EMAIL);
  // confirmTrial()を呼んでいないのでstatusはpendingのまま。
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(email, null);
  assert.equal(res.statusCode, 401);
});

test('convertedになったトライアルは通常のStripe経路に進む(有効な契約があればrequireAuthが通る)', async () => {
  await createPendingTrial(EMAIL);
  await confirmTrial(EMAIL);
  const { markTrialConverted } = await import('../../lib/trial.js');
  await markTrialConverted(EMAIL);
  // 既定のfakeStripeはactiveな契約を返す(beforeEachでPrice ID環境変数を設定済み)。

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  assert.equal(email, EMAIL);
  assert.equal(res.statusCode, null);
  assert.ok(fakeStripe.__getCallLog().length > 0, 'convertedはtrial特別扱いせず通常どおりStripeに問い合わせるはず');
});

test('trial:{email}の読み取りに失敗しても、契約者はいつもどおりの経路でログインできる(決定事項D)', async () => {
  __makeGetFail(redisKey('trial', EMAIL));

  const res = fakeRes();
  const email = await requireAuth(reqWithToken(makeToken(EMAIL)), res);

  // 既定のfakeStripeはactiveな契約を返すため、trialの読み取りに失敗しても
  // 通常のStripe経路にフォールバックしてログインできる。
  assert.equal(email, EMAIL);
  assert.equal(res.statusCode, null);
});
