// tests/api/product-detail.test.mjs
// api/product-detail.js のテスト。契約者はこれまでどおり回数を一切数えないこと
// (回帰の基準)と、無料お試しが検索(api/analyze.js)とは別の枠(詳細調査5回まで、
// 全体の1日上限には合算)を消費することを検証する。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/product-detail.js';
import { createSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, __makeIncrFail, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

const EMAIL = 'product-detail-test@example.com';
const TRIAL_EMAIL = 'product-detail-trial-test@example.com';
const REAL_FETCH = globalThis.fetch;

function authReq(email, body) {
  return fakeReq(body, { headers: { authorization: `Bearer ${createSessionToken(email)}` } });
}

function stubAnthropicOk(data = { content: [{ type: 'text', text: '{}' }] }) {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => data });
}

function stubAnthropicError(status = 500, data = { error: { message: 'boom' } }) {
  globalThis.fetch = async () => ({ ok: false, status, json: async () => data });
}

function wirePaidCustomer(email, { customerId = `cus_${email}`, status = 'active' } = {}) {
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
        status,
        current_period_start: nowSec,
        current_period_end: nowSec + 30 * 24 * 60 * 60,
        items: {
          data: [{
            id: `si_${customerId}`,
            price: {
              id: 'price_light_test',
              metadata: { plan: 'light', search_limit: '20', case_limit: '5', retention_days: '30' },
            },
          }],
        },
      }],
    };
  });
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.ADMIN_EMAILS;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  stubAnthropicOk();
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

async function setupConfirmedTrial(email) {
  await createPendingTrial(email);
  await confirmTrial(email);
}

// ===== 契約者(既存の経路、回帰の基準) =====

test('契約者: 成功時は200で、quotaは付かない(回数を一切数えない、従来どおり)', async () => {
  wirePaidCustomer(EMAIL);

  const res = fakeRes();
  await handler(authReq(EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota, undefined);
});

test('契約者: 何度呼んでも上限なく成功する(従来どおり回数を数えない)', async () => {
  wirePaidCustomer(EMAIL);

  for (let i = 0; i < 10; i++) {
    const res = fakeRes();
    await handler(authReq(EMAIL, { model: 'ABC-123' }), res);
    assert.equal(res.statusCode, 200, `${i + 1}回目も成功するはず`);
  }
});

test('型番未指定は400', async () => {
  wirePaidCustomer(EMAIL);

  const res = fakeRes();
  await handler(authReq(EMAIL, {}), res);

  assert.equal(res.statusCode, 400);
});

test('契約者: Anthropicがエラーを返したら500(回数管理は無いのでそのまま)', async () => {
  wirePaidCustomer(EMAIL);
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 500);
});

// ===== 無料お試し =====

test('trial: 成功時は200・quota.plan:trialが返り、詳細調査の枠が1消費される(検索とは別カウンタ)', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(res.body.quota.used, 1);
  assert.equal(res.body.quota.limit, 5);
  assert.equal(await import('../../lib/trialQuota.js').then((m) => m.peekTrialQuota(TRIAL_EMAIL)).then((q) => q.search.used), 0, '検索の枠には影響しないはず');
});

test('trial: 詳細調査の上限(5回)に達すると429・trial_limit_exceededになる', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  for (let i = 1; i <= 5; i++) {
    const res = fakeRes();
    await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);
    assert.equal(res.statusCode, 200);
  }

  const sixth = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), sixth);

  assert.equal(sixth.statusCode, 429);
  assert.equal(sixth.body.error, 'trial_limit_exceeded');
});

test('trial: 検索(api/analyze.js)と詳細調査(api/product-detail.js)の全体上限は合算される', async () => {
  process.env.TRIAL_DAILY_SEARCH_LIMIT = '1';
  await setupConfirmedTrial(TRIAL_EMAIL);

  // 検索側(api/analyze.js)が先に全体の1件を使い切った状況を模す。
  const { reserveTrialSearch } = await import('../../lib/trialQuota.js');
  await reserveTrialSearch(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'trial_daily_limit_exceeded');

  delete process.env.TRIAL_DAILY_SEARCH_LIMIT;
});

test('trial: 型番未指定は400で、回数は確保しない', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, {}), res);
  assert.equal(res.statusCode, 400);

  const { peekTrialQuota } = await import('../../lib/trialQuota.js');
  const quota = await peekTrialQuota(TRIAL_EMAIL);
  assert.equal(quota.detail.used, 0);
});

test('trial: Anthropicがエラーを返したら回数を戻す(消費しない)', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);
  assert.equal(res.statusCode, 500);

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('trial: 回数を確認できない(Redis障害)ときは503・trial_quota_unavailableで止める', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  __makeIncrFail(redisKey('trial', 'quota', 'detail', TRIAL_EMAIL));

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'trial_quota_unavailable');
});

// ===== お試しの当日の失敗回数が上限(10回、検索と合算)に達した場合 =====

test('trial: analyze.js側ですでに10回失敗していると、product-detail.jsでもreserve前に429で止める(合算)', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  const { recordTrialFailure } = await import('../../lib/trialQuota.js');
  for (let i = 0; i < 10; i++) {
    await recordTrialFailure(TRIAL_EMAIL); // api/analyze.js側の失敗を模す
  }

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'trial_failure_limit_exceeded');
});

test('契約者: 失敗回数の上限は適用されない', async () => {
  wirePaidCustomer(EMAIL);
  stubAnthropicError(500);
  for (let i = 0; i < 15; i++) {
    const res = fakeRes();
    await handler(authReq(EMAIL, { model: 'ABC-123' }), res);
    assert.equal(res.statusCode, 500);
  }
});

// ===== 応答が完結していない場合(api/analyze.jsと同じ基準、2026-12-29発覚の不具合の修正) =====

test('trial: stop_reasonがmax_tokensの場合は502で回数を戻す', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicOk({ content: [{ type: 'text', text: '{"model":"A' }], stop_reason: 'max_tokens' });

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'incomplete_ai_response');
  assert.equal(res.body.quotaReverted, true);
  assert.match(res.body.message, /回数は減っていません/);
  assert.equal(res.body.quota.used, 0);

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('trial: Anthropic呼び出しがタイムアウト(AbortError)した場合は504で回数を戻す(従来このファイルには無かった対策、2026-12-29発覚)', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  globalThis.fetch = async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  };

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 504);
  assert.equal(res.body.error, 'timeout');
  assert.equal(res.body.quotaReverted, true);
  assert.equal(res.body.quota.used, 0, 'タイムアウト時も回数が戻っているはず');

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { model: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('契約者: stop_reasonがmax_tokensの場合も502になる(契約者はquota欄無しのmessageだけ)', async () => {
  wirePaidCustomer(EMAIL);
  stubAnthropicOk({ content: [{ type: 'text', text: '{"model":"A' }], stop_reason: 'max_tokens' });

  const res = fakeRes();
  await handler(authReq(EMAIL, { model: 'ABC-123' }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.quota, undefined, '契約者は回数を数えないのでquota欄は付かない');
  assert.match(res.body.message, /詳細情報の取得に時間がかかり/);
  assert.doesNotMatch(res.body.message, /回数は減っていません/, '契約者には回数の概念が無いので「回数は減っていません」は付けない');
});
