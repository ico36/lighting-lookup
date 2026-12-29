// tests/frontend/elapsed-time-display.test.mjs
//
// 2026-12-29の追加指示「検索中の画面に、経過秒数と『通常○〜○秒ほどかかります』を
// 表示する。実際の処理と合わない段階表示はしない」の実装を固定する。
// startElapsedTimer()が、経過秒数と目安を1秒ごとに更新し、目安の上限を超えたら
// ELAPSED_TIME_EXTENDED_TEXTに切り替えること、doSearch()・openDetailModal()の
// 両方がこれを使うことを検証する(実際のDOM操作は行わず、関数の挙動のみテストする)。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const INDEX_HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');

function extractFunctionBody(source, functionSignaturePattern) {
  const match = source.match(functionSignaturePattern);
  assert.ok(match, `開始位置が見つかりません: ${functionSignaturePattern}`);
  const startOfBrace = match.index + match[0].length - 1;
  assert.equal(source[startOfBrace], '{', 'シグネチャの直後が`{`ではありません');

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

test('doSearch()・openDetailModal()の両方がstartElapsedTimer()を呼び、終了時にstopElapsedTimer()を呼ぶ', () => {
  const doSearchBody = extractFunctionBody(INDEX_HTML, /async function doSearch\(\) \{/);
  assert.match(doSearchBody, /const stopElapsedTimer = startElapsedTimer\(/);
  assert.match(doSearchBody, /finally\s*\{\s*stopElapsedTimer\(\);\s*\}/);

  const openDetailModalBody = extractFunctionBody(INDEX_HTML, /async function openDetailModal\(index\) \{/);
  assert.match(openDetailModalBody, /const stopElapsedTimer = startElapsedTimer\(/);
  assert.match(openDetailModalBody, /finally\s*\{\s*stopElapsedTimer\(\);\s*\}/);
});

test('startElapsedTimer(): 経過秒数と目安を表示し、目安の上限を超えたら文言を切り替える(実際の時間経過で検証)', async () => {
  const startFnBody = extractFunctionBody(INDEX_HTML, /function startElapsedTimer\(targetEl, \{ lowSeconds, highSeconds \}\) \{/);
  const extendedTextMatch = INDEX_HTML.match(/const ELAPSED_TIME_EXTENDED_TEXT = '([^']+)';/);
  assert.ok(extendedTextMatch, 'ELAPSED_TIME_EXTENDED_TEXTの定義が見つからない');

  // vmで実行できるよう、依存する定数ごと評価する(「○○を確認中」等の段階表示に
  // 依存していない、純粋な経過秒数表示であることを実際に動かして確認する)。
  const sandbox = { setInterval, clearInterval, Date, console, target: { textContent: '' } };
  vm.createContext(sandbox);
  vm.runInContext(
    `const ELAPSED_TIME_EXTENDED_TEXT = ${JSON.stringify(extendedTextMatch[1])};
     function startElapsedTimer(targetEl, { lowSeconds, highSeconds }) ${startFnBody}
     globalThis.__stop = startElapsedTimer(target, { lowSeconds: 0, highSeconds: 0 });`,
    sandbox
  );

  // highSeconds:0のため、1秒待てば即座に拡張文言へ切り替わるはず。
  await new Promise((r) => setTimeout(r, 1100));
  assert.match(sandbox.target.textContent, /詳しく調べています/);
  vm.runInContext('globalThis.__stop();', sandbox);
});

test('目安文言は「○○を確認中」のような実際の処理と対応しない段階表示を含まない', () => {
  const startFnBody = extractFunctionBody(INDEX_HTML, /function startElapsedTimer\(targetEl, \{ lowSeconds, highSeconds \}\) \{/);
  assert.doesNotMatch(startFnBody, /を確認中/);
  assert.doesNotMatch(startFnBody, /型番を特定/);
});
