// tests/api/trial-convert.test.mjs
// api/trial-convert.js(申し込み完了の戻り先、工程9)のテスト。セッションで本人を
// 確認し、Stripeのライブ確認(キャッシュ経由ではない)で照明サーチの有効な契約を
// 確かめてからtrial:{email}をconvertedにすることを対象にする。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/trial-convert.js';
import { createSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPendingTrial, confirmTrial, getTrialRecord } from '../../lib/trial.js';
import { getSubscriptionStateCached } from '../../lib/subscription.js';
import { readQuota } from '../../lib/quota.js';

function authReq(email) {
  return fakeReq(undefined, { headers: { authorization: `Bearer ${createSessionToken(email)}` } });
}

function wireActiveCustomer(email, { customerId = `cus_${email}`, priceId = 'price_standard_test' } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  fakeStripe.__setHandler('customers.list', async (params) => {
    if (params.email !== email) return { data: [] };
    return { data: [{ id: customerId }] };
  });
  fakeStripe.__setHandler('subscriptions.list', async (params) => {
    if (params.customer !== customerId) return { data: [] };
    return {
      data: [{
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'active',
        current_period_start: nowSec,
        current_period_end: nowSec + 30 * 24 * 60 * 60,
        items: { data: [{ id: `si_${customerId}`, price: fakeStripe.__getDefaultPrice(priceId) }] },
      }],
    };
  });
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  delete process.env.ADMIN_EMAILS;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
});

async function setupConfirmedTrial(email) {
  await createPendingTrial(email);
  await confirmTrial(email);
}

test('照明サーチの有効な契約が確認できたらconverted:trueを返し、trial:{email}をconvertedにする', async () => {
  const email = 'convert-success@example.com';
  await setupConfirmedTrial(email);
  wireActiveCustomer(email);

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.converted, true);
  assert.equal(res.body.plan, 'standard');

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'converted');
});

test('未決済(有効な契約が無い)場合はconverted:falseを返し、trial:{email}は変更しない', async () => {
  const email = 'convert-unpaid@example.com';
  await setupConfirmedTrial(email);
  // customers.listは既定で空(Stripe顧客なし)のまま。

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.converted, false);

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'confirmed', '未決済なのでconfirmedのまま変わらないはず');
});

test('KYノートのみの契約では、照明サーチは未契約のままconverted:falseになる', async () => {
  const email = 'convert-ky-only@example.com';
  await setupConfirmedTrial(email);
  wireActiveCustomer(email, { priceId: 'price_ky_note_test' });

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.converted, false);

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'confirmed');
});

test('Stripeの確認に失敗したら503になり、trial:{email}は変更しない', async () => {
  const email = 'convert-stripe-fail@example.com';
  await setupConfirmedTrial(email);
  fakeStripe.__setHandler('customers.list', async () => {
    throw new Error('stripe unavailable (test)');
  });

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'TRIAL_CONVERT_UNAVAILABLE');

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'confirmed');
});

test('何度呼んでも安全(べき等): 2回目もconverted:trueのまま、convertedAtは変わらない', async () => {
  const email = 'convert-idempotent@example.com';
  await setupConfirmedTrial(email);
  wireActiveCustomer(email);

  await handler(authReq(email), fakeRes());
  const firstConvertedAt = (await getTrialRecord(email)).convertedAt;

  const secondRes = fakeRes();
  await handler(authReq(email), secondRes);

  assert.equal(secondRes.statusCode, 200);
  assert.equal(secondRes.body.converted, true);
  const trial = await getTrialRecord(email);
  assert.equal(trial.convertedAt, firstConvertedAt);
});

// 【切り替え後の最初の画面で、契約プランの検索回数が0回使用から始まる】
// (工程9で追加指示されたテスト)
test('切り替え後、契約プランの検索回数は0回使用から始まる(トライアルの使用回数を引き継がない)', async () => {
  const email = 'convert-fresh-quota@example.com';
  await setupConfirmedTrial(email);

  // トライアル中に検索を使っていたことを模す(別カウンタのため影響しないはず)。
  const { reserveTrialSearch } = await import('../../lib/trialQuota.js');
  await reserveTrialSearch(email);
  await reserveTrialSearch(email);

  wireActiveCustomer(email);

  const res = fakeRes();
  await handler(authReq(email), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.converted, true);

  // 切り替え後、最初の画面(例: ログイン・api/company.jsのGET)が見るのと同じ
  // 経路(getSubscriptionStateCached→readQuota)で検証する。
  const state = await getSubscriptionStateCached(email);
  assert.equal(state.active, true);
  const quota = await readQuota({ email, limits: state.limits, period: state.period, campaign: state.campaign });

  assert.equal(quota.plan, 'standard');
  assert.equal(quota.used, 0, '契約プランの検索回数は0回使用から始まるはず(トライアルの使用回数とは別カウンタ)');
});
