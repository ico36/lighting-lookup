// tests/api/analyze.test.mjs
// api/analyze.js のテスト。既存(契約者)の経路にはこのファイル以前にテストが
// 無かったため、ここで回帰の基準を作る(個人の上限・成功・失敗時の枠の戻し)と
// 合わせて、無料お試し(limits.plan === 'trial')の新しい分岐(個人の上限・全体の
// 1日上限・確認できない障害を契約者とは別のエラーコードにする)を検証する。
//
// Anthropic(https://api.anthropic.com)への呼び出しはグローバルfetchを直接叩くため、
// globalThis.fetchをこのテストの中だけスタブに差し替える(lib/welcomeEmail.jsの
// テストと同じ方式)。認証(`./_auth`)はフェイクにせず本物を読み込む
// (tests/api/auth.requireAuth.test.mjsと同じ方針。requireAuthWithPlan()の実コードを
// 検証したいため)。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/analyze.js';
import { createSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis, __makeIncrFail, redis, redisKey } from '../support/fakes/redis.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';
import { createPendingTrial, confirmTrial } from '../../lib/trial.js';

const EMAIL = 'analyze-test@example.com';
const TRIAL_EMAIL = 'analyze-trial-test@example.com';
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

// 照明サーチの契約(searchLimitをテストごとに変えられるよう、item.priceを
// defaultPrice()経由ではなく直接組み立てる)。
function wirePaidCustomer(email, { customerId = `cus_${email}`, searchLimit = 20, status = 'active' } = {}) {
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
            // id は照明サーチのPrice IDホワイトリスト(STRIPE_PRICE_ID_LIGHT)に
            // 含まれている必要がある(getActiveSubscriptionWithItem()が
            // allowedPriceIds.has(item.price?.id)で絞り込むため)。metadataだけ
            // テストごとに差し替える。
            price: {
              id: 'price_light_test',
              metadata: { plan: 'light', search_limit: String(searchLimit), case_limit: '5', retention_days: '30' },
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
  delete process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION;
  delete process.env.ANTHROPIC_WEB_SEARCH_MAX_USES;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
  stubAnthropicOk();
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  delete process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION;
  delete process.env.ANTHROPIC_WEB_SEARCH_MAX_USES;
});

// ===== 契約者(既存の経路、回帰の基準) =====

test('契約者: 成功時は200・quota.plan(契約プラン)が返り、回数が1消費される', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.plan, 'light');
  assert.equal(res.body.quota.used, 1);
  assert.equal(res.body.quota.limit, 20);
  assert.equal(res.body.trial, undefined);
});

test('契約者: 個人の上限に達すると429・quota_exceededになる(トライアル用のコードは使わない)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 1 });

  const first = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), first);
  assert.equal(first.statusCode, 200);

  const second = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), second);

  assert.equal(second.statusCode, 429);
  assert.equal(second.body.error, 'quota_exceeded');
  assert.equal(second.body.quota.used, 1);
  assert.equal(second.body.quota.limit, 1);
});

test('契約者: Anthropicがエラーを返したら回数を戻す(消費しない)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 500);

  // 回数が戻っていることを、同じ枠で成功するかどうかで確認する。
  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

// ===== お試しの当日の失敗回数が上限(10回)に達した場合(2026-12-29発覚の追加対策) =====

test('trial: 当日の失敗が10回に達すると、reserve前に429・trial_failure_limit_exceededで止める', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  const { recordTrialFailure } = await import('../../lib/trialQuota.js');
  for (let i = 0; i < 10; i++) {
    await recordTrialFailure(TRIAL_EMAIL);
  }

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'trial_failure_limit_exceeded');

  const { peekTrialQuota } = await import('../../lib/trialQuota.js');
  const quota = await peekTrialQuota(TRIAL_EMAIL);
  assert.equal(quota.search.used, 0, 'ブロックされた分は回数を確保していないはず');
});

test('契約者: 失敗が何回続いても止められない(適用しない、決定事項)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicError(500);
  for (let i = 0; i < 15; i++) {
    const res = fakeRes();
    await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);
    assert.equal(res.statusCode, 500, `${i + 1}回目も失敗するが止められないはず`);
  }
});

test('trial: Anthropicが毎回エラーを返す場合、10回失敗した時点でその後ブロックされる', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicError(500);

  for (let i = 1; i <= 10; i++) {
    const res = fakeRes();
    await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);
    assert.equal(res.statusCode, 500, `${i}回目は通常どおり失敗するはず`);
  }

  const eleventh = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), eleventh);
  assert.equal(eleventh.statusCode, 429);
  assert.equal(eleventh.body.error, 'trial_failure_limit_exceeded');
});

// ===== 同じ検索操作の二重計上を防ぐ(requestId、2026-12-29発覚の不具合の修正) =====

test('契約者: 同じrequestId・同じ内容で2回送っても、Anthropicは1回しか呼ばれず回数は1回しか消費されない', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  let fetchCallCount = 0;
  const data = { content: [{ type: 'text', text: '{}' }] };
  globalThis.fetch = async () => {
    fetchCallCount++;
    return { ok: true, status: 200, json: async () => data };
  };

  const requestId = 'req-duplicate-1';
  const first = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123', requestId }), first);
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.quota.used, 1);

  const second = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123', requestId }), second);
  assert.equal(second.statusCode, 200);
  assert.equal(second.body.quota.used, 1, '2回目は使い回しの結果が返るだけで、回数は増えないはず');
  assert.deepEqual(second.body, first.body, '同じrequestIdなら同じレスポンスがそのまま返るはず');

  assert.equal(fetchCallCount, 1, 'Anthropicの呼び出しは1回だけのはず');
});

test('trial: 同じrequestIdで2回送っても個人の回数は1回しか消費されない', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  const requestId = 'req-duplicate-trial-1';

  const first = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123', requestId }), first);
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.quota.used, 1);

  const second = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123', requestId }), second);
  assert.equal(second.statusCode, 200);
  assert.equal(second.body.quota.used, 1, '2回目は回数が増えないはず');
});

test('契約者: 同じrequestIdで内容が異なる場合は409で拒否する(IDの使い回し防止)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  const requestId = 'req-duplicate-2';

  const first = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123', requestId }), first);
  assert.equal(first.statusCode, 200);

  const second = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'XYZ-999', requestId }), second);
  assert.equal(second.statusCode, 409);
});

test('契約者: requestIdを送らない場合は従来どおり動く(配信中の古いフロントとの互換性)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res); // requestIdなし
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.used, 1);
});

test('契約者: Anthropicがエラーを返して失敗した場合、同じrequestIdで再試行すると新規に処理し直せる(失敗時は記録を残さない)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicError(500);
  const requestId = 'req-retry-after-failure';

  const first = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123', requestId }), first);
  assert.equal(first.statusCode, 500);

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123', requestId }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されておらず、再試行で1回消費されるはず');
});

// ===== 応答が完結していない場合(2026-12-29発覚の不具合の修正) =====
// response.ok(HTTP的には200)でも、stop_reasonがmax_tokens/pause_turn/refusalの
// 場合やJSONが取り出せない場合は「使える結果ではない」として扱い、回数を戻す
// (lib/anthropicResult.js参照)。

test('契約者: stop_reasonがmax_tokensの場合は502で回数を戻す', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicOk({ content: [{ type: 'text', text: '{"original_model":"A' }], stop_reason: 'max_tokens' });

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'incomplete_ai_response');
  assert.equal(res.body.quotaReverted, true);
  assert.match(res.body.message, /回数は減っていません/);
  assert.equal(res.body.quota.used, 0, '回数が戻っているはず');

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('契約者: JSONとして取り出せない本文の場合は502で回数を戻す', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicOk({ content: [{ type: 'text', text: 'これはJSONではありません' }], stop_reason: 'end_turn' });

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'incomplete_ai_response');
  assert.equal(res.body.quota.used, 0);
});

test('trial: stop_reasonがpause_turnの場合は502で個人の回数を戻す', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicOk({ content: [{ type: 'text', text: '{"a":1' }], stop_reason: 'pause_turn' });

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'incomplete_ai_response');
  assert.equal(res.body.quotaReverted, true);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(res.body.quota.used, 0, '個人の回数が戻っているはず');

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('stop_reasonが無い(未指定)既存のテストダブルは従来どおり成功する(end_turnだけ許可する設計ではない)', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicOk({ content: [{ type: 'text', text: '{}' }] }); // stop_reasonを指定しない

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);
  assert.equal(res.statusCode, 200);
});

// ===== 段階2: 新しいWeb検索ツール版・max_usesの環境変数切り替え時も、
// 既存の回数処理(消費・戻し)が変わらないことの確認(api/analyze.js経由) =====

test('trial: 新しいツール版(環境変数)が有効でも、成功時は従来どおり回数が1回消費される', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION = '20260209';
  process.env.ANTHROPIC_WEB_SEARCH_MAX_USES = '5';
  await setupConfirmedTrial(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.used, 1);
});

test('trial: 新しいツール版(環境変数)が有効なときにAnthropicがエラーを返しても、回数は戻る(消費しない)', async () => {
  process.env.ANTHROPIC_WEB_SEARCH_TOOL_VERSION = '20260318';
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);
  assert.equal(res.statusCode, 500);

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('契約者: Anthropicがエラーを返した場合のレスポンスにもmessage/quotaRevertedが付く', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.quotaReverted, true);
  assert.match(res.body.message, /回数は減っていません/);
});

test('入力検証: 型番も写真も無ければ400で、回数は確保しない', async () => {
  wirePaidCustomer(EMAIL, { searchLimit: 20 });

  const res = fakeRes();
  await handler(authReq(EMAIL, {}), res);

  assert.equal(res.statusCode, 400);
  // 回数が確保されていなければ、次の正常なリクエストはused:1から始まる。
  const next = fakeRes();
  await handler(authReq(EMAIL, { modelNum: 'ABC-123' }), next);
  assert.equal(next.body.quota.used, 1);
});

// ===== 無料お試し =====

async function setupConfirmedTrial(email) {
  await createPendingTrial(email);
  await confirmTrial(email);
}

test('trial: 成功時は200・quota.plan:trialが返り、個人の枠が1消費される', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quota.plan, 'trial');
  assert.equal(res.body.quota.used, 1);
  assert.equal(res.body.quota.limit, 5);
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'トライアル確定者はStripeに一切問い合わせないはず');
});

test('trial: 個人の上限(5回)に達すると429・trial_limit_exceededになる', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  for (let i = 1; i <= 5; i++) {
    const res = fakeRes();
    await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);
    assert.equal(res.statusCode, 200, `${i}回目は成功するはず`);
  }

  const sixth = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), sixth);

  assert.equal(sixth.statusCode, 429);
  assert.equal(sixth.body.error, 'trial_limit_exceeded');
  assert.equal(sixth.body.quota.used, 5);
  assert.equal(sixth.body.quota.remaining, 0);
});

test('trial: 5回目の成功でexhaustedイベントが記録される', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  for (let i = 1; i <= 4; i++) {
    const res = fakeRes();
    await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(await redis.hget(redisKey('trial', 'counted', TRIAL_EMAIL), 'exhausted'), null, `${i}回目ではまだ記録されないはず`);
  }

  const fifth = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), fifth);
  assert.equal(fifth.statusCode, 200);
  assert.equal(await redis.hget(redisKey('trial', 'counted', TRIAL_EMAIL), 'exhausted'), '1');
  assert.equal(await redis.hget(redisKey('trial', 'counted', TRIAL_EMAIL), 'searched'), '1', 'searchedは初回のみ記録される');
});

test('trial: 全体の1日上限に達すると429・trial_daily_limit_exceededになり、個人の回数は減らない', async () => {
  process.env.TRIAL_DAILY_SEARCH_LIMIT = '1';
  await setupConfirmedTrial(TRIAL_EMAIL);
  const other = 'analyze-trial-other@example.com';
  await setupConfirmedTrial(other);

  const first = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), first);
  assert.equal(first.statusCode, 200, '1件目(全体1/1)は許可される');

  const second = fakeRes();
  await handler(authReq(other, { modelNum: 'ABC-123' }), second);

  assert.equal(second.statusCode, 429);
  assert.equal(second.body.error, 'trial_daily_limit_exceeded');
  assert.equal(second.body.quota.used, 0, '全体の上限で拒否された人の個人の回数は減らない(そもそも増えない)');

  delete process.env.TRIAL_DAILY_SEARCH_LIMIT;
});

test('trial: Anthropicがエラーを返したら回数を戻す(消費しない)', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  stubAnthropicError(500);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);
  assert.equal(res.statusCode, 500);

  stubAnthropicOk();
  const retry = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), retry);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.quota.used, 1, '失敗分は消費されていないはず');
});

test('trial: 回数を確認できない(Redis障害)ときは503・trial_quota_unavailableで止める', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);
  __makeIncrFail(redisKey('trial', 'quota', 'search', TRIAL_EMAIL));

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'trial_quota_unavailable');
});

test('trial: 入力検証で400の場合は回数を確保しない', async () => {
  await setupConfirmedTrial(TRIAL_EMAIL);

  const res = fakeRes();
  await handler(authReq(TRIAL_EMAIL, {}), res);
  assert.equal(res.statusCode, 400);

  const next = fakeRes();
  await handler(authReq(TRIAL_EMAIL, { modelNum: 'ABC-123' }), next);
  assert.equal(next.body.quota.used, 1);
});
