// lib/passkeyPrompt.js
// メイン画面のパスキー案内バナー(「顔認証・指紋認証でログインできるようになりました」)
// の表示可否を、アカウント単位の「今はしない」の記録から判定する。
//
// 【ルール】
//   - パスキーを1件でも登録済みなら表示しない(呼び出し側がlib/passkeyStore.jsの
//     listPasskeys()で確認する。ここでは扱わない)。
//   - まだ一度も「今はしない」を押していなければ表示する(初回)。
//   - 1回目の「今はしない」から30日経っていれば、もう一度だけ表示する(2回目)。
//   - 2回目も「今はしない」を押したら、以降は二度と表示しない。
//
// Redisキー:
//   passkeyPrompt:{email} ... { dismissCount: number, lastDismissedAt: number|null }

import { redis, redisKey } from './redis';

const SECOND_SHOW_AFTER_MS = 1000 * 60 * 60 * 24 * 30; // 30日
const MAX_DISMISS_COUNT = 2;

function promptKey(email) {
  return redisKey('passkeyPrompt', email);
}

/**
 * バナーを表示してよいか。呼び出し側は、これに加えてlistPasskeys(email)が
 * 0件であることも確認すること(パスキー登録済みかどうかはここでは判定しない)。
 */
export async function shouldShowPasskeyPrompt(email) {
  const state = await redis.get(promptKey(email));
  if (!state) return true; // 一度も「今はしない」を押していない

  if (state.dismissCount >= MAX_DISMISS_COUNT) return false;

  // dismissCountが1の場合のみここに到達する(2以上は上で弾いている)。
  // 1回目の「今はしない」から30日経っていれば2回目を表示する。
  return Date.now() - state.lastDismissedAt >= SECOND_SHOW_AFTER_MS;
}

/** 「今はしない」を記録する。 */
export async function recordPasskeyPromptDismissal(email) {
  const state = (await redis.get(promptKey(email))) || { dismissCount: 0, lastDismissedAt: null };
  await redis.set(promptKey(email), {
    dismissCount: Math.min(state.dismissCount + 1, MAX_DISMISS_COUNT),
    lastDismissedAt: Date.now(),
  });
}
