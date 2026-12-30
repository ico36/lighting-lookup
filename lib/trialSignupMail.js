// lib/trialSignupMail.js
// 無料お試し登録(api/trial-signup.js)が送る、パスワード設定リンクを含まない
// 案内メール2種類。
//   - ログインのご案内(既にお試し登録済み・契約中のいずれかの場合に共通)
//   - 対象外のご案内(過去に契約したことがある・Gmailの「+」違いで既に
//     お試し済みのいずれかの場合に共通)
// お試し対象者向けのパスワード設定リンク入りメールは、既存のトークン基盤を
// 流用するlib/passwordResetMail.js(purpose:'trial')を使う(ここでは扱わない)。
//
// 【ログ・例外メッセージに絶対に出さないもの】RESEND_API_KEY。失敗時に
// console.error・throwするErrorへ含めてよいのはHTTPステータスと、Resendが
// 返したエラー内容(name・message)だけ(lib/passwordResetMail.jsと同じ方針)。

import { getAppUrl } from './appUrl';

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 8000;

const FOOTER = `
――――――――――
エムエーシステム株式会社　照明サーチ
お問い合わせ：info@ma-system.co.jp（このメールへの返信でも届きます）`;

async function sendResendEmail({ to, subject, text }) {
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
        // SUPPORT_EMAILが未設定ならJSON.stringifyがキー自体を落とす(undefined)。
        reply_to: process.env.SUPPORT_EMAIL,
        subject,
        text,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    console.error('[trialSignupMail] Resendへのリクエストに失敗しました:', err.name, err.message);
    throw new Error('メールの送信に失敗しました(リクエストエラー)');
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
      '[trialSignupMail] Resendがエラーを返しました:',
      response.status,
      detail?.name,
      detail?.message
    );
    throw new Error(`メールの送信に失敗しました(status: ${response.status})`);
  }
}

/**
 * 既にお試し登録済み(confirmed/converted)、または現在契約中(有効/支払い遅延中)の
 * メールアドレスへ送る。どちらも「ログインしてください」という案内は同じ内容。
 */
export async function sendTrialLoginGuidanceEmail(to) {
  const appUrl = getAppUrl();
  const text = `「無料で試す」のお申し込みを受け付けましたが、このメールアドレスはすでに登録されています。
以下のページから、メールアドレスとパスワードでログインしてください。

${appUrl}/

パスワードをお忘れの場合や、まだ設定していない場合は、ログイン画面の「パスワードを忘れた方」から設定できます。

このメールに心当たりがない場合は、何もせずに破棄してください。
${FOOTER}`;

  await sendResendEmail({ to, subject: '【照明サーチ】ログインのご案内', text });
}

/**
 * 無料お試しの対象外(過去に契約したことがある、またはGmailの「+」違いで
 * 既に別のお試しを利用済み)のメールアドレスへ送る。
 */
export async function sendTrialIneligibleEmail(to) {
  const appUrl = getAppUrl();
  const text = `「無料で試す」のお申し込みをいただき、ありがとうございます。
申し訳ありませんが、無料お試しをご利用済みの方と、過去に照明サーチをご契約いただいた方は、無料お試しの対象外です。

続けてご利用になる場合は、以下のページの「新規お申し込み」からお申し込みください。

${appUrl}/

お心当たりのない場合やご不明な点は、このメールへの返信でお問い合わせください。
${FOOTER}`;

  await sendResendEmail({ to, subject: '【照明サーチ】無料お試しについて', text });
}
