// lib/webauthn.js
// パスキー(WebAuthn)のRP ID・オリジン・表示名の決定。@simplewebauthn/serverの
// generateRegistrationOptions等への引数組み立ては各APIファイル(api/webauthn/*.js)側で
// 行い、ここでは環境(本番/Preview)によって変わる値だけを一元化する(lib/appUrl.jsと
// 同じ考え方)。
//
// 【rpIDはオリジンのホスト名と一致させる】WebAuthnの仕様上、登録・認証それぞれの
// ceremonyで使うrpIDは、そのときのオリジン(https://...)のホスト名と一致している
// 必要がある。本番は固定ドメイン(lighting.ma-system.co.jp)、Previewはブランチ単位で
// 安定したVERCEL_BRANCH_URL(lib/appUrl.jsのgetAppUrl()が既に算出済み)を使う。
//
// 【Preview特有の制限】Upstashの`preview:`名前空間は全Previewブランチで共有される
// (lib/redis.jsのisPreviewEnv()はブランチを区別しない)ため、あるPRのPreview URLで
// 登録したパスキーは、別PRのPreview URL(別ホスト名)ではrpIDが一致せず使えなくなる。
// これはバグではなく、Preview環境での動作確認が元々使い捨てである(本番データと
// 混ざらないようにするための分離であって、ブランチ間の一貫性までは保証しない)のと
// 同じ性質の制限として扱う。確認は同じPRのPreviewの中で登録からログインまで完結させる。

import { getAppUrl } from './appUrl';

export const RP_NAME = '照明サーチ';

export function getRpId() {
  return new URL(getAppUrl()).hostname;
}

export function getExpectedOrigin() {
  return getAppUrl();
}
