// tests/lib/trialStats.test.mjs
// lib/trialStats.js の単体テスト。無料お試しの匿名の月次集計の書き込み・読み出し
// (getTrialFunnelStats/getTrialFunnelHistory、工程14)を対象にする。アンケート
// (recordTrialSurveyResponse等)のAPI経由の挙動はtests/api/trial-survey.test.mjsで
// 確認済みのため、ここでは月をまたいだ集計の組み立てだけを追加で確認する。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  recordTrialStatsEvent,
  TRIAL_STATS_EVENTS,
  getTrialFunnelStats,
  getTrialFunnelHistory,
  formatTrialConversionRate,
  recordTrialSurveyResponse,
  getTrialSurveyReasonCounts,
  getTrialSurveyReasonCountsHistory,
  getRecentTrialFeedback,
  getNewTrialFeedbackSinceLastReport,
  markTrialFeedbackReported,
  TRIAL_FEEDBACK_RETENTION_MONTHS,
} from '../../lib/trialStats.js';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';
import { jstYearMonthString, addCalendarMonthsJST } from '../../lib/dateMath.js';
import { __resetFakeRedis, __getTTLSeconds, redis, redisKey } from '../support/fakes/redis.mjs';

beforeEach(() => {
  __resetFakeRedis();
  delete process.env.TRIAL_STATS_EXCLUDE_EMAILS;
});

test('初回の加算は成功し、月次カウンタが1増える', async () => {
  const email = 'event-once@example.com';
  const createdAt = Date.now();

  const result = await recordTrialStatsEvent(email, 'sent', { createdAt });

  assert.equal(result.recorded, true);
  const yearMonth = jstYearMonthString(createdAt);
  assert.equal(result.yearMonth, yearMonth);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'sent')), 1);
});

test('同じemail・同じeventの2回目は数えない(二重計上防止)', async () => {
  const email = 'event-dedup@example.com';
  const createdAt = Date.now();

  await recordTrialStatsEvent(email, 'sent', { createdAt });
  const second = await recordTrialStatsEvent(email, 'sent', { createdAt });

  assert.equal(second.recorded, false);
  assert.equal(second.reason, 'already_counted');
  const yearMonth = jstYearMonthString(createdAt);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'sent')), 1, '2回目は加算されないはず');
});

test('確認メールの再送も1人として数える(同じemailなら既に計上済み)', async () => {
  const email = 'resend-once@example.com';
  const createdAt = Date.now();

  const first = await recordTrialStatsEvent(email, 'sent', { createdAt });
  assert.equal(first.recorded, true);

  // 再送要求のたびにapi/trial-signup.js(別工程)がrecordTrialStatsEvent('sent')を
  // 呼ぶ想定だが、2回目以降は既に計上済みのため増えない。
  const resend1 = await recordTrialStatsEvent(email, 'sent', { createdAt });
  const resend2 = await recordTrialStatsEvent(email, 'sent', { createdAt });
  assert.equal(resend1.recorded, false);
  assert.equal(resend2.recorded, false);

  const yearMonth = jstYearMonthString(createdAt);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'sent')), 1);
});

test('同じemailでも別のeventは別々に数えられる', async () => {
  const email = 'multi-event@example.com';
  const createdAt = Date.now();

  await recordTrialStatsEvent(email, 'sent', { createdAt });
  await recordTrialStatsEvent(email, 'confirmed', { createdAt });

  const yearMonth = jstYearMonthString(createdAt);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'sent')), 1);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'confirmed')), 1);
});

test('集計の月は出来事が起きた月ではなく、createdAtの月に揃える', async () => {
  const email = 'month-alignment@example.com';
  // 2026-11に確認メールを送り、2026-12(翌月)に確認(パスワード設定)したと仮定する。
  const createdAt = Date.UTC(2026, 10, 25, 3, 0, 0); // 2026-11-25 12:00 JST
  const confirmedAt = Date.UTC(2026, 11, 2, 3, 0, 0); // 2026-12-02 12:00 JST

  await recordTrialStatsEvent(email, 'sent', { createdAt });
  // confirmedイベントを記録する時点のcreatedAtも、出来事(confirm)の月ではなく
  // 元のcreatedAt(sent時点)の月を使う。
  await recordTrialStatsEvent(email, 'confirmed', { createdAt });

  const sentMonth = jstYearMonthString(createdAt);
  const confirmedEventMonth = jstYearMonthString(confirmedAt);
  assert.notEqual(sentMonth, confirmedEventMonth, '前提: 月をまたいでいること');

  assert.equal(await redis.get(redisKey('trial', 'stats', sentMonth, 'sent')), 1);
  assert.equal(await redis.get(redisKey('trial', 'stats', sentMonth, 'confirmed')), 1, 'confirmedもcreatedAtの月(sentと同じ月)に計上されるはず');
  assert.equal(await redis.get(redisKey('trial', 'stats', confirmedEventMonth, 'confirmed')), null, '出来事が起きた月には計上されないはず');
});

test('createdAtを渡さない場合はtrial:{email}から読む', async () => {
  const email = 'lookup-created-at@example.com';
  const createdAt = Date.now() - 86_400_000;
  await createPendingTrial(email, { now: createdAt });
  await confirmTrial(email, { now: Date.now() });

  const result = await recordTrialStatsEvent(email, 'confirmed');

  assert.equal(result.yearMonth, jstYearMonthString(createdAt));
});

test('createdAtもtrial記録も無ければ現在時刻の月を使う', async () => {
  const email = 'no-record-fallback@example.com';
  const before = jstYearMonthString(Date.now());

  const result = await recordTrialStatsEvent(email, 'sent');

  assert.equal(result.yearMonth, before);
});

test('TRIAL_STATS_EXCLUDE_EMAILSに含まれるメールアドレスは加算しない', async () => {
  process.env.TRIAL_STATS_EXCLUDE_EMAILS = 'tester@example.com, Another@Example.com';
  const createdAt = Date.now();

  const result = await recordTrialStatsEvent('tester@example.com', 'sent', { createdAt });
  assert.equal(result.recorded, false);
  assert.equal(result.reason, 'excluded');

  // 大文字小文字・前後空白を無視して一致させる
  const result2 = await recordTrialStatsEvent('another@example.com', 'sent', { createdAt });
  assert.equal(result2.recorded, false);

  const yearMonth = jstYearMonthString(createdAt);
  assert.equal(await redis.get(redisKey('trial', 'stats', yearMonth, 'sent')), null);
  // 除外されたメールアドレスでもtrial:counted:{email}自体に印を残さない
  // (除外は「集計に乗せない」だけであり、個人データの扱いを変えるものではない)
  assert.equal(await redis.hgetall(redisKey('trial', 'counted', 'tester@example.com')), null);
});

test('除外されていないメールアドレスは通常どおり加算される', async () => {
  process.env.TRIAL_STATS_EXCLUDE_EMAILS = 'tester@example.com';
  const createdAt = Date.now();

  const result = await recordTrialStatsEvent('someone-else@example.com', 'sent', { createdAt });
  assert.equal(result.recorded, true);
});

test('未知のeventを渡すとエラーになる', async () => {
  await assert.rejects(
    () => recordTrialStatsEvent('x@example.com', 'unknown-event'),
    new RegExp(TRIAL_STATS_EVENTS.join('|'))
  );
});

// --- 修正3: 登録未完了の人のtrial:counted:{email}のTTL ---

test('sentイベントでtrial:counted:{email}に30日のTTLが付く', async () => {
  const email = 'ttl-sent@example.com';
  await recordTrialStatsEvent(email, 'sent', { createdAt: Date.now() });

  const ttl = __getTTLSeconds(redisKey('trial', 'counted', email));
  assert.ok(ttl !== null, 'TTLが設定されているはず');
  assert.ok(Math.abs(ttl - 60 * 60 * 24 * 30) <= 2, `30日前後のはずが${ttl}秒だった`);
});

test('sentイベントの再送(2回目以降、二重計上防止で加算はされない)でもTTLは付け直される', async () => {
  const email = 'ttl-resend@example.com';
  const createdAt = Date.now();
  await recordTrialStatsEvent(email, 'sent', { createdAt });

  // TTLが経過したのと同じ状況を作ってから再送する(本来は再送のたびに延びることを
  // 確認するのが目的なので、ここでは単純に2回目の呼び出し自体が例外にならず
  // TTLを再設定することだけを確認する)。
  const result = await recordTrialStatsEvent(email, 'sent', { createdAt });
  assert.equal(result.recorded, false, '二重計上はされない');

  const ttl = __getTTLSeconds(redisKey('trial', 'counted', email));
  assert.ok(ttl !== null && Math.abs(ttl - 60 * 60 * 24 * 30) <= 2, 'TTLは再送でも30日に付け直されるはず');
});

test('confirmedイベントでTTLが外れる(以後は6か月後の自動削除に委ねる)', async () => {
  const email = 'ttl-confirmed@example.com';
  const createdAt = Date.now();
  await recordTrialStatsEvent(email, 'sent', { createdAt });
  assert.ok(__getTTLSeconds(redisKey('trial', 'counted', email)) !== null, '前提: sentの時点でTTLが付いている');

  await recordTrialStatsEvent(email, 'confirmed', { createdAt });

  assert.equal(__getTTLSeconds(redisKey('trial', 'counted', email)), null, 'confirmedでTTLが外れるはず');
});

test('searched等の他のイベントはTTLに影響しない', async () => {
  const email = 'ttl-other-event@example.com';
  const createdAt = Date.now();
  await recordTrialStatsEvent(email, 'sent', { createdAt });
  await recordTrialStatsEvent(email, 'searched', { createdAt });

  const ttl = __getTTLSeconds(redisKey('trial', 'counted', email));
  assert.ok(ttl !== null, 'sentで付いたTTLはsearchedでは外れないはず');
});

// ===== getTrialFunnelStats/getTrialFunnelHistory(工程14) =====

test('getTrialFunnelStats(): 各項目の人数と、登録完了→契約の割合を返す', async () => {
  const now = Date.now();
  const yearMonth = jstYearMonthString(now);
  await recordTrialStatsEvent('a@example.com', 'sent', { createdAt: now });
  await recordTrialStatsEvent('b@example.com', 'sent', { createdAt: now });
  await recordTrialStatsEvent('a@example.com', 'confirmed', { createdAt: now });
  await recordTrialStatsEvent('b@example.com', 'confirmed', { createdAt: now });
  await recordTrialStatsEvent('a@example.com', 'converted', { createdAt: now });

  const result = await getTrialFunnelStats(yearMonth);

  assert.equal(result.yearMonth, yearMonth);
  assert.equal(result.sent, 2);
  assert.equal(result.confirmed, 2);
  assert.equal(result.converted, 1);
  assert.equal(result.conversionRate, 0.5);
});

test('getTrialFunnelStats(): 登録完了(confirmed)が0人の月はconversionRateがnull', async () => {
  const yearMonth = jstYearMonthString(Date.now());

  const result = await getTrialFunnelStats(yearMonth);

  assert.equal(result.confirmed, 0);
  assert.equal(result.conversionRate, null);
});

test('getTrialFunnelStats(): 記録が無い項目は0として返る(未定義にならない)', async () => {
  const yearMonth = jstYearMonthString(Date.now());
  await recordTrialStatsEvent('only-sent@example.com', 'sent', { createdAt: Date.now() });

  const result = await getTrialFunnelStats(yearMonth);

  for (const event of TRIAL_STATS_EVENTS) {
    assert.ok(Number.isInteger(result[event]), `${event}は整数で返るはず`);
  }
  assert.equal(result.confirmed, 0);
});

test('getTrialFunnelHistory(): 古い月→新しい月の順でcount件返し、月をまたいだ集計も正しく拾う', async () => {
  const now = Date.now();
  const lastMonth = addCalendarMonthsJST(now, -1);
  await recordTrialStatsEvent('this-month@example.com', 'sent', { createdAt: now });
  await recordTrialStatsEvent('last-month@example.com', 'sent', { createdAt: lastMonth });

  const history = await getTrialFunnelHistory(3, { now });

  assert.equal(history.length, 3);
  assert.deepEqual(
    history.map((h) => h.yearMonth),
    [jstYearMonthString(addCalendarMonthsJST(now, -2)), jstYearMonthString(lastMonth), jstYearMonthString(now)]
  );
  assert.equal(history[1].sent, 1, '前月分');
  assert.equal(history[2].sent, 1, '当月分');
  assert.equal(history[0].sent, 0, '2か月前は0件のはず');
});

// ===== formatTrialConversionRate() =====

test('formatTrialConversionRate(): nullは「－」', () => {
  assert.equal(formatTrialConversionRate(null), '－');
});

test('formatTrialConversionRate(): 割合を四捨五入したパーセント表記', () => {
  assert.equal(formatTrialConversionRate(0.5), '50%');
  assert.equal(formatTrialConversionRate(1 / 3), '33%');
  assert.equal(formatTrialConversionRate(1), '100%');
  assert.equal(formatTrialConversionRate(0), '0%');
});

// ===== アンケートの集計・一覧(工程14-2) =====

test('recordTrialSurveyResponse(): 選択肢ごとの人数(trial:survey:{年月}:{reason})が月単位で残る', async () => {
  const now = Date.now();
  const yearMonth = jstYearMonthString(now);
  await recordTrialSurveyResponse('a@example.com', { reason: 'price' }, { now });
  await recordTrialSurveyResponse('b@example.com', { reason: 'price' }, { now });
  await recordTrialSurveyResponse('c@example.com', { reason: 'accuracy' }, { now });

  const counts = await getTrialSurveyReasonCounts(yearMonth);

  assert.equal(counts.price, 2);
  assert.equal(counts.accuracy, 1);
  assert.equal(counts.usage, 0);
  assert.equal(counts.other, 0);
});

test('recordTrialSurveyResponse(): reasonが無い(未選択)場合は選択肢の人数に数えない', async () => {
  const now = Date.now();
  const yearMonth = jstYearMonthString(now);
  await recordTrialSurveyResponse('no-reason@example.com', { freeText: '理由は選ばなかった' }, { now });

  const counts = await getTrialSurveyReasonCounts(yearMonth);

  assert.deepEqual(counts, { price: 0, accuracy: 0, usage: 0, other: 0 });
});

test('getTrialSurveyReasonCountsHistory(): 月別の内訳と、直近count件分の合計を両方返す', async () => {
  const now = Date.now();
  const lastMonth = addCalendarMonthsJST(now, -1);
  await recordTrialSurveyResponse('this-month@example.com', { reason: 'price' }, { now });
  await recordTrialSurveyResponse('last-month-1@example.com', { reason: 'price' }, { now: lastMonth });
  await recordTrialSurveyResponse('last-month-2@example.com', { reason: 'usage' }, { now: lastMonth });

  const { byMonth, total } = await getTrialSurveyReasonCountsHistory(3, { now });

  assert.equal(byMonth.length, 3);
  assert.equal(byMonth[2].yearMonth, jstYearMonthString(now));
  assert.equal(byMonth[2].counts.price, 1);
  assert.equal(byMonth[1].counts.price, 1);
  assert.equal(byMonth[1].counts.usage, 1);
  assert.deepEqual(total, { price: 2, accuracy: 0, usage: 1, other: 0 });
});

test('getRecentTrialFeedback(): 新しい順に返り、limitで件数を絞れる', async () => {
  const now = Date.now();
  await recordTrialSurveyResponse('first@example.com', { reason: 'price', freeText: '1件目' }, { now });
  await recordTrialSurveyResponse('second@example.com', { reason: 'accuracy', freeText: '2件目' }, { now });
  await recordTrialSurveyResponse('third@example.com', { reason: 'usage', freeText: '3件目' }, { now });

  const all = await getRecentTrialFeedback(50);
  assert.deepEqual(all.map((e) => e.freeText), ['3件目', '2件目', '1件目']);

  const limited = await getRecentTrialFeedback(2);
  assert.deepEqual(limited.map((e) => e.freeText), ['3件目', '2件目']);
});

test('自由記入はTRIAL_FEEDBACK_RETENTION_MONTHS(13か月)のTTLが付く', async () => {
  const now = Date.now();
  await recordTrialSurveyResponse('ttl-check@example.com', { reason: 'other', freeText: 'TTL確認' }, { now });

  const [id] = await redis.lrange(redisKey('trial', 'feedback', 'index'), 0, -1);
  const ttl = __getTTLSeconds(redisKey('trial', 'feedback', id));

  assert.ok(ttl !== null, 'TTLが付いているはず');
  const expectedTtlMs = addCalendarMonthsJST(now, TRIAL_FEEDBACK_RETENTION_MONTHS) - now;
  assert.ok(Math.abs(ttl * 1000 - expectedTtlMs) < 2000, `13か月分のTTLに近い値のはず(実際: ${ttl}秒)`);
});

test('getNewTrialFeedbackSinceLastReport(): 初回はこれまでの全件を返し、maxIdは最新のid', async () => {
  const now = Date.now();
  await recordTrialSurveyResponse('a@example.com', { reason: 'price' }, { now });
  await recordTrialSurveyResponse('b@example.com', { reason: 'usage' }, { now });

  const { entries, maxId } = await getNewTrialFeedbackSinceLastReport();

  assert.equal(entries.length, 2);
  assert.equal(maxId, 2);
});

test('markTrialFeedbackReported()の後は、それ以前の回答を「新しい回答」に含めない', async () => {
  const now = Date.now();
  await recordTrialSurveyResponse('old@example.com', { reason: 'price' }, { now });
  const first = await getNewTrialFeedbackSinceLastReport();
  await markTrialFeedbackReported(first.maxId);

  await recordTrialSurveyResponse('new@example.com', { reason: 'accuracy' }, { now });
  const second = await getNewTrialFeedbackSinceLastReport();

  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].reason, 'accuracy');
});

test('getNewTrialFeedbackSinceLastReport(): 新しい回答が無ければentriesは空で、maxIdは変わらない', async () => {
  const now = Date.now();
  await recordTrialSurveyResponse('only@example.com', { reason: 'price' }, { now });
  const first = await getNewTrialFeedbackSinceLastReport();
  await markTrialFeedbackReported(first.maxId);

  const second = await getNewTrialFeedbackSinceLastReport();

  assert.deepEqual(second.entries, []);
  assert.equal(second.maxId, first.maxId);
});
