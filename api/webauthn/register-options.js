// api/webauthn/register-options.js
// パスキー登録(navigator.credentials.create())用のオプションを発行するAPI。
// ログイン済み(requireAuth)が前提。設定画面の「顔・指紋でログイン（パスキー）」
// から呼ぶ。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, SESSION_SECRET (requireAuth経由)
//
// Redisキー:
//   webauthn:challenge:reg:{email} ... lib/passkeyStore.js参照

import { generateRegistrationOptions } from '@simplewebauthn/server';
import { requireAuth } from '../_auth';
import { getRpId, RP_NAME } from '../../lib/webauthn';
import { listPasskeys, saveRegistrationChallenge } from '../../lib/passkeyStore';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const email = await requireAuth(req, res);
  if (!email) return; // requireAuth内で既に401/500レスポンス済み

  // 既に登録済みのパスキーは除外する(同じ認証器での重複登録を防ぐ、
  // navigator.credentials.create()がブラウザ側でこれを見て既存のものを弾く)。
  const existing = await listPasskeys(email);
  const excludeCredentials = existing.map((p) => ({ id: p.credentialID, transports: p.transports }));

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: getRpId(),
    userName: email,
    userDisplayName: email,
    excludeCredentials,
    // residentKey:'required'でOS側に発見可能クレデンシャル(discoverable credential)
    // として保存させる(ログイン画面のconditional UI/usernamelessな認証に必須)。
    // authenticatorAttachment:'platform'で、顔認証・指紋認証など端末内蔵の認証器に
    // 絞る(USBセキュリティキー等は対象外。「顔・指紋でログイン」という機能の
    // 見せ方と一致させるため)。
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'required',
      userVerification: 'preferred',
    },
  });

  await saveRegistrationChallenge(email, options.challenge);

  return res.status(200).json({ options });
}
