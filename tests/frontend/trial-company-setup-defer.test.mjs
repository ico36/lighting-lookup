// tests/frontend/trial-company-setup-defer.test.mjs
//
// お試し中は会社情報の入力画面をログイン直後に出さず、見積書を作る入口
// (showEstimateForm())で初めて求めるようにした修正を固定する。
// case-detail-cart-breakdown.test.mjs等で確立した方式(public/index.htmlを文字列として
// 読み、対象関数の本体を波括弧のカウントで切り出して構造・分岐・文言を検査する)を踏襲する。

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

const checkCompanyAndRouteBody = extractFunctionBody(INDEX_HTML, /async function checkCompanyAndRoute\(\) \{/);
const showEstimateFormBody = extractFunctionBody(INDEX_HTML, /function showEstimateForm\(\) \{/);
const saveCompanyInfoBody = extractFunctionBody(INDEX_HTML, /async function saveCompanyInfo\([^)]*\) \{/);
const handleTrialCheckoutReturnBody = extractFunctionBody(INDEX_HTML, /async function handleTrialCheckoutReturn\(\) \{/);
const cancelEstimateCompanyPromptBody = extractFunctionBody(INDEX_HTML, /function cancelEstimateCompanyPrompt\(\) \{/);
const showEstimateCompanyPromptBody = extractFunctionBody(INDEX_HTML, /function showEstimateCompanyPrompt\(\) \{/);

test('checkCompanyAndRoute(): お試し中(quota.plan === "trial")は自社情報の未入力チェックを素通りする', () => {
  assert.ok(
    checkCompanyAndRouteBody.includes("data.quota?.plan !== 'trial' && isCompanyInfoMissingRequiredFields(companyInfo)"),
    'quota.plan !== "trial" の条件がisCompanyInfoMissingRequiredFields()の判定に含まれていない'
  );
});

test('showEstimateForm(): 冒頭で自社情報の未入力を確認し、未入力ならshowEstimateCompanyPrompt()して早期returnする', () => {
  assert.ok(
    showEstimateFormBody.includes('if (isCompanyInfoMissingRequiredFields(companyInfo)) {'),
    '未入力チェックの分岐が見つからない'
  );
  const ifBody = extractFunctionBody(showEstimateFormBody, /if \(isCompanyInfoMissingRequiredFields\(companyInfo\)\) \{/);
  assert.ok(ifBody.includes('showEstimateCompanyPrompt();'), 'showEstimateCompanyPrompt()の呼び出しが見つからない');
  assert.ok(ifBody.includes('return;'), '未入力の場合に早期returnしていない(後続の処理が実行されてしまう)');

  // このチェックが関数の一番最初(renderEstimateCompanyDisplay()より前)にあることを確認する。
  // 後ろにあると、会社情報が無いままカートの内容等を先に描画してしまう。
  const checkIndex = showEstimateFormBody.indexOf('isCompanyInfoMissingRequiredFields(companyInfo)');
  const renderIndex = showEstimateFormBody.indexOf('renderEstimateCompanyDisplay();');
  assert.ok(checkIndex >= 0 && renderIndex >= 0 && checkIndex < renderIndex, '未入力チェックがrenderEstimateCompanyDisplay()より後ろにある');
});

test('saveCompanyInfo(): pendingCompanySetupActionが"estimate"のときだけshowEstimateForm()を呼び直す', () => {
  const scopeSetupBody = extractFunctionBody(saveCompanyInfoBody, /if \(scope === 'setup'\) \{/);
  assert.ok(
    scopeSetupBody.includes("if (pendingCompanySetupAction === 'estimate') {"),
    'pendingCompanySetupActionの分岐が見つからない'
  );
  const innerIfBody = extractFunctionBody(scopeSetupBody, /if \(pendingCompanySetupAction === 'estimate'\) \{/);
  assert.ok(innerIfBody.includes('showEstimateForm();'), '保存成功後にshowEstimateForm()を呼び直していない');
  assert.ok(innerIfBody.includes('pendingCompanySetupAction = null;'), '呼び出し後にpendingCompanySetupActionをリセットしていない(次回の通常の必須入力で誤動作する恐れ)');
});

test('cancelEstimateCompanyPrompt(): cartCase・uploadedImages等のカート/入力中の内容には一切触れない', () => {
  for (const forbidden of ['cartCase', 'uploadedImages', 'currentCartCaseId']) {
    assert.ok(
      !cancelEstimateCompanyPromptBody.includes(forbidden),
      `cancelEstimateCompanyPrompt()が${forbidden}に触れている(「あとで入力する」でカート等の内容が消える恐れ)`
    );
  }
  // company-setup-gateを隠してapp-mainへ戻るだけであることを確認する。
  assert.ok(cancelEstimateCompanyPromptBody.includes("getElementById('company-setup-gate').style.display = 'none';"));
  assert.ok(cancelEstimateCompanyPromptBody.includes("getElementById('app-main').style.display = 'block';"));
});

test('showEstimateCompanyPrompt(): pendingCompanySetupActionを"estimate"に立て、「あとで入力する」ボタンを表示する', () => {
  assert.ok(showEstimateCompanyPromptBody.includes("pendingCompanySetupAction = 'estimate';"));
  assert.ok(showEstimateCompanyPromptBody.includes("getElementById('setup-later-btn').style.display = 'block';"));
});

test('handleTrialCheckoutReturn(): 契約が確認できたらcheckCompanyAndRoute()を呼び直す(契約後に自社情報未入力なら今の必須画面が出る)', () => {
  assert.ok(
    handleTrialCheckoutReturnBody.includes('await checkCompanyAndRoute();'),
    'checkCompanyAndRoute()の呼び出しが見つからない(古いupdateQuota()だけの実装に戻っていないか確認)'
  );
});

test('setup-later-btn(「あとで入力する」)は、お試し中に見積書の入口から来た場合だけ表示される(通常の必須入力では出ない)', () => {
  // HTML側の初期状態がdisplay:noneであることを確認する(常時表示だと、真の初回設定でも
  // 「あとで」を選べてしまい、会社情報なしで進めてしまう)。
  assert.match(INDEX_HTML, /id="setup-later-btn" style="display:none;/);
});
