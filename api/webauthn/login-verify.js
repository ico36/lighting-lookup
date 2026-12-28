// api/webauthn/login-verify.js
// api/webauthn/login-options.jsが発行したオプションに対する
// navigator.credentials.get()の結果を検証し、成立したらログイン済みにするAPI。
// usernamelessなため、どのemailのログインかはcredentialIDの逆引き
// (lib/passkeyStore.jsのgetPasskeyOwnerEmail())で初めて分かる。
//
// 【失敗理由を外から区別させない】次のいずれも同じ文言・同じコードのエラーに
// する(どの段階で失敗したかが分かると、credentialIDの存在有無を外部から探る
// 手がかりになるため、api/forgot-password.jsの「契約の有無を常に同じ応答に
// する」方針と同じ考え方):
//   - チャレンジが期限切れ・使用済み(nonceが無効)
//   - credentialIDからemailが逆引きできない
//   - 逆引きできたemailのpasskeysに、そのcredentialIDの記録が無い(削除済み)
//   - 署名の検証(verifyAuthenticationResponse)に失敗した
// 契約確認(SUBSCRIPTION_INACTIVE)は、本人確認(上記4つ)が終わった後の別の判定
// のため、このまとめの対象外(credentialIDの存在有無とは無関係な情報のため、
// api/login.jsと同じ扱いでよい)。
//
// api/login.js・api/reset-password.jsと同じ後処理(ADMIN_EMAILSバイパス・ToS同意の
// 自動検出・会員番号採番・セッショントークン発行)はapi/_auth.jsの
// finalizeSessionLogin()に共通化してあるので、ここでは繰り返さない。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN, SESSION_SECRET
//
// Redisキー:
//   ratelimit:webauthn:login-verify:ip:{ip} ... IP単位の緩い回数制限
//   webauthn:challenge:auth:{nonce}・passkeys:{email}・passkeyOwner:{credentialID}
//     ... lib/passkeyStore.js参照

import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { getClientIp, checkRateLimit } from '../../lib/rateLimit';
import { redisKey } from '../../lib/redis';
import { getRpId, getExpectedOrigin } from '../../lib/webauthn';
import {
  consumeAuthenticationChallenge,
  getPasskeyOwnerEmail,
  getPasskeyRecord,
  updatePasskeyUsage,
} from '../../lib/passkeyStore';
import { getSubscriptionStateCached } from '../../lib/subscription';
import { finalizeSessionLogin } from '../_auth';
import { TRIAL_PLAN_LIMITS, isConfirmedTrialUser } from '../../lib/trial';

// login-options.jsと同じ考え方のIP単位の緩い制限(推測を防ぐためではなく、
// 未認証エンドポイントへの連打を抑えるためのもの)。
const RATE_LIMIT = 30;
const RATE_LIMIT_WINDOW_SECONDS = 60 * 15;
const CREDENTIAL_ID_LOG_PREFIX_LENGTH = 8;

// 利用者への応答はどの段階の失敗も同じ(loginFailedResponse()参照、方針は冒頭コメント
// 参照)だが、サーバーログにだけ失敗段階とcredentialIDの先頭数文字(全体を出すと
// ログから特定のパスキーを狙い撃ちする手がかりになり得るため、診断に足りる範囲に
// 絞る)を残す。原因調査(なりすまし/端末に古いパスキーが残っている等)のための
// 最小限の記録で、応答内容には一切影響しない。
function logLoginVerifyFailure(stage, credentialID) {
  const prefix =
    typeof credentialID === 'string' && credentialID
      ? credentialID.slice(0, CREDENTIAL_ID_LOG_PREFIX_LENGTH)
      : '(不明)';
  console.error(`[login-verify] 失敗: ${stage} (credential_id先頭: ${prefix})`);
}

function loginFailedResponse(res) {
  return res.status(401).json({
    code: 'PASSKEY_LOGIN_FAILED',
    error: 'パスキーでのログインに失敗しました。もう一度お試しいただくか、パスワードでログインしてください',
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = getClientIp(req);
  const ipOk = await checkRateLimit(
    redisKey('ratelimit', 'webauthn', 'login-verify', 'ip', ip),
    RATE_LIMIT,
    RATE_LIMIT_WINDOW_SECONDS
  );
  if (!ipOk) {
    return res.status(429).json({ error: 'しばらく時間をおいて再度お試しください' });
  }

  const { response, nonce } = req.body || {};
  if (!response || typeof response !== 'object' || typeof nonce !== 'string' || !nonce) {
    return loginFailedResponse(res);
  }

  // 消費(GETDEL)してから検証する。以後に失敗しても同じチャレンジは再利用できない。
  const challenge = await consumeAuthenticationChallenge(nonce);
  if (!challenge) {
    logLoginVerifyFailure('チャレンジ無効(期限切れ・使用済み・未発行)', response.id);
    return loginFailedResponse(res);
  }

  const credentialID = response.id;
  if (typeof credentialID !== 'string' || !credentialID) {
    logLoginVerifyFailure('credential_id不正', credentialID);
    return loginFailedResponse(res);
  }

  const email = await getPasskeyOwnerEmail(credentialID);
  if (!email) {
    logLoginVerifyFailure('credential_id未登録(owner逆引き失敗)', credentialID);
    return loginFailedResponse(res);
  }

  const record = await getPasskeyRecord(email, credentialID);
  if (!record) {
    logLoginVerifyFailure('credential_id未登録(record削除済み)', credentialID);
    return loginFailedResponse(res);
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: getExpectedOrigin(),
      expectedRPID: getRpId(),
      credential: {
        id: credentialID,
        publicKey: isoBase64URL.toBuffer(record.publicKey),
        counter: record.counter,
        transports: record.transports,
      },
      requireUserVerification: true,
    });
  } catch (err) {
    logLoginVerifyFailure(`署名検証エラー(${err.name}: ${err.message})`, credentialID);
    return loginFailedResponse(res);
  }

  if (!verification.verified) {
    logLoginVerifyFailure('署名検証失敗(verified:false)', credentialID);
    return loginFailedResponse(res);
  }

  await updatePasskeyUsage(email, credentialID, verification.authenticationInfo.newCounter);

  // 無料お試し確定者は、Stripeの契約確認(getSubscriptionStateCached)より先に
  // 判定する(api/login.jsと同じ理由。お試しはStripe顧客を持たないため)。
  let limits;
  let period;
  let campaign;
  if (await isConfirmedTrialUser(email)) {
    limits = TRIAL_PLAN_LIMITS;
    period = null;
    campaign = null;
  } else {
    // 契約の再確認。パスワードログイン(api/login.js)と同じ、getSubscriptionStateCached()
    // による再チェック。
    const state = await getSubscriptionStateCached(email);
    if (!state.active) {
      return res.status(401).json({
        code: 'SUBSCRIPTION_INACTIVE',
        error: 'ご契約が確認できませんでした。お申し込み状況をご確認ください',
      });
    }
    ({ limits, period, campaign } = state);
  }

  const { admin, token, quota, trial } = await finalizeSessionLogin(email, { limits, period, campaign });
  return res.status(200).json({ success: true, admin, token, quota, trial });
}
