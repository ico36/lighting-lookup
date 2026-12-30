// tests/api/cron.trial-deletion.test.mjs
// api/cron/process-cases.js ステップ3b(無料お試し専用の削除、工程10)のテスト。
// lib/ownerDeletion.js の discoverAndScheduleTrialDeletions()/processDueTrialDeletions()
// (起点=trial:{email}.confirmedAt、TRIAL_DELETION_SCHEDULE_KEY)を検証する。
//
// 【期日到来の作り方】discoverAndScheduleTrialDeletions()は毎回confirmedAtから
// 削除予定日を計算し直して上書きするため(ZADDは同じ計算式で呼べば副作用がない
// という設計)、owner-deletion側のテストのように予定スコアだけを後から過去に
// 書き換えても、同じcron実行内のdiscoverが先に動いて未来の日付に戻してしまう。
// そのため「期日到来」を作るときは、confirmTrial()のconfirmedAtそのものを
// 6か月以上前にバックデートする(本番で実際に6か月経過した状態を模す)。
//
// 【KYノートの契約だけが有効な人を誤って「契約中」と判定しないか】が今回の
// 主眼のひとつ。processDueTrialDeletions()はcheckActiveSubscriptionLive()
// (照明サーチのPrice IDで絞り込み済み)を使うため、KYノートだけの契約では
// 削除が止まらないことを確認する。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/cron/process-cases.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import * as fakeBlob from '../support/fakes/blob.mjs';
import { __resetFakeRedis, __getZScore, redis, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createCase, getCase } from '../../lib/cases.js';
import {
  OWNER_DELETION_SCHEDULE_KEY,
  TRIAL_DELETION_SCHEDULE_KEY,
} from '../../lib/ownerDeletion.js';
import {
  TRIAL_INDEX_KEY,
  createPendingTrial,
  confirmTrial,
  markTrialConverted,
  getTrialRecord,
  trialCanonicalKey,
} from '../../lib/trial.js';
import { reserveTrialSearch } from '../../lib/trialQuota.js';

const CRON_SECRET = 'test-cron-secret';
const DAY_MS = 24 * 60 * 60 * 1000;
const OVERDUE_MS = 200 * DAY_MS; // 約200日前(6か月超)
const REAL_FETCH = globalThis.fetch;

beforeEach(() => {
  fakeStripe.__reset();
  fakeBlob.__reset();
  __resetFakeRedis();
  process.env.CRON_SECRET = CRON_SECRET;
  process.env.ADMIN_EMAILS = 'admin@example.com';
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  delete process.env.VERCEL_ENV;
  delete process.env.OWNER_DELETION_DRY_RUN; // 既定 = ドライラン
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));
  // ステップ4・5(会員番号採番・ウェルカムメール送信の保険)のデフォルト候補が
  // customers.listを余計に呼んでしまうのを防ぐ(候補なしにして素通りさせる。
  // tests/api/cron.owner-deletion.test.mjsと同じ理由)。
  fakeStripe.__setHandler('subscriptions.list', async () => ({ data: [] }));
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 'email_test' }) });
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

async function callCron() {
  const req = fakeReq(undefined, { headers: { authorization: `Bearer ${CRON_SECRET}` } });
  const res = fakeRes();
  await handler(req, res);
  return res;
}

function wireActiveCustomer(email, { priceId = 'price_standard_test' } = {}) {
  const customerId = `cus_${email}`;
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

// --- Pass 3a(お試し): 発見・登録 ------------------------------------------

test('Pass3a(お試し): confirmedのお試しはconfirmedAtを起点に削除予定が登録される(未来の日付のまま期日到来しない)', async () => {
  const email = 'trial-confirmed@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);

  const res = await callCron();

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const score = __getZScore(TRIAL_DELETION_SCHEDULE_KEY, email);
  assert.ok(score !== null);
  assert.ok(score > Date.now(), 'confirmedAtが現在時刻付近なので、削除予定日は6か月後の未来のはず');
  assert.deepEqual(res.body.trialDeletion.deleted, []);
});

test('Pass3a(お試し): pendingのままのお試しは対象外(登録されない)', async () => {
  const email = 'trial-pending@example.com';
  await createPendingTrial(email);
  // confirmTrial()を呼ばない(=trial:indexにも載らない)。

  await callCron();

  assert.equal(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email), null);
});

test('Pass3a(お試し): convertedになったお試しは、お試し専用の削除予定が残っていれば取り消す', async () => {
  const email = 'trial-converted-cancel@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);
  await redis.zadd(TRIAL_DELETION_SCHEDULE_KEY, { score: Date.now() + 100 * DAY_MS, member: email });
  await markTrialConverted(email);

  const res = await callCron();

  assert.deepEqual(res.body.trialDeletion.canceled, [email]);
  assert.equal(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email), null);
});

test('確定済み(未契約)のお試しユーザーは通常のowner-deletion(company/tos SCAN)側では扱われず、検知時刻を起点にした誤った予定が登録されない', async () => {
  const email = 'trial-also-company@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);
  // お試し開始後に自社情報・ToS同意も保存済み(決定事項どおり、契約と同じ画面を使う)。
  await redis.set(redisKey('company', email), { name: 'Trial Corp', logoUrl: '', updatedAt: Date.now() });
  await redis.set(redisKey('tos', email), { version: 'v1', acceptedAt: Date.now(), source: 'gate' });

  await callCron();

  // owner-deletion:schedule(起点=検知時刻)には載らない。
  assert.equal(__getZScore(OWNER_DELETION_SCHEDULE_KEY, email), null);
  // trial-deletion:schedule(起点=confirmedAt)側にだけ正しく載る。
  assert.ok(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email) !== null);
  // customers.list(Stripe照会)はこのオーナーに対して一度も呼ばれない。
  const custListCalls = fakeStripe.__getCallLog().filter((name) => name === 'customers.list');
  assert.equal(custListCalls.length, 0, 'お試し確定者はStripeに問い合わせないはず');
});

// --- Pass 3b(お試し): 期日到来分の処理 -------------------------------------

test('Pass3b(お試し): 期日到来・契約なしのまま → ドライラン既定では対象を記録するだけで削除しない', async () => {
  const email = 'trial-due-dryrun@example.com';
  await createPendingTrial(email);
  await confirmTrial(email, { now: Date.now() - OVERDUE_MS });
  await redis.set(redisKey('company', email), { name: 'X', logoUrl: '', updatedAt: Date.now() });
  const record = await createCase(email, { customerName: 'X' }, { caseLimit: 5 });

  const res = await callCron();

  assert.equal(res.body.trialDeletion.dryRunTargets.length, 1);
  assert.equal(res.body.trialDeletion.dryRunTargets[0].email, email);
  assert.deepEqual(res.body.trialDeletion.deleted, []);
  assert.ok(await getTrialRecord(email), '何も実際には消えていない');
  assert.ok(await getCase(record.id));
  assert.ok(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email) !== null, '予定はドライランでは消えない');
});

test('Pass3b(お試し): ドライラン無効時、案件・company・tos・お試し関連キーがすべて削除される', async () => {
  process.env.OWNER_DELETION_DRY_RUN = 'false';
  const email = 'plus+alias@gmail.com';
  await createPendingTrial(email);
  await confirmTrial(email, { now: Date.now() - OVERDUE_MS });
  await redis.set(redisKey('company', email), { name: 'X', logoUrl: '', updatedAt: Date.now() });
  await redis.set(redisKey('tos', email), { version: 'v1', acceptedAt: Date.now(), source: 'gate' });
  const record = await createCase(email, { customerName: 'X' }, { caseLimit: 5 });
  await reserveTrialSearch(email);

  const canonicalKey = trialCanonicalKey(email);
  await redis.set(canonicalKey, '1', { nx: true });

  const res = await callCron();

  assert.deepEqual(res.body.trialDeletion.deleted, [email]);
  assert.equal(await getTrialRecord(email), null, 'trial:{email}が消えること');
  assert.equal(await redis.get(redisKey('company', email)), null);
  assert.equal(await redis.get(redisKey('tos', email)), null);
  assert.equal(await getCase(record.id), null);
  assert.equal(await redis.get(redisKey('trial', 'quota', 'search', email)), null, 'お試しの検索回数カウンタが消えること');
  assert.equal(await redis.get(canonicalKey), null, 'Gmail「+」対策の正規化キーが消えること');
  const members = await redis.smembers(TRIAL_INDEX_KEY);
  assert.ok(!members.includes(email), 'trial:indexからも除かれること');
  assert.equal(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email), null);
});

test('Pass3b(お試し): 期日到来時に照明サーチの有効な契約が確認できたら削除せず、convertedにして予定を取り消す', async () => {
  const email = 'trial-converted-at-due@example.com';
  await createPendingTrial(email);
  await confirmTrial(email, { now: Date.now() - OVERDUE_MS });
  wireActiveCustomer(email);

  const res = await callCron();

  assert.deepEqual(res.body.trialDeletion.canceled, [email]);
  assert.deepEqual(res.body.trialDeletion.deleted, []);
  assert.equal(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email), null);
  const trial = await getTrialRecord(email);
  assert.equal(trial.status, 'converted', 'Webhook等がまだ反映していなくても、削除直前の保険でconvertedになる');
});

test('Pass3b(お試し): KYノートだけの契約が有効でも誤って「契約中」と判定せず、削除を続行する', async () => {
  process.env.OWNER_DELETION_DRY_RUN = 'false';
  const email = 'trial-ky-only-due@example.com';
  await createPendingTrial(email);
  await confirmTrial(email, { now: Date.now() - OVERDUE_MS });
  wireActiveCustomer(email, { priceId: 'price_ky_note_test' });

  const res = await callCron();

  assert.deepEqual(
    res.body.trialDeletion.deleted,
    [email],
    'KYノートだけの契約はcheckActiveSubscriptionLive()が無視するため削除が止まらないはず'
  );
  assert.equal(await getTrialRecord(email), null);
});

test('Pass3b(お試し): 削除直前の契約確認が失敗したら予定を残して翌日再試行する', async () => {
  const email = 'trial-recheck-fail@example.com';
  await createPendingTrial(email);
  await confirmTrial(email, { now: Date.now() - OVERDUE_MS });
  fakeStripe.__setHandler('customers.list', async () => {
    throw new Error('stripe unavailable (test)');
  });

  const res = await callCron();

  assert.deepEqual(res.body.trialDeletion.deleted, []);
  assert.ok(res.body.trialDeletion.errors.some((e) => e.step === 'trial-recheck'));
  assert.ok(__getZScore(TRIAL_DELETION_SCHEDULE_KEY, email) !== null, '予定は残る(翌日再試行のため)');
});

// --- 通常のowner-deletion経路でも、契約済み(converted)だったお試しのキーが消える ---

test('executeOwnerDeletion(): お試し→契約→実際に解約した人の6か月後の削除で、お試し関連キーもすべて消える', async () => {
  process.env.OWNER_DELETION_DRY_RUN = 'false';
  const email = 'trial.then.canceled.paid@gmail.com';
  await createPendingTrial(email);
  await confirmTrial(email);
  await markTrialConverted(email);
  await reserveTrialSearch(email);
  const canonicalKey = trialCanonicalKey(email);
  await redis.set(canonicalKey, '1', { nx: true });

  await redis.set(redisKey('company', email), { name: 'X', logoUrl: '', updatedAt: Date.now() });
  await redis.set(redisKey('tos', email), { version: 'v1', acceptedAt: Date.now(), source: 'gate' });
  await redis.zadd(OWNER_DELETION_SCHEDULE_KEY, { score: Date.now() - 1000, member: email });

  // NO_CUSTOMERではなく、実際に照明サーチへ契約し、その後解約した状態を再現する
  // (resolveOwnerDeletionRecheck()のPrice絞り込みが正しく効くことも合わせて確認)。
  const customerId = `cus_${email}`;
  const endedAtSec = Math.floor((Date.now() - OVERDUE_MS) / 1000);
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
        status: 'canceled',
        ended_at: endedAtSec,
        canceled_at: endedAtSec,
        created: endedAtSec,
        items: { data: [{ id: `si_${customerId}`, price: fakeStripe.__getDefaultPrice('price_standard_test') }] },
      }],
    };
  });

  const res = await callCron();

  assert.deepEqual(res.body.ownerDeletion.deleted, [email]);
  assert.equal(await getTrialRecord(email), null, '契約済みだったお試しの記録も通常の削除で一緒に消えること');
  const members = await redis.smembers(TRIAL_INDEX_KEY);
  assert.ok(!members.includes(email));
  assert.equal(await redis.get(redisKey('trial', 'quota', 'search', email)), null, 'お試しの検索回数カウンタも消えること');
  assert.equal(await redis.get(canonicalKey), null, 'Gmail「+」対策の正規化キーも消えること');
  assert.equal(await redis.get(redisKey('company', email)), null);
});
