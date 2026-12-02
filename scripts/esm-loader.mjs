// scripts/esm-loader.mjs
// 手動実行スクリプト専用のNode Module Customization Hook。
//
// lib/配下のファイルはVercelのesbuildバンドルを前提に、拡張子なしの相対import
// (`from './redis'`)とimport/export構文(package.jsonに"type":"module"が無い)を
// 使っている。素のNodeで直接importすると解決できないため、tests/support/loader.mjs
// と同じ2つの補完(拡張子の補完・lib・api配下をESMとして読む)だけを行う最小版を
// ここに持つ。
//
// 【テスト用loaderとの違い】tests/support/loader.mjsは上記2つに加えて、
// `./redis`等の一部importをフェイク(インメモリ実装)へ差し替える。このファイルは
// 本番のRedis/Resendへ実際に読み書き・送信するスクリプト用のため、差し替えは
// 一切行わない(フェイクを混ぜると、本番実行時に実際には何も送信・保存されない
// まま成功したように見えてしまう事故につながるため)。
//
// 使い方: node --import ./scripts/register-esm-loader.mjs scripts/<script>.mjs

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

export async function resolve(specifier, context, nextResolve) {
  // 本体(lib/・api/配下)の相対importは拡張子なし。ここで`.js`を補って解決する。
  // 本体のimportはすべて相対(`.`始まり)なので、それ以外(npmパッケージ)は触らない。
  if (specifier.startsWith('.') && !path.extname(specifier)) {
    try {
      return await nextResolve(`${specifier}.js`, context);
    } catch (err) {
      // 拡張子を補っても解決できない場合は、元の指定のままデフォルト解決に委ねて
      // 本来のエラーメッセージを出す(ここで握りつぶさない)。
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  // lib/・api/配下の.jsはimport/export構文だが、package.jsonに"type":"module"が
  // 無いため既定ではCommonJSと判定され、SyntaxErrorになる。本体側の構文を変えずに
  // 済むよう、このディレクトリ配下だけ明示的にESMとして読ませる。
  // node_modulesは絶対に対象にしない(パス先頭一致で判定し、部分一致にしないのは
  // 依存パッケージ内部に`/lib/`を含むディレクトリがあっても誤爆させないため)。
  if (url.startsWith('file://')) {
    const filePath = fileURLToPath(url);
    const inLib = filePath.startsWith(path.join(REPO_ROOT, 'lib') + path.sep);
    const inApi = filePath.startsWith(path.join(REPO_ROOT, 'api') + path.sep);
    if (filePath.endsWith('.js') && (inLib || inApi)) {
      return nextLoad(url, { ...context, format: 'module' });
    }
  }

  return nextLoad(url, context);
}
