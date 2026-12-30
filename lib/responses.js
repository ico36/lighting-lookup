// lib/responses.js
// プラン上限に達したときのエラーレスポンスボディを組み立てる。
//
// 【なぜ1箇所に集めるか】
// 検索回数(工程C)では api/analyze.js が429のボディを手組みしており、
// quotaFromReservation() を通っていなかったため、成功時の quota には
// unlimited / remaining があるのに429の quota には無い、という形の食い違いが
// 生まれた。フロント側はその差を吸収する分岐を持つ羽目になっている。
// 上限系のボディはこのファイルの関数だけが組み立て、ハンドラ側では手組みしない。
//
// quota オブジェクト自体の形は lib/quota.js の buildQuota() が唯一の出所。
// ここはその外側の封筒（error コード・利用者向けメッセージ）だけを担当する。

import { quotaFromReservation } from './quota';
import { trialQuotaFromReservation, buildTrialQuotaResponse } from './trialQuota';

/**
 * 検索回数が上限に達したときの429ボディ。
 *
 * 【message はフォールバック】ブラウザはこの文言を表示しない。public/index.html の
 * 429ハンドラは quota だけを取り込み、renderQuota() が quota.used / limit / resetAt
 * から「検索回数が上限に達しました（2/2回）。次回のリセットは9月11日です。」を
 * 組み立てて専用領域に出す。ここの固定文言は、回数を組み立てられない場合や
 * ブラウザ以外からエンドポイントを叩いたときに、コードだけが返る状態を避けるためのもの。
 *
 * quota.resetAt はミリ秒エポックのまま返す（日付の整形はフロント側の責務。
 * 端末のタイムゾーン設定に関わらずJSTで表示するため、public/index.html の
 * formatQuotaResetDate() で Asia/Tokyo 固定にしている）。
 *
 * @param {object} reservation reserveSearch() の戻り値（allowed: false のもの）
 * @param {{plan: string}} limits requireAuthWithPlan() が返す limits
 * @param {{active: true, estimatedEndAt: number, normalSearchLimit: number}|null} [campaign] requireAuthWithPlan() が返す campaign
 */
export function quotaExceededBody(reservation, limits, campaign) {
  return {
    error: 'quota_exceeded',
    message: '検索回数が上限に達しました。',
    quota: quotaFromReservation(reservation, limits, campaign),
  };
}

/**
 * 保存できる案件数が上限に達したときの403ボディ。
 *
 * 【403であって429ではない】検索回数は請求期間が変われば自動的に戻るため429
 * （Retry可能）が妥当だが、案件数は時間で回復しない。利用者が案件を失注・
 * キャンセルにするか上位プランへ変更しない限り空かないので、resetAt に相当する
 * 値も持たない。フロントはHTTPステータスではなく error === 'case_limit_exceeded'
 * で分岐すること（403は他の理由でも返るため）。
 *
 * 利用者向けの文言はフロント側で組み立てる（サーバーは値だけを返す）。
 * quota 側と同じく、ハンドラでボディを手組みしないこと。
 *
 * @param {{plan: string, used: number, limit: number}} args
 */
export function caseLimitExceededBody({ plan, used, limit }) {
  return {
    error: 'case_limit_exceeded',
    limits: { plan, used, limit },
  };
}

/**
 * プラン限定機能(lib/featureCampaigns.js)を、許可されていないプランで使おうとしたときの
 * 403ボディ。
 *
 * 【limitsキーを使わない理由】caseLimitExceededBody() の limits は
 * { plan, used, limit }(件数の上限とその消費量)という別の性質のデータで、キー名を
 * 揃えると混同しやすい。この関数が返すのは「その機能を使えるプランかどうか」だけなので、
 * 中身の形も別にしてある。
 *
 * 【messageに具体的なプラン名を含めない理由】工程E-1の決定(識別子→日本語名の対応表を
 * コードに持たない。利用者に見せるプラン表示名はStripeのProduct名を使う)に沿い、
 * ここでは「上位プラン」という抽象的な言い方に留める。具体的なプラン名の表示は
 * アップグレードモーダル側(Stripeから取得したProduct名を使う経路)に委ねる。
 *
 * @param {{featureKey: string}} args
 */
export function featureRestrictedBody({ featureKey }) {
  return {
    error: 'feature_restricted',
    feature: featureKey,
    message: 'この機能は上位プランでご利用いただけます。',
  };
}

// ===== 無料お試し(lib/trialQuota.js)の上限・障害時のボディ =====
// 個人の上限・全体の上限・確認できない障害は、契約者向け(quotaExceededBody)とは
// 別のerrorコードにする(決定事項。フロント側が原因を区別して案内を出し分ける
// ため、お試し固有のコードを契約者向けの'quota_exceeded'と混ぜない)。

/**
 * 個人の上限(検索5回・詳細調査5回、どちらも同じ形)に達したときの429ボディ。
 * reserveTrialAction()がreason:'INDIVIDUAL_LIMIT'を返した場合に使う。
 *
 * @param {{used?: number, limit?: number}} reservation
 */
export function trialIndividualLimitExceededBody(reservation) {
  return {
    error: 'trial_limit_exceeded',
    message: '無料お試しの回数を使い切りました。引き続きご利用になる場合はお申し込みへお進みください。',
    quota: trialQuotaFromReservation(reservation),
  };
}

/**
 * 全体(1日50回、検索+詳細調査の合算、既定値)の上限に達したときの429ボディ。
 * 個人の回数は減らさない(決定事項)ため、quotaは現在値を読み直して返す
 * (reserveTrialAction()はこの場合、個人側の増分をロールバック済みでused/limitを
 * 持たないため)。
 *
 * @param {string} email
 */
export async function trialDailyLimitExceededBody(email) {
  return {
    error: 'trial_daily_limit_exceeded',
    message: '本日のお試しの上限に達しました。明日またお試しください。',
    quota: await buildTrialQuotaResponse(email),
  };
}

/**
 * お試しの回数を確認できなかったとき(TrialQuotaUnavailableError)の503ボディ。
 * 契約者のフェイルオープン(lib/quota.jsの「数えない・ブロックしない」)とは逆に、
 * お試しはフェイルクローズ(止める)する方針のため、この場合は検索自体を実行しない。
 */
export function trialQuotaUnavailableBody() {
  return {
    error: 'trial_quota_unavailable',
    message: 'ただいま確認処理が混み合っています。しばらく時間をおいて再度お試しください',
  };
}

/**
 * 無料お試しの当日の失敗(使える結果が返らなかった回数、検索・詳細調査合算)が
 * 1日10回(lib/trialQuota.jsのTRIAL_DAILY_FAILURE_LIMIT_VALUE)に達したときの
 * 429ボディ。reserveTrialSearch()/reserveTrialDetail()を呼ぶ前に弾くため、
 * 個人・全体どちらの回数も消費していない(quotaキー自体を持たない)。
 */
export function trialFailureLimitExceededBody() {
  return {
    error: 'trial_failure_limit_exceeded',
    message: '検索に失敗する状態が続いたため、本日はご利用を停止しています。明日またお試しください。',
  };
}
