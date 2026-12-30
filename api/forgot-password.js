// api/forgot-password.js
// パスワード設定・再設定メールの要求エンドポイント。
//
// 【purposeはサーバー側で決める】クライアントからはemailのみ受け取り、purpose
// ('initial'=初回設定/'reset'=再設定、どちらもlib/passwordResetMail.jsの文言出し
// 分け用)はpassword:{email}の有無から自動的に決める。クライアントにpurposeを
// 指定させると、誰でも'initial'(既定7日間)を指定して長い有効期限のリンクを
// 取得できてしまうため。
//
// 【有効期限は常に1時間】ここは利用者自身がその場で要求する経路なので、
// purposeが'initial'であっても(ウェルカムメール・一斉移行メールの既定7日間とは別に)
// lib/passwordReset.jsのttlSeconds上書きで1時間に固定する。7日間の既定値は
// ウェルカムメール・一斉移行メール(本人が直接要求したわけではないメール)限定。
//
// 【契約の有無を常に同じ応答にする理由】ky-formのapi/forgot-password.jsと同じ、
// アカウント(契約)の存在有無が応答から推測できないようにするため。実際にメールを
// 送ったかどうかに関わらず、常に同じ文言・同じステータス(200)を返す。
// ADMIN_EMAILSだけ契約チェックをスキップする(api/login.jsの旧request-otpと同じ扱い。
// Stripe顧客を持たないため)。

import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import { redisKey } from '../lib/redis';
import { isAdminEmail } from '../lib/adminEmails';
import { getSubscriptionStateCached } from '../lib/subscription';
import { createPasswordResetToken } from '../lib/passwordReset';
import { sendPasswordResetEmail } from '../lib/passwordResetMail';
import { getPasswordRecord } from '../lib/passwordStore';
import { isConfirmedTrialUser } from '../lib/trial';

// 要求自体の回数制限。email単位は旧OTP方式のrequest-otpと同じ10回/h
// (ky-formのlib/passwordResetRateLimit.jsは3回/hだが、ここは「パスワード設定メールを
// 送る」ボタンと「パスワードを忘れた方」の両方がこの枠を共有するため、操作に慣れていない
// 利用者が数回押すだけで429になってしまわないよう、OTP発行時と同じ理由で緩めてある)。
// 存在しないメールアドレスへの要求も、存在するアドレスへの要求と同じ形で数える
// (checkRateLimit()は呼ぶたびに数える既存の方式)。
export const REQUEST_LIMIT_EMAIL = 10;
const REQUEST_LIMIT_IP = 10;
const REQUEST_WINDOW_SECONDS = 60 * 60; // 1時間

// この経路で発行するトークンの有効期限。purposeに関わらず常に1時間
// (lib/passwordReset.jsのcreatePasswordResetToken()のttlSecondsで上書きする)。
const SELF_REQUESTED_TOKEN_TTL_SECONDS = 60 * 60;

// 契約の有無・メール送信の成否に関わらず常に同じ応答にする。
const ACCEPTED_RESPONSE = {
  message: 'ご契約が有効なメールアドレスの場合、パスワードの設定・再設定用のメールをお送りしました。',
};

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'メールアドレスの形式が正しくありません' });
  }

  const normalizedEmail = normalizeEmail(email);
  const ip = getClientIp(req);

  const emailOk = await checkRateLimit(
    redisKey('ratelimit', 'pwreset-request', 'email', normalizedEmail),
    REQUEST_LIMIT_EMAIL,
    REQUEST_WINDOW_SECONDS
  );
  const ipOk = await checkRateLimit(
    redisKey('ratelimit', 'pwreset-request', 'ip', ip),
    REQUEST_LIMIT_IP,
    REQUEST_WINDOW_SECONDS
  );
  if (!emailOk || !ipOk) {
    return res.status(429).json({ error: 'リクエストが多すぎます。しばらく時間をおいて再度お試しください' });
  }

  try {
    // ADMIN_EMAILS・無料お試し確定者はどちらも契約チェックをスキップする
    // (Stripe顧客を持たないため)。それ以外は現在の契約状態を見て、有効な場合
    // だけ実際に送る。||の短絡評価により、admin・トライアルのいずれかがtrueなら
    // Stripeへは問い合わせない。
    const admin = isAdminEmail(normalizedEmail);
    const shouldSend =
      admin || (await isConfirmedTrialUser(normalizedEmail)) || (await getSubscriptionStateCached(normalizedEmail)).active;

    if (shouldSend) {
      // purposeはpassword:{email}の有無だけで決める(クライアントの指定は信用しない)。
      const purpose = (await getPasswordRecord(normalizedEmail)) ? 'reset' : 'initial';
      const rawToken = await createPasswordResetToken(normalizedEmail, {
        purpose,
        ttlSeconds: SELF_REQUESTED_TOKEN_TTL_SECONDS,
      });
      await sendPasswordResetEmail({ to: normalizedEmail, rawToken, purpose });
    }
  } catch (err) {
    // トークン発行・メール送信のどちらが失敗しても、契約有無を漏らさないため
    // 同じ応答を返す(ky-formのapi/forgot-password.jsと同じ方針)。
    console.error('[forgot-password] 処理中にエラーが発生しました:', err);
  }

  return res.status(200).json(ACCEPTED_RESPONSE);
}
