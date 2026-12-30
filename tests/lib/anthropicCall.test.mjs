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
  delete process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION;
  delete process.env.ANTHROPIC_WEB_SEARCH_MAX_USES;
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  delete process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION;
  delete process.env.ANTHROPIC_WEB_SEARCH_MAX_USES;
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

// ===== Web検索ツール版・max_usesの環境変数切り替え(2026-12-29 段階2) =====

test('環境変数未設定なら段階1と同じweb_search_20250305・呼び出し元のmaxWebSearchUsesのまま', async () => {
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  const tool = sentBody.tools[0];
  assert.equal(tool.type, 'web_search_20250305');
  assert.equal(tool.max_uses, 8);
});

test('web_searchツールは常にweb_search_20250305を使う(段階2で試した絞り込み機能付き版は不採用。ファイル冒頭コメント参照)', async () => {
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(sentBody.tools[0].type, 'web_search_20250305');
});

test('ANTHROPIC_WEB_SEARCH_MAX_USESを設定すると、呼び出し元のmaxWebSearchUsesより優先する', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '5';
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 }); // 呼び出し元はmaxWebSearchUses:8のまま

  assert.equal(sentBody.tools[0].max_uses, 5);
});

test('ANTHROPIC_WEB_SEARCH_MAX_USESが不正な値(0・負数・数字以外)なら、呼び出し元のmaxWebSearchUsesのまま', async () => {
  for (const invalid of ['0', '-1', 'abc', '']) {
    process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = invalid;
    let sentBody;
    globalThis.fetch = async (url, options) => {
      sentBody = JSON.parse(options.body);
      return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
    };
    await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });
    assert.equal(sentBody.tools[0].max_uses, 8, `invalid=${JSON.stringify(invalid)}`);
  }
});

test('max_usesを環境変数で変えても、cache_controlは変わらず両方(system・tools)に付く', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '3';
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.deepEqual(sentBody.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(sentBody.tools[0].cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('max_usesを環境変数で変えても、残り時間が足りなければ呼び出さずtimeoutになる(時間切れの扱いは変わらない)', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '3';
  let callCount = 0;
  globalThis.fetch = async () => {
    callCount++;
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: {} });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: MINIMUM_CALL_BUDGET_MS - 1000 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(callCount, 0);
});

test('max_usesを環境変数で変えても、pause_turnの続きを公式の方法(assistantの内容をそのまま積む)で受け取る', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '3';
  const bodies = [];
  let callCount = 0;
  globalThis.fetch = async (url, options) => {
    callCount++;
    bodies.push(JSON.parse(options.body));
    if (callCount === 1) {
      return okResponse({ content: [{ type: 'text', text: '途中' }], stop_reason: 'pause_turn', usage: { input_tokens: 100, output_tokens: 50 } });
    }
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 80 } });
  };

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(result.success, true);
  assert.equal(callCount, 2);
  assert.equal(bodies[1].tools[0].type, 'web_search_20250305');
  assert.equal(bodies[1].tools[0].max_uses, 3, '継続リクエストでもmax_usesは変わらないはず');
  assert.deepEqual(bodies[1].messages[1], { role: 'assistant', content: [{ type: 'text', text: '途中' }] });
});

test('max_usesを環境変数で変えても、応答が完結していなければ1回だけ自動でやり直す(回数は呼び出し元が1回分しか数えない設計)', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '3';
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
  assert.equal(callCount, 2);
});

// ===== プロンプトキャッシュ(2026-12-29 段階1) =====

test('systemは公式ドキュメントどおりcache_control付きのブロック配列として送る(文字列のまま送らない)', async () => {
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.ok(Array.isArray(sentBody.system), 'systemは配列であるはず(文字列のままだとcache_controlを置けない)');
  assert.equal(sentBody.system.length, 1);
  assert.equal(sentBody.system[0].type, 'text');
  assert.equal(sentBody.system[0].text, BASE_ARGS.system);
  assert.deepEqual(sentBody.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('tools配列の最後(web_search)にもcache_controlを付ける(ターン内でのweb_search結果の自動キャッシュの前提条件)', async () => {
  let sentBody;
  globalThis.fetch = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  const lastTool = sentBody.tools[sentBody.tools.length - 1];
  assert.deepEqual(lastTool.cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('pause_turnの継続リクエストにも、毎回cache_control付きのsystem/toolsを送る', async () => {
  const bodies = [];
  let callCount = 0;
  globalThis.fetch = async (url, options) => {
    callCount++;
    bodies.push(JSON.parse(options.body));
    if (callCount === 1) {
      return okResponse({ content: [{ type: 'text', text: '途中' }], stop_reason: 'pause_turn', usage: { input_tokens: 100, output_tokens: 50 } });
    }
    return okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 80 } });
  };

  await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.ok(Array.isArray(body.system));
    assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(body.tools[body.tools.length - 1].cache_control, { type: 'ephemeral', ttl: '1h' });
  }
});

test('概算費用(costUsd)は、通常の入力・出力・web_search回数だけでも計算できる(キャッシュ未使用時)', async () => {
  globalThis.fetch = async () =>
    okResponse({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } });

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  // input 1Mtok*$3 + output 1Mtok*$15 = $18、web_searchは無し
  assert.ok(Math.abs(result.costUsd - 18) < 0.001, `costUsd=${result.costUsd}`);
});

test('概算費用(costUsd)は、キャッシュの書き込み(5分/1時間)・読み出しの単価も反映する', async () => {
  globalThis.fetch = async () =>
    okResponse({
      content: [{ type: 'text', text: '{}' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
        cache_read_input_tokens: 1_000_000,
      },
    });

  const result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });

  // 5分書込$3.75 + 1時間書込$6 + 読出$0.3 = $10.05
  assert.ok(Math.abs(result.costUsd - 10.05) < 0.001, `costUsd=${result.costUsd}`);
});

test('タイムアウト時は、ログのcostUsdを0円や"-"にせず「不明・課金されている可能性あり」と明記する(「課金されない」という推測は使わない)', async () => {
  globalThis.fetch = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };

  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));
  let result;
  try {
    result = await callAnthropicWithRetry({ ...BASE_ARGS, totalTimeBudgetMs: 60000 });
  } finally {
    console.log = originalLog;
  }

  assert.equal(result.success, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /costUsd=unknown\(timeout, may have been billed\)/);
  assert.doesNotMatch(logs[0], /costUsd=0\.0000/, '0円だと誤読される表記を出してはいけない');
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
