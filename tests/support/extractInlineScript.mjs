// tests/support/extractInlineScript.mjs
// public/index.htmlはビルドステップなしの1枚物(方針)で、JSはindex.html内の<script>に
// 直接書かれているため、他のテストと同じようにimportできない。フロントエンドの純粋な
// 関数(DOM操作を伴わないもの)だけを対象に、関数定義のソースをテキストとして抜き出し
// evalすることで、コピーではなく実際に出荷されるコードそのものをテストする。
// ky-form(姉妹プロダクト)で先に導入した同名のヘルパーをそのまま移植したもの。
//
// tests/frontend/のextractFunctionBody()(構造・分岐・文言を検査する方式)とは別の
// アプローチで、入出力が明確な純粋関数の直接検証に向く。どちらを使うかはテスト対象の
// 性質で選べばよく、両方が共存してよい。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const INDEX_HTML_PATH = fileURLToPath(new URL('../../public/index.html', import.meta.url));

/**
 * public/index.html内の`function ${name}(...) { ... }`を波括弧の対応を数えて
 * 抜き出し、evalしてその関数を返す。DOM要素・他の関数に依存しない純粋な関数のみ
 * 対象(依存がある関数をここで取り出すと、その依存先が無いためReferenceErrorになる)。
 */
export function extractFunction(name) {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const startMarker = `function ${name}(`;
  const startIndex = html.indexOf(startMarker);
  if (startIndex === -1) {
    throw new Error(`[extractInlineScript] "${startMarker}" が public/index.html に見つかりません。`);
  }

  const bodyStart = html.indexOf('{', startIndex);
  let depth = 0;
  let endIndex = -1;
  for (let i = bodyStart; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) {
        endIndex = i;
        break;
      }
    }
  }
  if (endIndex === -1) {
    throw new Error(`[extractInlineScript] "${name}" の閉じ括弧が見つかりません。`);
  }

  const source = html.slice(startIndex, endIndex + 1);
  // eslint-disable-next-line no-eval
  return (0, eval)(`(${source})`);
}
