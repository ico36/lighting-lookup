// api/reset-password.js
// パスワード設定・再設定の確認・確定エンドポイント。
//
// GET  ?token=... ... 画面を開いた時点でリンクの有効性とpurpose(初回設定/再設定/
//                      無料お試しの文言出し分け用)だけを確認する(読み取りのみ、消費しない)。
// POST { token, password } ... 実際にパスワードを確定する。トークンを消費した上で
//                      password:{email}を更新し、成功した場合はそのままログイン済み
//                      状態(新形式セッショントークン)で返す(デバイスに疎い利用者に
//                      設定後もう一度ログイン画面で入力させないため)。
//
// 【purpose:'trial'の確定(決定事項1〜3)】
//   - 確定(confirmTrial())は、Stripeで照明サーチの有効な契約が無い場合だけ行う
//     (checkActiveSubscriptionLive()を直接呼ぶ、キャッシュ(getSubscriptionStateCached)
//     は使わない。お試し期間中に契約した直後の空振りを避けるため)。有効な契約が
//     見つかった場合はconfirmTrial()を呼ばず、通常の契約者としてログインさせる
//     (trial:{email}.statusはpendingのまま残り、「pendingというだけでは確定しない」
//     という決定事項をそのまま満たす)。
//   - 使い回し対策は端末→正規化メール(Gmailの「+」)→IPの順で、トークンの消費
//     (GETDEL)・パスワードの保存より前に行う。途中で却下した場合、それより後の
//     チェックは行わない(例: 端末で却下されたらIPの件数は消費しない。決定事項2)。
//     正規化メールの予約はSET NXで行い、後続のチェック(IP・トークン消費)に
//     失敗したら releaseTrialCanonicalEmail() で戻す(同時に2回送信されても
//     登録が2回成立しないようにするため)。
//   - チェックの途中(正規化メールの予約・IPの確保・Stripeの確認)でRedis/Stripeの
//     障害が起きた場合は、トークンを消費せずに「時間をおいて再度お試しください」
//     と案内する(途中まで確保した分はreleaseで戻す)。

import { isAdminEmail } from '../lib/adminEmails';
import { createSessionToken } from './_auth';
import { getSubscriptionStateCached, checkActiveSubscriptionLive } from '../lib/subscription';
import { readQuota } from '../lib/quota';
import { getTosConsent, isTosConsentCurrent, detectAndRecordCheckoutConsent } from '../lib/legalConsent';
import { assignMemberNoIfMissing, hasMemberNo } from '../lib/memberNo';
import { peekPasswordResetToken, consumePasswordResetToken } from '../lib/passwordReset';
import { hashPassword, isValidPassword, PASSWORD_MIN_LENGTH } from '../lib/password';
import { setPasswordRecord } from '../lib/passwordStore';
import { getClientIp } from '../lib/rateLimit';
import {
  TRIAL_PLAN_LIMITS,
  TRIAL_DEVICE_COOKIE_NAME,
  TRIAL_DEVICE_TTL_SECONDS,
  confirmTrial,
  generateTrialDeviceToken,
  isTrialDeviceUsed,
  markTrialDeviceUsed,
  isConfirmedTrialUser,
  reserveTrialCanonicalEmail,
  releaseTrialCanonicalEmail,
  reserveTrialConfirmIp,
  releaseTrialConfirmIp,
} from '../lib/trial';
import { buildTrialQuotaResponse } from '../lib/trialQuota';
import { recordTrialStatsEvent } from '../lib/trialStats';

// 期限切れ・使用済み・存在しないトークンのいずれも同じ応答にする(どちらが原因かを
// 利用者が区別しても対処は同じ「もう一度要求し直す」ため)。
function tokenInvalidResponse(res) {
  return res.status(400).json({
    code: 'TOKEN_INVALID',
    error: 'このリンクは無効です。有効期限切れ、または既に使用されている可能性があります',
  });
}

// 決定事項3: 却下時の文言は固定。申し込み・問い合わせへの導線は画面側(別工程)が付ける。
function trialAlreadyUsedResponse(res) {
  return res.status(409).json({
    code: 'TRIAL_ALREADY_USED',
    error:
      '無料お試しは、お一人様1回までです。続けてお使いになる場合は、お申し込みへお進みください。' +
      'お心当たりのない場合は、お問い合わせください。',
  });
}

function trialConfirmUnavailableResponse(res) {
  return res.status(503).json({
    code: 'TRIAL_CONFIRM_UNAVAILABLE',
    error: 'ただいま確認処理が混み合っています。しばらく時間をおいて再度お試しください',
  });
}

function readCookie(req, name) {
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

function setTrialDeviceCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${TRIAL_DEVICE_COOKIE_NAME}=${token}; Max-Age=${TRIAL_DEVICE_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`
  );
}

async function handlePeek(req, res) {
  const { token } = req.query || {};
  if (typeof token !== 'string' || !token) {
    return res.status(400).json({ error: 'トークンが指定されていません' });
  }

  const record = await peekPasswordResetToken(token);
  if (!record) {
    return tokenInvalidResponse(res);
  }

  return res.status(200).json({ email: record.email, purpose: record.purpose });
}

/**
 * purpose:'trial'の使い回し対策チェック。決定事項2の順(端末→正規化メール→IP)で
 * 行い、途中で却下されたら以降のチェックは行わない。
 *
 * @returns {Promise<
 *   | { ok: true, deviceToken: string, canonicalKey: string|null, ipReserved: boolean }
 *   | { ok: false, response: 'rejected' | 'unavailable' }
 * >}
 */
async function runTrialAbuseChecks(req, email) {
  const existingDeviceToken = readCookie(req, TRIAL_DEVICE_COOKIE_NAME);

  try {
    if (existingDeviceToken && (await isTrialDeviceUsed(existingDeviceToken))) {
      return { ok: false, response: 'rejected' };
    }
  } catch (err) {
    console.error('[reset-password] 端末の確認に失敗しました:', err);
    return { ok: false, response: 'unavailable' };
  }

  let canonicalKey = null;
  try {
    const canonical = await reserveTrialCanonicalEmail(email);
    if (!canonical.claimed) {
      return { ok: false, response: 'rejected' };
    }
    canonicalKey = canonical.key;
  } catch (err) {
    console.error(`[reset-password] ${email} の正規化メール予約に失敗しました:`, err);
    return { ok: false, response: 'unavailable' };
  }

  const ip = getClientIp(req);
  try {
    const ipReservation = await reserveTrialConfirmIp(ip);
    if (!ipReservation.allowed) {
      await releaseTrialCanonicalEmail(canonicalKey);
      return { ok: false, response: 'rejected' };
    }
  } catch (err) {
    console.error(`[reset-password] ${ip} のIP確認に失敗しました:`, err);
    await releaseTrialCanonicalEmail(canonicalKey);
    return { ok: false, response: 'unavailable' };
  }

  return {
    ok: true,
    deviceToken: existingDeviceToken || generateTrialDeviceToken(),
    canonicalKey,
    ip,
  };
}

async function handleConsumeTrial(req, res, peeked, rawToken, password) {
  const { email } = peeked;

  const abuseCheck = await runTrialAbuseChecks(req, email);
  if (!abuseCheck.ok) {
    if (abuseCheck.response === 'unavailable') {
      return trialConfirmUnavailableResponse(res);
    }
    return trialAlreadyUsedResponse(res);
  }
  const { deviceToken, canonicalKey, ip } = abuseCheck;

  // 決定事項1: Stripeで照明サーチの有効な契約が無いかをここで確認する
  // (checkActiveSubscriptionLive()、キャッシュ経由のgetSubscriptionStateCached()は
  // 使わない)。問い合わせ自体が失敗した場合は、ここまでに確保した分を戻す。
  let liveState;
  try {
    liveState = await checkActiveSubscriptionLive(email);
  } catch (err) {
    console.error(`[reset-password] ${email} の契約状態確認に失敗しました:`, err);
    await releaseTrialCanonicalEmail(canonicalKey);
    await releaseTrialConfirmIp(ip);
    return trialConfirmUnavailableResponse(res);
  }

  const consumed = await consumePasswordResetToken(rawToken);
  if (!consumed) {
    // 同時に2回送信された場合、先に処理が終わった側がここで既に消費している。
    // 後から来た側はここで弾かれ、登録が2回成立することはない。
    await releaseTrialCanonicalEmail(canonicalKey);
    await releaseTrialConfirmIp(ip);
    return tokenInvalidResponse(res);
  }

  const hash = await hashPassword(password);
  await setPasswordRecord(email, hash);

  await markTrialDeviceUsed(deviceToken);
  setTrialDeviceCookie(res, deviceToken);

  if (liveState.active) {
    // 有効な契約が見つかった(例: お試し登録後、確定前に別途契約した)。
    // trial:{email}はpendingのまま確定させず、通常の契約者としてログインさせる。
    const { limits, period, campaign } = liveState;
    const admin = isAdminEmail(email);

    if (!admin && !isTosConsentCurrent(await getTosConsent(email))) {
      await detectAndRecordCheckoutConsent(email);
    }
    if (!admin) {
      try {
        if (!(await hasMemberNo(email))) {
          await assignMemberNoIfMissing(email);
        }
      } catch (err) {
        console.error(`[reset-password] ${email} の会員番号採番に失敗しました:`, err);
      }
    }

    const token2 = createSessionToken(email);
    const quota = await readQuota({ email, limits, period, campaign });
    return res.status(200).json({ success: true, loggedIn: true, admin, token: token2, quota });
  }

  // 有効な契約が無い。お試しを確定する。
  await confirmTrial(email);
  await recordTrialStatsEvent(email, 'confirmed');

  const token2 = createSessionToken(email);
  const quota = await buildTrialQuotaResponse(email);
  return res.status(200).json({ success: true, loggedIn: true, admin: false, trial: true, token: token2, quota });
}

async function handleConsume(req, res) {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !token) {
    return res.status(400).json({ error: '再設定用のリンクが正しくありません' });
  }
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `パスワードは${PASSWORD_MIN_LENGTH}文字以上で入力してください` });
  }

  // purposeを先に確認する(消費しない読み取りのみ)。'trial'の場合はここで
  // トークンをまだ消費しない(使い回し対策のチェックに通ってから消費するため)。
  const peeked = await peekPasswordResetToken(token);
  if (!peeked) {
    return tokenInvalidResponse(res);
  }

  if (peeked.purpose === 'trial') {
    return handleConsumeTrial(req, res, peeked, token, password);
  }

  // 【初回設定・再設定(trial以外)は従来どおり】検証と消費(GETDEL)を1手で行うため、
  // ここで既にトークンは使用済みになる(lib/passwordReset.jsのconsumePasswordResetToken()
  // 参照)。これ以降に失敗しても同じトークンは再利用できないため、利用者には
  // 「パスワードを忘れた方」からやり直してもらう必要がある。
  const consumed = await consumePasswordResetToken(token);
  if (!consumed) {
    return tokenInvalidResponse(res);
  }

  const { email } = consumed;

  const hash = await hashPassword(password);
  await setPasswordRecord(email, hash);

  // お試し登録済み(trial:{email}.status === 'confirmed')の人が「パスワードを
  // 忘れた方」から再設定した場合(purposeは'reset'、ここには来ない'trial'とは別の
  // 経路)。お試しはStripe顧客を持たないため、下のgetSubscriptionStateCached()では
  // 必ずactive:falseになり、再設定したのにloggedIn:falseになってしまう
  // (api/login.js・api/webauthn/login-verify.jsと同じ理由の修正)。
  let limits;
  let period;
  let campaign;
  let trial = false;
  if (await isConfirmedTrialUser(email)) {
    trial = true;
    limits = TRIAL_PLAN_LIMITS;
    period = null;
    campaign = null;
  } else {
    // 契約の再確認。api/login.jsと同じ、getSubscriptionStateCached()による
    // 再チェック。パスワードの保存自体は契約の有無に関わらず成立させる
    // (ky-formのsignup.jsと同じ、契約が無くてもアカウント操作自体は完了させる方針)。
    // 有効でない場合は、ログイン済み状態にはせず(トークンは発行しない)、
    // 「設定は完了したが自動ログインはできない」ことをloggedIn: falseで伝える。
    // フロントは通常のログイン画面に戻し、そこで契約状態に応じた案内を見せる。
    const state = await getSubscriptionStateCached(email);
    if (!state.active) {
      return res.status(200).json({ success: true, loggedIn: false });
    }
    ({ limits, period, campaign } = state);
  }

  const admin = !trial && isAdminEmail(email);

  // Checkoutのconsent_collectionで既に同意済みなら、ログイン後の確認ゲートを
  // 二重に出さないようここで検出・記録しておく(api/login.jsと同じ処理・同じ条件)。
  // 新規契約者はウェルカムメールのリンクから直接ここに来て自動ログインするため、
  // 最初の入口がapi/login.jsではなくこちらになる。ここに無いと、Checkoutで
  // 同意済みの人に同意確認が再表示されてしまう。失敗してもログイン自体は継続する
  // (detectAndRecordCheckoutConsent()内で吸収済み)。お試しはStripe Checkoutを
  // 経由しないため対象外(管理者と同じ理由)。
  if (!admin && !trial && !isTosConsentCurrent(await getTosConsent(email))) {
    await detectAndRecordCheckoutConsent(email);
  }

  // 会員番号の採番フォールバック。api/login.jsと同じ保険(Webhookが届かなかった
  // 場合用)。管理者・お試しはどちらもStripe顧客を持たないため対象外。
  // 失敗しても処理自体は継続する。
  if (!admin && !trial) {
    try {
      if (!(await hasMemberNo(email))) {
        await assignMemberNoIfMissing(email);
      }
    } catch (err) {
      console.error(`[reset-password] ${email} の会員番号採番に失敗しました:`, err);
    }
  }

  const token2 = createSessionToken(email);
  const quota = trial ? await buildTrialQuotaResponse(email) : await readQuota({ email, limits, period, campaign });
  return res.status(200).json({ success: true, loggedIn: true, admin, trial, token: token2, quota });
}

export default async function handler(req, res) {
  if (req.method === 'GET') return handlePeek(req, res);
  if (req.method === 'POST') return handleConsume(req, res);
  return res.status(405).json({ error: 'Method not allowed' });
}
