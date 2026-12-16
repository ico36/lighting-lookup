// tests/lib/passkeyNotifyMail.test.mjs
// lib/passkeyNotifyMail.jsのsendPasskeyRegisteredEmail()(Resend送信の内容)の
// 単体テスト。グローバルfetch自体をこのテストの中だけスタブに差し替えて検証する
// (afterEachで必ず元に戻す、tests/lib/welcomeEmail.test.mjsと同じ方式)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sendPasskeyRegisteredEmail } from '../../lib/passkeyNotifyMail.js';

const REAL_FETCH = globalThis.fetch;
const REAL_CONSOLE_ERROR = console.error;

let fetchCalls;

beforeEach(() => {
  process.env.RESEND_API_KEY = 'test-resend-api-key';
  process.env.MAIL_FROM = '照明サーチ <noreply@example.com>';
  process.env.SUPPORT_EMAIL = 'info@ma-system.co.jp';
  fetchCalls = [];
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  console.error = REAL_CONSOLE_ERROR;
});

function stubFetchOk() {
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ id: 'email_test' }) };
  };
}

function stubFetchError(status = 500) {
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return { ok: false, status, json: async () => ({}) };
  };
}

function stubFetchThrows() {
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
}

const SAMPLE_CREATED_AT = Date.UTC(2026, 11, 16, 5, 32); // 2026-12-16T05:32Z → JST 14:32

test('件名・本文・from・reply_toを正しく組み立てる(テキストのみ、HTMLは作らない)', async () => {
  stubFetchOk();

  await sendPasskeyRegisteredEmail({ to: 'user@example.com', deviceLabel: 'iPhone', createdAt: SAMPLE_CREATED_AT });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://api.resend.com/emails');
  const body = JSON.parse(fetchCalls[0].options.body);
  assert.equal(body.from, process.env.MAIL_FROM);
  assert.deepEqual(body.to, ['user@example.com']);
  assert.equal(body.reply_to, 'info@ma-system.co.jp');
  assert.equal(body.subject, '【照明サーチ】新しいパスキーが登録されました');
  assert.ok(!('html' in body), 'HTMLメールにしない(textのみ)');
  assert.match(body.text, /端末: iPhone/);
  assert.match(body.text, /登録日時: 2026年12月16日 14:32/);
  assert.match(body.text, /パスワードを再設定/);
  assert.match(body.text, /設定画面の「顔・指紋でログイン（パスキー）」から/);
});

test('SUPPORT_EMAIL未設定ならreply_toを含めない', async () => {
  delete process.env.SUPPORT_EMAIL;
  stubFetchOk();

  await sendPasskeyRegisteredEmail({ to: 'user@example.com', deviceLabel: 'iPhone', createdAt: SAMPLE_CREATED_AT });

  const body = JSON.parse(fetchCalls[0].options.body);
  assert.ok(!('reply_to' in body));
});

test('Resendがエラーを返したら例外を投げる', async () => {
  stubFetchError(500);

  await assert.rejects(
    sendPasskeyRegisteredEmail({ to: 'user@example.com', deviceLabel: 'iPhone', createdAt: SAMPLE_CREATED_AT }),
    /送信に失敗しました/
  );
});

test('fetch自体が失敗(タイムアウト等)しても例外を投げる', async () => {
  stubFetchThrows();

  await assert.rejects(
    sendPasskeyRegisteredEmail({ to: 'user@example.com', deviceLabel: 'iPhone', createdAt: SAMPLE_CREATED_AT }),
    /送信に失敗しました/
  );
});
