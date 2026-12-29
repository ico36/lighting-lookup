// tests/api/stripe-webhook.test.mjs
// api/stripe-webhook.js の handleSubscriptionEvent() の単体テスト。
// 会員番号(ls_member_no)の採番と、そのあとに行うウェルカムメール(lib/welcomeEmail.js)
// の送信確認の両方を対象にする。
//
// 【raw body・署名検証(handler本体)はここでは検証しない】テストハーネスの
// fakeReq/fakeResは生のHTTPストリームを再現しないため、stripe.webhooks.constructEvent
// に依存する部分は対象外にする。ここでは「署名検証済みのStripe Eventを受け取った後の
// 振る舞い」(handleSubscriptionEvent、exportされている)だけを、フェイクStripe/
// フェイクRedisで検証する。raw body・署名検証はStripe CLI(stripe trigger等)での
// 実機確認が必要(デプロイ後に確認すること)。
//
// 【ウェルカムメールのResend送信】lib/welcomeEmail.jsのsendWelcomeEmail()はグローバル
// fetchを直接呼ぶため、loader.mjsでは差し替えられない。tests/lib/welcomeEmail.test.mjsと
// 同じ方式でglobalThis.fetch自体をこのテストの中だけスタブに差し替える
// (afterEachで必ず元に戻す)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { handleSubscriptionEvent } from '../../api/stripe-webhook.js';
import { CONTRACT_STATUS_ACTIVE_KEY } from '../../lib/contractStats.js';
import { welcomeEmailSentKey } from '../../lib/welcomeEmail.js';
import { getSubscriptionStateCached } from '../../lib/subscription.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import { createPendingTrial, confirmTrial, getTrialRecord } from '../../lib/trial.js';

const REAL_FETCH = globalThis.fetch;

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  // 既定は成功レスポンス。失敗時の挙動を見るテストだけ個別に差し替える。
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 'email_test' }) });
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

function wireCustomer(email, { customerId = `cus_${email}`, priceId = 'price_standard_test', status = 'active' } = {}) {
  fakeStripe.__setHandler('customers.list', async (params) => {
    if (params.email !== email) return { data: [] };
    return { data: [{ id: customerId }] };
  });
  fakeStripe.__setHandler('subscriptions.list', async (params) => {
    if (params.customer !== customerId) return { data: [] };
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      data: [{
        id: `sub_${customerId}`,
        customer: customerId,
        status,
        start_date: nowSec,
        items: { data: [{ id: `si_${customerId}`, price: fakeStripe.__getDefaultPrice(priceId) }] },
      }],
    };
  });
  return customerId;
}

function subscriptionCreatedEvent(customerId) {
  return {
    type: 'customer.subscription.created',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'active' } },
  };
}

test('customer.subscription.created: 照明サーチの有効な契約なら会員番号を発番する', async () => {
  const email = 'webhook-new@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1');
  assert.equal(fakeStripe.__peekCustomer(customerId).metadata.ls_member_no, '1');
});

test('customer.subscription.updated: created同様に扱う(3Dセキュア確認後にactiveへ変わるケース)', async () => {
  const email = 'webhook-updated@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent({
    type: 'customer.subscription.updated',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'active' } },
  });

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1');
});

// --- 顧客名の反映を遅らせた分の反映(2026-12の修正) ---
// api/checkout.jsのhandleCreateCheckout()が、他製品の契約が生きている既存顧客に
// 対してsubscription.metadata.app_signup_company_nameへ社名を乗せておいた場合、
// 照明サーチの有効な契約が確認できた(isActive)ここで初めてcustomer.name/metadataへ
// 反映することを確認する。

test('subscription.metadataにapp_signup_company_nameがあり、照明サーチが有効なら顧客名へ反映する', async () => {
  const email = 'webhook-deferred-name@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email, name: '元の名前(KYノート側)' });

  await handleSubscriptionEvent({
    type: 'customer.subscription.created',
    data: {
      object: {
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'active',
        metadata: { app_signup_company_name: '遅延反映工業' },
      },
    },
  });

  const customer = fakeStripe.__peekCustomer(customerId);
  assert.equal(customer.name, '遅延反映工業');
  assert.equal(customer.metadata.signup_company_name, '遅延反映工業');
});

test('app_signup_company_nameが無いsubscriptionでは、顧客名を変更しない(通常の契約イベント)', async () => {
  const email = 'webhook-no-deferred-name@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email, name: '元の名前のまま' });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.equal(fakeStripe.__peekCustomer(customerId).name, '元の名前のまま');
});

test('照明サーチの有効な契約が確認できない(isActive:false)間は、app_signup_company_nameがあっても反映しない', async () => {
  const email = 'webhook-deferred-name-inactive@example.com';
  const customerId = wireCustomer(email, { status: 'incomplete' });
  fakeStripe.__seedCustomer(customerId, { email, name: '元の名前のまま' });

  await handleSubscriptionEvent({
    type: 'customer.subscription.created',
    data: {
      object: {
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'incomplete',
        metadata: { app_signup_company_name: 'まだ反映されないはず' },
      },
    },
  });

  assert.equal(fakeStripe.__peekCustomer(customerId).name, '元の名前のまま');
});

test('customers.updateが失敗しても、会員番号採番など他の処理には影響させない', async () => {
  const email = 'webhook-deferred-name-fail@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email, name: '元の名前のまま' });
  fakeStripe.__setHandler('customers.update', async () => {
    throw new Error('stripe unavailable (test)');
  });

  await handleSubscriptionEvent({
    type: 'customer.subscription.created',
    data: {
      object: {
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'active',
        metadata: { app_signup_company_name: '失敗しても他は進むはず' },
      },
    },
  });

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1', '会員番号採番は影響を受けないはず');
});

test('対象外のイベント種別は無視する', async () => {
  // customer.subscription.deletedは経営統計(contract-status:active)対応で
  // HANDLED_EVENT_TYPESに追加したため、このテストでは対象外のままの種別
  // (customer.subscription.trial_will_end)を使う。
  const email = 'webhook-ignored@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent({
    type: 'customer.subscription.trial_will_end',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'trialing' } },
  });

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), null);
});

test('subscriptionがincomplete(支払い確認待ち)なら何もしない(ログイン/cronフォールバックに委ねる)', async () => {
  const email = 'webhook-incomplete@example.com';
  const customerId = wireCustomer(email, { status: 'incomplete' });
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), null);
});

test('KYノートのみの契約(照明サーチのPriceを含まない)なら何もしない', async () => {
  const email = 'webhook-other-product@example.com';
  const customerId = wireCustomer(email, { priceId: 'price_ky_note_test' });
  fakeStripe.__seedCustomer(customerId, { email });
  // price_ky_note_test はホワイトリスト外なので defaultPrice() のフォールバック
  // (metadata無し)が返るが、assignMemberNoIfMissing()は price IDそのものを
  // 見ているため、metadataの中身に関係なく除外される。

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), null);
});

test('customerにemailが無い場合は何もしない', async () => {
  const customerId = 'cus_no_email';
  fakeStripe.__seedCustomer(customerId, { email: null });
  fakeStripe.__setHandler('customers.list', async () => {
    throw new Error('emailが無いので呼ばれないはず');
  });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));
  // 例外にならず終わることだけを確認(呼び出し自体が早期returnする)
});

test('customerがオブジェクト形式(expand済み)でも customer.id から解決できる', async () => {
  const email = 'webhook-expanded@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent({
    type: 'customer.subscription.created',
    data: { object: { id: `sub_${customerId}`, customer: { id: customerId }, status: 'active' } },
  });

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1');
});

test('customer.subscription.created: 会員番号採番のあとにウェルカムメールを送る', async () => {
  const email = 'webhook-welcome@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });
  const fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1');
  assert.equal(fetchCalls.length, 1);
  const body = JSON.parse(fetchCalls[0].options.body);
  assert.match(body.text, /会員番号：LS-000001/);
  assert.equal(await redis.get(redisKey('welcome-email', 'sent', `sub_${customerId}`)), '1');
});

test('ウェルカムメールの送信に失敗しても、会員番号の採番結果やhandleSubscriptionEvent自体には影響しない', async () => {
  const email = 'webhook-welcome-fail@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });

  await assert.doesNotReject(() => handleSubscriptionEvent(subscriptionCreatedEvent(customerId)));

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), '1', '会員番号の採番は成功している');
  assert.equal(await redis.get(redisKey('welcome-email', 'sent', `sub_${customerId}`)), null, '送信失敗時はフラグを立てない');
});

test('プラン変更(同じsubscription.idのまま)で再度updatedが届いても、ウェルカムメールは二重送信しない', async () => {
  const email = 'webhook-welcome-no-resend@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });
  const fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));
  assert.equal(fetchCalls.length, 1);

  // プラン変更後もsubscription.idは変わらない(同じcustomerId・同じsub_${customerId})。
  // priceだけ別のPriceに差し替えてupdatedイベントを再度送る想定。
  wireCustomer(email, { customerId, priceId: 'price_pro_test' });
  await handleSubscriptionEvent({
    type: 'customer.subscription.updated',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'active' } },
  });

  assert.equal(fetchCalls.length, 1, 'プラン変更の再通知では追加送信されない');
});

// --- 経営統計(contract-status:active)の同期 ---

test('customer.subscription.created: 照明サーチの有効な契約なら contract-status:active に追加する', async () => {
  const email = 'webhook-contract-active@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  assert.deepEqual(await redis.smembers(CONTRACT_STATUS_ACTIVE_KEY), [email]);
});

test('customer.subscription.deleted: 契約が実際に終了したら contract-status:active から外す', async () => {
  const email = 'webhook-contract-deleted@example.com';
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  // 一度activeで登録されたあと、解約が確定(status: canceled)してdeletedイベントが届く想定。
  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));
  assert.deepEqual(await redis.smembers(CONTRACT_STATUS_ACTIVE_KEY), [email]);

  wireCustomer(email, { customerId, status: 'canceled' });
  await handleSubscriptionEvent({
    type: 'customer.subscription.deleted',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'canceled' } },
  });

  assert.deepEqual(await redis.smembers(CONTRACT_STATUS_ACTIVE_KEY), []);
});

test('customer.subscription.deleted: 会員番号・ウェルカムメールには影響しない(有効な契約が無いので何もしない)', async () => {
  const email = 'webhook-deleted-no-op@example.com';
  const customerId = wireCustomer(email, { status: 'canceled' });
  fakeStripe.__seedCustomer(customerId, { email });
  const fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };

  await assert.doesNotReject(() =>
    handleSubscriptionEvent({
      type: 'customer.subscription.deleted',
      data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'canceled' } },
    })
  );

  assert.equal(await redis.get(redisKey('ls_member_no', 'by_email', email)), null, '会員番号は採番されない');
  assert.equal(fetchCalls.length, 0, 'ウェルカムメール(Resend)は送られない');
  assert.equal(await redis.get(welcomeEmailSentKey(`sub_${customerId}`)), null, '送信済みフラグも立たない');
});

// --- サブスク状態キャッシュ(subcheck:*)の即時破棄 ---
//
// 新規契約直後にログインしても最大1時間(SUBSCRIPTION_CACHE_TTL_SECONDS)古い
// 「無契約」状態を見続けてしまう不具合の修正。契約済みのプラン変更
// (api/checkout.jsのupdate-plan)には元々invalidateSubscriptionCache()の呼び出しが
// あったが、新規契約(Webhook)の経路には無かった。

test('customer.subscription.created: 事前にキャッシュされていた無契約状態を破棄し、直後のログインが新しい状態を見る', async () => {
  const email = 'webhook-cache-invalidate@example.com';

  // 1. 契約前の状態を先にキャッシュさせる(無契約=customerが見つからない状態)。
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
  const before = await getSubscriptionStateCached(email);
  assert.equal(before.active, false, '前提: 契約前はactive=falseがキャッシュされている');

  // 2. 契約が成立し、Webhookが届く。
  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });
  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  // 3. キャッシュを破棄していなければ、ここでも手順1の古いactive=falseを
  //    そのまま返してしまう(最大1時間)。
  const after = await getSubscriptionStateCached(email);
  assert.equal(after.active, true, 'Webhook直後はキャッシュを介さず最新の契約状態(active=true)を返すべき');
});

test('customer.subscription.deleted: 事前にキャッシュされていた有効状態を破棄する', async () => {
  const email = 'webhook-cache-invalidate-deleted@example.com';

  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });
  const before = await getSubscriptionStateCached(email);
  assert.equal(before.active, true, '前提: 契約中はactive=trueがキャッシュされている');

  wireCustomer(email, { customerId, status: 'canceled' });
  await handleSubscriptionEvent({
    type: 'customer.subscription.deleted',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'canceled' } },
  });

  const after = await getSubscriptionStateCached(email);
  assert.equal(after.active, false, '解約直後はキャッシュを介さず最新の状態(active=false)を返すべき');
});

// --- 無料お試しから契約への切り替え(工程9) ---

test('customer.subscription.created: お試し確定者が照明サーチの有効な契約者になったらconvertedにする', async () => {
  const email = 'webhook-trial-convert@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);

  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'converted');
});

test('customer.subscription.created: KYノートのみの契約(照明サーチのPriceを含まない)ではconvertedにしない', async () => {
  const email = 'webhook-trial-ky-only@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);

  const customerId = wireCustomer(email, { priceId: 'price_ky_note_test' });
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'confirmed', 'KYノートの契約ではお試しが確定したままのはず');
});

test('customer.subscription.created: pendingのまま(未確定)のトライアルはconvertedにしない', async () => {
  const email = 'webhook-trial-pending@example.com';
  await createPendingTrial(email);
  // confirmTrial()を呼んでいないのでstatusはpendingのまま。

  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));

  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'pending', '決定事項1: pendingのままでは確定しない');
});

test('customer.subscription.created: 2回届いても(created→updated)convertedは1回だけ(べき等)', async () => {
  const email = 'webhook-trial-convert-twice@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);

  const customerId = wireCustomer(email);
  fakeStripe.__seedCustomer(customerId, { email });

  await handleSubscriptionEvent(subscriptionCreatedEvent(customerId));
  const firstConvertedAt = (await getTrialRecord(email)).convertedAt;

  await handleSubscriptionEvent({
    type: 'customer.subscription.updated',
    data: { object: { id: `sub_${customerId}`, customer: customerId, status: 'active' } },
  });
  const secondConvertedAt = (await getTrialRecord(email)).convertedAt;

  assert.equal(secondConvertedAt, firstConvertedAt, '2回目はconvertedAtを上書きしない(markTrialConverted()のべき等性)');
});
