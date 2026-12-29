// api/trial-config.js
// ログイン前の画面(ログイン画面・?trialで開く登録画面)が、無料お試しの受付中
// かどうかを判定するための公開(認証不要)エンドポイント(工程13)。
//
// 【api/trial-signup.jsとは別の考え方】trial-signup.jsは「特定のメールアドレスが
// 契約・お試し済みかどうか」を外部から推測されないよう、TRIAL_ENABLEDがfalseでも
// 常に同じ応答(ACCEPTED_RESPONSE)を返す設計。ここで返すのは特定のアカウントに
// 紐づかない、受付自体のグローバルな状態(個人情報を一切含まない)なので、その
// 設計とは矛盾しない。ログイン画面の「無料で試す」ボタンの表示可否と、?trialで
// 直接開いた人への「現在停止しています」案内の出し分けに使う。
export default function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ trialEnabled: process.env.TRIAL_ENABLED === 'true' });
}
