// tests/api/checkout.create-checkout.test.mjs
// 新規申し込み導線(api/checkout.jsのaction:'create-checkout'/'get-signup-plans')の回帰。
// 対象はプランのホワイトリスト検証、クーポンのプラン別ゲート、既存顧客の解決、
// 二重契約防止、および撤廃済みの申し込みロック(ADMIN_EMAILS/VERCEL_ENV)が
// 再発していないことの確認に絞る(範囲は合意済み)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/checkout.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';

function parseSessionParams(url) {
  const query = new URL(url).searchParams;
  return JSON.parse(query.get('params'));
}

beforeEach(() => {
  fakeStripe.__reset();
  // get-signup-plansがメールアドレス付きで呼ばれるとIP単位のレート制限を
  // redis.incr/expireで数えるため、テスト間で持ち越さないようにリセットする。
  __resetFakeRedis();
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  process.env.STRIPE_COUPON_ID = 'coupon_test';
  delete process.env.VERCEL_ENV;
  delete process.env.CAMPAIGN_2X_SIGNUP_START;
  delete process.env.CAMPAIGN_2X_SIGNUP_END;
});

async function callCreateCheckout(body, overrides = {}) {
  const req = fakeReq(
    { action: 'create-checkout', email: 'new-user@example.com', plan: 'light', companyName: 'テスト工業', ...body },
    overrides
  );
  const res = fakeRes();
  await handler(req, res);
  return res;
}

// customers.list を「該当メールの顧客なし」に固定するヘルパー。
// 既定(fakes/stripe.mjs)は常に cus_test を返すため、新規申し込みのテストでは
// 明示的に上書きしないと「既存顧客あり」経路に紛れ込む。
function noExistingCustomer() {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
}

test('plan のホワイトリスト検証: light/standard/pro以外は400 invalid_plan で、Stripeへ問い合わせない', async () => {
  noExistingCustomer();
  const res = await callCreateCheckout({ plan: 'enterprise' });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'invalid_plan');
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'));
});

test('light プラン: 早期割引が利用可能でもクーポンを付けない', async () => {
  noExistingCustomer();
  // beforeEach 後の既定クーポンは valid:true / times_redeemed:3 / max_redemptions:10 → available:true
  const res = await callCreateCheckout({ plan: 'light' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.discounts, undefined);
  // ライトはクーポン対象外の方針なので、coupons.retrieve 自体を呼ぶ必要が無い
  assert.ok(!fakeStripe.__getCallLog().includes('coupons.retrieve'));
});

test('standard プラン: 早期割引の枠切れならクーポンを付けない', async () => {
  noExistingCustomer();
  fakeStripe.__setHandler('coupons.retrieve', async () => ({
    valid: true,
    percent_off: 50,
    duration_in_months: 6,
    max_redemptions: 10,
    times_redeemed: 10, // 枠切れ
  }));

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.discounts, undefined);
});

test('standard プラン: 早期割引が利用可能ならクーポンを付ける', async () => {
  noExistingCustomer();
  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200);
  const params = parseSessionParams(res.body.url);
  assert.deepEqual(params.discounts, [{ coupon: 'coupon_test' }]);
});

test('standard プラン: 解約済みの契約履歴がある(新規でない)顧客にはクーポンを付けない', async () => {
  // 顧客は存在するが、有効な契約は無い(解約済みの履歴が1件ある)。
  // 「新規」ではないため、早期割引が利用可能でもクーポンを当てない。
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_canceled',
      customer: 'cus_existing',
      status: 'canceled',
      ended_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24,
      items: { data: [{ id: 'si_canceled', price: { id: 'price_standard_test' } }] },
    }],
  }));

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.discounts, undefined);
  // 新規ではないと分かった時点でクーポンを当てないので、coupons.retrieve 自体を呼ぶ必要が無い
  assert.ok(!fakeStripe.__getCallLog().includes('coupons.retrieve'));
});

test('利用規約への同意(consent_collection)を必須にし、custom_textにプライバシーポリシーの絶対URLを含める', async () => {
  noExistingCustomer();
  const res = await callCreateCheckout({ plan: 'light' }, { headers: { host: 'lighting-lookup.vercel.app' } });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.deepEqual(params.consent_collection, { terms_of_service: 'required' });
  assert.match(
    params.custom_text.terms_of_service_acceptance.message,
    /https:\/\/lighting-lookup\.vercel\.app\/privacy\.html/
  );
});

// baseUrl(req.headers.hostから組み立てる値)は本番ドメイン固定ではなくPreview環境
// (ブランチごとのvercel.appサブドメイン)でも正しく追従する必要がある。ここでは
// 本番と異なるhostを渡し、custom_textのURLがそのhostから組み立てられていること、
// api/checkout.js内に直書きされていた本番ドメイン('lighting-lookup.vercel.app')の
// 値と一致しないことを確認する。
test('custom_text内のプライバシーポリシーURLはreq.headers.hostから組み立てられ、直書きの値と一致しない', async () => {
  noExistingCustomer();
  const previewHost = 'lighting-lookup-git-feature-otp-login-lighting-lookup.vercel.app';
  const res = await callCreateCheckout({ plan: 'light' }, { headers: { host: previewHost } });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  const message = params.custom_text.terms_of_service_acceptance.message;

  assert.equal(
    message,
    `[利用規約](https://${previewHost}/terms.html)および[プライバシーポリシー](https://${previewHost}/privacy.html)` +
      `（外国にある第三者への個人情報の提供を含みます）に同意します`
  );
  assert.ok(!message.includes('https://lighting-lookup.vercel.app/privacy.html'));
  assert.ok(!message.includes('https://lighting-lookup.vercel.app/terms.html'));
});

test('既存顧客が見つかる場合は customer を渡し、customer_email は渡さない', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({ data: [] })); // 有効な契約は無し

  const res = await callCreateCheckout({ plan: 'light' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.customer, 'cus_existing');
  assert.equal(params.customer_email, undefined);
});

test('既存顧客が見つからない場合はcustomers.createで社名入りのCustomerを先に作り、それをcustomerとして渡す(customer_emailは使わない)', async () => {
  noExistingCustomer();

  const res = await callCreateCheckout({ plan: 'light', companyName: '新規工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.customer_email, undefined);
  assert.ok(params.customer, 'customerが渡されているはず');

  assert.ok(fakeStripe.__getCallLog().includes('customers.create'));
  const created = fakeStripe.__peekCustomer(params.customer);
  assert.equal(created.email, 'new-user@example.com');
  assert.equal(created.name, '新規工業');
  assert.equal(created.metadata.signup_company_name, '新規工業');

  // 顧客が無い時点で有効な契約もあり得ないので、subscriptions.list を呼ぶ必要が無い
  assert.ok(!fakeStripe.__getCallLog().includes('subscriptions.list'));
});

test('社名・屋号が未入力の場合は400 invalid_company_nameで、Stripeへ問い合わせない', async () => {
  noExistingCustomer();

  const res = await callCreateCheckout({ plan: 'light', companyName: '   ' });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'invalid_company_name');
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'));
});

test('既存顧客が見つかる場合はcustomers.updateで社名をcustomer.nameとmetadata.signup_company_nameに反映する(customer_updateは指定しない)', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({ data: [] })); // 有効な契約は無し

  const res = await callCreateCheckout({ plan: 'light', companyName: '既存工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.customer, 'cus_existing');
  assert.equal(params.customer_update, undefined);

  assert.ok(fakeStripe.__getCallLog().includes('customers.update'));
  const updated = fakeStripe.__peekCustomer('cus_existing');
  assert.equal(updated.name, '既存工業');
  assert.equal(updated.metadata.signup_company_name, '既存工業');
});

// --- 既存顧客に他製品(KYノート等)の契約がある場合の顧客名反映の遅延(2026-12の修正) ---
// 照明サーチの有効な契約は無い(409にならない)が、同じStripe顧客に他製品の
// 有効/支払い遅延中の契約が生きている場合、支払い前・本人確認なしの時点では
// customer.name/metadataを書き換えず、社名をsubscription_data.metadataへ乗せて
// 決済完了後(api/stripe-webhook.js)に反映する。

test('既存顧客にKYノート等、他製品の有効(active)なサブスクがある場合は、customers.updateを呼ばず反映を決済完了後に遅らせる', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_kynote',
      customer: 'cus_existing',
      status: 'active',
      items: { data: [{ id: 'si_kynote', price: { id: 'price_kynote_test' } }] },
    }],
  }));

  const res = await callCreateCheckout({ plan: 'light', companyName: 'KYノート契約中工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'), '他製品が生きている間は書き換えないはず');
  const params = parseSessionParams(res.body.url);
  assert.equal(params.customer, 'cus_existing');
  assert.equal(params.subscription_data.metadata.app_signup_company_name, 'KYノート契約中工業');
});

test('既存顧客に他製品の支払い遅延中(past_due)のサブスクがある場合も同様に遅らせる', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_kynote',
      customer: 'cus_existing',
      status: 'past_due',
      items: { data: [{ id: 'si_kynote', price: { id: 'price_kynote_test' } }] },
    }],
  }));

  const res = await callCreateCheckout({ plan: 'light', companyName: 'KYノート支払い遅延工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'));
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data.metadata.app_signup_company_name, 'KYノート支払い遅延工業');
});

test('既存顧客が他製品を解約済み(canceledのみ)の場合は、従来どおり即時にcustomers.updateで反映する', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_kynote_canceled',
      customer: 'cus_existing',
      status: 'canceled',
      ended_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24,
      items: { data: [{ id: 'si_kynote', price: { id: 'price_kynote_test' } }] },
    }],
  }));

  const res = await callCreateCheckout({ plan: 'light', companyName: '解約済みKY工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.ok(fakeStripe.__getCallLog().includes('customers.update'), '生きている契約が無いので即時反映のはず');
  const updated = fakeStripe.__peekCustomer('cus_existing');
  assert.equal(updated.name, '解約済みKY工業');
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data, undefined, 'キャンペーン非対象かつ遅延対象でもないのでsubscription_dataは付かない');
});

test('他製品の有効な契約がある既存顧客でも、回数2倍キャンペーン対象なら両方のmetadataが同時に乗る', async () => {
  setCampaignWindow({ inside: true });
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_kynote',
      customer: 'cus_existing',
      status: 'active',
      items: { data: [{ id: 'si_kynote', price: { id: 'price_kynote_test' } }] },
    }],
  }));

  const res = await callCreateCheckout({ plan: 'standard', companyName: '両方工業' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'));
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data.metadata.app_campaign_2x, 'true');
  assert.equal(params.subscription_data.metadata.app_signup_company_name, '両方工業');
});

test('既存顧客に有効なサブスクがある場合は、customers.update/createのどちらも呼ばない(契約中の顧客には書き込まない)', async () => {
  // 既定(fakes/stripe.mjs)の customers.list / subscriptions.list がそのまま
  // 「顧客あり・有効なサブスクあり」を返す
  const res = await callCreateCheckout({ plan: 'standard', companyName: '契約中工業' });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'already_subscribed');
  assert.ok(!fakeStripe.__getCallLog().includes('customers.update'));
  assert.ok(!fakeStripe.__getCallLog().includes('customers.create'));
  assert.ok(!fakeStripe.__getCallLog().includes('checkout.sessions.create'));
});

test('並行して同一メールでcreate-checkoutを呼んでも、Stripe顧客は1件しか作られない(メール単位ロックで直列化)', async () => {
  // customers.listを「作成済みの顧客があればそれを返す」という、実際のStripeに近い
  // 状態を持つ挙動に差し替える(既定のnoExistingCustomer()は常に空を返すため、
  // ロックが機能していてもこのテストでは重複作成を検出できない)。
  let createdCustomerId = null;
  let createCallCount = 0;

  fakeStripe.__setHandler('customers.list', async () => ({
    data: createdCustomerId ? [{ id: createdCustomerId }] : [],
  }));
  fakeStripe.__setHandler('customers.create', async (params) => {
    createCallCount += 1;
    createdCustomerId = `cus_concurrent_${createCallCount}`;
    return { id: createdCustomerId, metadata: {}, ...params };
  });
  fakeStripe.__setHandler('subscriptions.list', async () => ({ data: [] }));

  const [res1, res2] = await Promise.all([
    callCreateCheckout({ plan: 'light', companyName: '同時実行株式会社' }),
    callCreateCheckout({ plan: 'light', companyName: '同時実行株式会社' }),
  ]);

  assert.equal(res1.statusCode, 200, `1件目は200を期待: ${JSON.stringify(res1.body)}`);
  assert.equal(res2.statusCode, 200, `2件目は200を期待: ${JSON.stringify(res2.body)}`);
  assert.equal(createCallCount, 1, '並行に呼んでもcustomers.createは1回だけのはず');

  const params1 = parseSessionParams(res1.body.url);
  const params2 = parseSessionParams(res2.body.url);
  assert.equal(params1.customer, createdCustomerId);
  assert.equal(params2.customer, createdCustomerId);
});

test('既存顧客に有効なサブスクがある場合はCheckoutを作らず409', async () => {
  // 既定(fakes/stripe.mjs)の customers.list / subscriptions.list がそのまま
  // 「顧客あり・有効なサブスクあり」を返す
  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'already_subscribed');
  assert.ok(!fakeStripe.__getCallLog().includes('checkout.sessions.create'));
});

// 回数2倍キャンペーンの対象判定(handleCreateCheckoutがsubscription_data.metadataへ
// app_campaign_2xを刻む条件)。
function setCampaignWindow({ inside = true } = {}) {
  if (inside) {
    process.env.CAMPAIGN_2X_SIGNUP_START = '2020-01-01T00:00:00+09:00';
    process.env.CAMPAIGN_2X_SIGNUP_END = '2099-12-31T23:59:59+09:00';
  } else {
    delete process.env.CAMPAIGN_2X_SIGNUP_START;
    delete process.env.CAMPAIGN_2X_SIGNUP_END;
  }
}

test('キャンペーン期間中・新規・standard申し込み → subscription_data.metadataにapp_campaign_2xが付く', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.deepEqual(params.subscription_data, { metadata: { app_campaign_2x: 'true' } });
});

test('キャンペーン対象の申し込み(standard) → custom_text.submitにプランの2倍の回数を含む案内が入り、terms_of_service_acceptanceは変わらない', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  // price_standard_testのsearch_limitは100(tests/support/fakes/stripe.mjs)なので、
  // 案内に出る回数は2倍の200。
  assert.match(params.custom_text.submit.message, /最初の3ヶ月は検索回数が2倍（毎月200回）になります/);
  assert.ok(params.custom_text.terms_of_service_acceptance.message.includes('プライバシーポリシー'));
});

test('キャンペーン対象の申し込み(pro) → custom_text.submitにプランの2倍の回数を含む案内が入る', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });
  // プロはfakes/stripe.mjs上search_limitが-1(無制限)のため、このテストだけ
  // 有限値のPriceを差し込み、2倍表示が成立する場合の挙動を確認する。
  fakeStripe.__setHandler('prices.retrieve', async (id) => {
    if (id === 'price_pro_test') {
      return {
        id,
        unit_amount: 19800,
        currency: 'jpy',
        metadata: { plan: 'pro', search_limit: '500', case_limit: '-1', retention_days: '-1' },
        product: { id: 'prod_pro', name: 'プロプラン' },
      };
    }
    return fakeStripe.__getDefaultPrice(id);
  });

  const res = await callCreateCheckout({ plan: 'pro' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.match(params.custom_text.submit.message, /最初の3ヶ月は検索回数が2倍（毎月1000回）になります/);
});

test('キャンペーン期間外の申し込み(standard) → custom_text.submitは付かない', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: false });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.custom_text.submit, undefined);
  assert.ok(!fakeStripe.__getCallLog().includes('prices.retrieve'), 'キャンペーン対象外ならprices.retrieveを呼ばない');
});

test('ライト申し込み(キャンペーン期間中でも対象外) → custom_text.submitは付かない', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'light' });

  assert.equal(res.statusCode, 200);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.custom_text.submit, undefined);
});

test('解約済みの契約履歴がある(新規でない)申し込み(standard、キャンペーン期間中) → custom_text.submitは付かない', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_canceled',
      customer: 'cus_existing',
      status: 'canceled',
      ended_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24,
      items: { data: [{ id: 'si_canceled', price: { id: 'price_standard_test' } }] },
    }],
  }));
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.custom_text.submit, undefined);
});

test('キャンペーン期間中・新規・ライト申し込み → ライトは対象外なのでmetadataは付かない', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'light' });

  assert.equal(res.statusCode, 200);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data, undefined);
});

test('キャンペーン期間中だが解約済みの契約履歴がある(新規でない) → metadataは付かない', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_canceled',
      customer: 'cus_existing',
      status: 'canceled',
      ended_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24,
      items: { data: [{ id: 'si_canceled', price: { id: 'price_standard_test' } }] },
    }],
  }));
  setCampaignWindow({ inside: true });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data, undefined);
});

test('キャンペーン期間外(環境変数未設定)・新規・standard申し込み → metadataは付かない', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: false });

  const res = await callCreateCheckout({ plan: 'standard' });

  assert.equal(res.statusCode, 200);
  const params = parseSessionParams(res.body.url);
  assert.equal(params.subscription_data, undefined);
});

test('get-signup-plans: 新規のメールアドレス・キャンペーン期間中はstandard/proにcampaignEligible:true、ライトはfalseで、campaignMonthsを返す', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });

  const req = fakeReq({ action: 'get-signup-plans', email: 'new-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.campaignMonths, 3);

  const light = res.body.plans.find((p) => p.plan === 'light');
  const standard = res.body.plans.find((p) => p.plan === 'standard');
  const pro = res.body.plans.find((p) => p.plan === 'pro');
  assert.equal(light.campaignEligible, false);
  assert.equal(standard.campaignEligible, true);
  assert.equal(pro.campaignEligible, true);
});

test('get-signup-plans: キャンペーン期間外では全プランcampaignEligible:false', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: false });

  const req = fakeReq({ action: 'get-signup-plans', email: 'new-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.plans.every((p) => p.campaignEligible === false));
});

test('get-signup-plans: メールアドレス未指定ではisNewCustomerが判定できないため、campaignEligibleは全プランfalse', async () => {
  setCampaignWindow({ inside: true });

  const req = fakeReq({ action: 'get-signup-plans' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.plans.every((p) => p.campaignEligible === false));
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'), 'emailが無い場合はStripeへ照会しない');
});

test('get-signup-plans: 解約済みの契約履歴がある(新規でない)メールアドレスではcampaignEligibleもcouponEligibleもfalse', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [{ id: 'cus_existing' }] }));
  fakeStripe.__setHandler('subscriptions.list', async () => ({
    data: [{
      id: 'sub_canceled',
      customer: 'cus_existing',
      status: 'canceled',
      ended_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24,
      items: { data: [{ id: 'si_canceled', price: { id: 'price_standard_test' } }] },
    }],
  }));
  setCampaignWindow({ inside: true });

  const req = fakeReq({ action: 'get-signup-plans', email: 'existing-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  const standard = res.body.plans.find((p) => p.plan === 'standard');
  assert.equal(standard.campaignEligible, false);
  assert.equal(standard.couponEligible, false);
  assert.equal(standard.discountedAmount, null);
});

test('get-signup-plans: emailを伴う照会はIP単位でレート制限され、超過後はStripeに照会せず安全側(新規でない扱い)になる', async () => {
  noExistingCustomer();
  setCampaignWindow({ inside: true });
  const ip = '203.0.113.1';

  // 上限(40回)まではStripeに照会してよい。
  for (let i = 0; i < 40; i += 1) {
    const req = fakeReq(
      { action: 'get-signup-plans', email: `user${i}@example.com` },
      { headers: { 'x-vercel-forwarded-for': ip } }
    );
    const res = fakeRes();
    await handler(req, res);
    assert.equal(res.statusCode, 200);
  }
  assert.ok(fakeStripe.__getCallLog().includes('customers.list'), '上限内ではStripeに照会している');

  // 41回目は同じIPなのでレート制限に達し、Stripeに照会せず安全側で返る。
  fakeStripe.__reset();
  noExistingCustomer();
  const req = fakeReq(
    { action: 'get-signup-plans', email: 'user40@example.com' },
    { headers: { 'x-vercel-forwarded-for': ip } }
  );
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const standard = res.body.plans.find((p) => p.plan === 'standard');
  assert.equal(standard.campaignEligible, false);
  assert.equal(standard.couponEligible, false);
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'), 'レート制限に達した後はStripeに照会しない');
});

test('get-signup-plans: emailを指定しない照会はレート制限の枠を消費しない', async () => {
  const ip = '203.0.113.2';

  for (let i = 0; i < 40; i += 1) {
    const req = fakeReq({ action: 'get-signup-plans' }, { headers: { 'x-vercel-forwarded-for': ip } });
    const res = fakeRes();
    await handler(req, res);
    assert.equal(res.statusCode, 200);
  }

  // emailを指定しない呼び出しは一度もStripeに照会していないはず
  // (枠を消費していないことの間接確認)。
  assert.ok(!fakeStripe.__getCallLog().includes('customers.list'));

  // 続けてemail付きで呼んでも、別カウンタなのでまだ上限に達していない。
  noExistingCustomer();
  const req = fakeReq(
    { action: 'get-signup-plans', email: 'new-user@example.com' },
    { headers: { 'x-vercel-forwarded-for': ip } }
  );
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.ok(fakeStripe.__getCallLog().includes('customers.list'));
});

test('申し込みロックは撤廃済み: VERCEL_ENV=production でも管理者以外のメールアドレスで200になる(回帰防止)', async () => {
  process.env.VERCEL_ENV = 'production';
  noExistingCustomer();

  const res = await callCreateCheckout({ plan: 'light' });

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
});

test('配線確認: get-signup-plans はライトのcouponEligibleがfalse、standard/proはクーポン状態に従う(新規のメールアドレス)', async () => {
  noExistingCustomer();

  const req = fakeReq({ action: 'get-signup-plans', email: 'new-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body.plans.map((p) => p.plan), ['light', 'standard', 'pro']);

  const light = res.body.plans.find((p) => p.plan === 'light');
  const standard = res.body.plans.find((p) => p.plan === 'standard');
  assert.equal(light.couponEligible, false);
  assert.equal(standard.couponEligible, true); // 既定のfakeクーポンはavailable:true
});

test('get-signup-plans: 新規のメールアドレスなら、standard/proのdiscountedAmountはpercentOffを反映した値、lightはnull', async () => {
  // 既定のfakeクーポン(stripe.mjs)はpercent_off:50。
  // standard定価9900円→4950円、pro定価19800円→9900円のどちらも割り切れる。
  noExistingCustomer();

  const req = fakeReq({ action: 'get-signup-plans', email: 'new-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);

  const light = res.body.plans.find((p) => p.plan === 'light');
  const standard = res.body.plans.find((p) => p.plan === 'standard');
  const pro = res.body.plans.find((p) => p.plan === 'pro');

  assert.equal(light.discountedAmount, null);
  assert.equal(standard.discountedAmount, 4950);
  assert.equal(pro.discountedAmount, 9900);
});

test('get-signup-plans: 早期割引の枠切れならstandard/proのdiscountedAmountもnull', async () => {
  noExistingCustomer();
  fakeStripe.__setHandler('coupons.retrieve', async () => ({
    valid: true,
    percent_off: 50,
    duration_in_months: 6,
    max_redemptions: 10,
    times_redeemed: 10, // 枠切れ
  }));

  const req = fakeReq({ action: 'get-signup-plans', email: 'new-user@example.com' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);

  const standard = res.body.plans.find((p) => p.plan === 'standard');
  const pro = res.body.plans.find((p) => p.plan === 'pro');
  assert.equal(standard.couponEligible, false);
  assert.equal(standard.discountedAmount, null);
  assert.equal(pro.couponEligible, false);
  assert.equal(pro.discountedAmount, null);
});

// トップレベルのcoupon.available・campaignWindowActiveは、メール未入力時の
// 案内文言(フロントのsignup-email-hint)が「特典自体が今あるか」を判定するために
// 使う(plans[].couponEligible/campaignEligibleはisNewCustomerも条件に含むため
// メール未入力時点では使えない)。emailの有無・新規かどうかに関わらず一定であることを
// 確認する。
test('get-signup-plans: 早期割引・キャンペーンとも有効なら、トップレベルのcoupon.available/campaignWindowActiveも両方true', async () => {
  setCampaignWindow({ inside: true });

  const req = fakeReq({ action: 'get-signup-plans' }); // emailなしでも値は一定
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.coupon.available, true);
  assert.equal(res.body.campaignWindowActive, true);
});

test('get-signup-plans: 早期割引の枠切れ・キャンペーン期間外なら、トップレベルも両方false', async () => {
  setCampaignWindow({ inside: false });
  fakeStripe.__setHandler('coupons.retrieve', async () => ({
    valid: true,
    percent_off: 50,
    duration_in_months: 6,
    max_redemptions: 10,
    times_redeemed: 10, // 枠切れ
  }));

  const req = fakeReq({ action: 'get-signup-plans' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.coupon.available, false);
  assert.equal(res.body.campaignWindowActive, false);
});

test('get-signup-plans: 早期割引のみ有効(キャンペーン期間外)なら、coupon.availableはtrue・campaignWindowActiveはfalse', async () => {
  setCampaignWindow({ inside: false });

  const req = fakeReq({ action: 'get-signup-plans' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.coupon.available, true);
  assert.equal(res.body.campaignWindowActive, false);
});

test('get-signup-plans: キャンペーンのみ有効(早期割引は枠切れ)なら、coupon.availableはfalse・campaignWindowActiveはtrue', async () => {
  setCampaignWindow({ inside: true });
  fakeStripe.__setHandler('coupons.retrieve', async () => ({
    valid: true,
    percent_off: 50,
    duration_in_months: 6,
    max_redemptions: 10,
    times_redeemed: 10, // 枠切れ
  }));

  const req = fakeReq({ action: 'get-signup-plans' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.coupon.available, false);
  assert.equal(res.body.campaignWindowActive, true);
});

test('get-signup-plans: 申し込みロックは撤廃済み。VERCEL_ENV=production でも実際のプラン一覧を返す(回帰防止)', async () => {
  process.env.VERCEL_ENV = 'production';

  const req = fakeReq({ action: 'get-signup-plans' });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200, `200を期待したが実際は ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body.plans.map((p) => p.plan), ['light', 'standard', 'pro']);
  assert.ok(fakeStripe.__getCallLog().includes('prices.retrieve'));
});
