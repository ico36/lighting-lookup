// lib/passwordReset.js
// パスワード設定・再設定トークンの発行・検証。メール送信(lib/passwordResetMail.js)・
// APIのレート制限やレスポンス組み立て(api/forgot-password.js・api/reset-password.js)は
// 一切扱わない。ここにあるのは「トークンの生成・ハッシュ化・保存・検証・無効化」だけ。
//
// 【initial/reset/trialの統合】新規契約者への初回設定(purpose:'initial'、ウェルカム
// メール・既存契約者への一斉移行メール)と、「パスワードを忘れた方」からの再設定
// (purpose:'reset')、無料お試しの確認メール(purpose:'trial')は、同じトークンの
// 仕組みを共有する。有効期限だけpurposeで変える(initial=7日、reset=1時間、
// trial=48時間)。画面の文言(「設定」/「再設定」)の出し分けはAPI・フロント側が
// purposeを見て行う(trialは'initial'と同じ「パスワードを設定」の文言のまま、
// public/index.htmlのRESET_PASSWORD_HEADING_BY_PURPOSEは変更しない)。
//
// 【保存方式】ky-form(lib/passwordReset.js、Postgres)のtoken_hash方式と同じ考え方。
// 生トークンはメールのリンクにのみ載せ、Redisにはsha256ハッシュだけを保存する
// (256bitのランダム値なので、ハッシュから生トークンを逆算されることもなければ、
// SESSION_SECRET等の鍵への依存も増やさない)。
//
// Redisキー:
//   pwreset:token:{tokenHash} ... { email, purpose, createdAt }。TTLはpurposeごと
//   pwreset:active:{email}    ... 直近発行したトークンのtokenHash。同じアカウントの
//                                 未使用トークンを1本に絞るための目印(新規発行時に
//                                 古い方をこれで見つけてDELする。ky-formが
//                                 UPDATE...WHERE used_at IS NULLで一括失効させるのと
//                                 同じ目的)

import crypto from 'crypto';
import { redis, redisKey } from './redis';

const TOKEN_BYTES = 32;

const TTL_SECONDS_BY_PURPOSE = {
  initial: 60 * 60 * 24 * 7, // 7日
  reset: 60 * 60, // 1時間(ky-formと同じ)
  trial: 60 * 60 * 48, // 48時間(無料お試しの確認メール)
};

function assertValidPurpose(purpose) {
  if (!TTL_SECONDS_BY_PURPOSE[purpose]) {
    throw new Error(
      `[passwordReset] purposeは'initial'・'reset'・'trial'のいずれかを指定してください(渡された値: ${JSON.stringify(purpose)})`
    );
  }
}

function tokenKey(tokenHash) {
  return redisKey('pwreset', 'token', tokenHash);
}

function activeKey(email) {
  return redisKey('pwreset', 'active', email);
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * トークンを発行する。purposeは'initial'(新規契約者の初回設定・既存契約者への
 * 一斉移行)・'reset'(パスワードを忘れた方)・'trial'(無料お試しの確認メール)の
 * いずれか。
 *
 * 【ttlSecondsで有効期限を上書きできる理由】purposeごとの既定値(initial=7日、
 * reset=1時間)は、ウェルカムメール・一斉移行メールのように「本人が直接
 * 要求したわけではないメール」を長めに保つためのもの。api/forgot-password.jsの
 * ように利用者自身がその場で要求する経路では、purpose:'initial'(文言上は
 * 「設定」)であっても1時間で十分なため、ttlSecondsを渡して上書きできるようにする。
 * 省略した場合はpurposeの既定値を使う。
 *
 * 同じアカウントの未使用トークンは発行時に無効化する(複数の有効なリンクが
 * 同時に存在する状態を作らない。ky-formのcreatePasswordResetToken()と同じ方針)。
 * purpose:'initial'で発行した後にpurpose:'reset'を発行した場合(またはその逆)も
 * 同様に、常に最新の1本だけが有効になる。
 *
 * @returns {Promise<string>} rawToken(メールのリンクに載せる生トークン。Redisには
 *   保存しないため、呼び出し元がそのままメール送信に使うこと)
 */
export async function createPasswordResetToken(email, { purpose, ttlSeconds } = {}) {
  assertValidPurpose(purpose);

  const resolvedTtlSeconds = ttlSeconds ?? TTL_SECONDS_BY_PURPOSE[purpose];
  const rawToken = crypto.randomBytes(TOKEN_BYTES).toString('hex');
  const tokenHash = hashToken(rawToken);

  const oldTokenHash = await redis.get(activeKey(email));
  if (oldTokenHash) {
    await redis.del(tokenKey(oldTokenHash));
  }

  await redis
    .pipeline()
    .set(tokenKey(tokenHash), { email, purpose, createdAt: Date.now() }, { ex: resolvedTtlSeconds })
    .set(activeKey(email), tokenHash, { ex: resolvedTtlSeconds })
    .exec();

  return rawToken;
}

/**
 * トークンを検証し、有効なら使用済みにして{ email, purpose }を返す。無効
 * (期限切れ・使用済み・存在しない)ならnullを返す。
 *
 * GETDELで読み出しと削除を1手で行う(ky-formのUPDATE...SET used_at...RETURNINGと
 * 同じ、同じトークンへの同時リクエストがどちらも有効と判定してしまう競合を避けるため)。
 * 消費が成功したら、同じアカウントの「直近発行したトークン」の目印
 * (pwreset:active:{email})も片付けるが、値が今回消費したtokenHashと一致する場合に
 * 限る。無条件にDELすると、この消費とほぼ同時に別のトークンが新規発行された場合
 * (createPasswordResetToken()がpwreset:active:{email}を新しいtokenHashで上書きした
 * 直後)に、その新しい方の目印を誤って消してしまい、次にさらに新しいトークンを発行した
 * 際、本来失効させるべき「今発行し直した1本前」を見つけられなくなる
 * (同一アカウントで複数の有効なトークンが残ってしまう)。
 */
export async function consumePasswordResetToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length === 0) return null;
  const tokenHash = hashToken(rawToken);

  const record = await redis.getdel(tokenKey(tokenHash));
  if (!record) return null;

  const currentActiveHash = await redis.get(activeKey(record.email));
  if (currentActiveHash === tokenHash) {
    await redis.del(activeKey(record.email));
  }

  return { email: record.email, purpose: record.purpose };
}

/**
 * 使用済みにせず、有効かどうかだけを確認する(読み取りのみ)。設定・再設定画面を
 * 開いた時点で、入力欄を出す前にリンクの有効性と文言出し分け用のpurposeを見るために
 * 使う。ここで消費してしまうと画面を開いただけでリンクが無効化されるため、
 * consumePasswordResetToken()とは分離している(ky-formのisPasswordResetTokenValid()と
 * 同じ分離方針)。
 */
export async function peekPasswordResetToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length === 0) return null;
  const tokenHash = hashToken(rawToken);

  const record = await redis.get(tokenKey(tokenHash));
  if (!record) return null;

  return { email: record.email, purpose: record.purpose };
}

export const PASSWORD_RESET_TOKEN_TTL_SECONDS_BY_PURPOSE = TTL_SECONDS_BY_PURPOSE;
