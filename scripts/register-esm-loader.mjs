// scripts/register-esm-loader.mjs
// `node --import ./scripts/register-esm-loader.mjs scripts/<script>.mjs` の --import で読む。
// esm-loader.mjs の resolve/load フックをプロセス全体に登録する。
// tests/support/register-loader.mjsと同じ構造(フェイク差し替えを持たない版)。

import { register } from 'node:module';

register('./esm-loader.mjs', import.meta.url);
