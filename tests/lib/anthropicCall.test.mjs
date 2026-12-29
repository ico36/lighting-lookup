// tests/lib/anthropicCall.test.mjs
// lib/anthropicCall.js のテスト。api/analyze.js・api/product-detail.jsが共通で
// 使うAnthropic呼び出し本体(pause_turnの継続・応答が完結していない場合の
// 自動1回やり直し・全体の時間予算によるタイムアウト)を検証する
// (2026-12-29発覚の不具合の追加対策)。
//
// globalThis.fetchを直接差し替える方式はtests/api/analyze.test.mjsと同じ。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { callAnthropicWithRetry, MINIMUM_CALL_BUDGET_MS } from '../../lib/anthropicCall.js';

const REAL_FETCH = globalThis.fetch;

function okResponse(data) {
  return { ok: true, status: 200, json: async () => data };
}

function errorResponse(status, data) {
  return { ok: false, status, json: async () => data };
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

const BASE_ARGS = {
  messages: [{ role: 'user', content: 'ABC-123の後継器を調べて' }],
  system: 'system prompt',
  maxTokens: 3000,
  maxWebSearchUses: 8,
  logPrefix: '[test]',
};

test('1回目で完結した使える結果は、やり直しせずそのまま成功を返す', async () => {
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.retried, false);
  assert.equal(callCount, 1);
});

test('pause_turn: 公式ドキュメントどおり、assistantの内容をそのまま次のmessagesに積んで継続する', async () => {
  const calls = [];
  let callCount = 0;
  globalThis.fetch = async (url, options) => {
    callCount++;
    const body = JSON.parse(options.body);
    calls.push(body.messages);
    if (callCount === 1) {
      return okResponse({
        content: [{ type: 'text', text: '途中まで' }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    }
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 80 } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, true);
  assert.equal(callCount, 2, 'pause_turn後にもう1回呼ばれるはず');
  assert.equal(result.continuations, 1);
  // 2回目のmessagesは、1回目のmessages+pausedなassistantの内容がそのまま積まれているはず
  assert.equal(calls[1].length, 2);
  assert.deepEqual(calls[1][0], BASE_ARGS.messages[0]);
  assert.equal(calls[1][1].role, 'assistant');
  assert.deepEqual(calls[1][1].content, [{ type: 'text', text: '途中まで' }]);
});

test('応答が完結していない(JSONを取り出せない)場合、1回だけ自動でやり直す', async () => {
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    if (callCount === 1) {
      return okResponse({ content: [{ type: 'text', text: '{"a":1' }], stop_reason: 'max_tokens', usage: { input_tokens: 100, output_tokens: 3000 } });
    }
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.retried, true);
  assert.equal(callCount, 2, '1回だけやり直すはず(2回目で成功したら3回目は呼ばない)');
});

test('やり直しても応答が完結しない場合は、2回で諦めて失敗を返す(回数は呼び出し元が1回分しか数えない設計)', async () => {
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    return okResponse({ content: [{ type: 'text', text: '壊れたJSON' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'unusable');
  assert.equal(result.attempts, 2);
  assert.equal(callCount, 2, '3回目はやらないはず');
});

test('Anthropicがエラーを返した場合(http_error)はやり直さない', async () => {
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    return errorResponse(500, { error: { message: 'boom' } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'http_error');
  assert.equal(result.attempts, 1);
  assert.equal(callCount, 1, 'http_errorはやり直さないはず(決定事項)');
});

test('残り時間がMINIMUM_CALL_BUDGET_MS未満のときは新たに呼び出さず、timeoutとして扱う(やり直しもしない)', async () => {
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    return okResponse({ content: [{ type: 'text', text: '{"a":1' }], stop_reason: 'max_tokens', usage: {} }); // 完結していない
  };

  // totalTimeBudgetMsをMINIMUM_CALL_BUDGET_MS未満にして、1回目の呼び出し自体が
  // timeout判定になる状況を作る。
  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: MINIMUM_CALL_BUDGET_MS - 1000 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(callCount, 0, '残り時間が足りないので1回も呼ばないはず');
});

test('fetch自体がAbortErrorを投げた場合はtimeoutとして扱い、例外を外へ投げない', async () => {
  globalThis.fetch = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'timeout');
});

test('fetch自体が本当のネットワーク例外(AbortError以外)を投げた場合は、呼び出し元に例外を伝える', async () => {
  globalThis.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };

  await assert.rejects(() => callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 }), /ENOTFOUND/);
});

test('ログにメールアドレス・画像・入力内容を一切含めない(stop_reason・所要時間・web_search回数・トークン数のみ)', async () => {
  globalThis.fetch = async () =>
    okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 }, });

  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await callAnthropicWithRetry({
      ...BASE_ARGS,
      messages: [{ role: 'user', content: '秘密の型番XYZ-999、現場メモ:個人情報を含む文章' }],
      totalTimeBudgetMs: 60000,
    });
  } finally {
    console.log = originalLog;
  }

  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /XYZ-999/);
  assert.doesNotMatch(logs[0], /個人情報/);
  assert.match(logs[0], /outcome=success/);
  assert.match(logs[0], /stopReason=end_turn/);
  assert.match(logs[0], /outputTokens=50/);
});
