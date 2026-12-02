// scripts/migrate-existing-users-to-password.mjs
// OTPログインからメール+パスワード方式への移行にあたり、既存の有効契約者へ
// パスワード設定メールを一斉送信する一回限りの手動実行スクリプト。
//
// 対象: contract-status:active(lib/contractStats.jsのCONTRACT_STATUS_ACTIVE_KEYと
// 同じキー。Webhookが契約状態の変化のたびに更新するRedisのSET)の全員から、
//   - password:{email}が既にある人(lib/passwordStore.js。既に設定済み)
//   - pwreset-migration:sent:{email}が既にある人(このスクリプトの送信済みフラグ。
//     再実行しても二重送信しない)
// を除いた分。
//
// トークンはpurpose:'initial'・ttlSeconds省略(既定の7日間)で発行する
// (lib/welcomeEmail.jsのウェルカムメールと同じ扱い。本人が直接要求したわけではない
// メールのため)。
//
// 【--dry-run】対象の件数と宛先一覧を表示するだけ。トークン発行・メール送信・
// フラグの書き込みは一切行わない。
//
// 【本番実行】1通ごとに実際に送信成功してからpwreset-migration:sent:{email}を立てる。
// 1通の失敗(トークン発行・送信のどちらでも)は記録して次のメールアドレスへ進む
// (全体を中断しない)。Resendの送信制限に引っかからないよう、1通ごとに0.5〜1秒の
// ランダムな間隔を空ける。最後に成功・失敗・スキップの件数と、失敗した宛先の一覧を表示する。
//
// 【接続先の確認】isPreviewEnv()(VERCEL_ENV=previewかどうか)で、このスクリプトが
// Preview(`preview:`接頭辞)と本番のどちらのRedisキー空間を見ているかを必ず表示する。
// 本番(非Preview)かつ--dry-runでない場合は、「SEND」と入力しないと送信を開始しない。
//
// 【必要な環境変数】
//   KV_REST_API_URL, KV_REST_API_TOKEN ... Redis(Upstash)への接続
//   RESEND_API_KEY, MAIL_FROM          ... メール送信(Resend)
//   SUPPORT_EMAIL                      ... 任意。設定すればreply_toに使われる
// いずれもVercelの「Settings → Environment Variables」に設定されている値と同じもの。
// ローカルから本番の値で実行する場合は `vercel env pull .env.production.local
// --environment=production` 等で取得したファイルの中身を環境変数として渡す
// (このリポジトリに.envファイルを読み込む仕組みは無いため、シェルの変数として渡すか、
// `set -a; source .env.production.local; set +a` のように読み込んでから実行すること。
// `export $(cat .env.production.local | xargs)` は使わない。MAIL_FROMのような
// 「表示名 <address>」形式の値(空白・<>を含む)がxargsの単語分割で壊れるため)。
//
// `.env.production.local`はVercelの本番シークレットそのものが入ったファイルになる。
// 実行前に`.gitignore`で除外されていることを確認し(現状`.env*`で除外済み)、
// 実行後はファイルを削除すること。
//
// 【本番環境に対して実行する場合】VERCEL_ENVは設定しない(未設定が本番扱い)。
//   KV_REST_API_URL=https://xxxx.upstash.io KV_REST_API_TOKEN=xxxx \
//     RESEND_API_KEY=re_xxxx MAIL_FROM='照明サーチ <noreply@example.com>' \
//     node --import ./scripts/register-esm-loader.mjs \
//     scripts/migrate-existing-users-to-password.mjs --dry-run
//
//   (本番への実送信。--dry-runを外すだけ。SEND確認が入る)
//   KV_REST_API_URL=https://xxxx.upstash.io KV_REST_API_TOKEN=xxxx \
//     RESEND_API_KEY=re_xxxx MAIL_FROM='照明サーチ <noreply@example.com>' \
//     node --import ./scripts/register-esm-loader.mjs \
//     scripts/migrate-existing-users-to-password.mjs
//
// 【Preview環境に対して実行する場合】VERCEL_ENV=previewを渡すと、Redisキーに
// `preview:`接頭辞が付き(lib/redis.jsのisPreviewEnv())、本番のデータに一切触れない。
// VERCEL_BRANCH_URLも渡すと、メールのリンク先がそのPreviewデプロイのURLになる
// (lib/appUrl.jsのgetAppUrl())。Redis・Resendの接続情報自体はPreview/本番で
// 同じ値を共有しているため、追加では渡さない(KV_REST_API_URL等は環境を問わず
// 同一のUpstashストアを指す。lib/redis.jsのコメント参照)。
// VERCEL_BRANCH_URLの実際の値は、Vercelダッシュボードで対象のPreviewデプロイを開き、
// そのブランチ用URL(`https://`を除いた部分。下の例の値はダミー)を確認して使うこと。
//   KV_REST_API_URL=https://xxxx.upstash.io KV_REST_API_TOKEN=xxxx \
//     RESEND_API_KEY=re_xxxx MAIL_FROM='照明サーチ <noreply@example.com>' \
//     VERCEL_ENV=preview VERCEL_BRANCH_URL=feature-password-login.vercel.app \
//     node --import ./scripts/register-esm-loader.mjs \
//     scripts/migrate-existing-users-to-password.mjs --dry-run

import readline from 'node:readline/promises';
import { redis, redisKey, isPreviewEnv } from '../lib/redis.js';
import { getAppUrl } from '../lib/appUrl.js';
import { getPasswordRecord } from '../lib/passwordStore.js';
import { createPasswordResetToken } from '../lib/passwordReset.js';
import { sendPasswordResetEmail } from '../lib/passwordResetMail.js';

const SEND_INTERVAL_MIN_MS = 500;
const SEND_INTERVAL_MAX_MS = 1000;

function migrationSentKey(email) {
  return redisKey('pwreset-migration', 'sent', email);
}

// contract-status:activeと同じキー組み立て。lib/contractStats.jsのCONTRACT_STATUS_ACTIVE_KEY
// と完全に同じ呼び方(redisKey('contract-status', 'active'))にする。
// lib/contractStats.js自体をimportしない理由: Stripeクライアント初期化(./subscription経由)
// やlib/ownerDeletion.jsなど、このスクリプトに不要な依存を引き込まずに済ませるため。
function contractStatusActiveKey() {
  return redisKey('contract-status', 'active');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomIntervalMs() {
  return SEND_INTERVAL_MIN_MS + Math.floor(Math.random() * (SEND_INTERVAL_MAX_MS - SEND_INTERVAL_MIN_MS));
}

function requireEnv(name) {
  if (!process.env[name]) {
    console.error(`環境変数 ${name} が設定されていません。設定してから実行してください。`);
    process.exit(1);
  }
}

async function confirmSendOrExit() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('本番環境へ送信します。続行するには SEND と入力してください: ');
    if (answer.trim() !== 'SEND') {
      console.log('SEND が入力されなかったため中断しました。何も送信していません。');
      process.exit(0);
    }
  } finally {
    rl.close();
  }
}

async function main() {
  requireEnv('KV_REST_API_URL');
  requireEnv('KV_REST_API_TOKEN');
  requireEnv('RESEND_API_KEY');
  requireEnv('MAIL_FROM');

  const isDryRun = process.argv.includes('--dry-run');

  const preview = isPreviewEnv();
  console.log('=== 接続先 ===');
  console.log(`VERCEL_ENV: ${process.env.VERCEL_ENV || '(未設定)'}`);
  console.log(`Redisキー空間: ${preview ? 'Preview (preview: 接頭辞)' : '本番 (接頭辞なし)'}`);
  console.log(`メールのリンク先: ${getAppUrl()}`);
  console.log(`モード: ${isDryRun ? 'dry-run(送信・保存なし)' : '本番実行(実際に送信・保存する)'}`);
  console.log('');

  const activeEmails = await redis.smembers(contractStatusActiveKey());

  const targets = [];
  let skippedHasPassword = 0;
  let skippedAlreadySent = 0;

  for (const email of activeEmails) {
    if (await getPasswordRecord(email)) {
      skippedHasPassword++;
      continue;
    }
    if (await redis.get(migrationSentKey(email))) {
      skippedAlreadySent++;
      continue;
    }
    targets.push(email);
  }

  console.log('=== 対象の確認 ===');
  console.log(`contract-status:active の総数: ${activeEmails.length}`);
  console.log(`スキップ(password:{email}あり、既に設定済み): ${skippedHasPassword}`);
  console.log(`スキップ(送信済みフラグあり): ${skippedAlreadySent}`);
  console.log(`送信対象: ${targets.length}`);
  console.log('');

  if (targets.length > 0) {
    console.log('送信対象の宛先一覧:');
    for (const email of targets) {
      console.log(`  - ${email}`);
    }
    console.log('');
  }

  if (isDryRun) {
    console.log('dry-runのため、ここで終了します(トークン発行・送信・フラグの書き込みは行っていません)。');
    return;
  }

  if (targets.length === 0) {
    console.log('送信対象がありません。終了します。');
    return;
  }

  if (!preview) {
    await confirmSendOrExit();
  }

  console.log('送信を開始します…');

  let sentCount = 0;
  const failed = [];

  for (const email of targets) {
    try {
      const rawToken = await createPasswordResetToken(email, { purpose: 'initial' });
      await sendPasswordResetEmail({ to: email, rawToken, purpose: 'initial' });
      await redis.set(migrationSentKey(email), '1');
      sentCount++;
      console.log(`送信成功: ${email}`);
    } catch (err) {
      failed.push(email);
      console.error(`送信失敗: ${email}:`, err?.message || err);
    }

    await sleep(randomIntervalMs());
  }

  console.log('');
  console.log('=== 結果 ===');
  console.log(`送信対象: ${targets.length}`);
  console.log(`送信成功: ${sentCount}`);
  console.log(`送信失敗: ${failed.length}`);
  console.log(`スキップ(password:{email}あり): ${skippedHasPassword}`);
  console.log(`スキップ(送信済みフラグあり): ${skippedAlreadySent}`);
  if (failed.length > 0) {
    console.log('失敗した宛先:');
    for (const email of failed) {
      console.log(`  - ${email}`);
    }
    console.log('失敗した宛先は、このスクリプトを再実行すれば再試行されます' +
      '(送信成功していないため送信済みフラグは立っていません)。');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
