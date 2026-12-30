// tests/frontend/product-detail-failure-wording.test.mjs
//
// 2026-12-29発覚の不具合の修正の一部。public/index.htmlのopenDetailModal()が、
// api/product-detail.js側の時間切れ対策(Fix C)に合わせて、通信断・200成功後の
// JSON解析失敗のいずれでも「回数が戻ったか確認できない」場合はDETAIL_FAILURE_
// MESSAGE_BASEを使い、サーバーが組み立てたdata.messageをdata.errorより優先する
// ことを固定する。tests/frontend/analyze-failure-wording.test.mjsと同じ方式。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const openDetailModalBody = extractFunctionBody(INDEX_HTML, /async function openDetailModal\(index\) \{/);

test('DETAIL_FAILURE_MESSAGE_BASEが「回数は減っていません」を含まない(未確認の場合に使う文言のため)', () => {
  const match = INDEX_HTML.match(/const DETAIL_FAILURE_MESSAGE_BASE = '([^']+)';/);
  assert.ok(match, 'DETAIL_FAILURE_MESSAGE_BASEの定義が見つからない');
  assert.match(match[1], /詳細情報の取得に時間がかかり、結果を取得できませんでした/);
  assert.doesNotMatch(match[1], /回数は減っていません/);
});

test('openDetailModal(): fetch自体が例外を投げた場合はDETAIL_FAILURE_MESSAGE_BASEを投げる', () => {
  assert.match(
    openDetailModalBody,
    /catch\s*\{\s*\/\/[^\n]*\n(?:[^\n]*\n)*?\s*throw new Error\(DETAIL_FAILURE_MESSAGE_BASE\);/
  );
});

test('openDetailModal(): response.okがfalseの場合、data.messageをdata.errorより優先してthrowする', () => {
  assert.ok(
    openDetailModalBody.includes("throw new Error(data.message || data.error || '取得に失敗しました');"),
    'data.messageを優先する分岐が見つからない'
  );
});

test('openDetailModal(): 200応答でもextractJSON()に失敗した場合はDETAIL_FAILURE_MESSAGE_BASEを投げる', () => {
  const tryIdx = openDetailModalBody.indexOf('detail = extractJSON(raw);');
  assert.ok(tryIdx >= 0, 'extractJSON(raw)の呼び出しが見つからない');
  const after = openDetailModalBody.slice(tryIdx, tryIdx + 300);
  assert.match(after, /catch\s*\{\s*\/\/[^\n]*\n(?:[^\n]*\n)*?\s*throw new Error\(DETAIL_FAILURE_MESSAGE_BASE\);/);
});
