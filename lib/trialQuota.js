// lib/trialQuota.js
// 無料お試しの回数管理(検索・詳細調査)。lib/quota.jsとは意図的に別実装にする。
//
// 【lib/quota.jsを流用しない理由】lib/quota.jsのisCountable()はperiod(請求期間)が
// 無い場合「カウントしない・ブロックしない」(=無制限)を返す設計(ファイル冒頭コメント
// 参照)。お試しには請求期間という概念が無いため、素朴にreserveSearch({email,
// limits, period: null})を呼ぶと、意図せず無制限お試しになってしまう。
//
// 【フェイルオープンにしない】lib/quota.js・lib/subscription.jsはRedis/Stripe障害時
// にいずれも「数えない/止めない」フェイルオープンだが(現場の電気工事士を止めない
// ための意図的な設計、各ファイルの冒頭コメント参照)、お試しは契約の無い利用者が
// 対象のため同じ考え方を適用しない。回数を確認できない(Redisエラー)場合は
// TrialQuotaUnavailableErrorを投げて止める(フェイルクローズ、決定事項)。
//
// 【検索と詳細調査は別カウンタ】api/product-detail.js(後継器の詳細調査)は
// api/analyze.js(型番検索)の5回とは共有しない、独立した5回までの枠にする
// (決定事項)。全体の1日50回の上限(JST日付単位)にはどちらも合算して数える。
//
// 【全体の上限で止まったときに個人の回数を減らさない】個人の枠を先にINCRしてから
// 全体の枠をINCRし、全体側で上限超過・エラーのいずれであっても、先にINCRした
// 個人側をDECRで戻す。個人の枠を使い切ったことにせず、次の機会にそのまま使える
// ようにするため(決定事項)。
//
// Redisキー:
//   trial:quota:search:{email} ... 検索の累計使用回数。TTLなし(お試し全体の
//     寿命に合わせて6か月後の自動削除に委ねる。lib/ownerDeletion.jsの対応は
//     別工程)。
//   trial:quota:detail:{email} ... 詳細調査の累計使用回数。同上。
//   trial:quota:daily:{YYYY-MM-DD(JST)} ... 全トライアル利用者合算の当日の
//     使用回数(検索+詳細調査)。日付が変わればキー自体が変わるため、その日の
//     終わり+猶予でTTLを付けて自然に片付ける。
//   trial:failcount:{YYYY-MM-DD(JST)}:{email} ... 検索・詳細調査どちらかで
//     「使える結果が返らなかった」失敗(api/analyze.js・api/product-detail.jsの
//     lib/anthropicCall.jsがretryしても解決しなかった場合のみ)の当日の回数。
//     検索・詳細調査で分けない(どちらも同じAPI代がかかるため合算)。

import { redis, redisKey } from './redis';
import { jstDateOnlyString, jstDateOnlyToEpochMs } from './dateMath';
import { TRIAL_SEARCH_LIMIT, TRIAL_DETAIL_LIMIT } from './trial';

const DEFAULT_TRIAL_DAILY_LIMIT = 50;
const DAILY_COUNTER_GRACE_SECONDS = 60 * 60; // 1時間(日付境界のタイムゾーンのわずかなズレに対する猶予)

// 1日あたりの失敗回数の上限(決定事項)。お試しの人が失敗を繰り返して
// Anthropic API代だけがかかるのを防ぐ。契約者には適用しない
// (呼び出し元がisTrialのときだけ使う)。
const TRIAL_DAILY_FAILURE_LIMIT = 10;

export class TrialQuotaUnavailableError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'TrialQuotaUnavailableError';
    if (cause) this.cause = cause;
  }
}

/**
 * 1日50回(既定値)の上限。環境変数TRIAL_DAILY_SEARCH_LIMITで変更できる
 * (正の整数のみ有効。未設定・不正値は既定の50)。
 */
export function getTrialDailyLimit() {
  const raw = process.env.TRIAL_DAILY_SEARCH_LIMIT;
  if (typeof raw !== 'string') return DEFAULT_TRIAL_DAILY_LIMIT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_TRIAL_DAILY_LIMIT;
  const value = Number(trimmed);
  return value > 0 ? value : DEFAULT_TRIAL_DAILY_LIMIT;
}

function individualKey(type, email) {
  return redisKey('trial', 'quota', type, email);
}

function dailyKey(now) {
  return redisKey('trial', 'quota', 'daily', jstDateOnlyString(now));
}

function limitForType(type) {
  return type === 'search' ? TRIAL_SEARCH_LIMIT : TRIAL_DETAIL_LIMIT;
}

async function incr(key) {
  try {
    return await redis.incr(key);
  } catch (err) {
    throw new TrialQuotaUnavailableError(`[trialQuota] ${key} のカウント取得に失敗しました`, { cause: err });
  }
}

// デクリメントの失敗はログのみに留める(既にブロック判定は確定しており、ここが
// 失敗してもカウンタが1多いまま残るだけ。lib/quota.jsのreleaseSearch()と同じ方針)。
async function safeDecr(key) {
  try {
    await redis.decr(key);
  } catch (err) {
    console.warn(`[trialQuota] ${key} のカウンタ復元に失敗しました:`, err);
  }
}

/**
 * 1回分の枠を確保する(Anthropicを呼ぶ直前に呼ぶこと)。
 *
 * @param {{email: string, type: 'search'|'detail', now?: number}} args
 * @returns {Promise<{allowed: boolean, reason?: 'INDIVIDUAL_LIMIT'|'DAILY_LIMIT', individualCounted: boolean, dailyCounted: boolean, used?: number, limit?: number, dailyUsed?: number, dailyLimit?: number}>}
 */
export async function reserveTrialAction({ email, type, now = Date.now() }) {
  const limit = limitForType(type);
  const key = individualKey(type, email);

  const used = await incr(key);
  if (used > limit) {
    await safeDecr(key);
    return { allowed: false, reason: 'INDIVIDUAL_LIMIT', individualCounted: false, dailyCounted: false, used: limit, limit };
  }

  const dKey = dailyKey(now);
  const dailyLimit = getTrialDailyLimit();

  let dailyUsed;
  try {
    dailyUsed = await incr(dKey);
  } catch (err) {
    // 全体の枠を確認できなかった。個人側は確保できていたので戻す
    // (「全体の上限で止まったときは個人の回数を減らさない」=ネットで変化なしにする)。
    await safeDecr(key);
    throw err;
  }

  if (dailyUsed === 1) {
    const endOfDayMs = jstDateOnlyToEpochMs(jstDateOnlyString(now), { endOfDay: true });
    const ttlSeconds = Math.max(1, Math.ceil((endOfDayMs - now) / 1000)) + DAILY_COUNTER_GRACE_SECONDS;
    try {
      await redis.expire(dKey, ttlSeconds);
    } catch (err) {
      console.warn(`[trialQuota] ${dKey} の有効期限設定に失敗しました(キーが残り続けます):`, err);
    }
  }

  if (dailyUsed > dailyLimit) {
    await safeDecr(dKey);
    await safeDecr(key); // 個人の回数を減らさない(決定事項)
    return { allowed: false, reason: 'DAILY_LIMIT', individualCounted: false, dailyCounted: false, dailyUsed: dailyLimit, dailyLimit };
  }

  return { allowed: true, individualCounted: true, dailyCounted: true, used, limit, dailyUsed, dailyLimit };
}

/**
 * 確保した枠を返す。Anthropic呼び出し等が失敗して処理が成立しなかったときに呼ぶ。
 * individualCounted/dailyCountedがfalseの場合は何もしない
 * (reserveTrialAction()がそもそも確保していないため)。
 *
 * @param {{email: string, type: 'search'|'detail', individualCounted: boolean, dailyCounted: boolean, now?: number}} args
 */
export async function releaseTrialAction({ email, type, individualCounted, dailyCounted, now = Date.now() }) {
  if (individualCounted) {
    await safeDecr(individualKey(type, email));
  }
  if (dailyCounted) {
    await safeDecr(dailyKey(now));
  }
}

export async function reserveTrialSearch(email) {
  return reserveTrialAction({ email, type: 'search' });
}

export async function releaseTrialSearch(email, reservation) {
  return releaseTrialAction({ email, type: 'search', ...reservation });
}

export async function reserveTrialDetail(email) {
  return reserveTrialAction({ email, type: 'detail' });
}

export async function releaseTrialDetail(email, reservation) {
  return releaseTrialAction({ email, type: 'detail', ...reservation });
}

function failureKey(email, now) {
  return redisKey('trial', 'failcount', jstDateOnlyString(now), email);
}

/**
 * 当日の失敗回数が上限(10回、決定事項)に達しているか。api/analyze.js・
 * api/product-detail.jsがreserve*()を呼ぶ前(=Anthropicを呼ぶ前)に確認する。
 *
 * 【読み取り失敗時はブロックしない】ここでRedisが読めない場合、直後の
 * reserveTrialSearch()/reserveTrialDetail()が同じRedisにアクセスして
 * フェイルクローズ(TrialQuotaUnavailableError)するため、この関数自身を
 * フェイルクローズにする必要はない(二重にブロックする理由が無い)。
 */
export async function isTrialFailureBlocked(email, { now = Date.now() } = {}) {
  let count;
  try {
    const raw = await redis.get(failureKey(email, now));
    count = Number(raw) || 0;
  } catch (err) {
    console.warn(`[trialQuota] ${email} の失敗回数確認に失敗しました。ブロックせずに通します:`, err);
    return false;
  }
  return count >= TRIAL_DAILY_FAILURE_LIMIT;
}

/**
 * 検索・詳細調査のいずれかで「使える結果が返らなかった」(lib/anthropicCall.jsが
 * やり直しても解決しなかった場合のみ。やり直しで成功した分は呼ばない)失敗を
 * 1回記録する。失敗の記録自体が失敗してもログのみに留める(release系と同じ方針。
 * 上限判定が1日分ずれる程度の実害に留まる)。
 */
export async function recordTrialFailure(email, { now = Date.now() } = {}) {
  const key = failureKey(email, now);
  try {
    const count = await redis.incr(key);
    if (count === 1) {
      const endOfDayMs = jstDateOnlyToEpochMs(jstDateOnlyString(now), { endOfDay: true });
      const ttlSeconds = Math.max(1, Math.ceil((endOfDayMs - now) / 1000)) + DAILY_COUNTER_GRACE_SECONDS;
      await redis.expire(key, ttlSeconds);
    }
  } catch (err) {
    console.warn(`[trialQuota] ${email} の失敗回数の記録に失敗しました:`, err);
  }
}

export const TRIAL_DAILY_FAILURE_LIMIT_VALUE = TRIAL_DAILY_FAILURE_LIMIT;

/**
 * 現在の使用状況を読むだけ(カウントは増やさない)。ログイン直後・画面復帰時の
 * 「残り○回」表示用。
 *
 * @param {string} email
 * @returns {Promise<{search: {used: number, limit: number, remaining: number}, detail: {used: number, limit: number, remaining: number}}>}
 */
export async function peekTrialQuota(email) {
  let searchUsedRaw;
  let detailUsedRaw;
  try {
    [searchUsedRaw, detailUsedRaw] = await Promise.all([
      redis.get(individualKey('search', email)),
      redis.get(individualKey('detail', email)),
    ]);
  } catch (err) {
    throw new TrialQuotaUnavailableError('[trialQuota] 使用状況の取得に失敗しました', { cause: err });
  }

  const searchUsed = Math.min(Number(searchUsedRaw) || 0, TRIAL_SEARCH_LIMIT);
  const detailUsed = Math.min(Number(detailUsedRaw) || 0, TRIAL_DETAIL_LIMIT);

  return {
    search: { used: searchUsed, limit: TRIAL_SEARCH_LIMIT, remaining: Math.max(0, TRIAL_SEARCH_LIMIT - searchUsed) },
    detail: { used: detailUsed, limit: TRIAL_DETAIL_LIMIT, remaining: Math.max(0, TRIAL_DETAIL_LIMIT - detailUsed) },
  };
}

/**
 * lib/quota.jsのbuildQuota()と同じ形({plan, unlimited, used, limit, remaining,
 * campaign})でトライアルの検索回数を返す。api/reset-password.js(登録完了直後の
 * 自動ログイン)・api/_auth.jsのfinalizeSessionLogin()(2日目以降の通常ログイン)の
 * 両方が同じ形を使うため、組み立てをここに1箇所にまとめる。resetAtは無い
 * (トライアルには請求期間が無いため)。
 *
 * @param {string} email
 * @returns {Promise<{plan: 'trial', unlimited: false, used: number, limit: number, remaining: number, campaign: null}>}
 */
export async function buildTrialQuotaResponse(email) {
  const { search } = await peekTrialQuota(email);
  return trialQuotaFromCounts(search);
}

function trialQuotaFromCounts({ used, limit }) {
  return {
    plan: 'trial',
    unlimited: false,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    campaign: null,
  };
}

/**
 * lib/quota.jsのquotaFromReservation()と同じ考え方。reserveTrialAction()の
 * 戻り値(used/limitを含む)からそのままquotaの形を組み立てる。個人の上限に
 * 達した場合(reason:'INDIVIDUAL_LIMIT')は、reservation.used/limitが既に
 * 「上限と同じ値」になっているため、改めてRedisを読み直さずに済む
 * (api/analyze.js・api/product-detail.jsの成功時・個人上限到達時の両方で使う)。
 *
 * 全体の上限(reason:'DAILY_LIMIT')の場合はreservationにused/limitが無い
 * (個人側は変化していないため)。呼び出し側がbuildTrialQuotaResponse()で
 * 現在値を読み直すこと。
 *
 * @param {{used?: number, limit?: number}} reservation
 */
export function trialQuotaFromReservation(reservation) {
  return trialQuotaFromCounts({ used: reservation.used, limit: reservation.limit });
}
