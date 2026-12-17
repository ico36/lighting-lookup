// api/webauthn/passkeys.js
// 登録済みパスキーの一覧(GET)・削除(DELETE)API。設定画面の
// 「顔・指紋でログイン（パスキー）」から呼ぶ。ログイン済み(requireAuth)が前提。
// 一覧は本人の分だけ(lib/passkeyStore.jsのlistPasskeys()がemail単位のため
// 他人のものは混ざらない)。削除も本人のパスキーだけを対象にする
// (下記のownership確認、handleDelete()のコメント参照)。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, SESSION_SECRET (requireAuth経由)
//
// Redisキー:
//   passkeys:{email}・passkeyOwner:{credentialID} ... lib/passkeyStore.js参照

import { requireAuth } from '../_auth';
import { listPasskeys, getPasskeyRecord, deletePasskey } from '../../lib/passkeyStore';

async function handleList(req, res, email) {
  const passkeys = await listPasskeys(email);
  return res.status(200).json({ passkeys });
}

async function handleDelete(req, res, email) {
  const { credentialID } = req.body || {};
  if (typeof credentialID !== 'string' || !credentialID) {
    return res.status(400).json({ error: 'credentialIDが指定されていません' });
  }

  // 本人のpasskeys:{email}に存在することを先に確認する。これをせずに
  // deletePasskey()をそのまま呼ぶと、他人のcredentialIDを指定された場合でも
  // (HDELは自分のHashに存在しないフィールドには何もしないが)
  // passkeyOwner:{credentialID}(逆引き)だけを無条件に消してしまい、他人の
  // パスキーを使用不能にできてしまう。
  const record = await getPasskeyRecord(email, credentialID);
  if (!record) {
    return res.status(404).json({ error: '指定されたパスキーが見つかりません' });
  }

  await deletePasskey(email, credentialID);
  return res.status(200).json({ success: true });
}

export default async function handler(req, res) {
  const email = await requireAuth(req, res);
  if (!email) return; // requireAuth内で既に401/500レスポンス済み

  if (req.method === 'GET') return handleList(req, res, email);
  if (req.method === 'DELETE') return handleDelete(req, res, email);
  return res.status(405).json({ error: 'Method not allowed' });
}
