// lib/rateLimit.js
// クライアントIPの取得と、Redisベースの単純なレート制限の共通ヘルパー。
// 元はapi/login.js専用だったが、api/checkout.jsのget-signup-plans(メールアドレスを
// 使ったStripeへの照会)にも同じ仕組みが必要になったため切り出した。

import { redis } from './redis';

// クライアントの実IPを取得する。
// Vercelはエッジ層でx-forwarded-forを上書きし、外部からの偽装値は転送しない
// 仕様のため通常はx-forwarded-forのままでも安全だが
// (https://vercel.com/docs/headers/request-headers#x-forwarded-for)、
// 将来Vercelの手前に別プロキシ(CDN等)を追加した場合はx-forwarded-forが
// そちらの値で上書きされる可能性がある。x-vercel-forwarded-forは
// 「x-forwarded-forと同一だが外部プロキシの影響を受けないVercel内部専用の値」
// のため、これを優先して使う。
export function getClientIp(req) {
  const raw = req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '';
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value.split(',')[0].trim() || 'unknown-ip';
}

// INCRして初回だけEXPIREを付ける既存パターン。limitを超えたらfalseを返す。
export async function checkRateLimit(key, limit, windowSeconds) {
  const attempts = await redis.incr(key);
  if (attempts === 1) {
    await redis.expire(key, windowSeconds);
  }
  return attempts <= limit;
}

// ログイン試行回数制限用。checkRateLimit()は「呼ぶたびに数える」用途
// (OTP発行要求・パスワード再設定要求など)向けで、呼ぶたびにINCRしてしまうため、
// 正常なログイン成功のたびに枠を消費してしまうログイン試行回数制限には使えない。
// ky-formのisLoginLocked()/recordLoginFailure()/resetLoginAttempts()と同じ、
// 「判定は読むだけ・記録は失敗時だけ・成功時はリセット」という3関数構成にする。

// 現在のカウントがlimit以上ならロック中(true)。ロック判定はパスワード照合より前に
// 行い、ロック中は照合自体を行わない(bcryptのコストをかけさせない)。
export async function isLoginAttemptLimited(key, limit) {
  const count = await redis.get(key);
  return Number(count || 0) >= limit;
}

// 失敗を記録する。INCRして初回だけEXPIREを付ける(checkRateLimit()と同じパターン)。
export async function recordLoginFailure(key, windowSeconds) {
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, windowSeconds);
  }
}

// ログイン成功時、カウントをリセットする。
export async function resetLoginAttempts(key) {
  await redis.del(key);
}
