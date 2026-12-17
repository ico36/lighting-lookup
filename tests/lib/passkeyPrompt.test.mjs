// tests/lib/passkeyPrompt.test.mjs
// lib/passkeyPrompt.jsの表示可否ルール(未記録→表示、1回目の「今はしない」から
// 30日後に2回目を表示、2回目以降は表示しない)を検証する。「30日経過」は実時間を
// 待たず、fakes/redis.mjsのredis/redisKeyを直接使ってlastDismissedAtを過去の
// 時刻に書き換えてシミュレートする(tests/lib/contractStats.test.mjsと同じ手法)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { shouldShowPasskeyPrompt, recordPasskeyPromptDismissal } from '../../lib/passkeyPrompt.js';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';

const EMAIL = 'prompt-tester@example.com';
const THIRTY_ONE_DAYS_MS = 1000 * 60 * 60 * 24 * 31;
const TWENTY_NINE_DAYS_MS = 1000 * 60 * 60 * 24 * 29;

beforeEach(() => {
  __resetFakeRedis();
});

test('一度も「今はしない」を押していなければ表示する(初回)', async () => {
  assert.equal(await shouldShowPasskeyPrompt(EMAIL), true);
});

test('1回目の「今はしない」の直後は表示しない', async () => {
  await recordPasskeyPromptDismissal(EMAIL);
  assert.equal(await shouldShowPasskeyPrompt(EMAIL), false);
});

test('1回目の「今はしない」から29日後はまだ表示しない', async () => {
  await recordPasskeyPromptDismissal(EMAIL);
  await redis.set(redisKey('passkeyPrompt', EMAIL), {
    dismissCount: 1,
    lastDismissedAt: Date.now() - TWENTY_NINE_DAYS_MS,
  });

  assert.equal(await shouldShowPasskeyPrompt(EMAIL), false);
});

test('1回目の「今はしない」から31日後は2回目を表示する', async () => {
  await recordPasskeyPromptDismissal(EMAIL);
  await redis.set(redisKey('passkeyPrompt', EMAIL), {
    dismissCount: 1,
    lastDismissedAt: Date.now() - THIRTY_ONE_DAYS_MS,
  });

  assert.equal(await shouldShowPasskeyPrompt(EMAIL), true);
});

test('2回目の「今はしない」の直後は表示しない', async () => {
  await recordPasskeyPromptDismissal(EMAIL);
  await redis.set(redisKey('passkeyPrompt', EMAIL), {
    dismissCount: 1,
    lastDismissedAt: Date.now() - THIRTY_ONE_DAYS_MS,
  });
  await recordPasskeyPromptDismissal(EMAIL);

  assert.equal(await shouldShowPasskeyPrompt(EMAIL), false);
});

test('2回目の「今はしない」からどれだけ経っても、以降は表示しない', async () => {
  await redis.set(redisKey('passkeyPrompt', EMAIL), {
    dismissCount: 2,
    lastDismissedAt: Date.now() - THIRTY_ONE_DAYS_MS * 12, // 約1年前
  });

  assert.equal(await shouldShowPasskeyPrompt(EMAIL), false);
});

test('recordPasskeyPromptDismissal()はdismissCountを2で頭打ちにする(3回目以降呼ばれても増え続けない)', async () => {
  await recordPasskeyPromptDismissal(EMAIL);
  await recordPasskeyPromptDismissal(EMAIL);
  await recordPasskeyPromptDismissal(EMAIL);

  const state = await redis.get(redisKey('passkeyPrompt', EMAIL));
  assert.equal(state.dismissCount, 2);
});
