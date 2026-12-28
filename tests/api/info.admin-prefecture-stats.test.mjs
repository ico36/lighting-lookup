// tests/api/info.admin-prefecture-stats.test.mjs
// api/info/[type].js の admin-prefecture-stats (都道府県別の登録者数集計)の、
// 無料お試し中ユーザーの除外(工程12)に関するテスト。集計ロジック自体の詳細
// (管理者除外・未登録の計上・0件の県の省略等)は純粋関数であるlib/companyStats.js
// 側(tests/lib/buildPrefectureStats.test.mjs)で確認済みのため、ここでは
// 「api/info/[type].jsがtrial:indexを見て除外対象を正しく組み立てて渡す」配線だけを
// 確認する(このファイル自体、これまでテストが一つも無かった)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/info/[type].js';
import { createSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, redis, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPendingTrial, confirmTrial, markTrialConverted } from '../../lib/trial.js';

const ADMIN_EMAIL = 'admin@example.com';

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
});

function wireActiveCustomer(email) {
  const customerId = `cus_${email}`;
  const nowSec = Math.floor(Date.now() / 1000);
  fakeStripe.__setHandler('customers.list', async (params) => {
    if (params.email !== email) return { data: [] };
    return { data: [{ id: customerId }] };
  });
  fakeStripe.__setHandler('subscriptions.list', async (params) => {
    if (params.customer !== customerId) return { data: [] };
    return {
      data: [{
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'active',
        current_period_start: nowSec,
        current_period_end: nowSec + 30 * 24 * 60 * 60,
        items: { data: [{ id: `si_${customerId}`, price: fakeStripe.__getDefaultPrice('price_standard_test') }] },
      }],
    };
  });
}

async function callAsAdmin() {
  const req = fakeReq(undefined, {
    method: 'GET',
    query: { type: 'admin-prefecture-stats' },
    headers: { authorization: `Bearer ${createSessionToken(ADMIN_EMAIL)}` },
  });
  const res = fakeRes();
  await handler(req, res);
  return res;
}

async function setCompany(email, prefecture) {
  await redis.set(redisKey('company', email), { name: `${email}の会社`, prefecture, updatedAt: Date.now() });
}

test('admin-prefecture-stats: お試し確定中(未契約)のメールアドレスは集計から除外される', async () => {
  await setCompany('trial-user@example.com', '東京都');
  await setCompany('paid-user@example.com', '東京都');
  await createPendingTrial('trial-user@example.com');
  await confirmTrial('trial-user@example.com');

  const res = await callAsAdmin();

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.total, 1, 'お試し中を除いた件数のみ数える');
  assert.deepEqual(res.body.byPrefecture, { '東京都': 1 });
});

test('admin-prefecture-stats: 契約済み(converted)のお試しユーザーは通常の契約者として集計される', async () => {
  await setCompany('converted-user@example.com', '大阪府');
  await createPendingTrial('converted-user@example.com');
  await confirmTrial('converted-user@example.com');
  await markTrialConverted('converted-user@example.com');

  const res = await callAsAdmin();

  assert.equal(res.body.total, 1, 'convertedは除外しない(通常の契約者と同じ扱い)');
  assert.deepEqual(res.body.byPrefecture, { '大阪府': 1 });
});

test('admin-prefecture-stats: お試し利用者が一人もいなければ従来どおり全員を集計する', async () => {
  await setCompany('only-user@example.com', '福岡県');

  const res = await callAsAdmin();

  assert.equal(res.body.total, 1);
  assert.deepEqual(res.body.byPrefecture, { '福岡県': 1 });
});

test('admin-prefecture-stats: 管理者でなければ404(存在自体を見せない)', async () => {
  delete process.env.ADMIN_EMAILS;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  const email = 'someone@example.com';
  await setCompany(email, '東京都');
  wireActiveCustomer(email);

  const req = fakeReq(undefined, {
    method: 'GET',
    query: { type: 'admin-prefecture-stats' },
    headers: { authorization: `Bearer ${createSessionToken(email)}` },
  });
  const res = fakeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 404);
});
