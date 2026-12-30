// tests/api/trial-config.test.mjs
// api/trial-config.js(無料お試しの受付中かどうかを返す公開エンドポイント、工程13)のテスト。

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import handler from '../../api/trial-config.js';
import { fakeReq, fakeRes } from '../support/fakeHttp.mjs';

beforeEach(() => {
  delete process.env.TRIAL_ENABLED;
});

test('TRIAL_ENABLEDが"true"のときだけtrialEnabled:trueを返す', async () => {
  process.env.TRIAL_ENABLED = 'true';
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { trialEnabled: true });
});

test('未設定ならtrialEnabled:false', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.body.trialEnabled, false);
});

test('"true"以外の値(誤字等)はtrialEnabled:false(fail-closed)', async () => {
  process.env.TRIAL_ENABLED = 'TRUE';
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'GET' }), res);

  assert.equal(res.body.trialEnabled, false);
});

test('GET以外は405', async () => {
  const res = fakeRes();
  await handler(fakeReq(undefined, { method: 'POST' }), res);

  assert.equal(res.statusCode, 405);
});
