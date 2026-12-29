// tests/support/loader.mjs
//
// このリポジトリの api/*.js・lib/*.js は Vercel の esbuild バンドルを前提にしていて、
//   1. 相対 import が拡張子なし（例: `from '../lib/subscription'`）
//   2. package.json に "type": "module" が無いのに import/export 構文を使っている
// という、素の Node が単体では解決できない2つの前提がある。テストのためだけに
// 本体側（37件の相対 import・package.json）を書き換えるのは影響範囲が大きすぎるため、
// Node の Module Customization Hooks（resolve/load）でテスト実行時だけ補う。
//
// あわせて、実際の Stripe SDK と api/checkout.js の `./_auth` をテスト用の
// フェイクへ差し替える（tests/support/fakes/*.mjs）。lib/subscription.js や
// lib/upgradeQuote.js は差し替えず本物を読み込む（E-5でテストしたいのはこの2つの
// 実コードの振る舞いのため）。
//
// 使い方: `node --import ./tests/support/register-loader.mjs --test tests/`
//   （package.json の `npm test` に登録済み）

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url)); // 末尾 '/' 付き
const FAKES_DIR = new URL('./fakes/', import.meta.url);

// `./_auth` を差し替えるのは api/checkout.js からの import に限定する。
// _auth.js は api/ 直下にあり、checkout.js も同じ api/ 直下なので相対指定は
// `../_auth` ではなく `./_auth`（同一ディレクトリ）。他の api/*.js（login.js など）
// から見た `./_auth` は本物のまま通す。
const CHECKOUT_JS = path.join(REPO_ROOT, 'api', 'checkout.js');

// api/cases/ 配下は1階層深いため、_auth.js への相対指定は `../_auth`。
// この3ファイル(工程P3-2でテスト対象にするもの)だけをフェイクへ差し替える。
const CASES_ID_JS = path.join(REPO_ROOT, 'api', 'cases', '[id].js');
const CASES_INDEX_JS = path.join(REPO_ROOT, 'api', 'cases', 'index.js');
const CASES_ARCHIVE_JS = path.join(REPO_ROOT, 'api', 'cases', 'archive.js');

// lib/cases.js が読む `./redis`(Upstash Redisクライアント)をフェイクへ。
// lib/cases.js 自体はフェイクにせず本物を読み込み、その下の永続化層だけを
// 差し替える(tests/support/fakes/redis.mjs のコメント参照)。
const LIB_CASES_JS = path.join(REPO_ROOT, 'lib', 'cases.js');

// lib/legalConsent.js が読む `./redis` も同じフェイクへ。tos:{email} の読み書き
// (getTosConsent/recordTosConsent)を実ネットワークに出さずに検証するため。
// lib/legalConsent.js 自体・lib/subscription.js(stripeインスタンス・
// getStripeCustomerIdByEmailの取得元)はフェイクにせず本物を読み込む。
const LIB_LEGAL_CONSENT_JS = path.join(REPO_ROOT, 'lib', 'legalConsent.js');

// lib/otp.js が読む `./redis` も同じフェイクへ。OTPの生成・検証テストを実際の
// Upstash Redisに一切触れさせないため。lib/otp.js自体は本物のまま読み込む。
const LIB_OTP_JS = path.join(REPO_ROOT, 'lib', 'otp.js');

// api/login.js が読む `../lib/redis`(レート制限のINCR/EXPIRE)も同じフェイクへ。
// api/login.js自体・lib/otp.js・lib/subscription.js(Stripe経由の契約チェック)は
// 本物のまま読み込む(契約チェックはフェイクStripe経由で実ロジックごとテストする)。
const LOGIN_JS = path.join(REPO_ROOT, 'api', 'login.js');

// api/company.js が読む `./_auth`・`../lib/redis` も同じ考え方でフェイクへ。
// requireAuthWithPlan(limits.plan)をテストから直接差し込めるようにするため
// (CHECKOUT_JSのルールと同じ理由)、company:{email}の読み書きを実ネットワークに
// 出さないため(LOGIN_JSのルールと同じ理由)。api/company.js自体・
// lib/subscription.js(Stripe経由の契約チェック)は本物のまま読み込む。
const COMPANY_JS = path.join(REPO_ROOT, 'api', 'company.js');

// lib/subscription.js が読む `./redis`(subcheck:{version}:{email}キャッシュの
// 読み書き)も同じフェイクへ。ここを差し替えないと、非管理者メールで
// getSubscriptionStateCached()を呼ぶテストが実クライアント(KV_REST_API_URL/TOKEN
// 未設定)へ実際にfetchを試み、失敗するまで数秒かかる(管理者アカウントを使えば
// getSubscriptionStateCached()がStripe/Redisどちらにも触れず即答するため回避できる。
// tests/api/login.test.mjsのADMIN_EMAILSのテストに実例あり)。
// process-cases.jsの自動失注は解約済み/顧客なし=非管理者が主題のため、この回避策が
// 使えず、フェイク化が必須になった。
const LIB_SUBSCRIPTION_JS = path.join(REPO_ROOT, 'lib', 'subscription.js');

// api/cron/process-cases.js が読む `../../lib/redis`(自動失注/自動アーカイブの
// ZSET操作)も同じフェイクへ。api/cron/process-cases.js自体・lib/cases.js
// (LIB_CASES_JS経由で既にフェイク化済み)・lib/subscription.jsは本物のまま
// 読み込む。
const CRON_PROCESS_CASES_JS = path.join(REPO_ROOT, 'api', 'cron', 'process-cases.js');

// lib/ownerDeletion.js が読む `./redis`(owner-deletion:scheduleのZSET操作・
// SCANによるオーナー列挙)も同じフェイクへ。`@vercel/blob` はロゴ削除の実ネットワーク
// 呼び出しを避けるため fakes/blob.mjs へ差し替える。lib/ownerDeletion.js自体・
// lib/cases.js・lib/subscription.js・lib/companyStats.js・lib/legalConsent.js・
// lib/adminEmails.jsは本物のまま読み込む(本題のロジックをフェイクにしないため)。
const LIB_OWNER_DELETION_JS = path.join(REPO_ROOT, 'lib', 'ownerDeletion.js');

// lib/rateLimit.js が読む `./redis`(レート制限のINCR/EXPIRE)も同じフェイクへ。
// 元はapi/login.js内にあった処理(LOGIN_JSのルール参照)で、
// api/checkout.jsのget-signup-plans(メールアドレスでのStripe照会)にも
// 同じ仕組みが必要になり共通化した。lib/rateLimit.js自体・呼び出し元
// (api/login.js・api/checkout.js)は本物のまま読み込む。
const LIB_RATE_LIMIT_JS = path.join(REPO_ROOT, 'lib', 'rateLimit.js');

// lib/memberNo.js が読む `./redis`(ls_member_no:by_email/counter/lockの読み書き)も
// 同じフェイクへ。lib/memberNo.js自体・lib/subscription.js(getActiveSubscriptionWithItem
// 経由のStripe呼び出し)は本物のまま読み込む(本題のロジックをフェイクにしないため)。
const LIB_MEMBER_NO_JS = path.join(REPO_ROOT, 'lib', 'memberNo.js');

// lib/signupCustomerCleanup.js が読む `./redis`(signup:pending-customerのZSET操作)も
// 同じフェイクへ。`./subscription`経由のstripeは既にstripeパッケージ全体のフェイク
// (ルール1)を受け取るため、ここでは触らない。lib/signupCustomerCleanup.js自体は
// 本物のまま読み込む。
const LIB_SIGNUP_CUSTOMER_CLEANUP_JS = path.join(REPO_ROOT, 'lib', 'signupCustomerCleanup.js');

// lib/welcomeEmail.js が読む `./redis`(welcome-email:lock/sentの読み書き)も同じ
// フェイクへ。`./subscription`経由のstripeはルール1、`./memberNo`経由のredisは
// LIB_MEMBER_NO_JSのルールでそれぞれ既にフェイクを受け取るため、ここでは触らない。
// Resend送信(fetch)はグローバルfetchのスタブ(テスト側でglobalThis.fetchを差し替え)で
// 対応する。lib/welcomeEmail.js自体は本物のまま読み込む。
const LIB_WELCOME_EMAIL_JS = path.join(REPO_ROOT, 'lib', 'welcomeEmail.js');

// lib/passwordReset.js が読む `./redis`(pwreset:token:*/pwreset:active:*の
// 読み書き)も同じフェイクへ。lib/welcomeEmail.jsがウェルカムメールの初回設定
// リンク発行のために呼ぶため、ここをフェイクにしないとlib/welcomeEmail.jsの
// テストが実Redisクライアントに触れてしまう。lib/passwordReset.js自体は
// 本物のまま読み込む。
const LIB_PASSWORD_RESET_JS = path.join(REPO_ROOT, 'lib', 'passwordReset.js');

// lib/passwordStore.js が読む `./redis`(password:{email}の読み書き)も同じフェイクへ。
// lib/welcomeEmail.js・api/_auth.js(issuedAt検証)・api/login.js・
// api/reset-password.jsがそれぞれ呼ぶ。
const LIB_PASSWORD_STORE_JS = path.join(REPO_ROOT, 'lib', 'passwordStore.js');

// lib/quota.js が読む `./redis`(quota:{email}:{period.start}のカウンタ)も同じ
// フェイクへ。admin(limits.searchLimitが無制限・period:null)はisCountable()が
// falseになりそもそも読み書きしないため元々フェイク不要だったが、非adminの
// ログイン成功(api/login.js・api/reset-password.js)をテストするには
// readQuota()が実際にRedisへ触れるため必要になった。lib/quota.js自体は
// 本物のまま読み込む。
const LIB_QUOTA_JS = path.join(REPO_ROOT, 'lib', 'quota.js');

// lib/contractStats.js が読む `./redis`(contract-status:activeのSET操作)も同じ
// フェイクへ。`./subscription`はルール1(Stripe)経由で、`./ownerDeletion`経由の
// OWNER_DELETION_SCHEDULE_KEYは定数のみ(ownerDeletion.js自体は本物のまま読み込む)
// なので触らない。lib/contractStats.js自体は本物のまま読み込む。
const LIB_CONTRACT_STATS_JS = path.join(REPO_ROOT, 'lib', 'contractStats.js');

// lib/statsSnapshots.js が読む `./redis`(stats:weekly:*・stats:weekly-indexの
// 読み書き)も同じフェイクへ。lib/statsSnapshots.js自体は本物のまま読み込む。
const LIB_STATS_SNAPSHOTS_JS = path.join(REPO_ROOT, 'lib', 'statsSnapshots.js');

// lib/statsWeeklyEmail.js が読む `./redis`(stats:weekly-email:sent:{date}の
// SETNX)も同じフェイクへ。Resend送信(fetch)はグローバルfetchのスタブで対応する
// (lib/welcomeEmail.jsと同じ方式)。lib/statsWeeklyEmail.js自体は本物のまま読み込む。
const LIB_STATS_WEEKLY_EMAIL_JS = path.join(REPO_ROOT, 'lib', 'statsWeeklyEmail.js');

// lib/passkeyStore.js が読む `./redis`(passkeys:{email}・passkeyOwner:{credentialID}・
// 登録/ログイン各チャレンジの読み書き)も同じフェイクへ。lib/passkeyStore.js自体は
// 本物のまま読み込む(HSET/HGET/HGETALL/HDELの分岐ロジックをフェイクにしないため)。
const LIB_PASSKEY_STORE_JS = path.join(REPO_ROOT, 'lib', 'passkeyStore.js');

// lib/passkeyPrompt.js が読む `./redis`(passkeyPrompt:{email}の読み書き)も同じ
// フェイクへ。lib/passkeyPrompt.js自体は本物のまま読み込む。
const LIB_PASSKEY_PROMPT_JS = path.join(REPO_ROOT, 'lib', 'passkeyPrompt.js');

// lib/trial.js が読む `./redis`(trial:{email}・trial:index・trial:canonical:*の
// 読み書き)も同じフェイクへ。lib/trial.js自体は本物のまま読み込む。
const LIB_TRIAL_JS = path.join(REPO_ROOT, 'lib', 'trial.js');

// lib/trialQuota.js が読む `./redis`(trial:quota:*のカウンタ)も同じフェイクへ。
// `./trial`(TRIAL_SEARCH_LIMIT等の定数)・`./dateMath`は通常どおり本物を読み込む。
const LIB_TRIAL_QUOTA_JS = path.join(REPO_ROOT, 'lib', 'trialQuota.js');

// lib/trialStats.js が読む `./redis`(trial:counted:*・trial:stats:*の読み書き)も
// 同じフェイクへ。`./trial`(getTrialRecord)・`./dateMath`は本物を読み込む。
const LIB_TRIAL_STATS_JS = path.join(REPO_ROOT, 'lib', 'trialStats.js');

// lib/requestDedup.js が読む `./redis`(reqDedup:*の読み書き。同じ検索操作の
// 二重計上防止)も同じフェイクへ。lib/requestDedup.js自体は本物のまま読み込む。
const LIB_REQUEST_DEDUP_JS = path.join(REPO_ROOT, 'lib', 'requestDedup.js');

// api/webauthn/register-options.js・register-verify.js・passkeys.js・prompt.js が
// 読む `../_auth` をフェイクへ。これらはapi/company.js・api/cases/*と同じ考え方
// (「誰でログイン中か」はテスト側が直接差し込みたい設定であり、本題のパスキー
// ロジックの検証対象ではないため)。api/webauthn/login-verify.jsは対象外
// (finalizeSessionLogin()を本物のまま検証したいため、api/login.jsと同じ扱い)。
const WEBAUTHN_REGISTER_OPTIONS_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'register-options.js');
const WEBAUTHN_REGISTER_VERIFY_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'register-verify.js');
const WEBAUTHN_PASSKEYS_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'passkeys.js');
const WEBAUTHN_PROMPT_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'prompt.js');

// api/webauthn/login-options.js・login-verify.js が読む `../../lib/redis`
// (IP単位レート制限のredisKey組み立て)も同じフェイクへ。api/cron/process-cases.jsと
// 同じ深さ(api/配下1階層)のため、specifierは同じ`../../lib/redis`になる。
const WEBAUTHN_LOGIN_OPTIONS_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'login-options.js');
const WEBAUTHN_LOGIN_VERIFY_JS = path.join(REPO_ROOT, 'api', 'webauthn', 'login-verify.js');

// api/info/[type].js が読む `../../lib/redis`(admin-prefecture-statsのcompany:*
// SCAN/MGET、工程12で追加したtrial:index参照)も同じフェイクへ。api/info/[type].js
// 自体・lib/companyStats.js・lib/trial.js(自身の`./redis`は既にLIB_TRIAL_JSの
// ルールでフェイク済み)は本物のまま読み込む。
const API_INFO_TYPE_JS = path.join(REPO_ROOT, 'api', 'info', '[type].js');

export async function resolve(specifier, context, nextResolve) {
  // 1. Stripe SDK 全体をフェイクへ。実SDKは一切ロードしない
  //    （ネットワークに出ず、呼び出し内容をテストが検証できるようにするため）。
  if (specifier === 'stripe') {
    return { url: new URL('stripe.mjs', FAKES_DIR).href, shortCircuit: true };
  }

  // 1b. @simplewebauthn/server 本体・/helpers サブパスも同じ考え方で丸ごとフェイクへ。
  // 本物の署名検証(暗号処理)はテストで再現する意味が無く、呼び出し引数と結果の
  // 組み立てだけをapi/webauthn/*.js側のロジックとして検証したいため。
  if (specifier === '@simplewebauthn/server') {
    return { url: new URL('simplewebauthn-server.mjs', FAKES_DIR).href, shortCircuit: true };
  }
  if (specifier === '@simplewebauthn/server/helpers') {
    return { url: new URL('simplewebauthn-server-helpers.mjs', FAKES_DIR).href, shortCircuit: true };
  }

  // 2. api/checkout.js・api/company.js が読む `./_auth` をフェイクへ。
  //    requireAuthWithPlan の中身（Redis・Stripeの再照会）はテスト対象外のため、
  //    テストが直接 { email, limits } を差し込めるようにする。
  if (specifier === './_auth' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (parentPath === CHECKOUT_JS || parentPath === COMPANY_JS) {
      return { url: new URL('auth.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 2b. api/cases/ 配下の `../_auth` も同じフェイクへ(工程P3-2)。
  // api/webauthn/register-options.js・register-verify.js・passkeys.js・prompt.js
  // の `../_auth` も同じ考え方でフェイクへ(WEBAUTHN_REGISTER_OPTIONS_JS等定義部の
  // コメント参照)。
  if (specifier === '../_auth' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (
      parentPath === CASES_ID_JS ||
      parentPath === CASES_INDEX_JS ||
      parentPath === CASES_ARCHIVE_JS ||
      parentPath === WEBAUTHN_REGISTER_OPTIONS_JS ||
      parentPath === WEBAUTHN_REGISTER_VERIFY_JS ||
      parentPath === WEBAUTHN_PASSKEYS_JS ||
      parentPath === WEBAUTHN_PROMPT_JS
    ) {
      return { url: new URL('auth.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 2c. lib/cases.js が読む `./redis` をフェイクへ(工程P3-2)。
  // 2d. lib/legalConsent.js が読む `./redis` も同じフェイクへ。
  // 2d-2. lib/subscription.js が読む `./redis`(subcheck:{version}:{email}
  //       キャッシュ)も同じフェイクへ。理由はLIB_SUBSCRIPTION_JS定義部のコメント参照。
  if (specifier === './redis' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (
      parentPath === LIB_CASES_JS ||
      parentPath === LIB_LEGAL_CONSENT_JS ||
      parentPath === LIB_OTP_JS ||
      parentPath === LIB_SUBSCRIPTION_JS ||
      parentPath === LIB_OWNER_DELETION_JS ||
      parentPath === LIB_RATE_LIMIT_JS ||
      parentPath === LIB_MEMBER_NO_JS ||
      parentPath === LIB_SIGNUP_CUSTOMER_CLEANUP_JS ||
      parentPath === LIB_WELCOME_EMAIL_JS ||
      parentPath === LIB_PASSWORD_RESET_JS ||
      parentPath === LIB_PASSWORD_STORE_JS ||
      parentPath === LIB_QUOTA_JS ||
      parentPath === LIB_CONTRACT_STATS_JS ||
      parentPath === LIB_STATS_SNAPSHOTS_JS ||
      parentPath === LIB_STATS_WEEKLY_EMAIL_JS ||
      parentPath === LIB_PASSKEY_STORE_JS ||
      parentPath === LIB_PASSKEY_PROMPT_JS ||
      parentPath === LIB_TRIAL_JS ||
      parentPath === LIB_TRIAL_QUOTA_JS ||
      parentPath === LIB_TRIAL_STATS_JS ||
      parentPath === LIB_REQUEST_DEDUP_JS
    ) {
      return { url: new URL('redis.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 2d-3. lib/ownerDeletion.js が読む `@vercel/blob` をフェイクへ。ロゴ削除の
  // 実ネットワーク呼び出しを避ける。
  if (specifier === '@vercel/blob' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (parentPath === LIB_OWNER_DELETION_JS) {
      return { url: new URL('blob.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 2e. api/login.js・api/company.js・api/checkout.js が読む `../lib/redis` も
  //     同じフェイクへ。api/checkout.jsは同一メールでのcreate-checkoutを直列化する
  //     ロック(signup-customer:lock:{email})のRedis操作で使う。
  if (specifier === '../lib/redis' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (parentPath === LOGIN_JS || parentPath === COMPANY_JS || parentPath === CHECKOUT_JS) {
      return { url: new URL('redis.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 2e-2. api/cron/process-cases.js・api/webauthn/login-options.js・
  // login-verify.js が読む `../../lib/redis` も同じフェイクへ。理由は
  // CRON_PROCESS_CASES_JS・WEBAUTHN_LOGIN_OPTIONS_JS等定義部のコメント参照。
  if (specifier === '../../lib/redis' && context.parentURL) {
    const parentPath = fileURLToPath(context.parentURL);
    if (
      parentPath === CRON_PROCESS_CASES_JS ||
      parentPath === WEBAUTHN_LOGIN_OPTIONS_JS ||
      parentPath === WEBAUTHN_LOGIN_VERIFY_JS ||
      parentPath === API_INFO_TYPE_JS
    ) {
      return { url: new URL('redis.mjs', FAKES_DIR).href, shortCircuit: true };
    }
  }

  // 3. リポジトリ本体の相対importは拡張子なし。ここで `.js` を補って解決する。
  //    本体のimportはすべて相対（`.`始まり）なので、それ以外（npmパッケージ）は触らない。
  if (specifier.startsWith('.') && !path.extname(specifier)) {
    try {
      return await nextResolve(`${specifier}.js`, context);
    } catch (err) {
      // 拡張子を補っても解決できない場合は、元の指定のままデフォルト解決に委ねて
      // 本来のエラーメッセージを出す（ここで握りつぶさない）。
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  // リポジトリ本体の lib/・api/ 配下の .js は import/export 構文だが、
  // package.json に "type": "module" が無いため既定では CommonJS と判定され、
  // SyntaxError になる。本体側の import/export 構文を変えずに済むよう、
  // このディレクトリ配下だけ明示的に ESM として読ませる。
  //
  // node_modules は絶対に対象にしない（パス先頭一致で判定し、部分一致にしないのはこのため。
  // 依存パッケージ内部に `/lib/` を含むディレクトリがあっても誤爆させない）。
  if (url.startsWith('file://')) {
    const filePath = fileURLToPath(url);
    const inLib = filePath.startsWith(path.join(REPO_ROOT, 'lib') + path.sep);
    const inApi = filePath.startsWith(path.join(REPO_ROOT, 'api') + path.sep);
    if (filePath.endsWith('.js') && (inLib || inApi)) {
      return nextLoad(url, { ...context, format: 'module' });
    }
  }

  return nextLoad(url, context);
}
