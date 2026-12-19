// tests/frontend/passkey-login-gate-restart.test.mjs
// 工程5: ページを読み込み直さずにログイン画面(login-gate)へ戻る経路
// (ログアウト・セッション切れ・/api/companyのエラー・パスワード再設定からの
// 戻り)では、startPasskeyConditionalLogin()が一度も呼ばれないままlogin-gateが
// 表示され、conditional UIのループが動かないまま顔認証・指紋認証の候補だけが
// 残ってしまう不具合があった(2026-12-16の初回実装時から存在、工程1〜4とは無関係)。
// showLoginGate()を、ログイン画面へ戻る経路すべての合流点として、呼ばれるたびに
// 無条件でstop→startする形に直した(ky-formのhideAllSections()→showAuth()と
// 同じ考え方)。あわせて、ページを読み込み直さずにlogin-gateを「隠す」側
// (checkCompanyAndRoute()・showResetPasswordGate())でも、ループが裏で動き
// 続けないようstopPasskeyConditionalLogin()を呼ぶようにした。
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

const showLoginGateBody = extractFunctionBody(INDEX_HTML, /function showLoginGate\(message\) \{/);
const showResetPasswordGateBody = extractFunctionBody(INDEX_HTML, /async function showResetPasswordGate\(token\) \{/);
const checkCompanyAndRouteBody = extractFunctionBody(INDEX_HTML, /async function checkCompanyAndRoute\(\) \{/);

test('showLoginGate()は呼ばれるたびにconditional UIのループを止めてから再び始める', () => {
  assert.match(showLoginGateBody, /^\s*stopPasskeyConditionalLogin\(\);/m);
  assert.match(showLoginGateBody, /startPasskeyConditionalLogin\(\);\s*\}$/);
});

test('showLoginGate()を呼ぶ経路(ログアウト・セッション切れ・会社情報エラー・パスワード再設定の戻り)は、すべてこの1箇所に合流する', () => {
  // ここを直すだけで全経路をまとめて直せる、という設計の前提を固定する。
  const callers = ['doLogout', 'handleSessionExpired'];
  for (const name of callers) {
    const body = extractFunctionBody(INDEX_HTML, new RegExp(`function ${name}\\([^)]*\\) \\{`));
    assert.match(body, /showLoginGate\(/, `${name}()がshowLoginGate()を呼んでいません`);
  }
});

test('showResetPasswordGate()は、ページを読み込み直さずlogin-gateを隠す直前にループを止める', () => {
  assert.match(showResetPasswordGateBody, /stopPasskeyConditionalLogin\(\);\s*\n\s*document\.getElementById\('login-gate'\)\.style\.display = 'none';/);
});

test('checkCompanyAndRoute()は、ページを読み込み直さずlogin-gateを隠す直前にループを止める', () => {
  assert.match(checkCompanyAndRouteBody, /stopPasskeyConditionalLogin\(\);\s*\n\s*document\.getElementById\('login-gate'\)\.style\.display = 'none';/);
});
