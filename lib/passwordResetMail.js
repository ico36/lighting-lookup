// lib/passwordResetMail.js
// パスワード設定・再設定メールをResend経由で送信する。
// SDKは使わずfetchのみ(lib/welcomeEmail.jsと同じ方針。package.jsonに新しい依存を
// 増やさない)。
//
// 【purposeによる文言の出し分け】'initial'(新規契約者の初回設定・既存契約者への
// 一斉移行、有効期限7日)・'reset'(パスワードを忘れた方、有効期限1時間)・
// 'trial'(無料お試しの確認メール、有効期限48時間。lib/passwordReset.js参照)で、
// 件名・本文(有効期限・言い回し)だけを変える。リンク自体の形式(?reset_token=)は共通。
//
// 【trialは対象者にのみ送る】trial購買は「お試し対象の人」にだけ送るメールで、
// 既にお試し登録済み・契約中・過去に契約したことがある等の人への案内メールは
// パスワード設定リンクを含まないため、別ファイル(api/trial-signup.js新設時に
// 追加するlib/trialSignupMail.js)で扱う。ここでは混ぜない。
//
// 【ログ・例外メッセージに絶対に出さないもの】生トークン自体とRESEND_API_KEY。
// 失敗時にconsole.error・throwするErrorへ含めてよいのはHTTPステータスと、
// Resendが返したエラー内容(name・message)だけ。

import { getAppUrl } from './appUrl';

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 8000;

const SUBJECT_BY_PURPOSE = {
  initial: '【照明サーチ】パスワードを設定してください',
  reset: '【照明サーチ】パスワード再設定のご案内',
  trial: '【照明サーチ】無料お試しのパスワード設定のご案内',
};

const EXPIRY_LABEL_BY_PURPOSE = {
  initial: '7日間',
  reset: '1時間',
  trial: '48時間',
};

// 冒頭の案内文とCTA(リンクへの誘導文)は、文中の名詞だけを差し替える構造だと
// 「パスワードを設定用のリンクです」のような不自然な日本語になるため、purposeごとに
// 文そのものを別々に持つ。
const INTRO_BY_PURPOSE = {
  initial: '照明サーチのパスワード設定用のリンクです。',
  reset: '照明サーチのパスワード再設定用のリンクです。',
  trial: '照明サーチの無料お試しへのご登録、ありがとうございます。パスワード設定用のリンクです。',
};

const CTA_BY_PURPOSE = {
  initial: '以下のリンクから、パスワードを設定してください。',
  reset: '以下のリンクから、パスワードを再設定してください。',
  trial: '以下のリンクからパスワードを設定すると、そのまま無料お試し(型番検索5回まで)を始められます。',
};

// lib/welcomeEmail.jsも同じ形式のリンクを本文に載せる(ウェルカムメールの初回設定
// リンク)ため、ここで組み立てを1箇所にまとめてexportする。
export function buildPasswordResetUrl(rawToken) {
  return `${getAppUrl()}/?reset_token=${encodeURIComponent(rawToken)}`;
}

// 期限切れ時の再手続き案内。'trial'はまだパスワード未設定(ログイン自体ができない)
// ため、「パスワードを忘れた方」ではなく無料お試しの登録導線に戻す。
const EXPIRED_RETRY_GUIDANCE_BY_PURPOSE = {
  initial: 'ログイン画面の「パスワードを忘れた方」から再度お手続きください。',
  reset: 'ログイン画面の「パスワードを忘れた方」から再度お手続きください。',
  trial: 'ログイン画面の「無料で試す」から再度お手続きください。',
};

function buildEmailText({ purpose, resetUrl }) {
  const intro = INTRO_BY_PURPOSE[purpose];
  const cta = CTA_BY_PURPOSE[purpose];
  const expiryLabel = EXPIRY_LABEL_BY_PURPOSE[purpose];
  const retryGuidance = EXPIRED_RETRY_GUIDANCE_BY_PURPOSE[purpose];

  return `${intro}

${cta}

${resetUrl}

このリンクの有効期限は発行から${expiryLabel}です。
リンクは1回のみご利用いただけます。
有効期限が切れた場合は、お手数ですが${retryGuidance}

このメールに心当たりがない場合は、このメールを無視してください。
パスワードは変更されません。

――――――――――
エムエーシステム株式会社　照明サーチ
お問い合わせ：info@ma-system.co.jp（このメールへの返信でも届きます）`;
}

/**
 * { to: string, rawToken: string, purpose: 'initial' | 'reset' | 'trial' } を受け取り、
 * Resend APIへ1通送る。HTMLメールは作らない(textのみ)。失敗時は例外を投げる
 * (呼び出し側がロールバック処理を行う。lib/welcomeEmail.jsのsendWelcomeEmail()と同じ構造)。
 */
export async function sendPasswordResetEmail({ to, rawToken, purpose }) {
  const subject = SUBJECT_BY_PURPOSE[purpose];
  if (!subject) {
    throw new Error(
      `[passwordResetMail] purposeは'initial'・'reset'・'trial'のいずれかを指定してください(渡された値: ${JSON.stringify(purpose)})`
    );
  }

  const resetUrl = buildPasswordResetUrl(rawToken);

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
        text: buildEmailText({ purpose, resetUrl }),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    console.error('[passwordResetMail] Resendへのリクエストに失敗しました:', err.name, err.message);
    throw new Error('パスワード設定メールの送信に失敗しました(リクエストエラー)');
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
      '[passwordResetMail] Resendがエラーを返しました:',
      response.status,
      detail?.name,
      detail?.message
    );
    throw new Error(`パスワード設定メールの送信に失敗しました(status: ${response.status})`);
  }
}
