// api/reset-password.js
// パスワード設定・再設定の確認・確定エンドポイント。
//
// GET  ?token=... ... 画面を開いた時点でリンクの有効性とpurpose(初回設定/再設定の
//                      文言出し分け用)だけを確認する(読み取りのみ、消費しない)。
// POST { token, password } ... 実際にパスワードを確定する。トークンを消費した上で
//                      password:{email}を更新し、成功した場合はそのままログイン済み
//                      状態(新形式セッショントークン)で返す(デバイスに疎い利用者に
//                      設定後もう一度ログイン画面で入力させないため)。

import { isAdminEmail } from '../lib/adminEmails';
import { createSessionToken } from './_auth';
import { getSubscriptionStateCached } from '../lib/subscription';
import { readQuota } from '../lib/quota';
import { getTosConsent, isTosConsentCurrent, detectAndRecordCheckoutConsent } from '../lib/legalConsent';
import { assignMemberNoIfMissing, hasMemberNo } from '../lib/memberNo';
import { peekPasswordResetToken, consumePasswordResetToken } from '../lib/passwordReset';
import { hashPassword, isValidPassword, PASSWORD_MIN_LENGTH } from '../lib/password';
import { setPasswordRecord } from '../lib/passwordStore';

// 期限切れ・使用済み・存在しないトークンのいずれも同じ応答にする(どちらが原因かを
// 利用者が区別しても対処は同じ「もう一度要求し直す」ため)。
function tokenInvalidResponse(res) {
  return res.status(400).json({
    code: 'TOKEN_INVALID',
    error: 'このリンクは無効です。有効期限切れ、または既に使用されている可能性があります',
  });
}

async function handlePeek(req, res) {
  const { token } = req.query || {};
  if (typeof token !== 'string' || !token) {
    return res.status(400).json({ error: 'トークンが指定されていません' });
  }

  const record = await peekPasswordResetToken(token);
  if (!record) {
    return tokenInvalidResponse(res);
  }

  return res.status(200).json({ email: record.email, purpose: record.purpose });
}

async function handleConsume(req, res) {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !token) {
    return res.status(400).json({ error: '再設定用のリンクが正しくありません' });
  }
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `パスワードは${PASSWORD_MIN_LENGTH}文字以上で入力してください` });
  }

  // 検証と消費(GETDEL)を1手で行うため、ここで既にトークンは使用済みになる
  // (lib/passwordReset.jsのconsumePasswordResetToken()参照)。これ以降に失敗しても
  // 同じトークンは再利用できないため、利用者には「パスワードを忘れた方」から
  // やり直してもらう必要がある。
  const consumed = await consumePasswordResetToken(token);
  if (!consumed) {
    return tokenInvalidResponse(res);
  }

  const { email } = consumed;

  const hash = await hashPassword(password);
  await setPasswordRecord(email, hash);

  // 契約の再確認。api/login.jsと同じ、getSubscriptionStateCached()による
  // 再チェック。パスワードの保存自体は契約の有無に関わらず成立させる
  // (ky-formのsignup.jsと同じ、契約が無くてもアカウント操作自体は完了させる方針)。
  // 有効でない場合は、ログイン済み状態にはせず(トークンは発行しない)、
  // 「設定は完了したが自動ログインはできない」ことをloggedIn: falseで伝える。
  // フロントは通常のログイン画面に戻し、そこで契約状態に応じた案内を見せる。
  const { active, limits, period, campaign } = await getSubscriptionStateCached(email);
  if (!active) {
    return res.status(200).json({ success: true, loggedIn: false });
  }

  const admin = isAdminEmail(email);

  // Checkoutのconsent_collectionで既に同意済みなら、ログイン後の確認ゲートを
  // 二重に出さないようここで検出・記録しておく(api/login.jsと同じ処理・同じ条件)。
  // 新規契約者はウェルカムメールのリンクから直接ここに来て自動ログインするため、
  // 最初の入口がapi/login.jsではなくこちらになる。ここに無いと、Checkoutで
  // 同意済みの人に同意確認が再表示されてしまう。失敗してもログイン自体は継続する
  // (detectAndRecordCheckoutConsent()内で吸収済み)。
  if (!admin && !isTosConsentCurrent(await getTosConsent(email))) {
    await detectAndRecordCheckoutConsent(email);
  }

  // 会員番号の採番フォールバック。api/login.jsと同じ保険(Webhookが届かなかった
  // 場合用)。管理者はStripe顧客を持たないため対象外。失敗しても処理自体は継続する。
  if (!admin) {
    try {
      if (!(await hasMemberNo(email))) {
        await assignMemberNoIfMissing(email);
      }
    } catch (err) {
      console.error(`[reset-password] ${email} の会員番号採番に失敗しました:`, err);
    }
  }

  const token2 = createSessionToken(email);
  const quota = await readQuota({ email, limits, period, campaign });
  return res.status(200).json({ success: true, loggedIn: true, admin, token: token2, quota });
}

export default async function handler(req, res) {
  if (req.method === 'GET') return handlePeek(req, res);
  if (req.method === 'POST') return handleConsume(req, res);
  return res.status(405).json({ error: 'Method not allowed' });
}
