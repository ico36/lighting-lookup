// tests/frontend/detectDeviceLabel.test.mjs
// public/index.htmlのdetectDeviceLabel()(パスキー登録時の端末名を利用者に入力させず
// navigator.userAgentから自動で付ける関数)。設定画面・案内バナーのどちらの登録からも
// 同じ名前を使うための共通ロジック。KYノート(ky-form)側のPreview確認で見つかった
// 不具合(window.prompt()で端末名を聞いていた、バナー経由は未送信でデフォルト名に
// なり2つの登録経路で挙動が揃っていなかった)の逆輸入。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractFunction } from '../support/extractInlineScript.mjs';

const detectDeviceLabel = extractFunction('detectDeviceLabel');

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const IPAD_SAFARI =
  'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const WINDOWS_EDGE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';
const WINDOWS_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const LINUX_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0';

test('iPhone Safari', () => {
  assert.equal(detectDeviceLabel(IPHONE_SAFARI), 'iPhone（Safari）');
});

test('iPad Safari', () => {
  assert.equal(detectDeviceLabel(IPAD_SAFARI), 'iPad（Safari）');
});

test('Mac Chrome', () => {
  assert.equal(detectDeviceLabel(MAC_CHROME), 'Mac（Chrome）');
});

test('Mac Safari', () => {
  assert.equal(detectDeviceLabel(MAC_SAFARI), 'Mac（Safari）');
});

test('Android Chrome', () => {
  assert.equal(detectDeviceLabel(ANDROID_CHROME), 'Android（Chrome）');
});

test('Windows Edge(ChromiumベースのUAにChrome/Safariの文字列も含まれるが、Edgeと判定する)', () => {
  assert.equal(detectDeviceLabel(WINDOWS_EDGE), 'Windows（Edge）');
});

test('Windows Chrome', () => {
  assert.equal(detectDeviceLabel(WINDOWS_CHROME), 'Windows（Chrome）');
});

test('OSを判別できない(Linux等)場合は「この端末」(ブラウザが判別できてもOS不明なら丸める)', () => {
  assert.equal(detectDeviceLabel(LINUX_FIREFOX), 'この端末');
});

test('UA自体が空・取得できない場合も「この端末」', () => {
  assert.equal(detectDeviceLabel(''), 'この端末');
  assert.equal(detectDeviceLabel(undefined), 'この端末');
});
