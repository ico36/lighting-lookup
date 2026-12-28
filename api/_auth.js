// api/_auth.js
// login.jsが発行したセッショントークンを検証する共通ヘルパー
// ファイル名を _auth.js のように先頭にアンダースコアを付けておくと、
// Vercelがこれ自体を独立したAPIエンドポイントとして公開しないため安全です。

import crypto from 'crypto';
import { getSubscriptionStateCached } from '../lib/subscription';
import { getPasswordRecord } from '../lib/passwordStore';
import { isAdminEmail } from '../lib/adminEmails';
import { getTosConsent, isTosConsentCurrent, detectAndRecordCheckoutConsent } from '../lib/legalConsent';
import { assignMemberNoIfMissing, hasMemberNo } from '../lib/memberNo';
import { readQuota } from '../lib/quota';
import { TRIAL_PLAN_LIMITS, isConfirmedTrialUser } from '../lib/trial';
import { buildTrialQuotaResponse } from '../lib/trialQuota';

const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 30; // セッション有効期間: 30日

function signPayload(payload) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * email + 発行時刻 + 有効期限をSESSION_SECRETで署名したセッショントークンを発行する。
 * パスワードログイン方式への移行(issuedAtの追加)に伴い新設。api/login.js・
 * api/reset-password.jsの両方がこれを呼ぶ(トークン発行を1箇所に集約する)。
 */
export function createSessionToken(email) {
  const issuedAt = Date.now();
  const expiresAt = issuedAt + SESSION_DURATION_SECONDS * 1000;
  const payload = `${email}:${issuedAt}:${expiresAt}`;
  const signature = signPayload(payload);
  return Buffer.from(`${payload}:${signature}`).toString('base64url');
}

/**
 * トークンを復号し、{ email, issuedAt } を返す。無効なら null。
 *
 * 【新形式(4パート: email:issuedAt:expiresAt:signature)】createSessionToken()が
 * 発行する現行形式。issuedAtを持つため、authenticate()はパスワード変更後に
 * 発行された古いトークンかどうかを判定できる。
 *
 * 【旧形式(3パート: email:expiresAt:signature)】パスワードログイン方式への切り替え前
 * (OTPログイン時代)に発行されたトークン。issuedAtを持たないため、ここではissuedAt: null
 * を返し、authenticate()側でパスワード変更後の無効化チェックそのものをスキップする。
 * 署名検証・有効期限(30日)チェック自体は通常どおり行うため、切り替えデプロイの瞬間に
 * 既存ユーザーの手元のトークンを無効化してしまう(全員ログアウトされる)事態を避ける
 * ための意図的な後方互換。新形式へは、次にログインするか・パスワードを設定した時点で
 * 自然に切り替わる(最長でも旧トークンの発行から30日で旧形式は無くなる)。
 */
export function decodeSessionToken(token) {
  if (!token || typeof token !== 'string') return null;

  let decoded;
  try {
    decoded = Buffer.from(token, 'base64url').toString('utf8');
  } catch (e) {
    return null;
  }

  const parts = decoded.split(':');

  if (parts.length === 4) {
    const [email, issuedAtStr, expiresAtStr, signature] = parts;
    const issuedAt = Number(issuedAtStr);
    const expiresAt = Number(expiresAtStr);
    if (!email || !issuedAt || !expiresAt || !signature) return null;
    if (Date.now() > expiresAt) return null;

    const payload = `${email}:${issuedAtStr}:${expiresAtStr}`;
    if (!timingSafeEqualHex(signPayload(payload), signature)) return null;

    return { email, issuedAt };
  }

  if (parts.length === 3) {
    const [email, expiresAtStr, signature] = parts;
    const expiresAt = Number(expiresAtStr);
    if (!email || !expiresAt || !signature) return null;
    if (Date.now() > expiresAt) return null;

    const payload = `${email}:${expiresAtStr}`;
    if (!timingSafeEqualHex(signPayload(payload), signature)) return null;

    return { email, issuedAt: null };
  }

  return null;
}

/**
 * トークンを検証し、有効なら email を返す。無効なら null を返す。
 * 新形式・旧形式どちらも受理する(decodeSessionToken()参照)。
 */
export function verifySessionToken(token) {
  return decodeSessionToken(token)?.email ?? null;
}

/**
 * 認証の実体。requireAuth() と requireAuthWithPlan() の共通部分。
 * 成功したら { email, limits, period }、失敗したらレスポンスを返した上で null。
 *
 * トークンの署名・有効期限に加えて、Stripeのサブスク状態も(Redisに短いTTLで
 * キャッシュしつつ)再チェックする。解約済みなのに古いセッショントークンが
 * 有効期限(30日)まで使えてしまう問題への対応。
 *
 * 管理者(ADMIN_EMAILS)の扱いは getSubscriptionStateCached() 側に集約されている
 * (Stripe顧客を持たないため、照会もキャッシュもせず「有効・全部無制限・期間なし」を
 * 即返す)。以前はここでも isAdminEmail() で早期リターンしていたが、同じ判定が
 * 2箇所にあると片方だけ直したときに管理者が締め出されるため、判定は
 * lib/subscription.js の1箇所だけに寄せている。
 *
 * 無料お試し確定者(trial:{email}.status === 'confirmed')も、Stripeの契約確認
 * (getSubscriptionStateCached)より先に判定する(api/login.js・
 * api/webauthn/login-verify.jsも同様)。お試しはStripe顧客を持たないため、
 * 後続のgetSubscriptionStateCached()を呼ぶと必ずactive:falseになってしまう。
 * この判定自体が失敗した場合(Redis障害等)はトライアル扱いにせず、通常の
 * Stripe経路にフォールバックする(isConfirmedTrialUser()参照)。
 */
async function authenticate(req, res) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length)
    : null;

  let decoded;
  try {
    decoded = decodeSessionToken(token);
  } catch (err) {
    // SESSION_SECRET未設定・破損など設定不備が主な原因。詳細はログのみに残し、
    // クライアントには一貫したJSON形式のエラーのみ返す（生の500ページを防ぐ）。
    console.error('[auth] セッション検証中にエラーが発生しました（SESSION_SECRETの設定を確認してください）:', err);
    res.status(500).json({ error: '認証エラーが発生しました' });
    return null;
  }

  if (!decoded) {
    res.status(401).json({ error: 'ログインが必要です' });
    return null;
  }

  const { email, issuedAt } = decoded;

  // パスワード変更後に発行し直された後の古いトークンを無効化する(他端末の強制ログアウト)。
  // issuedAtが無い(旧形式=OTPログイン時代に発行されたトークン)場合はこのチェック自体を
  // 行わない(decodeSessionToken()のコメント参照。切り替え直後に既存ユーザー全員が
  // ログアウトされるのを避けるための意図的な措置)。
  if (issuedAt !== null) {
    const passwordRecord = await getPasswordRecord(email);
    if (passwordRecord && passwordRecord.updatedAt > issuedAt) {
      res.status(401).json({ error: '認証エラーが発生しました' });
      return null;
    }
  }

  if (await isConfirmedTrialUser(email)) {
    return { email, limits: TRIAL_PLAN_LIMITS, period: null, campaign: null };
  }

  const { active, limits, period, campaign } = await getSubscriptionStateCached(email);
  if (!active) {
    res.status(401).json({ error: '認証エラーが発生しました' });
    return null;
  }

  return { email, limits, period, campaign };
}

/**
 * リクエストからトークンを取り出して検証し、
 * 無効なら401を返して null を返す補助関数。
 *
 * 【戻り値はメールアドレスの文字列のまま】プラン上限が要らないエンドポイントを
 * 一切変更しなくて済むよう、この関数のシグネチャは据え置いてある。
 * 戻り値をオブジェクトに変えたり、String オブジェクトに包んでプロパティを生やす
 * (`typeof` が 'object' になる)方法は採っていない。lib/redis.js の redisKey() が
 * パーツに文字列以外を渡されると例外にするため、包むと api/company.js や
 * lib/cases.js が実行時に落ちるのが理由。
 * 上限・請求期間も必要な場合は requireAuthWithPlan() を使うこと。
 *
 * 使い方（analyze.js や product-detail.js の冒頭に追加）:
 *
 *   import { requireAuth } from './_auth';
 *
 *   export default async function handler(req, res) {
 *     const email = await requireAuth(req, res);
 *     if (!email) return; // requireAuth内で既に401/500レスポンス済みなのでここで終了
 *
 *     // ここから先は認証済みの処理
 *     ...
 *   }
 */
export async function requireAuth(req, res) {
  const auth = await authenticate(req, res);
  return auth ? auth.email : null;
}

/**
 * requireAuth() と同じ認証を行い、契約中プランの上限と請求期間も返す。
 * 検索回数の上限判定など、プラン情報が要るエンドポイント向け。
 *
 *   import { requireAuthWithPlan } from './_auth';
 *
 *   export default async function handler(req, res) {
 *     const auth = await requireAuthWithPlan(req, res);
 *     if (!auth) return; // 既に401/500レスポンス済み
 *     const { email, limits, period } = auth;
 *     ...
 *   }
 *
 * limits は { plan, searchLimit, caseLimit, retentionDays }。数値は -1 が無制限で、
 * lib/subscription.js の isUnlimited() で判定する。回数2倍キャンペーン対象の場合、
 * searchLimit は既に2倍の値になっている(campaignの有無で呼び出し側が計算し直す
 * 必要はない)。
 * period は請求期間 { start, end }（ミリ秒エポック）で、取得できない場合は null。
 * null のときは「カウントしない・ブロックしない」で扱うこと（詳細は
 * lib/subscription.js の checkActiveSubscriptionLive() のコメントを参照）。
 * campaign は回数2倍キャンペーンの状態。{ active: true, estimatedEndAt, normalSearchLimit }
 * (estimatedEndAtは2倍が適用される最後の請求期間の次の更新日の見積り、ミリ秒エポック。
 * normalSearchLimitは2倍にする前の上限) か、対象外ならnull。
 *
 * @returns {Promise<{email: string, limits: {plan: string, searchLimit: number, caseLimit: number, retentionDays: number}, period: {start: number, end: number} | null, campaign: {active: true, estimatedEndAt: number, normalSearchLimit: number} | null} | null>}
 */
export async function requireAuthWithPlan(req, res) {
  return authenticate(req, res);
}

/**
 * ログイン成立後の共通処理。パスワード(api/login.js・api/reset-password.js)・
 * パスキー(api/webauthn/login-verify.js)のどちらで本人確認できた場合も同じ:
 * ADMIN_EMAILSバイパスの判定、ToS同意の自動検出、会員番号採番の保険、
 * セッショントークンの発行、残り回数の取得を行い{ admin, token, quota }を返す。
 *
 * 呼び出し側は、事前にgetSubscriptionStateCached()で契約が有効であることを
 * 確認済みであることが前提(ここでは契約状態を再確認しない。呼び出しのたびに
 * 重複してStripe/Redisへ問い合わせないため)。
 *
 * 【無料お試し確定者(limits.plan === 'trial')】呼び出し側(api/login.js・
 * api/webauthn/login-verify.js)がisConfirmedTrialUser()で判定し、TRIAL_PLAN_LIMITS・
 * period:null・campaign:nullを渡してくる前提。Stripe顧客を持たないため、
 * ToS同意の自動検出(Stripe Checkoutのconsent_collectionを見る)・会員番号採番は
 * 管理者と同じ理由でどちらもスキップする(ToS同意は既存の#tos-gate/
 * source:'gate'の手動確認フローに任せる)。回数はreadQuota()(period:nullを
 * 「カウントしない=無制限」として扱ってしまう)ではなくbuildTrialQuotaResponse()
 * (lib/trialQuota.js)を使う。
 */
export async function finalizeSessionLogin(email, { limits, period, campaign }) {
  const trial = limits?.plan === 'trial';
  const admin = !trial && isAdminEmail(email);

  // Checkoutのconsent_collectionで既に同意済みなら、ログイン後の確認ゲートを
  // 二重に出さないようここで検出・記録しておく。失敗してもログイン自体は継続する
  // (detectAndRecordCheckoutConsent()内で吸収済み)。
  if (!admin && !trial && !isTosConsentCurrent(await getTosConsent(email))) {
    await detectAndRecordCheckoutConsent(email);
  }

  // 会員番号の採番フォールバック。Webhookが届かなかった場合用の保険。
  // 管理者・トライアルはどちらもStripe顧客を持たないため対象外。
  // 失敗してもログイン自体は継続する。
  if (!admin && !trial) {
    try {
      if (!(await hasMemberNo(email))) {
        await assignMemberNoIfMissing(email);
      }
    } catch (err) {
      console.error(`[finalizeSessionLogin] ${email} の会員番号採番に失敗しました:`, err);
    }
  }

  const token = createSessionToken(email);
  const quota = trial ? await buildTrialQuotaResponse(email) : await readQuota({ email, limits, period, campaign });
  return { admin, token, quota, trial };
}
