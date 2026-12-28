// tests/lib/passwordResetMail.test.mjs
// lib/passwordResetMail.js の単体テスト。無料お試し用のpurpose:'trial'の
// 件名・本文・有効期限表示が正しく組み立てられることを対象にする
// (initial/resetは既存のapi/reset-password.test.mjs・api/forgot-password.test.mjsで
// 間接的に検証済みのため、ここではtrial固有の文言を中心に見る)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sendPasswordResetEmail, buildPasswordResetUrl } from '../../lib/passwordResetMail.js';

const REAL_FETCH = globalThis.fetch;

let fetchCalls;

beforeEach(() => {
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  process.env.SUPPORT_EMAIL = 'info@ma-system.co.jp';
  fetchCalls = [];
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

test('purpose:trialは専用の件名・本文(48時間・無料お試し文言)で送る', async () => {
  await sendPasswordResetEmail({ to: 'trial@example.com', rawToken: 'raw-token-abc', purpose: 'trial' });

  assert.equal(fetchCalls.length, 1);
  const body = JSON.parse(fetchCalls[0].options.body);
  assert.equal(body.subject, '【照明サーチ】無料お試しのパスワード設定のご案内');
  assert.match(body.text, /無料お試しへのご登録、ありがとうございます/);
  assert.match(body.text, /無料お試し\(型番検索5回まで\)を始められます/);
  assert.match(body.text, /有効期限は発行から48時間です/);
  // 期限切れ時の案内は「パスワードを忘れた方」ではなく「無料で試す」に戻す
  assert.match(body.text, /「無料で試す」から再度お手続きください/);
  assert.doesNotMatch(body.text, /パスワードを忘れた方/);
  assert.match(body.text, new RegExp(buildPasswordResetUrl('raw-token-abc').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('initial/resetの文言は従来どおり変わらない(回帰確認)', async () => {
  await sendPasswordResetEmail({ to: 'a@example.com', rawToken: 'raw-token-initial', purpose: 'initial' });
  const initialBody = JSON.parse(fetchCalls[0].options.body);
  assert.equal(initialBody.subject, '【照明サーチ】パスワードを設定してください');
  assert.match(initialBody.text, /有効期限は発行から7日間です/);
  assert.match(initialBody.text, /「パスワードを忘れた方」から再度お手続きください/);

  await sendPasswordResetEmail({ to: 'b@example.com', rawToken: 'raw-token-reset', purpose: 'reset' });
  const resetBody = JSON.parse(fetchCalls[1].options.body);
  assert.equal(resetBody.subject, '【照明サーチ】パスワード再設定のご案内');
  assert.match(resetBody.text, /有効期限は発行から1時間です/);
});

test('未知のpurposeを渡すと送信せずエラーを投げる', async () => {
  await assert.rejects(
    () => sendPasswordResetEmail({ to: 'x@example.com', rawToken: 'raw', purpose: 'unknown' }),
    /purposeは'initial'・'reset'・'trial'のいずれか/
  );
  assert.equal(fetchCalls.length, 0, '送信自体が行われていないはず');
});
