// tests/api/checkout.create-portal-session.test.mjs
// handleCreatePortalSession（api/checkout.jsのaction:'create-portal-session'）の
// 回帰(契約者は従来どおり開ける)と、無料お試し(limits.plan === 'trial')を
// 解約ページから弾く新しい分岐(修正2)を対象にする。
//
// このファイル以前はcreate-portal-session自体のテストが存在しなかった
// (handleCreatePortalSession()が呼ぶstripe.billingPortal.sessions.create()も
// フェイクに無かったため、tests/support/fakes/stripe.mjsに追加した)。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/checkout.js';
import * as fakeStripe from '../support/fakes/stripe.mjs';
import * as fakeAuth from '../support/fakes/auth.mjs';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';

const EMAIL = 'tester@example.com';

beforeEach(() => {
  fakeStripe.__reset();
  fakeAuth.__reset();
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.STRIPE_PRICE_ID_LIGHT = 'price_light_test';
  process.env.STRIPE_PRICE_ID_STANDARD = 'price_standard_test';
  process.env.STRIPE_PRICE_ID_PRO = 'price_pro_test';
});

async function callCreatePortalSession() {
  const req = fakeReq({ action: 'create-portal-session' }, { headers: { host: 'example.test' } });
  const res = fakeRes();
  await handler(req, res);
  return res;
}

test('契約者: 解約ページのURLが返る(従来どおり)', async () => {
  // fakeAuthの既定(light契約者)のまま。customers.listの既定はcus_testを返す。
  const res = await callCreatePortalSession();

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.url.startsWith('https://billing.test/'));
});

test('契約者: Stripe顧客が見つからなければ404', async () => {
  fakeStripe.__setHandler('customers.list', async () => ({ data: [] }));

  const res = await callCreatePortalSession();

  assert.equal(res.statusCode, 404);
});

test('無料お試し(limits.plan === "trial"): 404になり、Stripeには一切問い合わせない(KYノートの顧客を誤って開かせない)', async () => {
  fakeAuth.__setAuth({ email: EMAIL, limits: { plan: 'trial', searchLimit: 5, caseLimit: 5, retentionDays: 30 }, period: null });

  const res = await callCreatePortalSession();

  assert.equal(res.statusCode, 404);
  assert.deepEqual(fakeStripe.__getCallLog(), [], 'KYノートの顧客を探しに行かないよう、Stripeへは一切問い合わせないはず');
});
