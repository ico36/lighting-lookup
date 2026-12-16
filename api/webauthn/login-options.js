// api/webauthn/login-options.js
// パスキーログイン(navigator.credentials.get())用のオプションを発行するAPI。
// ログイン画面のconditional UI(autocomplete="username webauthn")から、ページを
// 開いた時点で呼ぶ。emailはまだ分からない(usernameless)ため、allowCredentialsは
// 指定せず、ブラウザ側にOS/ブラウザが保持する発見可能クレデンシャルの中から
// 選ばせる。
//
// 必要な環境変数:
//   KV_REST_API_URL, KV_REST_API_TOKEN
//
// Redisキー:
//   ratelimit:webauthn:login-options:ip:{ip} ... IP単位の緩い回数制限(下記参照)
//   webauthn:challenge:auth:{nonce} ... lib/passkeyStore.js参照

import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { getClientIp, checkRateLimit } from '../../lib/rateLimit';
import { redisKey } from '../../lib/redis';
import { getRpId } from '../../lib/webauthn';
import { saveAuthenticationChallenge } from '../../lib/passkeyStore';

// 未認証でも叩けるエンドポイントのため、連打によるRedis書き込みの消費を防ぐ
// 目的でIP単位の緩い制限をかける(パスワードの5回/15分ロックとは性質が異なり、
// ここは「推測」を防ぐための制限ではない。conditional UIがチャレンジの有効期限
// 切れ(5分)のたびに取り直す想定(工程6)のため、通常利用では十分な余裕を持たせる)。
const RATE_LIMIT = 30;
const RATE_LIMIT_WINDOW_SECONDS = 60 * 15;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = getClientIp(req);
  const ok = await checkRateLimit(
    redisKey('ratelimit', 'webauthn', 'login-options', 'ip', ip),
    RATE_LIMIT,
    RATE_LIMIT_WINDOW_SECONDS
  );
  if (!ok) {
    return res.status(429).json({ error: 'しばらく時間をおいて再度お試しください' });
  }

  const options = await generateAuthenticationOptions({
    rpID: getRpId(),
    userVerification: 'required',
  });

  const nonce = await saveAuthenticationChallenge(options.challenge);

  return res.status(200).json({ options, nonce });
}
