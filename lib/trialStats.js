// lib/trialStats.js
// 無料お試しの統計(匿名の月次集計)の書き込み。表示(経営統計ページ・週次メール)・
// アンケートは別工程(決定事項どおり工程14)で扱うため、ここでは集計の加算だけを扱う。
//
// 【数える項目】sent(確認メールを送った)・confirmed(登録完了=パスワード設定)・
// searched(1回以上検索した)・exhausted(5回使い切った)・converted(お試しの登録を
// 完了した人のうち契約した人。lib/trial.jsのmarkTrialConverted()がconfirmed以外を
// 進めない設計のため、「登録を完了した人だけを数える」は自然に満たされる)。
//
// 【同じ人を二重に数えない】trial:counted:{email}というHashにHSETNXで記録する
// (trial:{email}本体には入れない。HSETNXは「既にfieldがあれば何もしない」ため、
// 同時書き込みが競合しても二重カウントにならない。決定事項4)。
//
// 【月の揃え方】出来事が起きた月ではなく、全項目ともそのメールアドレスの
// trial:{email}.createdAtの月(JST)に揃える(決定事項5)。呼び出し側が
// createdAtを渡さない場合はgetTrialRecord()で読みに行く。
//
// 【登録未完了の人のTTL】trial:counted:{email}は、登録が完了する(confirmedイベント)
// までの間、trial:{email}と同じ30日のTTLを付ける('sent'イベントのたびに付け直す。
// 確認メールの再送でtrial:{email}側のTTLが延びるのと揃える)。登録完了時(confirmed
// イベント)にはTTLを外す(以後は6か月後の自動削除に委ねる。決定事項)。
//
// 【6か月後の削除】trial:counted:{email}自体はメールアドレスに紐づく個人データの
// ため、lib/ownerDeletion.jsの削除対象に追加する(別工程)。trial:stats:{年月}:{項目}
// (この集計値本体)はメールアドレスを含まない匿名の数値のため、削除対象に含めない
// (決定事項:6か月後の個人データ削除の後も残す)。
//
// 【管理者・テスト用アドレスの除外】ADMIN_EMAILSは流用しない(お試し導線自体の
// 動作確認にADMIN_EMAILSを使うと、確認したい側のトライアル体験そのものが
// 管理者バイパスで変わってしまうため)。集計の加算時にだけ見る専用の環境変数
// TRIAL_STATS_EXCLUDE_EMAILS(カンマ区切り)を新設する。

import { redis, redisKey } from './redis';
import { jstYearMonthString } from './dateMath';
import { getTrialRecord, markTrialConverted } from './trial';

export const TRIAL_STATS_EVENTS = Object.freeze(['sent', 'confirmed', 'searched', 'exhausted', 'converted']);

// lib/trial.jsのpending記録と同じ30日。
const PENDING_TTL_SECONDS = 60 * 60 * 24 * 30;

function countedKey(email) {
  return redisKey('trial', 'counted', email);
}

function statsKey(yearMonth, event) {
  return redisKey('trial', 'stats', yearMonth, event);
}

function isExcludedFromTrialStats(email) {
  const raw = process.env.TRIAL_STATS_EXCLUDE_EMAILS;
  if (typeof raw !== 'string' || raw.trim() === '') return false;

  const excluded = raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  return excluded.includes(String(email || '').trim().toLowerCase());
}

/**
 * 統計イベントを1回だけ加算する。2回目以降の呼び出し(同じemail・同じevent)は
 * 何もしない。TRIAL_STATS_EXCLUDE_EMAILSに含まれるメールアドレスは加算しない
 * (trial:counted:{email}自体も書き込まない。除外対象の人がトライアル導線を
 * 試す体験には一切影響しない。集計への反映だけを止める)。
 *
 * @param {string} email
 * @param {'sent'|'confirmed'|'searched'|'exhausted'|'converted'} event
 * @param {{createdAt?: number}} [options] createdAtを渡さない場合は
 *   getTrialRecord(email)で読みに行く(どちらも取得できない場合はDate.now()の月を使う)。
 * @returns {Promise<{recorded: boolean, reason?: 'excluded'|'already_counted', yearMonth?: string}>}
 */
export async function recordTrialStatsEvent(email, event, { createdAt } = {}) {
  if (!TRIAL_STATS_EVENTS.includes(event)) {
    throw new Error(`[trialStats] eventは${TRIAL_STATS_EVENTS.join('/')}のいずれかを指定してください(渡された値: ${JSON.stringify(event)})`);
  }

  if (isExcludedFromTrialStats(email)) {
    return { recorded: false, reason: 'excluded' };
  }

  const key = countedKey(email);
  const firstTime = await redis.hsetnx(key, event, '1');

  // 'sent'のたびにTTLを30日に付け直す(登録未完了の間はtrial:{email}と同じ寿命を
  // 保つ。再送要求でも揃う)。'confirmed'になったらTTLを外す(以後は6か月後の
  // 自動削除に委ねる)。どちらも二重計上の判定(firstTime)とは独立に行う
  // (再送・再確認のたびに毎回実行してよい、べき等な操作のため)。
  try {
    if (event === 'sent') {
      await redis.expire(key, PENDING_TTL_SECONDS);
    } else if (event === 'confirmed') {
      await redis.persist(key);
    }
  } catch (err) {
    console.warn(`[trialStats] ${key} のTTL更新に失敗しました:`, err);
  }

  if (!firstTime) {
    return { recorded: false, reason: 'already_counted' };
  }

  let resolvedCreatedAt = createdAt;
  if (resolvedCreatedAt === undefined) {
    const record = await getTrialRecord(email);
    resolvedCreatedAt = record?.createdAt ?? Date.now();
  }
  const yearMonth = jstYearMonthString(resolvedCreatedAt);

  try {
    await redis.incr(statsKey(yearMonth, event));
  } catch (err) {
    // 集計はあくまで統計(匿名の月次カウンタ)であり、呼び出し元(確認メール送信・
    // 検索実行等)の処理自体を失敗させてはいけない。ログのみに留める
    // (trial:counted:{email}側の印は既に立っているため、この1件はリトライされず
    // 数え漏れになるが、実害は小さい)。
    console.warn(`[trialStats] ${yearMonth}/${event} の集計加算に失敗しました:`, err);
  }

  return { recorded: true, yearMonth };
}

/**
 * markTrialConverted()(lib/trial.js)と、convertedイベントの集計を1つにまとめた
 * ヘルパー。呼び出し元(api/stripe-webhook.js・申し込み完了の戻り先・日次cronの
 * 3箇所、工程9)は、照明サーチの有効な契約を確認できた場合にこれを呼ぶだけでよい。
 *
 * markTrialConverted()自体が「confirmed以外は進めない」「既にconvertedなら
 * そのまま返す」というべき等な作りのため、3箇所のどれが・どの順で・何回呼んでも
 * trial:{email}の状態は1回しか変化しない。collectedイベントの二重計上防止も
 * recordTrialStatsEvent()のHSETNXに委ねているため、呼び出し側は「何度呼んでも
 * 安全」という前提で気にせず呼べる(決定事項: どの順番で重なっても集計は1回だけ)。
 *
 * @param {string} email
 * @returns {Promise<object|null>} markTrialConverted()の戻り値をそのまま返す
 */
export async function convertTrialIfEligible(email) {
  const record = await markTrialConverted(email);
  if (record) {
    await recordTrialStatsEvent(email, 'converted');
  }
  return record;
}
