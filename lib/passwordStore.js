// lib/passwordStore.js
// password:{email} の読み書き。ハッシュ化自体はlib/password.jsが担当し、ここはRedisに
// 触れる部分だけを切り出す(lib/otp.jsと同じ、保存とロジックを分ける考え方)。
//
// 【用途】api/_auth.jsのauthenticate()が、セッショントークンのissuedAt(発行時刻)と
// updatedAtを比較して、パスワード変更後に発行された古いトークンを無効化するために読む。
// api/login.js・api/reset-password.jsが照合・更新のために読み書きする。

import { redis, redisKey } from './redis';

function passwordKey(email) {
  return redisKey('password', email);
}

// { hash, updatedAt } または未設定なら null。
export async function getPasswordRecord(email) {
  return redis.get(passwordKey(email));
}

export async function setPasswordRecord(email, hash) {
  await redis.set(passwordKey(email), { hash, updatedAt: Date.now() });
}
