// tests/support/fakes/simplewebauthn-server-helpers.mjs
// @simplewebauthn/server/helpers をテスト用に差し替えるフェイク。isoBase64URLは
// base64url文字列とUint8Arrayの変換という純粋な処理(暗号検証を伴わない)のため、
// 本物の挙動をそのまま小さく再実装する(Node標準のBufferのbase64urlエンコーディングを使う)。

function toBuffer(base64urlString) {
  return Uint8Array.from(Buffer.from(base64urlString, 'base64url'));
}

function fromBuffer(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

export const isoBase64URL = { toBuffer, fromBuffer };
