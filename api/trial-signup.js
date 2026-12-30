// api/trial-signup.js
// 無料お試し(メールアドレスのみ・クレジットカード登録なし・型番検索5回まで)の
// 登録・確認メール再送エンドポイント。
//
// 【画面への応答は常に同じ】api/forgot-password.jsと同じ、アカウント(契約・お試し
// の有無)が応答から推測できないようにするための設計。メールアドレスの状態に
// 応じて送る内容だけを次の優先順で分ける(決定事項。先に当てはまったものを採用):
//   1) trial:{email}がconfirmed                      → ②ログインのご案内
//   2) Stripeで照明サーチの有効な契約がある(支払い遅延中含む) → ③ログインのご案内
//      (trialがconvertedでも、Gmailの「+」違いの利用記録があっても、こちらを優先する。
//      お試し後に契約して現在も契約中の人を、誤って④対象外にしないため)
//   3) 照明サーチの契約履歴がある、またはtrialがconverted   → ④対象外のご案内
//      (お試し後に契約し、その後解約した人がここに入る。現在契約が無い以上、
//      新しいお試しの対象にはしない)
//   4) Gmailの「+」違いで既に別のお試しを利用済み             → ④対象外のご案内
//   5) それ以外                                         → ①お試し用リンク
// ②③は同じ内容のメール(sendTrialLoginGuidanceEmail)、③④も同じ内容のメール
// (sendTrialIneligibleEmail)を送る。
//
// 【KYノートだけの契約者は①】lib/subscription.jsのgetActiveSubscriptionWithItem()が
// 照明サーチのPrice IDのみに絞り込み済みのため、KYノートのみの契約者は
// historyCount:0・subscription:nullとなり、他の照明サーチ契約者と区別なく①に
// 入る(追加のフィルタ処理は不要)。
//
// 【Stripeで確認できないとき】上の2)・3)の判定にはStripeへの問い合わせが必要。
// 問い合わせ自体が失敗した場合は、応答を他と同じにはせず、メールを送らずに
// 「時間をおいて再度お試しください」とその場で案内する(決定事項。これは特定の
// アカウントの契約有無を推測されるものではなく、システム側の一時的な不調を
// 伝えるものであるため)。
//
// 【送信制限】同じメールアドレスは1時間に3通、同じIPは1時間に10回まで
// (api/forgot-password.jsと同じcheckRateLimit()を使う)。
//
// 【TRIAL_ENABLEDが'true'でない場合】新規のお試し受付を停止する。この場合は
// Redis/Stripeに一切触れず、他の場合と同じ応答だけを返す(お試し機能が現在
// 有効かどうかという情報自体も外部から推測できないようにするため)。既に
// お試し登録済み・契約中の利用者のログイン可否には影響しない
// (api/login.js・api/_auth.jsはこのファイルを経由しない)。
//
// Redisキー: lib/trial.js・lib/trialStats.js参照。
//   ratelimit:trial-signup:email:{email} / :ip:{ip} ... この送信制限用。

import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { redisKey } from '../lib/redis';
import { isAdminEmail } from '../lib/adminEmails';
import { getActiveSubscriptionWithItem } from '../lib/subscription';
import { getTrialRecord, createPendingTrial, isTrialCanonicalEmailUsed } from '../lib/trial';
import { createPasswordResetToken } from '../lib/passwordReset';
import { sendPasswordResetEmail } from '../lib/passwordResetMail';
import { sendTrialLoginGuidanceEmail, sendTrialIneligibleEmail } from '../lib/trialSignupMail';
import { recordTrialStatsEvent } from '../lib/trialStats';

const REQUEST_LIMIT_EMAIL = 3;
const REQUEST_LIMIT_IP = 10;
const REQUEST_WINDOW_SECONDS = 60 * 60; // 1時間

// 契約の有無・お試しの状態・メール送信の成否に関わらず常に同じ応答にする。
const ACCEPTED_RESPONSE = {
  message: 'メールアドレスをご確認のうえ、お送りしたメールに記載の案内をご確認ください。',
};

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

/**
 * 対象者(①)への案内を送る。既存のpending記録があれば(確認メールの再送要求)
 * createdAtを保ったまま作り直し、新しいpurpose:'trial'トークンを発行する
 * (古いトークンはcreatePasswordResetToken()が自動的に無効化する)。
 */
async function sendTrialSignupLink(normalizedEmail) {
  const record = await createPendingTrial(normalizedEmail);
  const rawToken = await createPasswordResetToken(normalizedEmail, { purpose: 'trial' });
  await sendPasswordResetEmail({ to: normalizedEmail, rawToken, purpose: 'trial' });
  await recordTrialStatsEvent(normalizedEmail, 'sent', { createdAt: record.createdAt });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'メールアドレスの形式が正しくありません' });
  }

  if (process.env.TRIAL_ENABLED !== 'true') {
    return res.status(200).json(ACCEPTED_RESPONSE);
  }

  const normalizedEmail = normalizeEmail(email);
  const ip = getClientIp(req);

  const emailOk = await checkRateLimit(
    redisKey('ratelimit', 'trial-signup', 'email', normalizedEmail),
    REQUEST_LIMIT_EMAIL,
    REQUEST_WINDOW_SECONDS
  );
  const ipOk = await checkRateLimit(
    redisKey('ratelimit', 'trial-signup', 'ip', ip),
    REQUEST_LIMIT_IP,
    REQUEST_WINDOW_SECONDS
  );
  if (!emailOk || !ipOk) {
    return res.status(429).json({ error: 'リクエストが多すぎます。しばらく時間をおいて再度お試しください' });
  }

  try {
    if (isAdminEmail(normalizedEmail)) {
      // 管理者はStripe顧客を持たず、お試しの対象にもならない。何もせず
      // 他の場合と同じ応答だけを返す(管理者自身のテスト用アドレスを除く
      // 通常のテスト運用はTRIAL_STATS_EXCLUDE_EMAILSで別途対応する)。
      return res.status(200).json(ACCEPTED_RESPONSE);
    }

    const existing = await getTrialRecord(normalizedEmail);

    if (existing?.status === 'confirmed') {
      // 1) ②お試し登録済み
      await sendTrialLoginGuidanceEmail(normalizedEmail);
      return res.status(200).json(ACCEPTED_RESPONSE);
    }

    let subscriptionState;
    try {
      subscriptionState = await getActiveSubscriptionWithItem(normalizedEmail);
    } catch (err) {
      console.error(`[trial-signup] ${normalizedEmail} の契約状態確認に失敗しました:`, err);
      return res.status(503).json({
        error: 'TRIAL_SIGNUP_UNAVAILABLE',
        message: 'ただいま確認処理が混み合っています。しばらく時間をおいて再度お試しください',
      });
    }

    const { subscription, pastDueSubscription, historyCount } = subscriptionState;

    if (subscription || pastDueSubscription) {
      // 2) ③契約中(有効、または支払い遅延中でも契約自体は継続中)。
      // trial:{email}がconverted・Gmailの「+」利用記録の有無に関わらずこちらを優先する。
      await sendTrialLoginGuidanceEmail(normalizedEmail);
    } else if (historyCount > 0 || existing?.status === 'converted') {
      // 3) ④過去に照明サーチを契約したことがある、またはお試し後に契約して
      // その後解約した(現在は契約が無い)人。
      await sendTrialIneligibleEmail(normalizedEmail);
    } else if (await isTrialCanonicalEmailUsed(normalizedEmail)) {
      // 4) ④Gmailの「+」違いで既に別のお試しを利用済み
      await sendTrialIneligibleEmail(normalizedEmail);
    } else {
      // 5) ①対象者(KYノートのみの契約者・pendingのまま再送要求した人を含む、
      // 照明サーチの契約履歴が一度も無く、お試しも初めてか未完了のまま)。
      await sendTrialSignupLink(normalizedEmail);
    }
  } catch (err) {
    // メール送信自体の失敗等。応答は変えない(api/forgot-password.jsと同じ方針)。
    console.error('[trial-signup] 処理中にエラーが発生しました:', err);
  }

  return res.status(200).json(ACCEPTED_RESPONSE);
}
