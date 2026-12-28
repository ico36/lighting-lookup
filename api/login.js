// api/login.js
// メール+パスワードによるログインAPI。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, ADMIN_EMAILS, SESSION_SECRET
//
// Redisキー:
//   ratelimit:login:email:{email} / :ip:{ip} ... ログイン試行回数制限(下記参照)
//   password:{email} ... lib/passwordStore.js 参照

import { getClientIp, isLoginAttemptLimited, recordLoginFailure, resetLoginAttempts } from '../lib/rateLimit';
import { redisKey } from '../lib/redis';
import { finalizeSessionLogin } from './_auth';
import { getSubscriptionStateCached } from '../lib/subscription';
import { getPasswordRecord } from '../lib/passwordStore';
import { verifyPassword } from '../lib/password';
import { TRIAL_PLAN_LIMITS, isConfirmedTrialUser } from '../lib/trial';

// 15分間に5回失敗したIP/メールアドレスをロックする。ky-form(lib/loginRateLimit.js)と
// 同じ値。ロック判定はbcryptの照合より前に行い、ロック中は正しいパスワードでも
// 照合自体を行わず429を返す。
const LOGIN_LOCK_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_WINDOW_SECONDS = 60 * 15;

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

  const { email, password } = req.body || {};
  if (!isValidEmail(email) || typeof password !== 'string' || password.length === 0) {
    return res.status(400).json({ error: 'メールアドレスとパスワードを入力してください' });
  }

  const normalizedEmail = normalizeEmail(email);
  const ip = getClientIp(req);
  const emailLockKey = redisKey('ratelimit', 'login', 'email', normalizedEmail);
  const ipLockKey = redisKey('ratelimit', 'login', 'ip', ip);

  // ロック判定はbcryptの照合より前に行う(ky-formのisLoginLocked()と同じ方針)。
  if (
    (await isLoginAttemptLimited(emailLockKey, LOGIN_LOCK_MAX_ATTEMPTS)) ||
    (await isLoginAttemptLimited(ipLockKey, LOGIN_LOCK_MAX_ATTEMPTS))
  ) {
    return res.status(429).json({ error: 'しばらく時間をおいて再度お試しください' });
  }

  // パスワード未設定(OTP時代からの既存契約者で移行メールをまだ開いていない・
  // 一度も契約したことがないメールアドレスのいずれか)。この時点ではbcryptの
  // 照合自体を行っていないため、ロックの記録(recordLoginFailure)も行わない
  // (パスワードの当て推量ではないため)。
  const passwordRecord = await getPasswordRecord(normalizedEmail);
  if (!passwordRecord) {
    return res.status(401).json({
      code: 'PASSWORD_NOT_SET',
      error: 'パスワードが未設定です。「パスワードを忘れた方」からメールを送ってください',
    });
  }

  const passwordMatches = await verifyPassword(password, passwordRecord.hash);
  if (!passwordMatches) {
    await recordLoginFailure(emailLockKey, LOGIN_LOCK_WINDOW_SECONDS);
    await recordLoginFailure(ipLockKey, LOGIN_LOCK_WINDOW_SECONDS);
    return res.status(401).json({ error: 'メールアドレスまたはパスワードが正しくありません' });
  }

  // 成功: メール単位の失敗カウントをリセットする。IP単位は消さない
  // (同一IPを複数アカウントが共有し得るため、ky-formのresetLoginAttempts()と同じ)。
  await resetLoginAttempts(emailLockKey);

  // 無料お試し確定者は、Stripeの契約確認(getSubscriptionStateCached)より先に
  // 判定する。お試しはStripe顧客を持たないため、後続のチェックに進むと
  // 必ずSUBSCRIPTION_INACTIVEになってしまう(2日目以降の通常ログインが
  // できなくなる)。この判定自体が失敗した場合は通常のStripe経路にフォール
  // バックする(isConfirmedTrialUser()参照)。
  let limits;
  let period;
  let campaign;
  if (await isConfirmedTrialUser(normalizedEmail)) {
    limits = TRIAL_PLAN_LIMITS;
    period = null;
    campaign = null;
  } else {
    // 契約の再確認。旧OTP方式のverify-otpと同じ、getSubscriptionStateCached()による
    // 再チェック(短TTLのRedisキャッシュ経由。リクエストごとにStripeへ生で問い合わせない)。
    const state = await getSubscriptionStateCached(normalizedEmail);
    if (!state.active) {
      return res.status(401).json({
        code: 'SUBSCRIPTION_INACTIVE',
        error: 'ご契約が確認できませんでした。お申し込み状況をご確認ください',
      });
    }
    ({ limits, period, campaign } = state);
  }

  // 契約確認後の共通処理(ADMIN_EMAILSバイパス・ToS同意の自動検出・会員番号採番・
  // セッショントークン発行)はapi/_auth.jsのfinalizeSessionLogin()に集約してある
  // (api/reset-password.js・api/webauthn/login-verify.jsと共有)。
  const { admin, token, quota, trial } = await finalizeSessionLogin(normalizedEmail, { limits, period, campaign });
  return res.status(200).json({ success: true, admin, token, quota, trial });
}
