// lib/trial.js
// 無料お試し(メールアドレスのみ・クレジットカード登録なし・型番検索5回まで)の
// データアクセス層。「確定(confirm)」の判定ロジック(Stripeで有効な契約が無いことの
// 確認・使い回し対策の各チェック)自体はここでは扱わない。ここにあるのは
// 「お試し記録・索引・Gmail「+」対策の読み書き」だけ(lib/otp.js・lib/passwordStore.js
// と同じ、保存とロジックを分ける考え方)。
//
// Redisキー:
//   trial:{email}  ... { status: 'pending'|'confirmed'|'converted', createdAt,
//                        confirmedAt: number|null }
//     - pending: お試し登録を要求しただけ(確認メール送信済み)。パスワード未設定。
//       30日のTTLを付ける(確認せず放置された記録を自動的に片付け、同じメール
//       アドレスでの再登録を妨げないため)。
//     - confirmed: パスワードを設定し、お試しを開始した状態。TTLは付けない
//       (6か月後の自動削除(lib/ownerDeletion.js)に委ねる)。
//     - converted: お試し後に契約した状態(trial:{email}自体は維持。決定事項の
//       「お試し中の検索回数は契約後に引き継がない」はlib/trialQuota.jsの
//       カウンタが別キーであることで自動的に満たされる)。
//   trial:index    ... SET。削除走査(lib/ownerDeletion.js)用。confirmTrial()の
//                       タイミング(登録完了時)でのみ追加する。pendingのままの
//                       メールアドレスは含めない(30日TTLで自然に消えるため)。
//   trial:canonical:{canonicalLocal}@{domain} ... Gmail「+」エイリアス対策。
//                       書き込みはパスワード確定時(api/reset-password.jsの
//                       トライアル分岐)が行う。ここでは読み取り(確認)のみ扱う。

import { redis, redisKey } from './redis';

export const TRIAL_SEARCH_LIMIT = 5;
export const TRIAL_DETAIL_LIMIT = 5;
export const TRIAL_CASE_LIMIT = 5;
export const TRIAL_RETENTION_DAYS = 30;

// lib/subscription.jsのDEFAULT_PLAN_LIMITS等と同じ形(plan/searchLimit/caseLimit/
// retentionDays)。お試しはStripeのPriceを持たないため、ここに固定値として持つ
// (lib/subscription.jsのFALLBACK_RETENTION_DAYS_SAFE_NETと同じ「安全弁的な固定値」
// という位置づけ。プランの数値を基本的にコードに書かない方針の意図的な例外)。
export const TRIAL_PLAN_LIMITS = Object.freeze({
  plan: 'trial',
  searchLimit: TRIAL_SEARCH_LIMIT,
  caseLimit: TRIAL_CASE_LIMIT,
  retentionDays: TRIAL_RETENTION_DAYS,
});

const PENDING_TTL_SECONDS = 60 * 60 * 24 * 30; // 30日

export const TRIAL_INDEX_KEY = redisKey('trial', 'index');

// Gmailの「+」エイリアス対策の対象ドメイン。Googleはgmail.com・googlemail.comの
// どちらでも同じ受信箱に届く(エイリアスドメイン)。他ドメインは「+」が正規の別
// アドレスとして運用されている場合もあり得るため対象にしない(決定事項)。
const PLUS_ALIAS_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function trialKey(email) {
  return redisKey('trial', email);
}

/**
 * Gmail「+」エイリアス対策用の正規化キーを組み立てる。対象ドメイン
 * (gmail.com/googlemail.com)以外、またはメール形式として不正な場合はnullを返す
 * (呼び出し側は「対策の対象外」として扱うこと)。
 *
 * @param {string} email
 * @returns {string|null}
 */
export function trialCanonicalKey(email) {
  const normalized = String(email || '').trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0) return null;

  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (!PLUS_ALIAS_DOMAINS.has(domain)) return null;

  const canonicalLocal = local.split('+')[0];
  if (!canonicalLocal) return null;

  return redisKey('trial', 'canonical', `${canonicalLocal}@${domain}`);
}

/**
 * 現在のお試し記録を返す。無ければnull。
 */
export async function getTrialRecord(email) {
  return redis.get(trialKey(email));
}

/**
 * Gmail「+」エイリアス対策のキーが既に(別の確定済みお試しによって)使われているか。
 * 対象外ドメインの場合は常にfalse。
 */
export async function isTrialCanonicalEmailUsed(email) {
  const key = trialCanonicalKey(email);
  if (!key) return false;
  return !!(await redis.get(key));
}

/**
 * お試し登録を要求した時点(確認メール送信時)の記録を作る/作り直す。
 * 既にpendingの記録がある場合(確認メールの再送要求)は、TTLだけ新しい要求時刻
 * から数え直す(確認メールを送った月と統計の月がズレないよう、createdAtは
 * 最初の要求時刻のまま変えない。lib/trialStats.jsが全項目をcreatedAtの月に
 * 揃える前提のため、決定事項5)。
 *
 * confirmed/convertedの記録を上書きしてはいけない(呼び出し側が事前に
 * getTrialRecord()で確認し、pending以外には呼ばないこと)。
 */
export async function createPendingTrial(email, { now = Date.now() } = {}) {
  const existing = await getTrialRecord(email);
  const createdAt = existing?.createdAt ?? now;
  const record = { status: 'pending', createdAt, confirmedAt: null };
  await redis.set(trialKey(email), record, { ex: PENDING_TTL_SECONDS });
  return record;
}

/**
 * パスワード設定が完了し、お試しを開始した状態にする。TTLを外し(以後は
 * 6か月後の自動削除に委ねる)、trial:indexにも登録する(削除走査の対象に含める
 * ための唯一の追加経路)。
 *
 * createdAtは元のpending記録のものを引き継ぐ(統計の月揃え(lib/trialStats.js)が
 * 「確認メールを送った月」で揃うようにするため)。pending記録が既にTTL切れ等で
 * 無い場合は、このconfirmTrial()が呼ばれた時刻をcreatedAtとして扱う。
 */
export async function confirmTrial(email, { now = Date.now() } = {}) {
  const existing = await getTrialRecord(email);
  const createdAt = existing?.createdAt ?? now;
  const record = { status: 'confirmed', createdAt, confirmedAt: now };

  await redis
    .pipeline()
    .set(trialKey(email), record)
    .sadd(TRIAL_INDEX_KEY, email)
    .exec();

  return record;
}

/**
 * お試し後に契約が成立したことを記録する。既存の記録がconfirmed(実際に
 * お試しを開始した状態)の場合のみ'converted'へ進める。pending(パスワード未設定の
 * まま)や記録自体が無い場合は何もしない(決定事項:「pendingというだけでは
 * 確定しない」。pendingのまま契約した人は、単なる新規契約者として扱われる)。
 * 既にconvertedの場合もそのまま返す(べき等)。
 *
 * @returns {Promise<object|null>} 更新後の記録。対象外の場合はnull
 */
export async function markTrialConverted(email, { now = Date.now() } = {}) {
  const existing = await getTrialRecord(email);
  if (!existing) return null;
  if (existing.status === 'converted') return existing;
  if (existing.status !== 'confirmed') return null;

  const record = { ...existing, status: 'converted', convertedAt: now };
  await redis.set(trialKey(email), record);
  return record;
}
