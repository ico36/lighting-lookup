// lib/appUrl.js
// メール本文に載せるリンクの組み立て先ベースURL。lib/passwordResetMail.js・
// lib/welcomeEmail.js(工程4で切り替え)の両方から使う共通関数。
//
// 【Preview環境でURLを分ける理由】本番固定のURLのままだと、Preview環境(PRごとの
// デプロイ)で「パスワードを忘れた方」等を試したときにメールのリンクが本番の
// lighting.ma-system.co.jpへ飛んでしまい、Preview側(lib/redis.jsのisPreviewEnv()で
// `preview:`接頭辞がついたRedisキー)に保存したトークンが見つからず確認できない。
//
// 【VERCEL_BRANCH_URLを使う理由】VERCEL_URLはデプロイごとに変わる値(再デプロイで
// 変わる)だが、VERCEL_BRANCH_URLは同じブランチのPreviewなら安定している
// (そのブランチの最新デプロイに自動で向く)。メールを開く時点(クリック時)が
// 送信時点のデプロイと食い違っていても動くようにするため、こちらを使う。

const PRODUCTION_APP_URL = 'https://lighting.ma-system.co.jp';

export function getAppUrl() {
  if (process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_BRANCH_URL) {
    return `https://${process.env.VERCEL_BRANCH_URL}`;
  }
  return PRODUCTION_APP_URL;
}
