// lib/requestDedup.js
// api/analyze.js(型番検索)が、同じ検索操作を二重に数えないための共通の仕組み。
//
// 【背景】通信が切れた直後の自動再送(fetchWithRetry)や、画面側が応答を
// 受け取れないまま再度同じ操作を送ってしまった場合、Anthropicへの呼び出しと
// 回数の消費が重複する恐れがある(2026-12-29発覚の不具合の修正の一部)。画面側が
// 検索ごとに生成する一意のID(requestId)をもとに、同じ利用者・同じ内容・同じ
// requestIdのリクエストが短時間に複数回届いても、実際のAnthropic呼び出しと
// 回数の消費を1回に抑える。
//
// 【in_progressの扱い】先着のリクエストが処理中(in_progress)に、同じrequestIdの
// 別リクエスト(通信切れの再送等)が重なって届いた場合、新たにAnthropicを呼ばず、
// 先着の結果が出るのを短時間だけ待って確認し直す(POLL_INTERVAL_MS x
// MAX_POLL_ATTEMPTS)。それでも終わっていなければ、呼び出し側(api/analyze.js)に
// 「処理中」を伝え、画面側が少し待ってから同じ内容・同じrequestIdで再度
// 問い合わせる。
//
// 【「別の内容で同じIDを使い回せない」の実現方法】requestIdを発行した時点の
// リクエスト内容のハッシュ(contentHash)を記録し、以後同じIDで内容が違う
// リクエストが来たら拒否する(RequestIdMismatchError)。画像そのものは保存せず、
// ハッシュのみを一時的に比較に使う。
//
// 【10分保存・失敗時は残さない】成功(done)した結果だけDONE_TTL_SECONDS(10分)
// 保存し、再送時にAnthropicを呼び直さず・回数を再度消費せずにそのまま返せる
// ようにする。失敗した場合はfailRequestSlot()でキー自体を削除し、次の試行
// (同じIDでの再試行を含む)をまっさらな状態からやり直せるようにする(回数は
// 失敗時に呼び出し側が別途releaseするため、ここに残す必要がない)。
//
// 【Redis障害時の扱い】この仕組みはあくまで二重計上を避けるための補助であり、
// 回数の確保・フェイルオープン/フェイルクローズの方針(lib/quota.js・
// lib/trialQuota.js)そのものではない。claimRequestSlot()内のRedis呼び出しが
// 失敗した場合は、重複排除をスキップしてそのまま通す(proceed)。Redisが
// 本当に使えない状況であれば、この直後に呼ばれるreserveSearch()/
// reserveTrialSearch()側の既存の方針(フェイルオープン/フェイルクローズ)が
// そのまま効く。
//
// Redisキー: reqDedup:{kind}:{email}:{requestId} ... { status: 'in_progress'|'done',
//   contentHash, responseBody(doneのみ) }

import crypto from 'crypto';
import { redis, redisKey } from './redis';

const DONE_TTL_SECONDS = 10 * 60; // 10分(決定事項)
// api/analyze.js・api/product-detail.jsのmaxDuration(150秒。TOTAL_TIME_BUDGET_MS
// 120秒+前後の処理の余裕30秒)より長くする。短いと、正当なリクエストがまだ
// 処理中なのにこのin_progress印が先に消えてしまい、同じrequestIdでの再送が
// 「新規」として二重にAnthropicを呼んでしまう恐れがあるため。
const IN_PROGRESS_TTL_SECONDS = 160;
const POLL_INTERVAL_MS = 1000;
const MAX_POLL_ATTEMPTS = 5; // 待っても終わらなければ「処理中」を呼び出し側に伝える

export class RequestIdMismatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RequestIdMismatchError';
  }
}

// requestIdとして受け付ける文字種・長さ。UUID形式を想定しつつ、厳密な検証はしない
// (この値はRedisキーの一部になるだけで、コマンド注入等のセキュリティ上の懸念は
// ない。あくまで壊れたリクエストを静かに無視するための緩いバリデーション)。
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isValidRequestId(requestId) {
  return typeof requestId === 'string' && REQUEST_ID_PATTERN.test(requestId);
}

function dedupKey(kind, email, requestId) {
  return redisKey('reqDedup', kind, email, requestId);
}

function hashContent(contentPayload) {
  return crypto.createHash('sha256').update(JSON.stringify(contentPayload)).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {{kind: string, email: string, requestId: string, contentPayload: unknown}} args
 * @returns {Promise<
 *   | { action: 'use_cached', responseBody: object }
 *   | { action: 'still_processing' }
 *   | { action: 'proceed' }
 * >}
 * @throws {RequestIdMismatchError} 同じrequestIdが別の内容で既に使われている場合
 */
// pollIntervalMs/maxPollAttemptsはテストが実時間を待たずに済むようにするための
// 上書き(既定値は本番と同じ定数)。api/analyze.jsからの呼び出しでは渡さない。
export async function claimRequestSlot({
  kind,
  email,
  requestId,
  contentPayload,
  pollIntervalMs = POLL_INTERVAL_MS,
  maxPollAttempts = MAX_POLL_ATTEMPTS,
}) {
  const key = dedupKey(kind, email, requestId);
  const contentHash = hashContent(contentPayload);

  try {
    for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
      const claimed = await redis.set(
        key,
        { status: 'in_progress', contentHash },
        { nx: true, ex: IN_PROGRESS_TTL_SECONDS }
      );
      if (claimed) return { action: 'proceed' };

      // 既に同じIDのレコードがある(先着が処理中、または完了済み)。
      const record = await redis.get(key);
      if (!record) continue; // 失敗して片付いた直後等。もう一度自分で確保を試みる

      if (record.contentHash !== contentHash) {
        throw new RequestIdMismatchError(`[requestDedup] ${key} は別の内容で既に使用されています`);
      }
      if (record.status === 'done') {
        return { action: 'use_cached', responseBody: record.responseBody };
      }
      // in_progressのまま。最後の試行でなければ少し待ってもう一度確認する。
      if (attempt < maxPollAttempts - 1) await sleep(pollIntervalMs);
    }
    return { action: 'still_processing' };
  } catch (err) {
    if (err instanceof RequestIdMismatchError) throw err;
    console.warn(`[requestDedup] ${key} の確認に失敗しました。重複排除をスキップして続行します:`, err);
    return { action: 'proceed' };
  }
}

/** 成功した結果をDONE_TTL_SECONDS(10分)保存する。 */
export async function completeRequestSlot({ kind, email, requestId, contentPayload, responseBody }) {
  const key = dedupKey(kind, email, requestId);
  try {
    await redis.set(
      key,
      { status: 'done', contentHash: hashContent(contentPayload), responseBody },
      { ex: DONE_TTL_SECONDS }
    );
  } catch (err) {
    // 保存できなくても実害は無い(次に同じIDで来ても単に重複排除が効かず、
    // 通常どおりAnthropicを呼び直すだけ)。ログのみに留める。
    console.warn(`[requestDedup] ${key} の完了記録に失敗しました:`, err);
  }
}

/** 失敗した試行の記録を消し、次の試行(同じIDでの再試行を含む)をやり直せるようにする。 */
export async function failRequestSlot({ kind, email, requestId }) {
  const key = dedupKey(kind, email, requestId);
  try {
    await redis.del(key);
  } catch (err) {
    console.warn(`[requestDedup] ${key} の後始末に失敗しました:`, err);
  }
}
