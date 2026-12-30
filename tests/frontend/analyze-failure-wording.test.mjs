// tests/frontend/analyze-failure-wording.test.mjs
//
// 2026-12-29発覚の不具合(検索に時間がかかって失敗したのに回数が減ったままになる)の
// 修正の一部。public/index.htmlのdoSearch()が、サーバー側(api/analyze.js)が
// 「回数を戻した」と報告してきた場合に表示を更新し、報告できない場合は
// 「回数は減っていません」を名乗らないことを、文字列・構造の両面で固定する。
// tests/frontend/trial-company-setup-defer.test.mjsと同じ方式
// (public/index.htmlを文字列として読み、対象関数の本体を波括弧のカウントで
// 切り出して検査する)を踏襲する。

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

const doSearchBody = extractFunctionBody(INDEX_HTML, /async function doSearch\(\) \{/);

test('SEARCH_FAILURE_MESSAGE_BASEが「回数は減っていません」を含まない(未確認の場合に使う文言のため)', () => {
  const match = INDEX_HTML.match(/const SEARCH_FAILURE_MESSAGE_BASE = '([^']+)';/);
  assert.ok(match, 'SEARCH_FAILURE_MESSAGE_BASEの定義が見つからない');
  assert.match(match[1], /検索に時間がかかり、結果を取得できませんでした/);
  assert.doesNotMatch(match[1], /回数は減っていません/, '未確認の場合にまで「回数は減っていません」と言ってはいけない');
});

test('doSearch(): fetch自体が例外を投げた場合(通信断)はSEARCH_FAILURE_MESSAGE_BASEを投げる(回数が戻ったか確認できないため)', () => {
  assert.match(doSearchBody, /catch\s*\{\s*\/\/[^\n]*\n(?:[^\n]*\n)*?\s*throw new Error\(SEARCH_FAILURE_MESSAGE_BASE\);/);
});

test('doSearch(): response.okがfalseの場合、data.messageをdata.errorより優先してthrowする(サーバーが組み立てた文言を使う)', () => {
  assert.ok(
    doSearchBody.includes("throw new Error(data.message || data.error || 'サーバーエラーが発生しました');"),
    'data.messageを優先する分岐が見つからない'
  );
});

test('doSearch(): response.okがfalseでも、data.quotaがあれば投げる前にupdateQuota()で表示を更新する(回数が戻ったことの可視化)', () => {
  const idx = doSearchBody.indexOf('if (data.quota) updateQuota(data.quota);');
  const throwIdx = doSearchBody.indexOf("throw new Error(data.message || data.error || 'サーバーエラーが発生しました');");
  assert.ok(idx >= 0, 'updateQuota(data.quota)の呼び出しが見つからない');
  assert.ok(idx < throwIdx, 'updateQuota()はthrowより前に呼ぶ必要がある');
});

test('doSearch(): 200応答でもextractJSON()に失敗した場合はSEARCH_FAILURE_MESSAGE_BASEを投げる(サーバーは成功扱いのため回数は戻っていない)', () => {
  const tryIdx = doSearchBody.indexOf('result = extractJSON(raw);');
  assert.ok(tryIdx >= 0, 'extractJSON(raw)の呼び出しが見つからない');
  const after = doSearchBody.slice(tryIdx, tryIdx + 300);
  assert.match(after, /catch\s*\{\s*\/\/[^\n]*\n(?:[^\n]*\n)*?\s*throw new Error\(SEARCH_FAILURE_MESSAGE_BASE\);/);
});
