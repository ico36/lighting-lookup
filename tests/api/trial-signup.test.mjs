// tests/api/trial-signup.test.mjs
// api/trial-signup.js のテスト。画面への応答が常に同じであること、メールアドレスの
// 状態に応じて送信するメールの内容(①対象者/②お試し登録済み/③契約中/④対象外)が
// 正しく分かれること、送信制限・TRIAL_ENABLED・Stripe障害時の挙動を対象にする。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/trial-signup.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { getTrialRecord, confirmTrial, trialCanonicalKey } from '../../lib/trial.js';
import { peekPasswordResetToken } from '../../lib/passwordReset.js';

const EMAIL = 'trial-test@example.com';
const ADMIN_EMAIL = 'admin@example.com';
const IP = '203.0.113.50';

const REAL_FETCH = globalThis.fetch;
let fetchCalls;

function req(body, ip = IP) {
  return fakeReq(body, { headers: { 'x-forwarded-for': ip } });
}

function stubFetchOk() {
  fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };
}

function lastMailBody() {
  const last = fetchCalls[fetchCalls.length - 1];
  return JSON.parse(last.options.body);
}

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
        canceled_at: status === 'canceled' ? nowSec : null,
        ended_at: status === 'canceled' ? nowSec : null,
        items: { data: [{ id: `si_${customerId}`, price: fakeStripe.__getDefaultPrice(priceId) }] },
      }],
    };
  });
  return customerId;
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  stubFetchOk();
  process.env.TRIAL_ENABLED = 'true';
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  delete process.env.VERCEL_ENV;
  // 既定: Stripe顧客が見つからない(=真の新規)。各テストで上書きする。
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

// --- 基本の入出力 ---

test('メール形式が不正なら400', async () => {
  const res = fakeRes();
  await handler(req({ email: 'not-an-email' }), res);
  assert.equal(res.statusCode, 400);
});

test('GET等、POST以外は405', async () => {
  const getRes = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), getRes);
  assert.equal(getRes.statusCode, 405);
});

// --- TRIAL_ENABLED ---

test('TRIAL_ENABLEDが"true"でない場合は受け付けない(応答は他と同じ、処理は一切行わない)', async () => {
  delete process.env.TRIAL_ENABLED;
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 0, 'メールは送られないはず');
  assert.equal(await getTrialRecord(EMAIL), null, 'お試し記録も作られないはず');
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'Stripeにも問い合わせないはず');
});

test('TRIAL_ENABLED="false"も受け付けない', async () => {
  process.env.TRIAL_ENABLED = 'false';
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 0);
});

// --- 送信制限 ---

test('同じメールアドレスへの要求は1時間に3回まで、4回目は429', async () => {
  for (let i = 0; i < 3; i++) {
    const res = fakeRes();
    await handler(req({ email: EMAIL }), res);
    assert.equal(res.statusCode, 200);
  }
  const fourth = fakeRes();
  await handler(req({ email: EMAIL }), fourth);
  assert.equal(fourth.statusCode, 429);
  assert.equal(fetchCalls.length, 3, '4回目は送信されていないはず');
});

test('同じIPからの要求は1時間に10回まで、11回目は429(メールアドレスを変えても)', async () => {
  for (let i = 0; i < 10; i++) {
    const res = fakeRes();
    await handler(req({ email: `ip-limit-${i}@example.com` }, IP), res);
    assert.equal(res.statusCode, 200);
  }
  const eleventh = fakeRes();
  await handler(req({ email: 'ip-limit-11@example.com' }, IP), eleventh);
  assert.equal(eleventh.statusCode, 429);
});

// --- 管理者 ---

test('ADMIN_EMAILSは何もせず同じ応答だけを返す(メール送信・Stripe問い合わせなし)', async () => {
  const res = fakeRes();
  await handler(req({ email: ADMIN_EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 0);
  assert.deepEqual(fakeStripe.__getCallLog(), []);
  assert.equal(await getTrialRecord(ADMIN_EMAIL), null);
});

// --- ①対象者 ---

test('①対象者: 初回はpending記録を作り、purpose:trialのリンクを送る', async () => {
  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 1);
  const body = lastMailBody();
  assert.equal(body.subject, '【照明サーチ】無料お試しの登録を完了してください');
  const match = body.text.match(/reset_token=([a-f0-9]+)/);
  assert.ok(match, 'リンクにreset_tokenが含まれるはず');

  const tokenRecord = await peekPasswordResetToken(match[1]);
  assert.equal(tokenRecord.purpose, 'trial');
  assert.equal(tokenRecord.email, EMAIL);

  const trial = await getTrialRecord(EMAIL);
  assert.equal(trial.status, 'pending');
});

test('①対象者(KYノートのみの契約者): 照明サーチの契約履歴が無いので対象者として扱われる', async () => {
  wireCustomer(EMAIL, { priceId: 'price_ky_note_test' });
  // price_ky_note_test はホワイトリスト外(getLightingSearchPriceIds()には含まれない)。

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 1);
  const body = lastMailBody();
  assert.equal(body.subject, '【照明サーチ】無料お試しの登録を完了してください', 'KYノートのみの契約者は①(対象者)として扱われるはず');
});

test('①対象者: 再送要求でも同じお試し記録のcreatedAtは変わらず、集計は二重に数えない', async () => {
  const first = fakeRes();
  await handler(req({ email: EMAIL }), first);
  const firstCreatedAt = (await getTrialRecord(EMAIL)).createdAt;
  const firstToken = lastMailBody().text.match(/reset_token=([a-f0-9]+)/)[1];

  const second = fakeRes();
  await handler(req({ email: EMAIL }), second);
  const secondCreatedAt = (await getTrialRecord(EMAIL)).createdAt;
  const secondToken = lastMailBody().text.match(/reset_token=([a-f0-9]+)/)[1];

  assert.equal(secondCreatedAt, firstCreatedAt, 'createdAtは最初の要求のまま');
  assert.notEqual(secondToken, firstToken, '新しいトークンが発行されるはず');
  assert.equal(await peekPasswordResetToken(firstToken), null, '古いトークンは無効化されるはず');
  assert.equal(fetchCalls.length, 2, '再送のたびにメールは送られる');
});

// --- ②お試し登録済み ---

test('②お試し登録済み(confirmed): ログインのご案内を送り、Stripeには問い合わせない', async () => {
  await confirmTrial(EMAIL);

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(lastMailBody().subject, '【照明サーチ】ログインのご案内');
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'Stripeに問い合わせる必要は無いはず');
});

// --- ③契約中 ---

test('③契約中(有効): ログインのご案内を送る', async () => {
  wireCustomer(EMAIL, { status: 'active' });

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(lastMailBody().subject, '【照明サーチ】ログインのご案内');
});

test('③契約中(支払い遅延中): ログインのご案内を送る', async () => {
  wireCustomer(EMAIL, { status: 'past_due' });

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(lastMailBody().subject, '【照明サーチ】ログインのご案内');
});

test('③契約中(お試し後に契約し、現在も契約中): confirmed/convertedより契約の有無を優先してログインのご案内を送る', async () => {
  await confirmTrial(EMAIL);
  const { markTrialConverted } = await import('../../lib/trial.js');
  await markTrialConverted(EMAIL);
  wireCustomer(EMAIL, { status: 'active' });

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(lastMailBody().subject, '【照明サーチ】ログインのご案内');
});

// --- ④対象外 ---

test('④対象外(過去に契約したことがある): 対象外のご案内を送る', async () => {
  wireCustomer(EMAIL, { status: 'canceled' });

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(lastMailBody().subject, '【照明サーチ】無料お試しについて');
  assert.equal(await getTrialRecord(EMAIL), null, 'pending記録は作られないはず');
});

test('④対象外(お試し後に契約し、その後解約した): 現在契約が無いので対象外のご案内を送る', async () => {
  await confirmTrial(EMAIL);
  const { markTrialConverted } = await import('../../lib/trial.js');
  await markTrialConverted(EMAIL);
  wireCustomer(EMAIL, { status: 'canceled' }); // 契約したが、今は解約済み(現在の有効契約なし)

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(lastMailBody().subject, '【照明サーチ】無料お試しについて');
});

test('④対象外(Gmailの「+」違いで既に別のお試しを利用済み): Stripeで契約が見つからないことを確認したうえで対象外のご案内を送る', async () => {
  const usedEmail = 'foo+used@gmail.com';
  const newRequestEmail = 'foo+new@gmail.com';
  await redis.set(trialCanonicalKey(usedEmail), '1');

  const res = fakeRes();
  await handler(req({ email: newRequestEmail }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(lastMailBody().subject, '【照明サーチ】無料お試しについて');
  // 修正1(判定順序): Stripeの契約確認(2・3)はGmailの「+」判定(4)より先に行う。
  // ここではStripeに契約が見つからない(=真の新規)ことを確認したうえで、
  // 「+」違いの利用記録により④に分類されたことを検証する。
  assert.ok(fakeStripe.__getCallLog().length > 0, 'Stripeへの問い合わせは行われているはず');
});

// --- Stripeで確認できないとき ---

test('Stripeで確認できないときはメールを送らず、503で時間をおくよう案内する', async () => {
  fakeStripe.__setHandler('customers.list', async () => {
    throw new Error('stripe unavailable (test)');
  });

  const res = fakeRes();
  await handler(req({ email: EMAIL }), res);

  assert.equal(res.statusCode, 503);
  assert.equal(fetchCalls.length, 0, 'メールは送られないはず');
  assert.equal(await getTrialRecord(EMAIL), null);
});

// --- 応答の一貫性 ---

test('対象者・登録済み・契約中・対象外のいずれも、画面へのHTTP応答(200のボディ)は同じ', async () => {
  const bodies = [];

  const r1 = fakeRes();
  await handler(req({ email: 'case1@example.com' }), r1);
  bodies.push(r1.body);

  await confirmTrial('case2@example.com');
  const r2 = fakeRes();
  await handler(req({ email: 'case2@example.com' }), r2);
  bodies.push(r2.body);

  wireCustomer('case3@example.com', { status: 'active' });
  const r3 = fakeRes();
  await handler(req({ email: 'case3@example.com' }), r3);
  bodies.push(r3.body);

  wireCustomer('case4@example.com', { status: 'canceled' });
  const r4 = fakeRes();
  await handler(req({ email: 'case4@example.com' }), r4);
  bodies.push(r4.body);

  assert.deepEqual(bodies[0], bodies[1]);
  assert.deepEqual(bodies[1], bodies[2]);
  assert.deepEqual(bodies[2], bodies[3]);
});
