// tests/frontend/passkey-delete-notice.test.mjs
// 工程4: userIDを固定する前に登録されていたパスキーは、登録し直しても端末側
// (iCloudキーチェーン等)で上書きされず別エントリとして残り得る。この移行期の
// 取りこぼしを利用者自身で片付けられるよう、設定画面でパスキーを削除した直後に
// 「端末側にも同じ名前のものが残っていれば削除してほしい」旨の案内を出す。
// 自動では消さず、次の追加・削除、または設定画面を閉じるまで表示し続ける方針
// (P2で確立した方式、関数本体を文字列として切り出し構造・分岐・文言を検査する)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const INDEX_HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');

function extractFunctionBody(source, functionSignaturePattern) {
  const match = source.match(functionSignaturePattern);
  assert.ok(match, `関数の開始位置が見つかりません: ${functionSignaturePattern}`);
  const startOfBrace = match.index + match[0].length - 1;
  assert.equal(source[startOfBrace], '{', '関数シグネチャの直後が`{`ではありません');

  let depth = 0;
  for (let i = startOfBrace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(startOfBrace, i + 1);
      }
    }
  }
  throw new Error('対応する`}`が見つかりませんでした(波括弧が対になっていません)');
}

const NOTICE_TEXT = '削除しました。端末の「パスワード」設定に同じ名前のパスキーが残っていれば、そちらも削除してください';

const addBody = extractFunctionBody(INDEX_HTML, /async function addSettingsPasskey\(\) \{/);
const deleteBody = extractFunctionBody(INDEX_HTML, /async function deleteSettingsPasskey\(credentialID\) \{/);
const closeBody = extractFunctionBody(INDEX_HTML, /function closeCompanySettings\(\) \{/);

test('settings-passkey-notice要素が存在し、エラー表示(var(--error))とは別の控えめなトーン(var(--text2))で、既定は非表示', () => {
  const match = INDEX_HTML.match(/<div id="settings-passkey-notice"([^>]*)>/);
  assert.ok(match, 'settings-passkey-notice要素が見つかりません');
  assert.match(match[1], /display:\s*none/);
  assert.match(match[1], /color:\s*var\(--text2\)/);
});

test('パスキー削除に成功すると、既定の文言でsettings-passkey-noticeを表示する', () => {
  assert.match(deleteBody, /showError\(\s*noticeEl\s*,\s*'削除しました。端末の「パスワード」設定に同じ名前のパスキーが残っていれば、そちらも削除してください'\s*\)/);
});

test('文言はユーザー確定済みの案内文と完全に一致する', () => {
  assert.ok(deleteBody.includes(NOTICE_TEXT), '案内文の文言が一致しません');
});

test('削除・追加それぞれの開始時に、前回の案内を消してから処理を始める', () => {
  assert.match(deleteBody, /hideError\(\s*noticeEl\s*\)/);
  assert.match(addBody, /hideError\(document\.getElementById\('settings-passkey-notice'\)\)/);
});

test('案内は自動では消さない(settings-passkey-noticeに対するsetTimeoutが無い)', () => {
  // 案内バナーのdismissPasskeyPrompt()と違い、このnoticeは次の操作か画面を
  // 閉じるまで表示したままにする方針のため、setTimeoutによる自動非表示を持たない。
  const deleteHasTimeout = /setTimeout\([^)]*noticeEl/.test(deleteBody);
  assert.equal(deleteHasTimeout, false, 'settings-passkey-noticeをsetTimeoutで自動的に消していないこと');
});

test('設定画面を閉じるとsettings-passkey-noticeも消える', () => {
  assert.match(closeBody, /hideError\(document\.getElementById\('settings-passkey-notice'\)\)/);
});
