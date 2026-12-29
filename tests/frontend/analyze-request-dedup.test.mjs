// tests/frontend/analyze-request-dedup.test.mjs
//
// 2026-12-29発覚の不具合(検索に時間がかかって失敗したのに回数が減ったままになる)の
// 修正の一部。public/index.htmlのdoSearch()が、検索1回につき一意のID(requestId)を
// 生成してサーバー(api/analyze.js・lib/requestDedup.js)に送ること、サーバーが
// 「処理中(202)」を返した場合は新たに検索をやり直さず同じ内容で確認し直すことを、
// tests/frontend/trial-company-setup-defer.test.mjsと同じ方式
// (public/index.htmlを文字列として読み、対象関数の本体を波括弧のカウントで
// 切り出して検査する)で固定する。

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

test('doSearch(): 検索1回につきcrypto.randomUUID()でrequestIdを生成し、bodyに含める', () => {
  assert.match(doSearchBody, /const requestId = crypto\.randomUUID\(\);/);
  assert.match(doSearchBody, /JSON\.stringify\(\{\s*modelNum,\s*note,\s*images:\s*imagesToSend,\s*requestId\s*\}\)/);
});

test('doSearch(): 同じbody(同じrequestId)をfetchWithRetry()の再送にもそのまま使う(bodyを1回だけ組み立てて使い回す)', () => {
  const bodyDeclIdx = doSearchBody.indexOf('const body = JSON.stringify(');
  const fetchCallIdx = doSearchBody.indexOf("fetchWithRetry('/api/analyze'");
  assert.ok(bodyDeclIdx >= 0 && fetchCallIdx >= 0 && bodyDeclIdx < fetchCallIdx);
  // bodyはショートハンドプロパティ({ method, headers, body })で渡す。
  assert.match(doSearchBody, /headers:\s*\{[^}]*\},\s*\n\s*body\s*\n/, 'fetchWithRetry()にbody変数をそのまま渡していない');
});

test('doSearch(): response.status === 202(処理中)の場合は新規に検索をやり直さず、待って同じリクエストで確認し直す', () => {
  assert.match(doSearchBody, /if \(response\.status !== 202\) break;/);
  assert.match(doSearchBody, /MAX_PROCESSING_CHECKS/);
  // 無限ループにならず、待っても終わらない場合は諦めてエラーにすることを確認する。
  assert.match(doSearchBody, /if \(check >= MAX_PROCESSING_CHECKS\) \{\s*throw new Error\(SEARCH_FAILURE_MESSAGE_BASE\);/);
});
