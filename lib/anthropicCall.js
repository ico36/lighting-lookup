// lib/anthropicCall.js
//
// api/analyze.js・api/product-detail.jsが共通で使う、Anthropic呼び出しの本体
// (pause_turnの継続・応答が完結していない場合の自動1回やり直し・全体の時間
// 予算に基づくタイムアウト)。2026-12-29に発覚した「検索に時間がかかって
// 失敗したのに回数が減ったままになる」不具合の追加対策として、根本原因
// (max_tokensの打ち切り・web_searchの繰り返しによるpause_turn)に直接対応する。
//
// 【全体の時間予算(deadlineMs)で管理する理由】
// pause_turnの継続・応答が完結しない場合のやり直しは、どちらも「もう1回
// Anthropicを呼ぶ」処理のため、個々の呼び出しに固定のタイムアウト秒数を
// 割り当てると、合計がすぐにVercelのmaxDurationを超えてしまう。代わりに
// 呼び出し開始時刻を起点にした共通の締め切り(deadlineMs)を1つだけ持ち、
// 毎回「残り時間」をそのままAbortControllerのタイムアウトに使う。これにより
// 何度呼び出しを重ねても合計の時間が締め切りを超えることはない。
//
// 【ログに残す内容】stop_reason・所要時間・web_search回数・やり直し回数・
// 入出力トークン数・キャッシュの書き込み/読み出し量・概算費用のみ。
// メールアドレス・画像・型番・現場メモ等の入力内容は一切ログに出さない
// (呼び出し元からも渡していない)。
//
// 【やり直し(retry)は「応答が完結していない」場合だけ】Anthropic自体が
// エラーを返した場合(http_error)やタイムアウト(timeout)はやり直さない
// (決定事項。前者は再送しても同じ結果になりやすく、後者は既に時間予算の
// 大半を使っている)。
//
// 【プロンプトキャッシュ(2026-12-29 段階1)】
// system(型番専門家としての指示文)と、tools配列の最後(web_search)の両方に
// cache_control を付ける。
//   - systemへの付与: 同じ指示文を使う他の検索でも、1時間以内ならキャッシュ
//     読み出し価格(入力の0.1倍)で再利用できる(公式ドキュメント「Prompt
//     caching」)。
//   - toolsへの付与: Anthropic公式ドキュメント「Server tool results are
//     cached automatically」の対象になるための前提条件
//     (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching#server-tool-results-are-cached-automatically)。
//     「cache_controlが1つも無いリクエストは、この自動キャッシュの対象に
//     ならない」と明記されており、pause_turnでの継続やweb_searchを繰り返す
//     1ターンの中で、既に読んだ検索結果を毎回フル価格で読み直していたのが
//     2026-12-29に確認した高額請求(1回約90円)の主因だった。cache_controlを
//     1つでも置けば、この自動キャッシュ(既定5分TTL、呼び出し元では変更不可)
//     が効くようになる。
const SYSTEM_PROMPT_CACHE_TTL = '1h'; // システムプロンプト自体は複数の検索で使い回されるため1時間
const TOOL_DEFINITION_CACHE_TTL = '1h'; // tools配列自体は小さいが、同じ理由で1時間にしておく

// 【段階2: 絞り込み機能付きWeb検索ツール・max_usesの切り替え(環境変数)】
// web_search_20260209以降は検索結果をcode execution経由で絞り込んでから
// コンテキストに入れるため、トークン使用量を削減できる(公式ドキュメント
// 「Dynamic filtering」https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#dynamic-filtering)。
// ただしZDR対象外になる仕様変更を伴うため、既定(未設定)は段階1と同じ
// web_search_20250305のままにし、ANTHROPIC_WEB_SEARCH_TOOL_VERSIONを
// 明示的に設定したときだけ切り替える(Preview環境限定で比較するため)。
// 同様にANTHROPIC_WEB_SEARCH_MAX_USESで、呼び出し元(api/analyze.js・
// api/product-detail.js)が渡すmaxWebSearchUsesを上書きできるようにする。
const DEFAULT_WEB_SEARCH_TOOL_VERSION = '20250305';
const ALLOWED_WEB_SEARCH_TOOL_VERSIONS = new Set(['20250305', '20260209', '20260318']);

function resolveWebSearchToolVersion() {
  const raw = process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION;
  if (typeof raw !== 'string') return DEFAULT_WEB_SEARCH_TOOL_VERSION;
  const trimmed = raw.trim();
  return ALLOWED_WEB_SEARCH_TOOL_VERSIONS.has(trimmed) ? trimmed : DEFAULT_WEB_SEARCH_TOOL_VERSION;
}

function resolveMaxWebSearchUses(defaultValue) {
  const raw = process.env.ANTHROPIC_WEB_SEARCH_MAX_USES;
  if (typeof raw !== 'string') return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return defaultValue; // 負数・小数・数字以外は無視
  const value = Number(trimmed);
  return value > 0 ? value : defaultValue; // 0は無視
}

import { extractUsableResult, UnusableAnthropicResponseError } from './anthropicResult';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-sonnet-4-6';

// Claude Sonnet 4.6の価格(2026-12-29時点、公式ドキュメント
// https://platform.claude.com/docs/en/about-claude/pricing の表より。
// USD/1Mトークン)。費用のログ出力はあくまで概算で、実際の請求額は
// Anthropicコンソールを正とする。
const PRICE_PER_MTOK_USD = {
  input: 3,
  cacheWrite5m: 3.75,
  cacheWrite1h: 6,
  cacheRead: 0.3,
  output: 15,
};
const PRICE_PER_WEB_SEARCH_USD = 0.01;

/**
 * usageオブジェクトとweb_search回数から概算費用(USD)を計算する。
 * cache_creationの内訳(5分/1時間)が無いレスポンス(キャッシュ未使用等)でも
 * 落ちないようにフォールバックする。
 */
function estimateCostUsd(usage, webSearchUses) {
  if (!usage) return null;
  const input = usage.input_tokens || 0;
  const write5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? usage.cache_creation_input_tokens ?? 0;
  const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens || 0;
  const output = usage.output_tokens || 0;
  return (
    (input * PRICE_PER_MTOK_USD.input +
      write5m * PRICE_PER_MTOK_USD.cacheWrite5m +
      write1h * PRICE_PER_MTOK_USD.cacheWrite1h +
      read * PRICE_PER_MTOK_USD.cacheRead +
      output * PRICE_PER_MTOK_USD.output) /
      1e6 +
    (webSearchUses || 0) * PRICE_PER_WEB_SEARCH_USD
  );
}

// pause_turnでの継続は「送られてきたassistantの内容をそのまま次のmessagesに
// 積んで再送する」(Anthropic公式ドキュメント「pause_turn stop reason」の方法)。
// 無制限に続けると時間予算を使い切ってしまうため、1ターンあたりの継続回数にも
// 上限を設ける(いずれにせよdeadlineMsの方が先に効くことがほとんどだが、
// 二重の歯止め)。
const MAX_PAUSE_TURN_CONTINUATIONS = 3;

// この時間(ミリ秒)未満しか残っていない場合、新たにAnthropicを呼び出さない
// (中途半端な残り時間で呼んでも完了する見込みが薄く、呼び出し自体が無駄になる)。
export const MINIMUM_CALL_BUDGET_MS = 15000;

/**
 * pause_turnを含む1ターンを完走させる。fetch自体の例外(AbortError含む)は
 * ここで吸収し、戻り値のoutcome:'timeout'で表現する(呼び出し元に例外を
 * 伝播させない。ネットワーク断等の本当に予期しない例外のみ投げ直す)。
 */
async function runTurn({ messages, system, maxTokens, tools, deadlineMs }) {
  let currentMessages = messages;
  let continuations = 0;
  let webSearchUses = 0;
  let lastUsage = null;

  for (;;) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < MINIMUM_CALL_BUDGET_MS) {
      return { outcome: 'timeout', continuations, webSearchUses, usage: lastUsage };
    }

    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), remainingMs);
    let response;
    try {
      response = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: maxTokens,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral', ttl: SYSTEM_PROMPT_CACHE_TTL } }],
          messages: currentMessages,
          tools,
        }),
        signal: abortController.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        return { outcome: 'timeout', continuations, webSearchUses, usage: lastUsage };
      }
      throw err; // ネットワーク例外等は呼び出し元(api/analyze.js等)に伝える
    } finally {
      clearTimeout(timeoutId);
    }

    const data = await response.json();
    if (!response.ok) {
      return { outcome: 'http_error', status: response.status, data, continuations, webSearchUses, usage: lastUsage };
    }

    webSearchUses += data.usage?.server_tool_use?.web_search_requests || 0;
    lastUsage = data.usage || lastUsage;

    // pause_turn: 公式ドキュメントどおり、paused状態のassistantの内容を
    // そのまま次のmessagesに積んで再送する(新しいuserメッセージは追加しない)。
    if (data.stop_reason === 'pause_turn' && continuations < MAX_PAUSE_TURN_CONTINUATIONS) {
      continuations++;
      currentMessages = [...currentMessages, { role: 'assistant', content: data.content }];
      continue;
    }

    return { outcome: 'completed', data, continuations, webSearchUses, usage: lastUsage };
  }
}

function resolveAttempt(attempt) {
  if (attempt.outcome === 'timeout') {
    return {
      success: false,
      reason: 'timeout',
      webSearchUses: attempt.webSearchUses,
      usage: attempt.usage,
      continuations: attempt.continuations,
    };
  }
  if (attempt.outcome === 'http_error') {
    return {
      success: false,
      reason: 'http_error',
      status: attempt.status,
      data: attempt.data,
      webSearchUses: attempt.webSearchUses,
      usage: attempt.usage,
      continuations: attempt.continuations,
    };
  }
  // completed: response.okだったが、使える結果かどうかはここで初めて判定する
  // (lib/anthropicResult.js。stop_reasonの打ち切り判定もここに含まれる)。
  try {
    extractUsableResult(attempt.data);
  } catch (err) {
    if (!(err instanceof UnusableAnthropicResponseError)) throw err;
    return {
      success: false,
      reason: 'unusable',
      data: attempt.data,
      stopReason: attempt.data.stop_reason,
      webSearchUses: attempt.webSearchUses,
      usage: attempt.usage,
      continuations: attempt.continuations,
    };
  }
  return {
    success: true,
    data: attempt.data,
    stopReason: attempt.data.stop_reason,
    webSearchUses: attempt.webSearchUses,
    usage: attempt.usage,
    continuations: attempt.continuations,
  };
}

/**
 * @param {{
 *   messages: Array<object>,
 *   system: string,
 *   maxTokens: number,
 *   maxWebSearchUses: number,
 *   totalTimeBudgetMs: number,
 *   logPrefix: string,
 *   now?: number,
 * }} args
 * @returns {Promise<
 *   | { success: true, data: object, attempts: number, retried: boolean, stopReason: string, webSearchUses: number, durationMs: number, usage: object|null }
 *   | { success: false, reason: 'timeout'|'unusable'|'http_error', status?: number, data?: object, attempts: number, retried: boolean, stopReason?: string, webSearchUses: number, durationMs: number, usage: object|null }
 * >}
 */
export async function callAnthropicWithRetry({
  messages,
  system,
  maxTokens,
  maxWebSearchUses,
  totalTimeBudgetMs,
  logPrefix,
  now = Date.now(),
}) {
  const startedAt = now;
  const deadlineMs = now + totalTimeBudgetMs;
  const webSearchToolVersion = resolveWebSearchToolVersion();
  const resolvedMaxWebSearchUses = resolveMaxWebSearchUses(maxWebSearchUses);
  // cache_controlはtools配列の最後のツールに置く(公式ドキュメント
  // 「cache_control on tool definitions」。今はツールが1つだけなのでこれが
  // 最後でもある)。このマーカーが無いと、ターン内でのweb_search結果の
  // 自動キャッシュ(ファイル冒頭コメント参照)が一切効かない。
  const tools = [
    {
      type: `web_search_${webSearchToolVersion}`,
      name: 'web_search',
      max_uses: resolvedMaxWebSearchUses,
      cache_control: { type: 'ephemeral', ttl: TOOL_DEFINITION_CACHE_TTL },
    },
  ];

  let attempts = 1;
  let retried = false;
  let result = resolveAttempt(await runTurn({ messages, system, maxTokens, tools, deadlineMs }));

  // 応答が完結していない(reason:'unusable')場合だけ、残り時間があれば1回だけ
  // やり直す(決定事項)。やり直しても検索回数の消費は呼び出し元が1回分しか
  // 数えない(reserve/releaseは呼び出し元の責務でこの関数は一切触れない)。
  if (!result.success && result.reason === 'unusable' && deadlineMs - Date.now() >= MINIMUM_CALL_BUDGET_MS) {
    retried = true;
    attempts = 2;
    result = resolveAttempt(await runTurn({ messages, system, maxTokens, tools, deadlineMs }));
  }

  const durationMs = Date.now() - startedAt;
  const costUsd = estimateCostUsd(result.usage, result.webSearchUses);
  const cacheWrite5m = result.usage?.cache_creation?.ephemeral_5m_input_tokens ?? result.usage?.cache_creation_input_tokens ?? '-';
  const cacheWrite1h = result.usage?.cache_creation?.ephemeral_1h_input_tokens ?? '-';
  const cacheRead = result.usage?.cache_read_input_tokens ?? '-';

  console.log(
    `${logPrefix} outcome=${result.success ? 'success' : 'failure'} reason=${result.success ? '-' : result.reason} ` +
      `toolVersion=${webSearchToolVersion} maxUses=${resolvedMaxWebSearchUses} ` +
      `attempts=${attempts} retried=${retried} stopReason=${result.stopReason || '-'} durationMs=${durationMs} ` +
      `pauseTurnContinuations=${result.continuations ?? '-'} webSearchUses=${result.webSearchUses ?? '-'} ` +
      `inputTokens=${result.usage?.input_tokens ?? '-'} cacheWrite5m=${cacheWrite5m} cacheWrite1h=${cacheWrite1h} ` +
      `cacheRead=${cacheRead} outputTokens=${result.usage?.output_tokens ?? '-'} ` +
      `costUsd=${costUsd === null ? '-' : costUsd.toFixed(4)}`
  );

  return { ...result, attempts, retried, durationMs, costUsd };
}
