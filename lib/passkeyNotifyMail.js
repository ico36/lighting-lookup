// lib/passkeyNotifyMail.js
// パスキーが新しく登録されたことを本人に知らせるメール。Resend経由(SDKは使わず
// fetchのみ、lib/passwordResetMail.js・lib/welcomeEmail.jsと同じ方針)。
//
// 【送る理由】パスキーはパスワードと違い、本人が画面で「設定した」という実感を
// 持ちにくい(ブラウザのOS側ダイアログで完結するため)。第三者が何らかの方法で
// セッションを乗っ取って勝手にパスキーを足した場合の早期発見手段として、
// 登録のたびに必ず送る(本人の操作かどうかをここでは判定しない)。
//
// 【ログに絶対出さないもの】RESEND_API_KEY。失敗時にconsole.error・throwする
// Errorへ含めてよいのはHTTPステータスと、Resendが返したエラー内容(name・message)だけ。

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 8000;

const SUBJECT = '【照明サーチ】新しいパスキーが登録されました';

function formatJstDateTime(epochMs) {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(epochMs));
}

function buildEmailText({ deviceLabel, createdAt }) {
  return `照明サーチに新しいパスキーが登録されました。

登録日時: ${formatJstDateTime(createdAt)}
端末: ${deviceLabel}

心当たりがない場合は、お手数ですが下記の対応をお願いします。
1. ログイン画面の「パスワードを忘れた方」からパスワードを再設定する
2. 設定画面の「顔・指紋でログイン（パスキー）」から、このパスキーを削除する

このメールに心当たりがある場合、対応は不要です。

――――――――――
エムエーシステム株式会社　照明サーチ
お問い合わせ：info@ma-system.co.jp（このメールへの返信でも届きます）`;
}

/**
 * { to: string, deviceLabel: string, createdAt: number(ms epoch) } を受け取り、
 * Resend APIへ1通送る。HTMLメールは作らない(textのみ)。失敗時は例外を投げる
 * (呼び出し側(api/webauthn/register-verify.js)はパスキー登録自体は成立済みのため、
 * 失敗してもログに残すだけで処理は継続する)。
 */
export async function sendPasskeyRegisteredEmail({ to, deviceLabel, createdAt }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM,
        to: [to],
        reply_to: process.env.SUPPORT_EMAIL,
        subject: SUBJECT,
        text: buildEmailText({ deviceLabel, createdAt }),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    console.error('[passkeyNotifyMail] Resendへのリクエストに失敗しました:', err.name, err.message);
    throw new Error('パスキー登録通知メールの送信に失敗しました(リクエストエラー)');
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    let detail = null;
    try {
      detail = await response.json();
    } catch (e) {
      // Resendが非JSONを返した場合はステータスのみで組み立てる
    }
    console.error(
      '[passkeyNotifyMail] Resendがエラーを返しました:',
      response.status,
      detail?.name,
      detail?.message
    );
    throw new Error(`パスキー登録通知メールの送信に失敗しました(status: ${response.status})`);
  }
}
