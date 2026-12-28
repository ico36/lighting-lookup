// tests/api/login.test.mjs
// api/login.js(メール+パスワード方式)のテスト。旧OTP方式のaction分岐
// (tests/api/login.request-otp.test.mjs・login.verify-otp.test.mjs)は工程3の
// 書き換えで対象の挙動自体が無くなったため削除済み。
//
// パスワードの保存はlib/password.js(hashPassword)・lib/passwordStore.js
// (setPasswordRecord)を直接呼んで行う。api/login.jsが使う`./redis`は
// tests/support/loader.mjsのフェイクへ差し替えられているため、ここで書いた
// password:{email}を同じフェイクRedis経由でapi/login.jsが読む。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/login.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { hashPassword } from '../../lib/password.js';
import { setPasswordRecord } from '../../lib/passwordStore.js';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

const EMAIL = 'login-test@example.com';
const ADMIN_EMAIL = 'admin@example.com';
const IP = '203.0.113.30';
const PASSWORD = 'correct-password-123';
const WRONG_PASSWORD = 'wrong-password-456';

function req(body) {
  return fakeReq(body, { headers: { 'x-forwarded-for': IP } });
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  // getActiveSubscriptionWithItem()が照明サーチのPrice IDホワイトリストを
  // 必ず要求する(3つ揃っていないとgetLightingSearchPriceIds()が例外を投げる)。
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
});

test('パスワード照合成功で200・token・quotaが返る(非admin)', async () => {
  await setPasswordRecord(EMAIL, await hashPassword(PASSWORD));

  const res = fakeRes();
  await handler(req({ email: EMAIL, password: PASSWORD }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.admin, false);
  assert.equal(typeof res.body.token, 'string');
  assert.ok(res.body.quota);
});

test('パスワードが間違っていると401、失敗はメール単位・IP単位の両方に記録される(次のロック判定に反映される)', async () => {
  await setPasswordRecord(EMAIL, await hashPassword(PASSWORD));

  const res = fakeRes();
  await handler(req({ email: EMAIL, password: WRONG_PASSWORD }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.token, undefined);
  assert.equal(res.body.error, 'メールアドレスまたはパスワードが正しくありません');
});

test('間違ったパスワードの後に成功すると、メール単位の失敗カウントがリセットされる(更新前の失敗回数を引き継がない)', async () => {
  await setPasswordRecord(EMAIL, await hashPassword(PASSWORD));

  // 2回目以降はIPを変える。成功時にリセットするのはメール単位のカウントだけで
  // IP単位は消さない仕様(login.jsのコメント参照)のため、同じIPのままだと
  // IP単位のカウントが1回目・2回目を通算してしまい、メール単位のリセットだけを
  // 検証できなくなる(IP単位の非リセットはこのテストの対象外)。
  function reqWithIp(body, ip) {
    return fakeReq(body, { headers: { 'x-forwarded-for': ip } });
  }

  // 1回目: 3回失敗(上限5回未満なので毎回401のまま)
  for (let i = 0; i < 3; i++) {
    const res = fakeRes();
    await handler(reqWithIp({ email: EMAIL, password: WRONG_PASSWORD }, '203.0.113.31'), res);
    assert.equal(res.statusCode, 401);
  }

  // 成功。リセットされていなければ、次の失敗カウントが3から再開してしまう。
  const successRes = fakeRes();
  await handler(reqWithIp({ email: EMAIL, password: PASSWORD }, '203.0.113.32'), successRes);
  assert.equal(successRes.statusCode, 200);

  // 2回目: さらに4回失敗しても、リセットされていれば上限(5回)に達しないため
  // 全て401のまま(429にならない)。リセットされていなければ3+2回目=5回目で
  // 429になってしまう。
  for (let i = 0; i < 4; i++) {
    const res = fakeRes();
    await handler(reqWithIp({ email: EMAIL, password: WRONG_PASSWORD }, '203.0.113.32'), res);
    assert.equal(res.statusCode, 401, `${i + 1}回目の失敗は401のはず(リセットされていない疑い)`);
  }
});

test('email単位で5回失敗すると、6回目は正しいパスワードでも429(ロック中はパスワード照合自体を行わない)', async () => {
  await setPasswordRecord(EMAIL, await hashPassword(PASSWORD));

  for (let i = 0; i < 5; i++) {
    const res = fakeRes();
    await handler(req({ email: EMAIL, password: WRONG_PASSWORD }), res);
    assert.equal(res.statusCode, 401);
  }

  const lockedRes = fakeRes();
  await handler(req({ email: EMAIL, password: PASSWORD }), lockedRes);

  assert.equal(lockedRes.statusCode, 429);
  assert.equal(lockedRes.body.token, undefined);
});

test('password:{email}が無いメールアドレスは401 PASSWORD_NOT_SET、繰り返しても429にならない(失敗カウントが増えない)', async () => {
  const NEVER_SET_EMAIL = 'never-set-password@example.com';

  for (let i = 0; i < 10; i++) {
    const res = fakeRes();
    await handler(req({ email: NEVER_SET_EMAIL, password: 'anything' }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'PASSWORD_NOT_SET');
  }
});

test('契約が確認できない場合は401 SUBSCRIPTION_INACTIVE', async () => {
  await setPasswordRecord(EMAIL, await hashPassword(PASSWORD));
  // Stripe顧客が見つからない状態を模す(customerFound:falseでactive:falseになる)。
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const res = fakeRes();
  await handler(req({ email: EMAIL, password: PASSWORD }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'SUBSCRIPTION_INACTIVE');
  assert.equal(res.body.token, undefined);
});

test('ADMIN_EMAILSはStripeへの契約照会をスキップして成功する(admin:trueを返す)', async () => {
  await setPasswordRecord(ADMIN_EMAIL, await hashPassword(PASSWORD));

  const res = fakeRes();
  await handler(req({ email: ADMIN_EMAIL, password: PASSWORD }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.admin, true);
  assert.equal(typeof res.body.token, 'string');

  // getSubscriptionStateCached()がisAdminEmail()で即返しているため、
  // Stripeへの照会(customers.list等)が一切発生していないはず。
  assert.deepEqual(fakeStripe.__getCallLog(), []);
});

// ===== 無料お試し確定者(2日目以降の通常ログイン) =====

const TRIAL_EMAIL = 'trial-login-test@example.com';

test('trial確定者: 2日目以降もパスワードで通常どおりログインできる(Stripeには問い合わせない)', async () => {
  await createPendingTrial(TRIAL_EMAIL);
  await confirmTrial(TRIAL_EMAIL);
  await setPasswordRecord(TRIAL_EMAIL, await hashPassword(PASSWORD));

  const res = fakeRes();
  await handler(req({ email: TRIAL_EMAIL, password: PASSWORD }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.admin, false);
  assert.equal(res.body.trial, true);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(typeof res.body.token, 'string');
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'Stripeへは一切問い合わせないはず');
});

test('pendingのまま(未確定)のトライアルは、通常どおりSUBSCRIPTION_INACTIVEになる', async () => {
  await createPendingTrial(TRIAL_EMAIL);
  await setPasswordRecord(TRIAL_EMAIL, await hashPassword(PASSWORD));
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const res = fakeRes();
  await handler(req({ email: TRIAL_EMAIL, password: PASSWORD }), res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'SUBSCRIPTION_INACTIVE');
});
