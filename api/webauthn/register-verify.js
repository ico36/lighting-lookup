// api/webauthn/register-verify.js
// api/webauthn/register-options.jsが発行したオプションに対する
// navigator.credentials.create()の結果を検証し、成立したらパスキーを保存するAPI。
// ログイン済み(requireAuth)が前提。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, SESSION_SECRET (requireAuth経由)
//   RESEND_API_KEY, MAIL_FROM (登録通知メール。送信失敗は登録の成否に影響しない)
//
// Redisキー:
//   webauthn:challenge:reg:{email} ... 消費(GETDEL)する
//   passkeys:{email}・passkeyOwner:{credentialID} ... lib/passkeyStore.js参照

import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { requireAuth } from '../_auth';
import { getRpId, getExpectedOrigin } from '../../lib/webauthn';
import { consumeRegistrationChallenge, savePasskey } from '../../lib/passkeyStore';
import { sendPasskeyRegisteredEmail } from '../../lib/passkeyNotifyMail';

const DEFAULT_DEVICE_LABEL = 'パスキー';
const MAX_DEVICE_LABEL_LENGTH = 50;

function sanitizeDeviceLabel(raw) {
  if (typeof raw !== 'string') return DEFAULT_DEVICE_LABEL;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_DEVICE_LABEL;
  return trimmed.slice(0, MAX_DEVICE_LABEL_LENGTH);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const email = await requireAuth(req, res);
  if (!email) return; // requireAuth内で既に401/500レスポンス済み

  const { response, deviceLabel } = req.body || {};
  if (!response || typeof response !== 'object') {
    return res.status(400).json({ error: '登録情報が正しくありません' });
  }

  // 消費(GETDEL)してから検証する。以後に失敗しても同じチャレンジは再利用できないため、
  // 失敗した場合は設定画面からもう一度「追加する」をやり直してもらう
  // (lib/passwordReset.jsのconsumePasswordResetToken()と同じ、一度使い切りの方針)。
  const challenge = await consumeRegistrationChallenge(email);
  if (!challenge) {
    return res.status(400).json({
      code: 'CHALLENGE_EXPIRED',
      error: '登録用の情報の有効期限が切れました。もう一度「追加する」からやり直してください',
    });
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: getExpectedOrigin(),
      expectedRPID: getRpId(),
    });
  } catch (err) {
    console.error(`[register-verify] ${email} の検証中にエラーが発生しました:`, err.name, err.message);
    return res.status(400).json({ error: 'パスキーの登録に失敗しました' });
  }

  if (!verification.verified || !verification.registrationInfo) {
    return res.status(400).json({ error: 'パスキーの登録に失敗しました' });
  }

  const { credential, credentialBackedUp } = verification.registrationInfo;
  const label = sanitizeDeviceLabel(deviceLabel);
  const createdAt = Date.now();

  await savePasskey(email, credential.id, {
    publicKey: isoBase64URL.fromBuffer(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports || [],
    deviceLabel: label,
    createdAt,
    lastUsedAt: null,
    backedUp: credentialBackedUp,
  });

  // 失敗してもパスキーの登録自体は成立済みなので、ログに残すだけで処理は継続する。
  try {
    await sendPasskeyRegisteredEmail({ to: email, deviceLabel: label, createdAt });
  } catch (err) {
    console.error(`[register-verify] ${email} へのパスキー登録通知メール送信に失敗しました:`, err);
  }

  return res.status(200).json({ success: true, credentialID: credential.id, deviceLabel: label, createdAt });
}
