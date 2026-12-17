// tests/api/auth.finalizeSessionLogin.test.mjs
// api/_auth.js の finalizeSessionLogin() 自体の回帰。api/login.js・
// api/reset-password.js・api/webauthn/login-verify.js の3箇所が共有する
// 「契約確認後の共通処理」(ADMIN_EMAILSバイパス・ToS同意の自動検出・会員番号採番・
// セッショントークン発行・残り回数取得)を、呼び出し元のAPIを経由せず直接検証する。
// api/_auth.js自体はどの差し替えルールにも該当しないため、ここでは本物を読み込む
// (tests/api/auth.requireAuth.test.mjsと同じ方針)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { finalizeSessionLogin, decodeSessionToken } from '../../api/_auth.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import { __resetFakeRedis } from '../support/fakes/redis.mjs';
import { hasMemberNo } from '../../lib/memberNo.js';
import { getTosConsent, isTosConsentCurrent, CURRENT_TOS_EFFECTIVE_AT } from '../../lib/legalConsent.js';

const EMAIL = 'finalize-tester@example.com';
const ADMIN_EMAIL = 'admin-finalize@example.com';

// fakes/auth.mjsのdefaultAuth()と同じ値(light、countableになる組み合わせ)。
const LIGHT_LIMITS = { plan: 'light', searchLimit: 20, caseLimit: 5, retentionDays: 30 };

function currentPeriod() {
  const now = Date.now();
  return { start: now, end: now + 30 * 24 * 60 * 60 * 1000 };
}

beforeEach(() => {
  fakeStripe.__reset();
  __resetFakeRedis();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
});

test('非admin: admin:false・有効なtoken・quotaを返し、会員番号が採番される', async () => {
  assert.equal(await hasMemberNo(EMAIL), false);

  const result = await finalizeSessionLogin(EMAIL, { limits: LIGHT_LIMITS, period: currentPeriod(), campaign: null });

  assert.equal(result.admin, false);
  assert.equal(typeof result.token, 'string');
  const decoded = decodeSessionToken(result.token);
  assert.equal(decoded.email, EMAIL);
  assert.ok(typeof decoded.issuedAt === 'number' && decoded.issuedAt > 0);

  assert.equal(result.quota.plan, 'light');
  assert.equal(result.quota.unlimited, false);
  assert.equal(result.quota.limit, 20);
  assert.equal(result.quota.used, 0);

  assert.equal(await hasMemberNo(EMAIL), true);
});

test('非admin: Checkoutで同意済み(consent.terms_of_service==="accepted")のセッションがあればToS同意を自動検出して記録する', async () => {
  fakeStripe.__setHandler('checkout.sessions.list', async () => ({
    data: [{ id: 'cs_test_1', created: CURRENT_TOS_EFFECTIVE_AT + 10, consent: { terms_of_service: 'accepted' } }],
  }));

  assert.equal(isTosConsentCurrent(await getTosConsent(EMAIL)), false);

  await finalizeSessionLogin(EMAIL, { limits: LIGHT_LIMITS, period: currentPeriod(), campaign: null });

  assert.equal(isTosConsentCurrent(await getTosConsent(EMAIL)), true);
});

test('admin: admin:trueを返し、Stripeへの照会・会員番号採番・ToS同意検出のいずれも行わない', async () => {
  const result = await finalizeSessionLogin(ADMIN_EMAIL, {
    limits: { plan: 'admin', searchLimit: -1, caseLimit: -1, retentionDays: -1 },
    period: null,
    campaign: null,
  });

  assert.equal(result.admin, true);
  assert.equal(typeof result.token, 'string');
  assert.equal(decodeSessionToken(result.token).email, ADMIN_EMAIL);
  assert.equal(result.quota.unlimited, true);

  // isAdminEmail()のガードにより、hasMemberNo/assignMemberNoIfMissing・
  // detectAndRecordCheckoutConsent(Stripe照会)のいずれも呼ばれないはず。
  assert.equal(await hasMemberNo(ADMIN_EMAIL), false);
  assert.deepEqual(fakeStripe.__getCallLog(), []);
});

test('呼び出しのたびに新しいセッショントークンを発行する(同じ呼び出し内でも毎回issuedAtを取り直す)', async () => {
  const first = await finalizeSessionLogin(EMAIL, { limits: LIGHT_LIMITS, period: currentPeriod(), campaign: null });
  const second = await finalizeSessionLogin(EMAIL, { limits: LIGHT_LIMITS, period: currentPeriod(), campaign: null });

  assert.notEqual(first.token, second.token);
});
