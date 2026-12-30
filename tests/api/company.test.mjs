// tests/api/company.test.mjs
// api/company.js のPOST(自社情報の保存)が、保存成功後にStripe顧客の
// customer.name にも社名を書き込むことを検証する。
//
// 【前提】requireAuthWithPlan()が返す{email, limits}はフェイク(tests/support/fakes/
// auth.mjs)へ差し替え済み(tests/support/loader.mjsにapi/company.js用のルールを追加)。
// company:{email}の読み書きもフェイクRedis(tests/support/fakes/redis.mjs)に差し替え
// 済みで、Stripeの契約解決(getActiveSubscriptionWithItem())はlib/subscription.jsの
// 本物のロジックをフェイクStripe(tests/support/fakes/stripe.mjs)の上で動かす
// (tests/lib/memberNo.test.mjsと同じ方式)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/company.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __setAuth, __reset as __resetAuth } from '../support/fakes/auth.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import * as fakeStripe from '../support/fakes/stripe.mjs';

const EMAIL = 'company-tester@example.com';

beforeEach(() => {
  __resetFakeRedis();
  __resetAuth();
  fakeStripe.__reset();
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  __setAuth({ email: EMAIL, limits: { plan: 'light', searchLimit: 20, caseLimit: 5, retentionDays: 30 } });
});

function validCompanyBody(overrides = {}) {
  return {
    name: '株式会社テスト工業',
    tel: '03-1234-5678',
    license: '東京都知事許可(般-6)第12345号',
    logoUrl: '',
    postalCode: '1234567',
    prefecture: '東京都',
    addressLine: '中央区1-1-1',
    ...overrides,
  };
}

// fakes/stripe.mjsの既定(customers.list→cus_test、subscriptions.list→
// price_light_testのactiveなサブスク1件)をそのまま使えば「照明サーチの有効な
// 契約者」の状態になる。KYノートのみ・契約なしのテストだけ個別に差し替える。

test('有効な照明サーチ契約者が社名を保存 → customers.updateが呼ばれ、nameが一致する', async () => {
  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.company.name, '株式会社テスト工業');
  assert.ok(fakeStripe.__getCallLog().includes('customers.update'), 'customers.updateが呼ばれていない');
  assert.equal(fakeStripe.__peekCustomer('cus_test').name, '株式会社テスト工業');
});

test('管理者(limits.plan === "admin")は何もしない(customers.updateが呼ばれない)', async () => {
  __setAuth({ limits: { plan: 'admin', searchLimit: -1, caseLimit: -1, retentionDays: -1 } });

  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'), '管理者なのにcustomers.updateが呼ばれている');
  // 管理者はStripe顧客を持たないため、getActiveSubscriptionWithItem()自体も
  // 呼ばれない(不要なStripe往復を避ける設計)。customers.list/subscriptions.list
  // いずれも呼び出しログに出ないはず。
  assert.deepEqual(fakeStripe.__getCallLog(), [], '管理者なのにStripeへ問い合わせている');
});

test('無料お試し(limits.plan === "trial")は何もしない(customers.updateが呼ばれない、Stripeへ一切問い合わせない)', async () => {
  // KYノートだけの契約者がお試しを使っている状況(同じStripeアカウントに
  // KYノートのCustomerがある)を想定しても、customerIdだけを見て更新しないよう
  // limits.plan === 'trial'の時点でStripeへ一切問い合わせない(修正2)。
  __setAuth({ limits: { plan: 'trial', searchLimit: 5, caseLimit: 5, retentionDays: 30 } });

  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.company.name, '株式会社テスト工業', '自社情報(Redis)自体の保存は成立するはず');
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'お試し中はStripeへ一切問い合わせないはず(KYノートの顧客を誤って更新させないため)');
});

test('KYノートのみの契約(照明サーチのPriceを含まない) → customers.updateが呼ばれない', async () => {
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [
      {
        id: 'sub_kynote',
        customer: 'cus_test',
        status: 'active',
        items: { data: [{ id: 'si_kynote', price: { id: 'price_kynote_test' } }] },
      },
    ],
  }));

  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'), 'KYノートのみなのにcustomers.updateが呼ばれている');
});

test('Stripe顧客が見つからない(customerId無し) → customers.updateが呼ばれない', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'));
});

test('customers.updateが失敗しても200を返し、自社情報(Redis)は保存されている', async () => {
  fakeStripe.__setHandler('customers.update', async () => {
    throw new Error('fake stripe error: customers.update failed');
  });

  const req = fakeReq(validCompanyBody(), { method: 'POST' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200, 'Stripeへの同期失敗が自社情報の保存結果に影響している');
  assert.equal(res.body.success, true);
  assert.equal(res.body.company.name, '株式会社テスト工業');

  const saved = await redis.get(redisKey('company', EMAIL));
  assert.equal(saved.name, '株式会社テスト工業', 'customers.update失敗時に自社情報(Redis)が保存されていない');
});

// GET: 自社情報が未保存のとき、申し込み時に入力した社名(customer.metadata.
// signup_company_name。api/checkout.jsのhandleCreateCheckout参照)をsuggestedName
// として返すことの検証。

test('GET: 自社情報が未保存なら、customer.metadata.signup_company_nameをsuggestedNameとして返す', async () => {
  fakeStripe.__seedCustomer('cus_test', { metadata: { signup_company_name: '申込時工業' } });

  const req = fakeReq(undefined, { method: 'GET' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.company, null);
  assert.equal(res.body.suggestedName, '申込時工業');
});

test('GET: 自社情報が既に保存済みなら、Stripeへ追加で問い合わせずsuggestedNameはnull', async () => {
  await redis.set(redisKey('company', EMAIL), {
    name: '既存の社名',
    tel: '', license: '', logoUrl: '', postalCode: '1234567', prefecture: '東京都', addressLine: '1-1-1',
    updatedAt: Date.now(),
  });

  const req = fakeReq(undefined, { method: 'GET' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.company.name, '既存の社名');
  assert.equal(res.body.suggestedName, null);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.retrieve'), '保存済みならStripeへ追加で問い合わせない');
});

test('GET: 管理者はStripe顧客を持たないため、suggestedNameの取得を試みない', async () => {
  __setAuth({ email: EMAIL, limits: { plan: 'admin', searchLimit: -1, caseLimit: -1, retentionDays: -1 } });

  const req = fakeReq(undefined, { method: 'GET' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.suggestedName, null);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'));
});

// 【工程13の実装中に発覚した不具合】trialはperiod: nullのため、そのまま
// readQuota()に渡すと「請求期間なし=無制限」に倒れてしまい、ログイン直後以外
// (画面を開き直した場合=このGET)では「残り○回」ではなく無制限として
// 返ってしまっていた。finalizeSessionLogin()・api/reset-password.jsの登録完了
// 直後は正しくbuildTrialQuotaResponse()を使っていたが、ここだけ漏れていた。

test('GET: お試し中は無制限ではなく、残り回数(5回のうち未使用)が正しく返る', async () => {
  __setAuth({ email: EMAIL, limits: { plan: 'trial', searchLimit: 5, caseLimit: 5, retentionDays: 30 }, period: null });

  const req = fakeReq(undefined, { method: 'GET' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(res.body.quota.unlimited, false, '無制限として返ってはいけない');
  assert.equal(res.body.quota.used, 0);
  assert.equal(res.body.quota.limit, 5);
  assert.equal(res.body.quota.remaining, 5);
});

test('GET: お試し中、検索を使った後に画面を開き直すと使用済み分が反映された残り回数が返る', async () => {
  __setAuth({ email: EMAIL, limits: { plan: 'trial', searchLimit: 5, caseLimit: 5, retentionDays: 30 }, period: null });
  const { reserveTrialSearch } = await import('../../lib/trialQuota.js');
  await reserveTrialSearch(EMAIL);
  await reserveTrialSearch(EMAIL);

  const req = fakeReq(undefined, { method: 'GET' });
  const res = fakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.used, 2);
  assert.equal(res.body.quota.remaining, 3);
});
