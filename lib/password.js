// lib/password.js
// パスワードのハッシュ化・照合。bcryptjsを使う(ky-formのapi/login.js・api/signup.jsと同じ
// ライブラリ・コスト係数)。保存先(Redisのpassword:{email})やAPIのレスポンス組み立ては
// api/login.js・api/reset-password.js側の責務で、ここでは扱わない。

import bcrypt from 'bcryptjs';

export const PASSWORD_MIN_LENGTH = 8; // ky-formと同じ条件(文字種の強制なし、上限なし)

export function isValidPassword(password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN_LENGTH;
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}
