import { requireAuthWithPlan } from './_auth';
import {
  reserveTrialDetail,
  releaseTrialDetail,
  trialQuotaFromReservation,
  buildTrialQuotaResponse,
  isTrialFailureBlocked,
  recordTrialFailure,
  TrialQuotaUnavailableError,
} from '../lib/trialQuota';
import { callAnthropicWithRetry } from '../lib/anthropicCall';
import {
  trialIndividualLimitExceededBody,
  trialDailyLimitExceededBody,
  trialQuotaUnavailableBody,
  trialFailureLimitExceededBody,
} from '../lib/responses';

// 後継器の詳細情報（仕様・市場価格目安・販売ページ）をWeb検索付きで調査するAPI
//
// 2026-11-01にHobbyからProへ移行済み。api/analyze.jsと同じ合計時間予算
// (TOTAL_TIME_BUDGET_MS、2026-12-30に120秒へ短縮)+前後の処理の余裕を見て
// 150秒に設定する(詳細な根拠はapi/analyze.jsのコメント参照。Proの既定300秒の範囲内)。
export const config = { maxDuration: 150 };

const TOTAL_TIME_BUDGET_MS = 120000;
// max_tokens: 以前は1500だったが、api/analyze.jsと同じ理由(応答が途中で
// 切れることがあった)で余裕を持たせる。詳細調査は型番1件分の仕様・価格帯・
// 購入先のみでanalyze.jsより出力が小さいため2000に留める。
const MAX_TOKENS = 2000;
// web_searchの回数上限。型番1件の仕様・価格帯確認が主目的で、analyze.jsほど
// 複数候補を比較しないため5回とする。
const MAX_WEB_SEARCH_USES = 5;

// 「画面に結果が届かなかった」形で失敗したときの文言(api/analyze.jsと同じ考え方。
// 詳細情報の取得は検索(api/analyze.js)とは別の操作なので「検索」ではなく
// 「詳細情報の取得」にする)。契約者は回数を一切数えないため、失敗時にquota欄・
// quotaRevertedは付けない(無料お試しのときだけ付ける)。
function detailFailureBody(isTrial, quota) {
  const message = '詳細情報の取得に時間がかかり、結果を取得できませんでした。もう一度お試しください。';
  if (!isTrial) return { message };
  return {
    message: '詳細情報の取得に時間がかかり、結果を取得できませんでした。回数は減っていません。もう一度お試しください。',
    quotaReverted: true,
    ...(quota ? { quota } : {}),
  };
}

async function safeTrialQuota(email) {
  try {
    return await buildTrialQuotaResponse(email);
  } catch (err) {
    console.warn(`[product-detail] ${email} の失敗時quota再取得に失敗しました:`, err);
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // ログイン済みかどうかを確認（メール＋Stripeサブスク確認済みトークン）。
  // 無料お試しの回数制限判定にプラン上限が要るため requireAuthWithPlan() を使う
  // (契約者は従来どおりrequireAuth()相当の確認のみで、回数は一切数えない。
  // limitsはisTrialの判定にしか使わない)。
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return; // requireAuthWithPlan内で既に401レスポンス済み
  const { email, limits } = auth;
  const isTrial = limits.plan === 'trial';
  let reservation = null;

  // --- お試しの当日の失敗回数が上限(10回、検索と合算)に達していないか ---
  // api/analyze.jsと同じ方針(lib/trialQuota.jsのisTrialFailureBlocked()参照)。
  if (isTrial && (await isTrialFailureBlocked(email))) {
    return res.status(429).json(trialFailureLimitExceededBody());
  }

  try {
    const { manufacturer, model, name } = req.body;
    if (!model) {
      return res.status(400).json({ error: '型番が指定されていません' });
    }

    // 無料お試しは検索(api/analyze.js)5回とは別の枠(詳細調査5回まで、全体の
    // 1日50回には合算)を消費する(決定事項)。入力検証を通過した後、実際に
    // Anthropicを呼ぶ直前に確保する(api/analyze.jsと同じ、400で弾かれる入力で
    // 回数を消費させないため)。契約者はこれまでどおり回数を一切数えない。
    if (isTrial) {
      try {
        reservation = await reserveTrialDetail(email);
      } catch (err) {
        if (err instanceof TrialQuotaUnavailableError) {
          console.error(`[product-detail] ${email} のお試し回数確認に失敗しました:`, err);
          return res.status(503).json(trialQuotaUnavailableBody());
        }
        throw err;
      }
      if (!reservation.allowed) {
        if (reservation.reason === 'DAILY_LIMIT') {
          return res.status(429).json(await trialDailyLimitExceededBody(email));
        }
        return res.status(429).json(trialIndividualLimitExceededBody(reservation));
      }
    }

    const systemPrompt = `あなたは日本の照明器具・電材の専門家です。指定された型番についてWeb検索を行い、電気工事士が見積りに使える実用的な情報をまとめてください。
重要：検索の経緯や説明は一切書かず、JSONオブジェクトのみを出力してください。前置き・後書き・マークダウンのコードブロック記号は不要です。出力の最初の文字は必ず { にしてください。
必ず以下のJSON形式のみで返答してください:
{
  "model": "型番",
  "manufacturer": "メーカー名",
  "specs": {
    "size": "サイズ・寸法（わかれば）",
    "power": "電源方式・消費電力（わかれば）",
    "color_temp": "色温度・光色（わかれば）",
    "weight": "重量（わかれば）",
    "other": "その他の仕様補足（わかれば）"
  },
  "price_estimate": {
    "low": "価格帯の下限（数値、円。不明なら null）",
    "high": "価格帯の上限（数値、円。不明なら null）",
    "note": "価格についての補足（販売店によって差がある、税込/税抜など）",
    "source_note": "価格情報の参照元の傾向（例：複数のECサイトの掲載価格を参考）"
  },
  "catalog_url": "メーカー公式サイトの製品ページまたはカタログURL（わかれば。なければ null）",
  "purchase_links": [
    { "site": "販売店名", "url": "URL" }
  ],
  "confidence": "high" or "medium" or "low"
}
価格は実勢価格の目安であり、保証された正確な数字ではないことを前提に、見つかった情報から合理的な範囲を示してください。情報が見つからない項目はnullにしてください。`;
    const userMessage = `型番「${model}」（メーカー: ${manufacturer || '不明'}、製品名: ${name || '不明'}）について、仕様・市場価格目安・購入先情報を調べてください。`;

    // Anthropic呼び出し本体(pause_turnの継続・応答が完結していない場合の
    // 自動1回やり直しを含む)はlib/anthropicCall.js(api/analyze.jsと共通)に
    // 集約。従来このファイルには時間切れ対策が無く、詳細調査が実機で
    // タイムアウトした場合、お試し利用者の枠が解放されないまま残るバグが
    // あった(2026-12-29の調査で発覚)。
    let result;
    try {
      result = await callAnthropicWithRetry({
        messages: [{ role: 'user', content: userMessage }],
        system: systemPrompt,
        maxTokens: MAX_TOKENS,
        maxWebSearchUses: MAX_WEB_SEARCH_USES,
        totalTimeBudgetMs: TOTAL_TIME_BUDGET_MS,
        logPrefix: '[product-detail]',
      });
    } catch (err) {
      if (isTrial) {
        await releaseTrialDetail(email, reservation);
        await recordTrialFailure(email);
      }
      throw err; // 外側のcatchに投げ直す(500レスポンスの生成はそちらに任せる)
    }

    if (!result.success) {
      if (isTrial) {
        await releaseTrialDetail(email, reservation);
        await recordTrialFailure(email);
      }
      if (result.reason === 'http_error') {
        console.error('Anthropic API error:', result.data);
        return res.status(result.status).json({
          error: result.data?.error?.message || 'API error',
          ...detailFailureBody(isTrial, isTrial ? await safeTrialQuota(email) : null),
        });
      }
      if (result.reason === 'timeout') {
        return res.status(504).json({
          error: 'timeout',
          ...detailFailureBody(isTrial, isTrial ? await safeTrialQuota(email) : null),
        });
      }
      // result.reason === 'unusable'(やり直し後も応答が完結しなかった)
      return res.status(502).json({
        error: 'incomplete_ai_response',
        ...detailFailureBody(isTrial, isTrial ? await safeTrialQuota(email) : null),
      });
    }

    const data = result.data;
    if (isTrial) {
      // 検索(api/analyze.js)とは別に数える(決定事項)。「searched」は型番検索の
      // イベントのため、詳細調査だけを行った場合にここで重複して記録することはない。
      return res.status(200).json({ ...data, quota: trialQuotaFromReservation(reservation) });
    }
    return res.status(200).json(data);
  } catch (err) {
    // ここに来る時点で、直前にreserveした枠は(存在すれば)上のcatchで既に
    // releaseされている(api/analyze.jsと同じ構造)。ここで再度releaseすると
    // 二重に戻してしまうため呼ばない。
    console.error('Server error:', err);
    return res.status(500).json({
      error: 'server_error',
      ...detailFailureBody(isTrial, isTrial ? await safeTrialQuota(email) : null),
    });
  }
}
