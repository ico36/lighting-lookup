// tests/lib/passwordReset.test.mjs
// lib/passwordReset.js の単体テスト。無料お試し用のpurpose:'trial'
// (有効期限48時間)を含め、'initial'・'reset'・'trial'の3種を対象にする。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  createPasswordResetToken,
  consumePasswordResetToken,
  peekPasswordResetToken,
  PASSWORD_RESET_TOKEN_TTL_SECONDS_BY_PURPOSE,
} from '../../lib/passwordReset.js';
import { __resetFakeRedis, __getTTLSeconds, redisKey } from '../support/fakes/redis.mjs';

beforeEach(() => {
  __resetFakeRedis();
});

test('purpose:trialの既定TTLは48時間(60*60*48秒)', () => {
  assert.equal(PASSWORD_RESET_TOKEN_TTL_SECONDS_BY_PURPOSE.trial, 60 * 60 * 48);
});

test('purpose:trialでトークンを発行できる(initial/resetと同じ基盤を共有)', async () => {
  const email = 'trial-token@example.com';
  const rawToken = await createPasswordResetToken(email, { purpose: 'trial' });

  const peeked = await peekPasswordResetToken(rawToken);
  assert.deepEqual(peeked, { email, purpose: 'trial' });
});

test('purpose:trialのトークンはpexpireat相当で約48時間のTTLが付く', async () => {
  const email = 'trial-ttl@example.com';
  const rawToken = await createPasswordResetToken(email, { purpose: 'trial' });

  // peekで使うトークンハッシュキーのTTLを直接は読めないため、activeKey経由で
  // 同じex秒が設定されていることを確認する(createPasswordResetToken()は
  // tokenKey・activeKeyの両方に同じresolvedTtlSecondsを渡す実装)。
  const ttlSeconds = __getTTLSeconds(redisKey('pwreset', 'active', email));
  assert.ok(ttlSeconds !== null, 'TTLが設定されているはず');
  assert.ok(Math.abs(ttlSeconds - 60 * 60 * 48) <= 2, `48時間前後のはずが${ttlSeconds}秒だった`);
});

test('purpose:trialのトークンも1回消費すると無効になる(他のpurposeと同じ)', async () => {
  const email = 'trial-consume@example.com';
  const rawToken = await createPasswordResetToken(email, { purpose: 'trial' });

  const consumed = await consumePasswordResetToken(rawToken);
  assert.deepEqual(consumed, { email, purpose: 'trial' });

  const second = await consumePasswordResetToken(rawToken);
  assert.equal(second, null, '2回目は無効のはず');
});

test('未知のpurposeはエラーになる', async () => {
  await assert.rejects(
    () => createPasswordResetToken('x@example.com', { purpose: 'unknown' }),
    /purposeは'initial'・'reset'・'trial'のいずれか/
  );
});

test('同じアカウントでinitial発行後にtrialを発行すると、古いinitialトークンは無効になる(1本化)', async () => {
  const email = 'trial-replaces-initial@example.com';
  const initialToken = await createPasswordResetToken(email, { purpose: 'initial' });
  const trialToken = await createPasswordResetToken(email, { purpose: 'trial' });

  assert.equal(await consumePasswordResetToken(initialToken), null, '古いinitialトークンは無効化されているはず');
  assert.deepEqual(await consumePasswordResetToken(trialToken), { email, purpose: 'trial' });
});
