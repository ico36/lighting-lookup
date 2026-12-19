// lib/passkeyStore.js
// パスキー(WebAuthn)の登録済みクレデンシャルと、登録・ログイン各ceremonyの
// チャレンジの読み書き。lib/passwordStore.jsと同じ、保存とロジックを分ける考え方
// (検証そのもの、つまり@simplewebauthn/serverの呼び出しはapi/webauthn/*.js側の責務)。
//
// Redisキー:
//   passkeys:{email}            ... Hash。field=credentialID(base64url)、
//                                    value={ publicKey(base64url), counter, transports,
//                                    deviceLabel, createdAt, lastUsedAt, backedUp }
//   passkeyOwner:{credentialID} ... value=email。ログイン(authentication)はusernameless
//                                    (後述)で、ブラウザから返るのはcredentialIDのみの
//                                    ため、どのemailの持ち物かをここから逆引きする。
//   webauthn:challenge:reg:{email}  ... 登録チャレンジ。TTL5分、1つだけ保持
//                                    (lib/passwordReset.jsのpwreset:active:{email}と
//                                    同じ「最新の1本だけ有効」方式。新しい登録チャレンジ
//                                    を発行するたびに前のものは上書きで無効になる)。
//   webauthn:challenge:auth:{nonce} ... ログインチャレンジ。emailが分からない時点
//                                    (usernameless)で発行するため、nonceをクライアントに
//                                    返して紐付ける(emailをキーにできないための代替。
//                                    nonceは秘密情報ではない単なる相関用ID)。
//   webauthnUserId:{email}      ... WebAuthnのuser.id(discoverable credentialの
//                                    紐付けキー)をアカウントごとに固定するための値
//                                    (base64url文字列)。初回登録時にgetOrCreateWebauthnUserId()
//                                    がランダムな32byte値を生成して保存し、以後の登録は
//                                    これを使い回す。省略すると@simplewebauthn/serverが
//                                    呼び出しのたびにランダム生成してしまい、プラットフォーム
//                                    認証器(iCloudキーチェーン等)から見て同じアカウントの
//                                    再登録が「別アカウント」扱いになり、古いエントリが
//                                    端末に残り続ける(KYノート側(ky-form)のPreview確認で
//                                    実際に発生、credential_idの検証ロジック自体には影響
//                                    しないため既存の登録済みパスキーには影響しない)。

import crypto from 'crypto';
import { redis, redisKey } from './redis';

const CHALLENGE_TTL_SECONDS = 60 * 5; // 5分

function passkeysKey(email) {
  return redisKey('passkeys', email);
}

function ownerKey(credentialID) {
  return redisKey('passkeyOwner', credentialID);
}

function registrationChallengeKey(email) {
  return redisKey('webauthn', 'challenge', 'reg', email);
}

function authenticationChallengeKey(nonce) {
  return redisKey('webauthn', 'challenge', 'auth', nonce);
}

function webauthnUserIdKey(email) {
  return redisKey('webauthnUserId', email);
}

/**
 * WebAuthnのuser.id(base64url文字列)をアカウントごとに固定で返す。初回はキーが
 * 無いので、ランダムな32byte値を生成してSET NX(lib/memberNo.jsのロック取得等と
 * 同じSETNX方式)で保存してから返す。メールアドレス・accountを直接のuser.idに
 * しない理由はファイル冒頭のRedisキー一覧のコメント参照(simplewebauthnの公式
 * ドキュメントがuser.idへの生のPII使用を非推奨としているため)。
 * 2件のregister-optionsが同時に初回発行された場合は、SET NXに負けた方が
 * 勝った方の保存値を読み直すことで解消する。
 */
export async function getOrCreateWebauthnUserId(email) {
  const key = webauthnUserIdKey(email);
  const existing = await redis.get(key);
  if (existing) return existing;

  const generated = crypto.randomBytes(32).toString('base64url');
  const acquired = await redis.set(key, generated, { nx: true });
  if (acquired) return generated;

  // 競合して負けた場合、勝った方が保存した値を読み直す。
  return redis.get(key);
}

/**
 * 登録済みパスキーの一覧({credentialID, deviceLabel, createdAt, lastUsedAt,
 * transports, backedUp}の配列)。設定画面の一覧表示・登録/ログイン時の
 * excludeCredentials/allowCredentials組み立てのどちらにも使うため、publicKeyと
 * counter(呼び出し側が使わない、検証専用の情報)は含めない軽量版にしてある。
 */
export async function listPasskeys(email) {
  const records = await redis.hgetall(passkeysKey(email));
  if (!records) return [];
  return Object.entries(records).map(([credentialID, record]) => ({
    credentialID,
    deviceLabel: record.deviceLabel,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    transports: record.transports,
    backedUp: record.backedUp,
  }));
}

/** 検証に必要な全フィールド(publicKey・counter含む)を1件だけ取得する。無ければnull。 */
export async function getPasskeyRecord(email, credentialID) {
  return redis.hget(passkeysKey(email), credentialID);
}

/** credentialIDだけからemailを逆引きする(ログイン時、usernamelessのため)。無ければnull。 */
export async function getPasskeyOwnerEmail(credentialID) {
  return redis.get(ownerKey(credentialID));
}

export async function savePasskey(email, credentialID, record) {
  await redis
    .pipeline()
    .hset(passkeysKey(email), { [credentialID]: record })
    .set(ownerKey(credentialID), email)
    .exec();
}

/** ログイン成功のたびにcounter・lastUsedAtだけを更新する(認証器のクローン検知用)。 */
export async function updatePasskeyUsage(email, credentialID, counter) {
  const record = await getPasskeyRecord(email, credentialID);
  if (!record) return;
  await redis.hset(passkeysKey(email), {
    [credentialID]: { ...record, counter, lastUsedAt: Date.now() },
  });
}

export async function deletePasskey(email, credentialID) {
  await redis
    .pipeline()
    .hdel(passkeysKey(email), credentialID)
    .del(ownerKey(credentialID))
    .exec();
}

/** 登録チャレンジを保存する。同じアカウントの古いチャレンジは上書きで無効になる。 */
export async function saveRegistrationChallenge(email, challenge) {
  await redis.set(registrationChallengeKey(email), challenge, { ex: CHALLENGE_TTL_SECONDS });
}

/** 登録チャレンジを取り出して消費する(GETDELで一度使い切り)。無ければnull。 */
export async function consumeRegistrationChallenge(email) {
  return redis.getdel(registrationChallengeKey(email));
}

/**
 * ログインチャレンジを保存し、紐付け用のnonceを返す。usernamelessのため
 * emailをキーにできず、代わりにこのnonceをAPIレスポンスでクライアントへ渡し、
 * 検証リクエストで送り返してもらう。
 */
export async function saveAuthenticationChallenge(challenge) {
  const nonce = crypto.randomBytes(16).toString('hex');
  await redis.set(authenticationChallengeKey(nonce), challenge, { ex: CHALLENGE_TTL_SECONDS });
  return nonce;
}

/** ログインチャレンジを取り出して消費する(GETDELで一度使い切り)。無ければnull。 */
export async function consumeAuthenticationChallenge(nonce) {
  return redis.getdel(authenticationChallengeKey(nonce));
}
