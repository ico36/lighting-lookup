// lib/anthropicResult.js
// api/analyze.js・api/product-detail.js が、Anthropicからの200応答を実際に
// 「使える結果」として扱ってよいかを判定する。
//
// 【なぜ必要か】Anthropicの/v1/messagesは、応答が不完全な場合でもHTTPレベルでは
// 200(response.ok)を返す。max_tokensで本文が途中で切れた場合(stop_reason:
// 'max_tokens')や、web_search等のサーバー側ツールが応答の続きを求めて一旦止まった
// 場合(stop_reason: 'pause_turn')はどちらも200だが、実際のcontentはJSONとして
// 完結していないことがある。これまでapi/analyze.js・api/product-detail.jsは
// response.okしか見ておらず、この場合もそのまま200を返して検索回数を消費して
// いた(画面側のJSON解析(public/index.htmlのextractJSON())が後から失敗して
// 「失敗」と表示されるのに、回数だけ戻らない不具合の原因。2026-12-29発覚)。
//
// 【判定基準】画面側のextractJSON()と同じアルゴリズムで実際にJSONを取り出せるかを
// 試す(「画面側と同じ基準」)。加えて、たまたま打ち切り位置で中括弧の対応が揃って
// しまう可能性への保険として、stop_reasonが明確に「打ち切られた」ことを示す値
// (max_tokens・pause_turn・refusal)の場合も使える結果とみなさない。
// 「end_turnだけ許可」にしない理由は、stop_reasonを指定しない既存のテストダブル
// (tests/api/analyze.test.mjs等)を壊さないため。未知の値・未指定は許可する。

const TRUNCATED_STOP_REASONS = new Set(['max_tokens', 'pause_turn', 'refusal']);

export class UnusableAnthropicResponseError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'UnusableAnthropicResponseError';
    if (cause) this.cause = cause;
  }
}

// public/index.htmlのextractJSON()と同じアルゴリズム(意図的に複製。フロントは
// npmパッケージ・ビルドステップを使わない方針のため、lib/からのimportはできない)。
function extractJSON(raw) {
  const stripped = raw.replace(/```json|```/g, '');
  const start = stripped.indexOf('{');
  if (start === -1) throw new Error('JSON not found');

  let depth = 0;
  for (let i = start; i < stripped.length; i++) {
    if (stripped[i] === '{') depth++;
    if (stripped[i] === '}') depth--;
    if (depth === 0) {
      return JSON.parse(stripped.slice(start, i + 1));
    }
  }
  throw new Error('JSON not properly closed');
}

/**
 * @param {object} data Anthropic /v1/messages の200応答本体
 * @returns {{ result: object, raw: string }}
 * @throws {UnusableAnthropicResponseError}
 */
export function extractUsableResult(data) {
  if (TRUNCATED_STOP_REASONS.has(data?.stop_reason)) {
    throw new UnusableAnthropicResponseError(
      `stop_reasonが${data?.stop_reason}のため、応答が完結していません`
    );
  }

  const content = Array.isArray(data?.content) ? data.content : [];
  const raw = content.map((block) => block?.text || '').join('');

  try {
    const result = extractJSON(raw);
    return { result, raw };
  } catch (err) {
    throw new UnusableAnthropicResponseError(`応答からJSONを取り出せませんでした: ${err.message}`, { cause: err });
  }
}
