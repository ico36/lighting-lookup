// tests/api/trial-survey.test.mjs
// api/trial-survey.js(無料お試しの検索5回使い切り画面に出す任意アンケート、工程14)のテスト。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/trial-survey.js';
import { createSessionToken } from '../../api/_auth.js';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

function authReq(email, { method = 'GET', body } = {}) {
  return fakeReq(body, { method, headers: { authorization: `Bearer ${createSessionToken(email)}` } });
}

beforeEach(() => {
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  delete process.env.ADMIN_EMAILS;
});

async function setupConfirmedTrial(email) {
  await createPendingTrial(email);
  await confirmTrial(email);
}

test('GET: 未回答のお試し確定者はanswered:false', async () => {
  const email = 'survey-unanswered@example.com';
  await setupConfirmedTrial(email);

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.answered, false);
});

test('POST→GET: 回答するとanswered:trueになり、同じ人には再び出さない', async () => {
  const email = 'survey-answer@example.com';
  await setupConfirmedTrial(email);

  const postRes = fakeRes();
  await handler(authReq(email, { method: 'POST', body: { reason: 'price', freeText: '高いと感じました' } }), postRes);
  assert.equal(postRes.statusCode, 200);
  assert.equal(postRes.body.recorded, true);

  const getRes = fakeRes();
  await handler(authReq(email), getRes);
  assert.equal(getRes.body.answered, true);
});

test('POST: 2回目の回答は記録されない(1人1回)', async () => {
  const email = 'survey-twice@example.com';
  await setupConfirmedTrial(email);

  await handler(authReq(email, { method: 'POST', body: { reason: 'accuracy' } }), fakeRes());

  const secondRes = fakeRes();
  await handler(authReq(email, { method: 'POST', body: { reason: 'usage' } }), secondRes);

  assert.equal(secondRes.statusCode, 200);
  assert.equal(secondRes.body.recorded, false);
  assert.equal(secondRes.body.reason, 'already_answered');
});

test('POST: 回答は匿名のtrial:feedbackリストへ保存され、メールアドレスを含まない', async () => {
  const email = 'survey-anonymous@example.com';
  await setupConfirmedTrial(email);

  await handler(authReq(email, { method: 'POST', body: { reason: 'other', freeText: '  自由記入のテスト  ' } }), fakeRes());

  const feedback = await redis.lrange(redisKey('trial', 'feedback'), 0, -1);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].reason, 'other');
  assert.equal(feedback[0].freeText, '自由記入のテスト', '前後の空白は除くはず');
  assert.ok(!JSON.stringify(feedback[0]).includes(email), 'メールアドレスを含んではいけない');
  assert.ok(Number.isFinite(feedback[0].submittedAt));
});

test('POST: 無効なreason(未選択・不正な値)はnullとして保存する', async () => {
  const email = 'survey-invalid-reason@example.com';
  await setupConfirmedTrial(email);

  await handler(authReq(email, { method: 'POST', body: { reason: 'not-a-valid-reason', freeText: '' } }), fakeRes());

  const feedback = await redis.lrange(redisKey('trial', 'feedback'), 0, -1);
  assert.equal(feedback[0].reason, null);
  assert.equal(feedback[0].freeText, null, '空文字はnullとして保存する');
});

test('POST: 自由記入は500文字を超える分を切り詰める', async () => {
  const email = 'survey-long-text@example.com';
  await setupConfirmedTrial(email);
  const longText = 'あ'.repeat(600);

  await handler(authReq(email, { method: 'POST', body: { freeText: longText } }), fakeRes());

  const feedback = await redis.lrange(redisKey('trial', 'feedback'), 0, -1);
  assert.equal(feedback[0].freeText.length, 500);
});

test('お試し中でなければ404(存在自体を見せない)', async () => {
  // 管理者(limits.plan === 'admin')はStripe顧客を持たずに認証できるため、
  // Stripeへの問い合わせ無しで「trial以外」を再現できる。
  const email = 'survey-admin@example.com';
  process.env.ADMIN_EMAILS = email;

  const res = fakeRes();
  await handler(authReq(email), res);

  assert.equal(res.statusCode, 404);
});

test('GET・POST以外は405', async () => {
  const email = 'survey-method@example.com';
  await setupConfirmedTrial(email);

  const res = fakeRes();
  await handler(authReq(email, { method: 'DELETE' }), res);

  assert.equal(res.statusCode, 405);
});
