// tests/frontend/passkey-conditional-login-generation.test.mjs
// 工程3: conditional UI(パスキーのログイン待受ループ)の停止判定を、
// AbortControllerの有無ではなく世代番号(passkeyConditionalGeneration)方式に
// 変更したことの回帰。KYノート(ky-form)側のPreview確認で見つかった不具合
// (fetch待ち・sleep待ちの間はAbortControllerがnullのため、その瞬間に
// stopPasskeyConditionalLogin()を呼んでも効かずループが生き残る)の逆輸入。
//
// runPasskeyConditionalLoginLoop()はfetch・navigator.credentials.get・DOM・
// localStorage・window.locationに依存しており、tests/support/extractInlineScript.mjs
// (依存の無い純粋関数のみ対象)でそのまま実行するには大掛かりなモック環境が要る。
// ここではP2で確立した方式(関数本体を文字列として切り出し、構造・分岐を検査する)を
// 踏襲し、「各await直後に世代チェックが挟まっているか」を固定する。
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

const startBody = extractFunctionBody(INDEX_HTML, /async function startPasskeyConditionalLogin\(\) \{/);
const stopBody = extractFunctionBody(INDEX_HTML, /function stopPasskeyConditionalLogin\(\) \{/);
const loopBody = extractFunctionBody(INDEX_HTML, /async function runPasskeyConditionalLoginLoop\(myGeneration\) \{/);

test('旧方式のpasskeyConditionalStopRequestedフラグは残っていない(世代番号方式に一本化)', () => {
  assert.ok(
    !INDEX_HTML.includes('passkeyConditionalStopRequested'),
    'passkeyConditionalStopRequestedが残っています。世代番号方式への置き換えが不完全です'
  );
});

test('stopPasskeyConditionalLogin()は呼ばれるたびにpasskeyConditionalGenerationを進める', () => {
  assert.match(stopBody, /passkeyConditionalGeneration\s*\+=\s*1/);
});

test('startPasskeyConditionalLogin()は自分の世代を取ってからループへ渡す', () => {
  assert.match(startBody, /const myGeneration = \+\+passkeyConditionalGeneration;/);
  assert.match(startBody, /runPasskeyConditionalLoginLoop\(myGeneration\)/);
});

test('runPasskeyConditionalLoginLoop()は、await(fetch/get/sleep)のたびに世代の不一致をチェックしてreturnする', () => {
  // ループ開始時点(周回の先頭)の1回 + fetch(login-options)の前後2回 + get()後1回 +
  // sleep(リフレッシュ用abort後の取り直し)後1回 + fetch(login-verify)後2回 +
  // 失敗時sleep後1回 の計8箇所以上を期待する(1箇所でも欠けると、その待機中に
  // stopPasskeyConditionalLogin()が呼ばれてもループが止まらない空振りが起こり得る)。
  const matches = loopBody.match(/myGeneration !== passkeyConditionalGeneration/g) || [];
  assert.ok(
    matches.length >= 8,
    `世代チェックの箇所が少なすぎます(${matches.length}箇所)。await直後のどこかでチェックが抜けている可能性があります`
  );
});

test('navigator.credentials.get()のsignalには、ループ内で新規生成したAbortControllerを使う(モジュール直下の変数を直接signalに渡さない)', () => {
  // 旧実装はpasskeyConditionalAbortController.signalを直接渡していたため、
  // get()呼び出しとsignal参照の間に別の非同期処理が挟まるとnullを渡しかねない
  // 構造だった。世代番号方式では、ローカル変数abortControllerを一度作ってから
  // signalとpasskeyConditionalAbortControllerの両方にセットする形にしている。
  assert.match(loopBody, /const abortController = new AbortController\(\);/);
  assert.match(loopBody, /signal: abortController\.signal,/);
});
