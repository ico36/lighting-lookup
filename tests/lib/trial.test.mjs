// tests/lib/trial.test.mjs
// lib/trial.js の単体テスト。お試し記録(trial:{email})・索引(trial:index)・
// Gmail「+」対策(trial:canonical:{...})の読み書きを対象にする。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  TRIAL_SEARCH_LIMIT,
  TRIAL_CASE_LIMIT,
  TRIAL_RETENTION_DAYS,
  TRIAL_PLAN_LIMITS,
  TRIAL_INDEX_KEY,
  trialCanonicalKey,
  getTrialRecord,
  createPendingTrial,
  confirmTrial,
  markTrialConverted,
  isTrialCanonicalEmailUsed,
} from '../../lib/trial.js';
import { __resetFakeRedis, __getTTLSeconds, redis, redisKey } from '../support/fakes/redis.mjs';

beforeEach(() => {
  __resetFakeRedis();
});

test('TRIAL_PLAN_LIMITSはplan:trial・5回・5件・30日', () => {
  assert.deepEqual(TRIAL_PLAN_LIMITS, {
    plan: 'trial',
    searchLimit: TRIAL_SEARCH_LIMIT,
    caseLimit: TRIAL_CASE_LIMIT,
    retentionDays: TRIAL_RETENTION_DAYS,
  });
  assert.equal(TRIAL_SEARCH_LIMIT, 5);
  assert.equal(TRIAL_CASE_LIMIT, 5);
  assert.equal(TRIAL_RETENTION_DAYS, 30);
});

// --- createPendingTrial() ---

test('createPendingTrial(): 初回はstatus:pending・confirmedAt:nullで作られ、30日のTTLが付く', async () => {
  const email = 'pending@example.com';
  const now = Date.now();
  const record = await createPendingTrial(email, { now });

  assert.deepEqual(record, { status: 'pending', createdAt: now, confirmedAt: null });
  assert.deepEqual(await getTrialRecord(email), record);

  const ttl = __getTTLSeconds(redisKey('trial', email));
  assert.ok(ttl !== null);
  assert.ok(Math.abs(ttl - 60 * 60 * 24 * 30) <= 2, `30日前後のはずが${ttl}秒だった`);
});

test('createPendingTrial(): 再送要求(2回目)でもcreatedAtは最初の値のまま変わらない(統計の月揃えのため)', async () => {
  const email = 'resend@example.com';
  const firstNow = Date.now() - 60_000;
  await createPendingTrial(email, { now: firstNow });

  const secondNow = Date.now();
  const record = await createPendingTrial(email, { now: secondNow });

  assert.equal(record.createdAt, firstNow, 'createdAtは最初の要求時刻のまま');
  const ttl = __getTTLSeconds(redisKey('trial', email));
  assert.ok(Math.abs(ttl - 60 * 60 * 24 * 30) <= 2, 'TTLは再送時刻から数え直されるはず');
});

// --- confirmTrial() ---

test('confirmTrial(): status:confirmedになり、TTLが外れ、trial:indexに追加される', async () => {
  const email = 'confirm@example.com';
  const createdAt = Date.now() - 1000;
  await createPendingTrial(email, { now: createdAt });

  const confirmedAt = Date.now();
  const record = await confirmTrial(email, { now: confirmedAt });

  assert.deepEqual(record, { status: 'confirmed', createdAt, confirmedAt });
  assert.equal(__getTTLSeconds(redisKey('trial', email)), null, 'TTLは外れているはず');
  assert.deepEqual(await redis.smembers(TRIAL_INDEX_KEY), [email]);
});

test('confirmTrial(): 元のpending記録が無い(TTL切れ等)場合は、呼ばれた時刻をcreatedAtにする', async () => {
  const email = 'no-pending@example.com';
  const now = Date.now();
  const record = await confirmTrial(email, { now });

  assert.deepEqual(record, { status: 'confirmed', createdAt: now, confirmedAt: now });
});

// --- markTrialConverted() ---

test('markTrialConverted(): confirmed状態からのみconvertedへ進む', async () => {
  const email = 'convert@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);

  const record = await markTrialConverted(email);
  assert.equal(record.status, 'converted');

  const stored = await getTrialRecord(email);
  assert.equal(stored.status, 'converted');
});

test('markTrialConverted(): pendingのままではconvertedに進まない(決定事項1)', async () => {
  const email = 'pending-not-converted@example.com';
  await createPendingTrial(email);

  const result = await markTrialConverted(email);
  assert.equal(result, null);

  const stored = await getTrialRecord(email);
  assert.equal(stored.status, 'pending', 'pendingのまま変化しないはず');
});

test('markTrialConverted(): 記録が無ければ何もしない', async () => {
  const result = await markTrialConverted('no-record@example.com');
  assert.equal(result, null);
});

test('markTrialConverted(): 既にconvertedの場合はべき等(そのまま返す)', async () => {
  const email = 'already-converted@example.com';
  await createPendingTrial(email);
  await confirmTrial(email);
  const first = await markTrialConverted(email);

  const second = await markTrialConverted(email);
  assert.equal(second.status, 'converted');
  assert.equal(second.convertedAt, first.convertedAt);
});

// --- Gmail「+」対策 ---

test('trialCanonicalKey(): gmail.comの「+」以降を除いたキーを組み立てる', () => {
  const key = trialCanonicalKey('Foo+trial@Gmail.com');
  assert.equal(key, redisKey('trial', 'canonical', 'foo@gmail.com'));
});

test('trialCanonicalKey(): googlemail.comも対象ドメイン', () => {
  const key = trialCanonicalKey('foo+1@googlemail.com');
  assert.equal(key, redisKey('trial', 'canonical', 'foo@googlemail.com'));
});

test('trialCanonicalKey(): gmail以外のドメインは対象外(null)', () => {
  assert.equal(trialCanonicalKey('foo+1@example.com'), null);
});

test('trialCanonicalKey(): 不正な形式(@が無い等)はnull', () => {
  assert.equal(trialCanonicalKey('not-an-email'), null);
});

test('isTrialCanonicalEmailUsed(): 未使用ならfalse、使用済み(別の+違いで確定済み)ならtrue', async () => {
  const email = 'foo+2@gmail.com';
  assert.equal(await isTrialCanonicalEmailUsed(email), false);

  await redis.set(trialCanonicalKey(email), '1');
  assert.equal(await isTrialCanonicalEmailUsed(email), true);
});

test('isTrialCanonicalEmailUsed(): 対象外ドメインは常にfalse', async () => {
  assert.equal(await isTrialCanonicalEmailUsed('foo+1@example.com'), false);
});
