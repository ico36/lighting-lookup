// tests/lib/trialQuota.test.mjs
// lib/trialQuota.js の単体テスト。検索・詳細調査の個別カウンタ(5回まで)と、
// 全体の1日上限(既定50回、検索+詳細調査の合算)を対象にする。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  reserveTrialSearch,
  releaseTrialSearch,
  reserveTrialDetail,
  releaseTrialDetail,
  reserveTrialAction,
  peekTrialQuota,
  getTrialDailyLimit,
  isTrialFailureBlocked,
  recordTrialFailure,
  TRIAL_DAILY_FAILURE_LIMIT_VALUE,
  TrialQuotaUnavailableError,
} from '../../lib/trialQuota.js';
import { TRIAL_SEARCH_LIMIT, TRIAL_DETAIL_LIMIT } from '../../lib/trial.js';
import { jstDateOnlyString } from '../../lib/dateMath.js';
import { __resetFakeRedis, __makeIncrFail, __makeGetFail, __getTTLSeconds, redis, redisKey } from '../support/fakes/redis.mjs';

beforeEach(() => {
  __resetFakeRedis();
  delete process.env.TRIAL_DAILY_SEARCH_LIMIT;
});

function dailyKeyNow() {
  return redisKey('trial', 'quota', 'daily', jstDateOnlyString(Date.now()));
}

// --- 個別カウンタ(検索・詳細調査は別枠) ---

test('reserveTrialSearch(): 5回まで許可し、6回目はINDIVIDUAL_LIMITで拒否する', async () => {
  const email = 'search-limit@example.com';
  for (let i = 1; i <= TRIAL_SEARCH_LIMIT; i++) {
    const result = await reserveTrialSearch(email);
    assert.equal(result.allowed, true, `${i}回目は許可されるはず`);
    assert.equal(result.used, i);
  }

  const sixth = await reserveTrialSearch(email);
  assert.equal(sixth.allowed, false);
  assert.equal(sixth.reason, 'INDIVIDUAL_LIMIT');

  const quota = await peekTrialQuota(email);
  assert.deepEqual(quota.search, { used: 5, limit: 5, remaining: 0 }, '拒否された分は数えられていないはず');
});

test('検索と詳細調査は別カウンタ(片方を使い切ってももう片方には影響しない)', async () => {
  const email = 'separate-counters@example.com';
  for (let i = 0; i < TRIAL_SEARCH_LIMIT; i++) {
    await reserveTrialSearch(email);
  }
  const searchExceeded = await reserveTrialSearch(email);
  assert.equal(searchExceeded.allowed, false);

  const detail = await reserveTrialDetail(email);
  assert.equal(detail.allowed, true, '検索の枠を使い切っていても詳細調査は別枠で許可されるはず');
  assert.equal(detail.used, 1);
});

test('releaseTrialSearch(): 確保した枠を戻せる', async () => {
  const email = 'release@example.com';
  const reservation = await reserveTrialSearch(email);
  assert.equal(reservation.allowed, true);

  await releaseTrialSearch(email, reservation);

  const quota = await peekTrialQuota(email);
  assert.equal(quota.search.used, 0, '解放後は0に戻るはず');
});

test('releaseTrialDetail(): counted:falseの場合は何もしない(減らさない)', async () => {
  const email = 'release-noop@example.com';
  await reserveTrialDetail(email); // used=1にしておく

  // 拒否された体で(individualCounted:false)releaseを呼んでも影響しないこと
  await releaseTrialDetail(email, { individualCounted: false, dailyCounted: false });

  const quota = await peekTrialQuota(email);
  assert.equal(quota.detail.used, 1, '減らされていないはず');
});

// --- 全体の1日上限(検索+詳細調査の合算) ---

test('全体の1日上限は検索・詳細調査の合算で数える', async () => {
  process.env.TRIAL_DAILY_SEARCH_LIMIT = '3';

  await reserveTrialSearch('a@example.com');
  await reserveTrialDetail('b@example.com');
  const third = await reserveTrialSearch('c@example.com');
  assert.equal(third.allowed, true);
  assert.equal(third.dailyUsed, 3);

  const fourth = await reserveTrialDetail('d@example.com');
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.reason, 'DAILY_LIMIT');
});

test('全体の上限で拒否されたとき、個人の回数は減らない(ネットで変化なし)', async () => {
  process.env.TRIAL_DAILY_SEARCH_LIMIT = '1';
  const emailA = 'daily-a@example.com';
  const emailB = 'daily-b@example.com';

  const first = await reserveTrialSearch(emailA);
  assert.equal(first.allowed, true, '1件目(全体1/1)は許可される');

  const second = await reserveTrialSearch(emailB);
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'DAILY_LIMIT');

  const quotaB = await peekTrialQuota(emailB);
  assert.equal(quotaB.search.used, 0, '全体の上限で拒否された人の個人カウントは0のまま(減らない=そもそも増えない)');

  // 全体側も巻き戻っていること(次のリクエストでまた1件目として許可される)
  const retry = await reserveTrialSearch(emailB);
  assert.equal(retry.allowed, false, '全体の上限は変わらず1のままなので、巻き戻った分を他の誰かが使える');
});

test('全体の上限で止まった後も、他の人の次回の利用まで日付が変わるまでブロックされ続ける', async () => {
  process.env.TRIAL_DAILY_SEARCH_LIMIT = '1';
  await reserveTrialSearch('first@example.com');
  const blocked = await reserveTrialSearch('second@example.com');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'DAILY_LIMIT');
});

test('全体カウンタ(daily)には当日いっぱいのTTLが付く', async () => {
  await reserveTrialSearch('ttl-check@example.com');
  const ttl = __getTTLSeconds(dailyKeyNow());
  assert.ok(ttl !== null && ttl > 0, '当日終了までのTTLが付いているはず');
});

test('getTrialDailyLimit(): 未設定なら既定50、正の整数のみ有効', () => {
  delete process.env.TRIAL_DAILY_SEARCH_LIMIT;
  assert.equal(getTrialDailyLimit(), 50);

  process.env.TRIAL_DAILY_SEARCH_LIMIT = '80';
  assert.equal(getTrialDailyLimit(), 80);

  process.env.TRIAL_DAILY_SEARCH_LIMIT = '0';
  assert.equal(getTrialDailyLimit(), 50, '0は無視されるはず');

  process.env.TRIAL_DAILY_SEARCH_LIMIT = '-5';
  assert.equal(getTrialDailyLimit(), 50, '負数は無視されるはず');

  process.env.TRIAL_DAILY_SEARCH_LIMIT = 'abc';
  assert.equal(getTrialDailyLimit(), 50, '数字以外は無視されるはず');
});

// --- フェイルクローズ(回数を確認できないときは止める) ---

test('個人カウンタの取得に失敗したら、TrialQuotaUnavailableErrorを投げて止める(フェイルクローズ)', async () => {
  const email = 'incr-fail-individual@example.com';
  __makeIncrFail(redisKey('trial', 'quota', 'search', email));

  await assert.rejects(() => reserveTrialSearch(email), TrialQuotaUnavailableError);
});

test('全体カウンタの取得に失敗したら、個人側は確保分を戻してからエラーを投げる', async () => {
  const email = 'incr-fail-daily@example.com';
  __makeIncrFail(dailyKeyNow());

  await assert.rejects(() => reserveTrialSearch(email), TrialQuotaUnavailableError);

  const quota = await peekTrialQuota(email);
  assert.equal(quota.search.used, 0, '全体側のエラーで個人側も巻き戻っているはず(ネットで変化なし)');
});

test('peekTrialQuota(): まだ一度も使っていない場合は0/上限/残り全部で返す', async () => {
  const quota = await peekTrialQuota('no-record-yet@example.com');
  assert.deepEqual(quota.search, { used: 0, limit: TRIAL_SEARCH_LIMIT, remaining: TRIAL_SEARCH_LIMIT });
  assert.deepEqual(quota.detail, { used: 0, limit: TRIAL_DETAIL_LIMIT, remaining: TRIAL_DETAIL_LIMIT });
});

// --- 処理失敗時の解放(個人・全体の両方を戻す) ---

test('reserveTrialAction()で確保した後にreleaseすると、個人・全体の両方が戻る', async () => {
  const email = 'release-both@example.com';
  const reservation = await reserveTrialAction({ email, type: 'search' });
  assert.equal(reservation.allowed, true);

  const dailyKey = dailyKeyNow();
  assert.equal(await redis.get(dailyKey), 1);

  await releaseTrialSearch(email, reservation);

  assert.equal(await redis.get(dailyKey), 0, '全体側も戻っているはず');
  const quota = await peekTrialQuota(email);
  assert.equal(quota.search.used, 0, '個人側も戻っているはず');
});

// --- 当日の失敗回数の上限(10回、検索・詳細調査合算。2026-12-29発覚の不具合の追加対策) ---

test('isTrialFailureBlocked(): 失敗が無ければfalse', async () => {
  const email = 'failcount-none@example.com';
  assert.equal(await isTrialFailureBlocked(email), false);
});

test('recordTrialFailure(): 上限(10回)未満ならブロックされない', async () => {
  const email = 'failcount-under@example.com';
  for (let i = 0; i < TRIAL_DAILY_FAILURE_LIMIT_VALUE - 1; i++) {
    await recordTrialFailure(email);
  }
  assert.equal(await isTrialFailureBlocked(email), false);
});

test('recordTrialFailure(): 上限(10回)に達するとブロックされる', async () => {
  const email = 'failcount-over@example.com';
  for (let i = 0; i < TRIAL_DAILY_FAILURE_LIMIT_VALUE; i++) {
    await recordTrialFailure(email);
  }
  assert.equal(await isTrialFailureBlocked(email), true);
});

test('失敗回数は検索・詳細調査で分けず合算する(同じメールアドレスの呼び出しを数えるだけ)', async () => {
  const email = 'failcount-shared@example.com';
  for (let i = 0; i < TRIAL_DAILY_FAILURE_LIMIT_VALUE; i++) {
    await recordTrialFailure(email); // api/analyze.js・api/product-detail.jsのどちらからでも同じキーを使う
  }
  assert.equal(await isTrialFailureBlocked(email), true);
});

test('失敗回数のカウンタは他の利用者に影響しない', async () => {
  const blockedEmail = 'failcount-a@example.com';
  const otherEmail = 'failcount-b@example.com';
  for (let i = 0; i < TRIAL_DAILY_FAILURE_LIMIT_VALUE; i++) {
    await recordTrialFailure(blockedEmail);
  }
  assert.equal(await isTrialFailureBlocked(blockedEmail), true);
  assert.equal(await isTrialFailureBlocked(otherEmail), false);
});

test('失敗回数のカウンタには当日いっぱいのTTLが付く(翌日まで、の実現方法)', async () => {
  const email = 'failcount-ttl@example.com';
  await recordTrialFailure(email);
  const key = redisKey('trial', 'failcount', jstDateOnlyString(Date.now()), email);
  const ttl = __getTTLSeconds(key);
  assert.ok(ttl !== null && ttl > 0, 'TTLが設定されているはず');
});

test('isTrialFailureBlocked(): Redis障害時はブロックしない(直後のreserve*()側が別途フェイルクローズするため)', async () => {
  const email = 'failcount-redis-down@example.com';
  __makeGetFail(redisKey('trial', 'failcount', jstDateOnlyString(Date.now()), email));
  assert.equal(await isTrialFailureBlocked(email), false);
});
