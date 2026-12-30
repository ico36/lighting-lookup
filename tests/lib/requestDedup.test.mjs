// tests/lib/requestDedup.test.mjs
// lib/requestDedup.js のテスト。api/analyze.js が同じ検索操作(requestId)を
// 二重に数えないための仕組み(claimRequestSlot/completeRequestSlot/
// failRequestSlot)を検証する(2026-12-29発覚の不具合の修正の一部)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  claimRequestSlot,
  completeRequestSlot,
  failRequestSlot,
  isValidRequestId,
  RequestIdMismatchError,
} from '../../lib/requestDedup.js';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';

const EMAIL = 'requestdedup-test@example.com';

beforeEach(() => {
  __resetFakeRedis();
});

test('isValidRequestId(): UUID等の形式を許可し、不正な値は拒否する', () => {
  assert.equal(isValidRequestId('a1b2c3d4-e5f6-7890-abcd-ef1234567890'), true);
  assert.equal(isValidRequestId(''), false);
  assert.equal(isValidRequestId(undefined), false);
  assert.equal(isValidRequestId(null), false);
  assert.equal(isValidRequestId(123), false);
  assert.equal(isValidRequestId('a'.repeat(101)), false);
  assert.equal(isValidRequestId('不正:文字'), false);
});

test('claimRequestSlot(): 新規IDは"proceed"を返す', async () => {
  const result = await claimRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-1',
    contentPayload: { modelNum: 'ABC' },
  });
  assert.equal(result.action, 'proceed');
});

test('completeRequestSlot()で保存した結果は、同じID・同じ内容での再claimで"use_cached"になる(二重消費を防ぐ)', async () => {
  const contentPayload = { modelNum: 'ABC' };
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-2', contentPayload });
  await completeRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-2',
    contentPayload,
    responseBody: { ok: true },
  });

  const result = await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-2', contentPayload });
  assert.equal(result.action, 'use_cached');
  assert.deepEqual(result.responseBody, { ok: true });
});

test('claimRequestSlot(): 同じIDで別の内容が来るとRequestIdMismatchErrorを投げる(IDの使い回し防止)', async () => {
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-3', contentPayload: { modelNum: 'ABC' } });

  await assert.rejects(
    () =>
      claimRequestSlot({
        kind: 'analyze',
        email: EMAIL,
        requestId: 'req-3',
        contentPayload: { modelNum: 'XYZ' }, // 別の内容
      }),
    RequestIdMismatchError
  );
});

test('claimRequestSlot(): 先着がin_progressのまま終わらない場合、待っても"still_processing"を返す(新たにAnthropicを呼ばせない)', async () => {
  const contentPayload = { modelNum: 'ABC' };
  const first = await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-4', contentPayload });
  assert.equal(first.action, 'proceed'); // completeRequestSlot()を呼ばない(先着が処理中のまま)

  const second = await claimRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-4',
    contentPayload,
    pollIntervalMs: 1, // テストを速くするための上書き(本番の既定値はそのまま)
    maxPollAttempts: 3,
  });
  assert.equal(second.action, 'still_processing');
});

test('claimRequestSlot(): in_progress中に先着がdoneになれば、待っていた側も"use_cached"を受け取る', async () => {
  const contentPayload = { modelNum: 'ABC' };
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-5', contentPayload });

  // 2回目のポーリング中に先着が完了する様子を模す(1回目のpollで見てからcompleteする)。
  setTimeout(() => {
    completeRequestSlot({
      kind: 'analyze',
      email: EMAIL,
      requestId: 'req-5',
      contentPayload,
      responseBody: { ok: 'done-while-waiting' },
    });
  }, 5);

  const second = await claimRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-5',
    contentPayload,
    pollIntervalMs: 10,
    maxPollAttempts: 5,
  });
  assert.equal(second.action, 'use_cached');
  assert.deepEqual(second.responseBody, { ok: 'done-while-waiting' });
});

test('failRequestSlot(): 記録を削除し、次の同じIDでの試行を新規として扱えるようにする', async () => {
  const contentPayload = { modelNum: 'ABC' };
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-6', contentPayload });
  await failRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-6' });

  const retry = await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-6', contentPayload });
  assert.equal(retry.action, 'proceed', '失敗後は記録が残っていないので新規として進めるはず');
});

test('画像は保存しない(contentHashのみを比較に使い、responseBodyには元のimagesを含めない設計を確認する)', async () => {
  const contentPayload = { modelNum: 'ABC', images: ['base64-dummy-image-data'] };
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-7', contentPayload });
  await completeRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-7',
    contentPayload,
    responseBody: { ok: true }, // images自体はresponseBodyに含めない(呼び出し側の責務)
  });

  const result = await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-7', contentPayload });
  assert.equal(result.action, 'use_cached');
  assert.deepEqual(result.responseBody, { ok: true });
  assert.ok(!JSON.stringify(result).includes('base64-dummy-image-data'), '画像の中身がそのまま残っていないはず');
});

test('kindが異なれば同じrequestId・同じ内容でも別の記録として扱う(検索と詳細調査の混線防止)', async () => {
  const contentPayload = { modelNum: 'ABC' };
  await claimRequestSlot({ kind: 'analyze', email: EMAIL, requestId: 'req-8', contentPayload });
  await completeRequestSlot({
    kind: 'analyze',
    email: EMAIL,
    requestId: 'req-8',
    contentPayload,
    responseBody: { ok: 'analyze' },
  });

  const detailResult = await claimRequestSlot({ kind: 'detail', email: EMAIL, requestId: 'req-8', contentPayload });
  assert.equal(detailResult.action, 'proceed', 'kindが違えば別の枠として新規に進めるはず');
});
