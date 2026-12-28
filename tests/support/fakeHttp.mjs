// tests/support/fakeHttp.mjs
// api/*.js の default export は Vercel の (req, res) 形式の関数。
// テストから直接呼ぶための最小限の req/res スタブ。

/**
 * @param {object} [body] リクエストボディ(POST/PATCH向け)
 * @param {{method?: string, query?: object, headers?: object}} [overrides]
 *   method既定は'POST'(api/checkout.js向けの元の既定を維持)。GETや
 *   req.query(例: api/cases/[id].js の { id })が要る場合はここで指定する。
 * @returns {{method: string, headers: object, body: object, query: object}}
 */
export function fakeReq(body, overrides = {}) {
  return {
    method: overrides.method || 'POST',
    headers: { authorization: 'Bearer dummy-token', ...overrides.headers },
    body,
    query: overrides.query || {},
  };
}

/**
 * res.status(code).json(obj) を記録するだけのスタブ。
 * setHeader()は呼び出し内容をres.headersに記録する(例: 405応答のAllowヘッダ、
 * api/reset-password.jsのトライアル確定が成功した際のSet-Cookie)。
 * @returns {{status: Function, json: Function, setHeader: Function, statusCode: number|null, body: any, headers: object}}
 */
export function fakeRes() {
  const res = {
    statusCode: null,
    body: undefined,
    headers: {},
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
    setHeader(name, value) {
      res.headers[name] = value;
      return res;
    },
  };
  return res;
}
