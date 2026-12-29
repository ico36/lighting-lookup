// api/webauthn/prompt.js
// メイン画面のパスキー案内バナーの表示可否を確認する(GET)・「今はしない」を
// 記録する(POST)API。ログイン済み(requireAuth)が前提。
//
// 【ブラウザの対応状況はここでは判定しない】サーバー側はアカウントの状態
// (登録済みパスキーの有無・「今はしない」の記録)だけを見る。パスキー非対応の
// ブラウザでバナーを出さない判断は、フロント側のfeature detection
// (window.PublicKeyCredentialの有無等、工程6で実装)と組み合わせて行う。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, SESSION_SECRET (requireAuth経由)
//
// Redisキー:
//   passkeys:{email} ... lib/passkeyStore.js参照
//   passkeyPrompt:{email} ... lib/passkeyPrompt.js参照

import { requireAuth } from '../_auth';
import { listPasskeys } from '../../lib/passkeyStore';
import { shouldShowPasskeyPrompt, recordPasskeyPromptDismissal } from '../../lib/passkeyPrompt';
import { isConfirmedTrialUser } from '../../lib/trial';

async function handleShow(req, res, email) {
  // お試し中は出さない(決定事項)。無料お試し自体の案内と混同させないため。
  if (await isConfirmedTrialUser(email)) {
    return res.status(200).json({ show: false });
  }

  // 1件でも登録済みなら、アカウント単位の「今はしない」記録に関わらず表示しない。
  const passkeys = await listPasskeys(email);
  if (passkeys.length > 0) {
    return res.status(200).json({ show: false });
  }

  const show = await shouldShowPasskeyPrompt(email);
  return res.status(200).json({ show });
}

async function handleDismiss(req, res, email) {
  await recordPasskeyPromptDismissal(email);
  return res.status(200).json({ success: true });
}

export default async function handler(req, res) {
  const email = await requireAuth(req, res);
  if (!email) return; // requireAuth内で既に401/500レスポンス済み

  if (req.method === 'GET') return handleShow(req, res, email);
  if (req.method === 'POST') return handleDismiss(req, res, email);
  return res.status(405).json({ error: 'Method not allowed' });
}
