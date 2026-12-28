// tests/support/fakes/redis.mjs
// lib/cases.js が使う Upstash Redis の操作(get/set/del/rpush/lrange/zadd/zrem/
// zcard/zrange/pipeline)だけを実装するin-memoryフェイク。Upstashの全APIを
// 再実装するのではなく、lib/cases.js が実際に呼んでいる範囲に絞る。
//
// 【redisKeyを再エクスポートする理由】lib/cases.js は `import { redis, redisKey }
// from './redis'` で両方を1回のimportで取る。このモジュールが './redis' の差し替え先
// になる以上、redis(クライアント)だけでなく redisKey(キー組み立て関数)も同じ場所から
// 提供しないと、lib/cases.js のモジュール読み込み自体が壊れる(GLOBAL_OPEN_KEY等の
// モジュール直下の定数がimport時点でredisKey()を呼んでいるため)。redisKey自体は
// 本物(../../../lib/redis.js)をそのまま使う(キーの組み立てロジックはフェイクの対象外)。
//
// 【なぜlib/cases.js自体はフェイクにしないか】lib/cases.jsをフェイクにすると、
// isArchived判定やduplicateCase()のロールバックといった本物の分岐ロジックまで
// テスト側で再実装する羽目になり、フェイクの正しさ自体を保証できなくなる。
// そのため lib/cases.js は本物のまま動かし、その下の永続化層(このファイル)だけを
// 差し替える。
//
// 【状態のリセットについて】lib/cases.js は `import { redis } from './redis'` で
// モジュールスコープのシングルトンを掴む。Node の `--test` は複数のテストファイルを
// 同一プロセス内で実行し、モジュールキャッシュも共有されるため、この redis
// オブジェクト自体はテスト全体で使い回される。テストどうしの汚染を防ぐため、
// 各テストの冒頭(またはbeforeEach)で __resetFakeRedis() を呼び、中身(Map)だけを
// クリアすること。

export { redisKey } from '../../../lib/redis.js';

const strings = new Map();
const lists = new Map();
const zsets = new Map();
const sets = new Map();
const hashes = new Map(); // key -> Map(field -> value)。lib/passkeyStore.jsのHSET/HGET/HGETALL/HDEL用
// TTLは実タイマーで自動失効させない(テストが実時間の経過を待たずに済むように)。
// 「TTL経過後」を検証したいテストは __expireKey() で明示的に消す。ここではあくまで
// 「いつ失効する予定か」を記録するだけ(__getTTLSeconds() での確認用)。
const ttls = new Map();

function getZset(key) {
  if (!zsets.has(key)) zsets.set(key, new Map());
  return zsets.get(key);
}

let getFailureKeys = new Set();

// lib/trial.jsのisConfirmedTrialUser()の「読み取り自体が失敗した場合は通常の
// Stripe経路にフォールバックする」を検証するためのテスト専用フック。
// __makeDelFail()と同じ方式。
async function get(key) {
  if (getFailureKeys.has(key)) {
    throw new Error(`[fake redis] get(${key}) failure injected for test`);
  }
  return strings.has(key) ? strings.get(key) : null;
}

// lib/passwordReset.jsのconsumePasswordResetToken()が使う。読み出しと削除を
// 1手で行う(本物のUpstash/RedisのGETDELと同じ)。存在しないキーはnull。
async function getdel(key) {
  const value = strings.has(key) ? strings.get(key) : null;
  strings.delete(key);
  ttls.delete(key);
  return value;
}

// lib/contractStats.js の buildActiveContractPrefectureStats() が
// company:{email} をまとめて読むために使う。本物の@upstash/redisと同じく、
// 存在しないキーはnullとして返す(配列の長さはkeysと同じ)。
async function mget(...keys) {
  return keys.map((key) => (strings.has(key) ? strings.get(key) : null));
}

// nx: true は「キーが存在しないときだけ設定する」(Upstashの SET ... NX と同じ)。
// lib/memberNo.js のロック取得(SETNX相当)のために対応する。すでに存在する場合は
// 何もせずnullを返す(本物のUpstash/Redisと同じ戻り値)。
async function set(key, value, opts) {
  if (opts?.nx && strings.has(key)) {
    return null;
  }
  strings.set(key, value);
  if (opts?.ex) {
    ttls.set(key, Date.now() + opts.ex * 1000);
  } else {
    ttls.delete(key);
  }
  return 'OK';
}

// otp:attempts:{email} 用。real Upstash の INCR と同様、存在しないキーは0から始める
// (lib/otp.js の storeOtp() が先に0で作る前提だが、直接 incr() を呼ぶテストも通るように
// フェイク単体でも動くようにしておく)。
let incrFailureKeys = new Set();

// lib/trialQuota.jsの「回数を確認できないときは止める」(フェイルクローズ)を
// 検証するためのテスト専用フック。__makeDelFail()と同じ方式。
async function incr(key) {
  if (incrFailureKeys.has(key)) {
    throw new Error(`[fake redis] incr(${key}) failure injected for test`);
  }
  const current = strings.has(key) ? Number(strings.get(key)) : 0;
  const next = current + 1;
  strings.set(key, next);
  return next;
}

// real Upstash の DECR と同様、存在しないキーは0から始める(0未満にもなり得る)。
// lib/quota.js・lib/trialQuota.jsの「確保した枠を戻す」ロールバックで使う。
async function decr(key) {
  const current = strings.has(key) ? Number(strings.get(key)) : 0;
  const next = current - 1;
  strings.set(key, next);
  return next;
}

// real Redis と同様、存在しないキーへのEXPIREは何もしない(0を返す)。
// hashes/setsも対象に含める(lib/trialStats.jsのtrial:counted:{email}はHashのため)。
async function expire(key, seconds) {
  if (!strings.has(key) && !lists.has(key) && !zsets.has(key) && !hashes.has(key) && !sets.has(key)) return 0;
  ttls.set(key, Date.now() + seconds * 1000);
  return 1;
}

// real Redis の PERSIST と同様、TTLを外す。TTLが無かった場合は0を返す。
async function persist(key) {
  if (!ttls.has(key)) return 0;
  ttls.delete(key);
  return 1;
}

// __makeDelFail()で指定したキーが引数に含まれるdel()呼び出しを、実際には
// 何も消さずに例外を投げる。lib/ownerDeletion.js の「Redis側の削除に失敗したら
// 予定を残して翌日再試行する」を検証するためのテスト専用フック。
let delFailureKeys = new Set();

async function del(...keys) {
  for (const key of keys) {
    if (delFailureKeys.has(key)) {
      throw new Error(`[fake redis] del(${key}) failure injected for test`);
    }
  }
  let count = 0;
  for (const key of keys) {
    if (strings.delete(key)) count++;
    if (lists.delete(key)) count++;
    if (zsets.delete(key)) count++;
    if (sets.delete(key)) count++;
    // 本物のRedis/UpstashのDELは型を問わず削除できる(lib/passkeyStore.jsの
    // passkeys:{email}はHash)。他の型と同様にここも対象に含める。
    if (hashes.delete(key)) count++;
    ttls.delete(key);
  }
  return count;
}

function getSet(key) {
  if (!sets.has(key)) sets.set(key, new Set());
  return sets.get(key);
}

// lib/contractStats.js の CONTRACT_STATUS_ACTIVE_KEY で使うSET操作。
// 本物のUpstash/Redisと同様、追加済みの要素を再度addしても増えない。
async function sadd(key, ...members) {
  const s = getSet(key);
  let added = 0;
  for (const member of members) {
    if (!s.has(member)) {
      s.add(member);
      added++;
    }
  }
  return added;
}

async function srem(key, ...members) {
  const s = sets.get(key);
  if (!s) return 0;
  let removed = 0;
  for (const member of members) {
    if (s.delete(member)) removed++;
  }
  return removed;
}

async function smembers(key) {
  return [...(sets.get(key) || new Set())];
}

async function scard(key) {
  return (sets.get(key) || new Set()).size;
}

// SCANのmatchはこのリポジトリでは常に前方一致+ワイルドカード(例: 'company:*')の
// 単純な形でしか使わないため、'*'だけを正規表現に変換すれば十分。
// カーソルページングは実装しない(常に1回で全件返し、カーソル'0'を返す)。
function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

async function scan(cursor, { match, count } = {}) {
  const allKeys = new Set([...strings.keys(), ...lists.keys(), ...zsets.keys(), ...sets.keys()]);
  const regex = match ? globToRegExp(match) : /.*/;
  const matched = [...allKeys].filter((key) => regex.test(key));
  return ['0', matched];
}

async function rpush(key, ...values) {
  if (!lists.has(key)) lists.set(key, []);
  const list = lists.get(key);
  list.push(...values);
  return list.length;
}

async function lrange(key, start, stop) {
  const list = lists.get(key) || [];
  const end = stop === -1 ? list.length : stop + 1;
  return list.slice(start, end);
}

async function zadd(key, { score, member }) {
  getZset(key).set(member, score);
  return 1;
}

async function zrem(key, member) {
  const z = zsets.get(key);
  return z && z.delete(member) ? 1 : 0;
}

async function zcard(key) {
  return (zsets.get(key) || new Map()).size;
}

// lib/cases.js の呼び出し方(searchArchivedCases()のByScore+rev、
// listVisibleCases()の素のrev)の2パターンだけをサポートする。
async function zrange(key, startArg, stopArg, opts = {}) {
  const z = getZset(key);
  let entries = [...z.entries()]; // [member, score][]

  if (opts.byScore) {
    // ZRANGE ... BYSCORE REV は start(第1引数)が上限・stop(第2引数)が下限になる
    // (lib/cases.js searchArchivedCases()のコメントと同じ仕様)。
    const [min, max] = opts.rev ? [stopArg, startArg] : [startArg, stopArg];
    entries = entries.filter(([, score]) => score >= min && score <= max);
    entries.sort((a, b) => a[1] - b[1]);
    if (opts.rev) entries.reverse();
    return entries.map(([member]) => member);
  }

  entries.sort((a, b) => a[1] - b[1]);
  if (opts.rev) entries.reverse();
  const end = stopArg === -1 ? entries.length : stopArg + 1;
  return entries.slice(startArg, end).map(([member]) => member);
}

// lib/passkeyStore.js の passkeys:{email} 用。本物のUpstash/Redisと同様、
// 最後のフィールドをHDELするとキー自体が消える(空Hashは存在しない扱い)。
function getHash(key) {
  if (!hashes.has(key)) hashes.set(key, new Map());
  return hashes.get(key);
}

async function hset(key, fieldValues) {
  const h = getHash(key);
  let added = 0;
  for (const [field, value] of Object.entries(fieldValues)) {
    if (!h.has(field)) added++;
    h.set(field, value);
  }
  return added;
}

async function hget(key, field) {
  const h = hashes.get(key);
  if (!h || !h.has(field)) return null;
  return h.get(field);
}

// 本物のUpstash/Redisと同様、存在しないキー(空Hash含む)はnullを返す。
async function hgetall(key) {
  const h = hashes.get(key);
  if (!h || h.size === 0) return null;
  return Object.fromEntries(h.entries());
}

async function hdel(key, ...fields) {
  const h = hashes.get(key);
  if (!h) return 0;
  let removed = 0;
  for (const field of fields) {
    if (h.delete(field)) removed++;
  }
  if (h.size === 0) hashes.delete(key);
  return removed;
}

// lib/trialStats.jsの集計済み判定(1回だけ数える)用。本物のUpstash/RedisのHSETNXと
// 同様、fieldが既に存在する場合は何もせず0を返す(新規に設定できたら1)。
async function hsetnx(key, field, value) {
  const h = getHash(key);
  if (h.has(field)) return 0;
  h.set(field, value);
  return 1;
}

function pipeline() {
  const queue = [];
  const chain = {
    set: (...args) => { queue.push(() => set(...args)); return chain; },
    zadd: (...args) => { queue.push(() => zadd(...args)); return chain; },
    zrem: (...args) => { queue.push(() => zrem(...args)); return chain; },
    rpush: (...args) => { queue.push(() => rpush(...args)); return chain; },
    del: (...args) => { queue.push(() => del(...args)); return chain; },
    sadd: (...args) => { queue.push(() => sadd(...args)); return chain; },
    hset: (...args) => { queue.push(() => hset(...args)); return chain; },
    hdel: (...args) => { queue.push(() => hdel(...args)); return chain; },
    async exec() {
      const results = [];
      for (const task of queue) results.push(await task());
      return results;
    },
  };
  return chain;
}

export const redis = {
  get, getdel, set, incr, decr, expire, persist, del, rpush, lrange, zadd, zrem, zcard, zrange, scan, pipeline, mget,
  sadd, srem, smembers, scard, hset, hget, hgetall, hdel, hsetnx,
};

export function __resetFakeRedis() {
  strings.clear();
  lists.clear();
  zsets.clear();
  sets.clear();
  hashes.clear();
  ttls.clear();
  delFailureKeys.clear();
  incrFailureKeys.clear();
  getFailureKeys.clear();
}

/** 指定したキーを含むdel()呼び出しを例外にする(テスト専用)。__resetFakeRedis()でクリアされる。 */
export function __makeDelFail(key) {
  delFailureKeys.add(key);
}

/** 指定したキーへのincr()呼び出しを例外にする(テスト専用)。__resetFakeRedis()でクリアされる。 */
export function __makeIncrFail(key) {
  incrFailureKeys.add(key);
}

/** 指定したキーへのget()呼び出しを例外にする(テスト専用)。__resetFakeRedis()でクリアされる。 */
export function __makeGetFail(key) {
  getFailureKeys.add(key);
}

// 「TTL経過後」を模すテスト専用ヘルパー。実タイマーを待たず、該当キーを即座に
// 全種別(strings/lists/zsets)とTTL記録から消す。
export function __expireKey(key) {
  strings.delete(key);
  lists.delete(key);
  zsets.delete(key);
  ttls.delete(key);
}

// set()/expire() で記録したTTLの残り秒数。TTL未設定なら null。
export function __getTTLSeconds(key) {
  if (!ttls.has(key)) return null;
  return Math.round((ttls.get(key) - Date.now()) / 1000);
}

// ZSETの特定メンバーのscoreを直接読む(テスト専用の検証ヘルパー)。
// メンバーが無ければnull。
export function __getZScore(key, member) {
  const z = zsets.get(key);
  return z && z.has(member) ? z.get(member) : null;
}
