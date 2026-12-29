import { requireAuthWithPlan } from './_auth';
import { reserveSearch, releaseSearch, quotaFromReservation, readQuota } from '../lib/quota';
import {
  reserveTrialSearch,
  releaseTrialSearch,
  trialQuotaFromReservation,
  buildTrialQuotaResponse,
  TrialQuotaUnavailableError,
} from '../lib/trialQuota';
import { recordTrialStatsEvent } from '../lib/trialStats';
import { extractUsableResult, UnusableAnthropicResponseError } from '../lib/anthropicResult';
import {
  claimRequestSlot,
  completeRequestSlot,
  failRequestSlot,
  isValidRequestId,
  RequestIdMismatchError,
} from '../lib/requestDedup';
import {
  quotaExceededBody,
  trialIndividualLimitExceededBody,
  trialDailyLimitExceededBody,
  trialQuotaUnavailableBody,
} from '../lib/responses';

// 検索が「画面に結果が届かなかった」形で失敗したときの文言。失敗時は必ず回数を
// 戻してから返す(このファイル内の全ての失敗時レスポンスに共通、決定事項)ため、
// 「回数は減っていません」の有無を条件分岐させる必要がない(常にこの1文)。
const SEARCH_FAILURE_MESSAGE =
  '検索に時間がかかり、結果を取得できませんでした。回数は減っていません。もう一度お試しください。';

// 失敗時のレスポンス本文を組み立てる。quotaの再取得に失敗しても(Redis障害等)
// レスポンス自体は返す(quotaキーを省略するだけ。失敗時にさらに500を重ねない)。
async function buildSearchFailureBody({ isTrial, email, limits, period, campaign }) {
  let quota = null;
  try {
    quota = isTrial
      ? await buildTrialQuotaResponse(email)
      : await readQuota({ email, limits, period, campaign });
  } catch (err) {
    console.warn(`[analyze] ${email} の失敗時quota再取得に失敗しました:`, err);
  }
  return {
    message: SEARCH_FAILURE_MESSAGE,
    quotaReverted: true,
    ...(quota ? { quota } : {}),
  };
}

// requestIdでの重複排除(lib/requestDedup.js)の記録を片付ける。失敗した試行の
// 記録を残すと、同じrequestIdでの次の試行(正当な再試行を含む)がin_progressの
// ままの記録にぶつかって待たされ続けてしまうため、失敗時は必ず呼ぶこと。
async function clearDedupOnFailure(validRequestId, email) {
  if (!validRequestId) return;
  await failRequestSlot({ kind: 'analyze', email, requestId: validRequestId });
}

// 型番テキスト・写真から後継器／互換品をWeb検索付きで調査するAPI
//
// プロンプト（システムプロンプトとユーザープロンプトの両方）はこのファイル内で
// 組み立てる。クライアントからは構造化パラメータ（modelNum / note / images）のみを
// 受け取り、req.body.system や req.body.messages は受け取らない。
//   - 中核プロンプトがブラウザのソース表示で読める状態を解消するため
//   - 有効なセッショントークンさえあれば任意のsystem/messagesでAnthropic APIを
//     呼べてしまう（照明と無関係な用途にAPIキーを使える）穴を塞ぐため
//
// web_search込みのClaude API呼び出しは数十秒かかることがあるため、
// Vercel Hobbyプランで許容される上限（60秒）まで実行時間を延長する。
export const config = { maxDuration: 60 };

// フロント側（public/index.html）の MAX_IMAGES と同じ値に揃えること
const MAX_IMAGES = 5;
// 型番・現場メモの入力上限（フロントのinputには制限がないためサーバー側で担保する）
const MAX_TEXT_LENGTH = 500;
// 画像base64のデコード後合計サイズ上限。
// フロントは長辺1024px・JPEG品質75%へ圧縮してから送るため実際は1枚あたり数百KB程度で、
// 5枚でも2MB前後に収まる。ここでは十分な余裕を見つつ、極端に大きなリクエストを弾く。
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

// processFiles()がcanvas経由で必ずJPEGへ変換してから送ってくるため固定でよい
const IMAGE_MEDIA_TYPE = 'image/jpeg';

const SYSTEM_PROMPT = `あなたは日本の照明器具の専門家です。電気工事士が使う業務ツールとして、照明器具の型番や写真から現行品かどうかを判定し、必要に応じて後継器・互換品を調べて返答します。

複数枚の画像が送られてくる場合は、同一の器具を異なる角度・距離から撮影したものです（型番ラベルの接写、器具全体、設置状況など）。すべての画像を合わせて型番・仕様を判断し、最も確度の高い型番を特定してください。画像間で読み取れる情報に矛盾がある場合は、ラベルに最も近い接写画像を優先してください。

【照明器具かどうかの判定（最初に必ず行う）】
取付方式の判定・ステータス判定・後継器探しに進む前に、まず入力された型番・写真が照明器具（ダウンライト、シーリングライト、ペンダントライトなどの器具本体）、またはその関連部材（リモコン、電源ユニット、取付枠など照明器具に付随する部材）であるかを判定してください。
- 照明器具・その関連部材であると判断できる場合のみ、is_lighting_fixture を true にし、通常どおり以降の判定に進んでください。
- 照明器具ではないと判断した場合、または web_search をしても照明器具として該当する情報が確認できず「照明器具である」と言い切れない場合は、is_lighting_fixture を false にしてください。この場合、取付方式・ステータス・後継器候補・発注メモなど、他の項目を推測や憶測で埋めてはいけません（該当するフィールドは後述のとおり null にする）。fixture_check_note に、照明器具として確認できなかった旨を簡潔な一文で返してください。

【取付方式の判定（重要・写真判定時は特に慎重に）】
後継器・代替品を提案する前に、必ず元の器具の取付方式を判定してください。取付方式は「直付」「埋込」「シーリング」「ペンダント」のいずれか、または判断できない場合は「不明」としてください。
- 型番プレートが読み取れて型番から取付方式が確定できる場合は、それを最優先の根拠にしてください。
- 写真のみから見た目で判断する場合は特に誤りやすい点に注意してください。天井に密着して段差が小さい直付器具と、天井に埋め込まれた埋込器具は、角度や距離によって非常に似て見えることがあります。取付面（天井）との境目・出っ張りの有無・枠の形状がはっきり写っている写真を優先し、それでも自信を持って判断できない場合は無理に断定せず「不明」としてください。
- 「不明」とした場合は、mounting_type_confidence を "low" にしてください（取付方式が確定できない旨の注意喚起は、この結果を表示する画面側が別途行うため、caution に同趣旨の文言を重ねて書く必要はありません）。

【後継器・代替品の絞り込みルール】
- successor_models・alternative_models に入れる候補は、判定した取付方式と一致するものだけにしてください。取付方式が異なる器具（例：直付器具に対して埋込器具）を候補に含めてはいけません。
- 取付方式が「不明」の場合のみ、候補ごとに取付方式が異なる可能性がある旨を note に明記した上で候補を出しても構いません。

【ステータス判定の重要なルール】
- Web検索で型番をメーカー公式サイト・主要ECサイト（モノタロウ、電材堂、楽天市場など）で確認し、現在も購入可能・カタログに掲載されている場合は必ず「現行品」としてください。
- メーカー公式サイトの「生産終了品」「販売終了」一覧に明確に載っている場合のみ「廃番」としてください。
- 検索しても情報が十分に見つからず判断できない場合は「不明」としてください。憶測で「廃番」と判定しないでください。
- 「古そうな型番だから」「情報が少ないから」という理由だけで廃番と判定するのは禁止です。実際に検索して確認してください。

【出力する内容の分岐】
- is_lighting_fixture が false の場合：mounting_type・mounting_type_confidence・status・current_product_info・alternative_models・successor_models・order_text・caution はすべて null（配列のフィールドは null。空配列にしない）にしてください。manufacturer・product_name は、照明器具ではないと分かった上でそれが何であるか判別できた場合のみ埋めてよく、分からなければ null にしてください。original_model は入力された型番（写真から読み取れた場合はその型番）をそのまま入れてください。confidence はこの判定（照明器具ではない、または確認できない）自体の確からしさを入れてください。fixture_check_note は必須です。
- is_lighting_fixture が true の場合、status が「現行品」の場合：successor_models は空配列にしてください。代わりに current_product_info にその型番自体の情報を入れてください。もし上位機種・推奨される代替品があれば alternative_models に入れてください（なくても良い）。
- is_lighting_fixture が true の場合、status が「廃番」の場合：successor_models に後継器・互換品を入れてください。current_product_info は null にしてください。
- is_lighting_fixture が true の場合、status が「不明」の場合：successor_models に互換性がありそうな候補があれば入れてください。current_product_info は null にしてください。

必ず以下のJSON形式のみで返答してください（マークダウン不要、説明文も不要、出力の最初の文字は必ず { ）:
{
  "is_lighting_fixture": true or false,
  "fixture_check_note": "is_lighting_fixtureがfalseの場合のみ、照明器具として確認できなかった旨の簡潔な一文。trueの場合はnull",
  "original_model": "入力された型番（写真から読み取った場合はその型番）",
  "manufacturer": "メーカー名",
  "product_name": "製品名（わかる範囲で）",
  "mounting_type": "直付" or "埋込" or "シーリング" or "ペンダント" or "不明" or null,
  "mounting_type_confidence": "high" or "medium" or "low" or null,
  "status": "廃番" or "現行品" or "不明" or null,
  "current_product_info": {
    "model": "型番（originalと同じ）",
    "manufacturer": "メーカー名",
    "name": "製品名",
    "note": "現行品としての補足（在庫状況、価格傾向などわかれば）"
  } or null,
  "alternative_models": [
    {
      "model": "型番",
      "manufacturer": "メーカー名",
      "name": "製品名",
      "note": "上位機種・代替品としての補足（現行品の場合のみ。なければ空配列）"
    }
  ] or null,
  "successor_models": [
    {
      "model": "型番",
      "manufacturer": "メーカー名",
      "name": "製品名",
      "note": "互換性・違いなどの補足（廃番の場合のみ。現行品なら空配列）"
    }
  ] or null,
  "order_text": "材料屋への発注メモ文（型番・メーカー・数量欄を含む短い文章）" or null,
  "caution": "工事士へのワンポイント注意（取付穴径、電源方式の違いなど）" or null,
  "confidence": "high" or "medium" or "low"
}`;

/**
 * ユーザープロンプト（messages配列）を組み立てる。
 * 写真ありの場合は画像ブロックを積んだ配列、なしの場合は単一の文字列を content にする。
 * @param {string} modelNum 型番（trim済み）
 * @param {string} note 現場メモ（trim済み）
 * @param {string[]} images base64文字列の配列
 */
function buildMessages(modelNum, note, images) {
  if (images.length > 0) {
    const content = [];

    images.forEach((base64) => {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: IMAGE_MEDIA_TYPE, data: base64 }
      });
    });

    let text = images.length > 1
      ? `${images.length}枚の画像（同一器具の異なる角度・型番ラベルなど）から型番を読み取り、後継器・互換品を調べてください。`
      : '画像から型番を読み取り、後継器・互換品を調べてください。';
    text += '\n特に、取付方式（直付／埋込／シーリング／ペンダント）を写真から慎重に判定してください。天井との取付面がはっきり写っている画像があればそれを優先し、自信が持てない場合は無理に断定せず「不明」としてください。';
    if (modelNum) text += `\n入力された型番: ${modelNum}`;
    if (note) text += `\n現場メモ: ${note}`;

    content.push({ type: 'text', text });
    return [{ role: 'user', content }];
  } else {
    let text = `型番: ${modelNum} の後継器・互換品を調べてください。`;
    if (note) text += `\n現場メモ: ${note}`;
    return [{ role: 'user', content: text }];
  }
}

// base64文字列のデコード後バイト数を、実際にデコードせずに算出する
function base64ByteLength(str) {
  const padding = str.endsWith('==') ? 2 : str.endsWith('=') ? 1 : 0;
  return Math.floor((str.length * 3) / 4) - padding;
}

export default async function handler(req, res) {
  // POST以外は受け付けない
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // ログイン済みかどうかを確認（メール＋Stripeサブスク確認済みトークン）。
  // 検索回数の上限判定にプラン上限と請求期間が要るため requireAuthWithPlan() を使う。
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return; // requireAuthWithPlan内で既に401レスポンス済み
  const { email, limits, period, campaign } = auth;
  const isTrial = limits.plan === 'trial';
  // try/catchの内側で代入する(宣言はouter catchからも参照できるようここに置く)。
  let validRequestId = null;

  try {
    const { modelNum, note, images } = req.body || {};

    // --- 入力検証 ---
    if (modelNum !== undefined && typeof modelNum !== 'string') {
      return res.status(400).json({ error: '型番の形式が正しくありません' });
    }
    if (note !== undefined && typeof note !== 'string') {
      return res.status(400).json({ error: '現場メモの形式が正しくありません' });
    }
    if (images !== undefined && !Array.isArray(images)) {
      return res.status(400).json({ error: '画像データの形式が正しくありません' });
    }

    const trimmedModelNum = (modelNum || '').trim();
    const trimmedNote = (note || '').trim();
    const imageList = images || [];

    if (trimmedModelNum.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({ error: `型番は${MAX_TEXT_LENGTH}文字以内で入力してください` });
    }
    if (trimmedNote.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({ error: `現場メモは${MAX_TEXT_LENGTH}文字以内で入力してください` });
    }
    if (imageList.length > MAX_IMAGES) {
      return res.status(400).json({ error: `写真は最大${MAX_IMAGES}枚までです` });
    }
    if (!trimmedModelNum && imageList.length === 0) {
      return res.status(400).json({ error: '型番を入力するか、写真をアップロードしてください' });
    }

    let totalBytes = 0;
    for (const base64 of imageList) {
      if (typeof base64 !== 'string' || base64.length === 0) {
        return res.status(400).json({ error: '画像データが正しくありません' });
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        return res.status(400).json({ error: '画像データが正しくありません' });
      }
      totalBytes += base64ByteLength(base64);
    }
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      return res.status(400).json({
        error: `写真の合計サイズが上限（${Math.floor(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))}MB）を超えています`,
      });
    }

    const messages = buildMessages(trimmedModelNum, trimmedNote, imageList);

    // --- 同じ検索操作の二重計上を防ぐ(requestId) ---
    // 画面側(public/index.html)が検索ごとに生成するrequestIdを使い、通信切れの
    // 自動再送や再接続確認で同じ検索が複数回届いても、Anthropic呼び出しと回数の
    // 消費を1回に抑える(lib/requestDedup.js参照)。requestIdは任意(未送信・不正な
    // 形式の場合は重複排除をスキップするだけで、従来どおり処理を進める。配信中の
    // 古いフロントとの互換性のため)。
    const requestId = req.body?.requestId;
    validRequestId = isValidRequestId(requestId) ? requestId : null;
    const dedupContentPayload = { modelNum: trimmedModelNum, note: trimmedNote, images: imageList };

    if (validRequestId) {
      let dedup;
      try {
        dedup = await claimRequestSlot({
          kind: 'analyze',
          email,
          requestId: validRequestId,
          contentPayload: dedupContentPayload,
        });
      } catch (err) {
        if (err instanceof RequestIdMismatchError) {
          return res.status(409).json({ error: 'requestIdが別の内容で使用されています' });
        }
        throw err;
      }
      if (dedup.action === 'use_cached') {
        return res.status(200).json(dedup.responseBody);
      }
      if (dedup.action === 'still_processing') {
        return res.status(202).json({ processing: true });
      }
      // dedup.action === 'proceed' のときだけ、この先の新規処理に進む。
    }

    // --- 検索回数の枠を確保 ---
    // 入力検証をすべて通過した後、実際にAnthropicを呼ぶ直前に確保する。
    // 400で弾かれる入力（型番も写真も無い、画像が大きすぎる等）で回数を消費させないため。
    //
    // 無料お試し(limits.plan === 'trial')は契約者向けのreserveSearch()とは別の
    // 関数(lib/trialQuota.js)・別のエラーコード(lib/responses.js)を使う。
    // 個人の上限・全体の上限(1日50回、検索+詳細調査の合算)・確認できない障害を
    // それぞれ区別し、契約者側の動きは一切変えない(決定事項)。
    let reservation;
    if (isTrial) {
      try {
        reservation = await reserveTrialSearch(email);
      } catch (err) {
        if (err instanceof TrialQuotaUnavailableError) {
          console.error(`[analyze] ${email} のお試し回数確認に失敗しました:`, err);
          await clearDedupOnFailure(validRequestId, email);
          return res.status(503).json(trialQuotaUnavailableBody());
        }
        await clearDedupOnFailure(validRequestId, email);
        throw err;
      }
      if (!reservation.allowed) {
        await clearDedupOnFailure(validRequestId, email);
        if (reservation.reason === 'DAILY_LIMIT') {
          return res.status(429).json(await trialDailyLimitExceededBody(email));
        }
        return res.status(429).json(trialIndividualLimitExceededBody(reservation));
      }
    } else {
      // ボディの組み立ては lib/responses.js に集約（成功時の quota と同じ
      // buildQuota() を通るため、429だけ形が食い違うことがない）
      reservation = await reserveSearch({ email, limits, period });
      if (!reservation.allowed) {
        await clearDedupOnFailure(validRequestId, email);
        return res.status(429).json(quotaExceededBody(reservation, limits, campaign));
      }
    }

    // ANTHROPIC_TIMEOUT_MS: config.maxDuration（60秒）より短い時間でJS側から
    // 明示的にfetch()を中断させる。Vercelのmaxduration超過はプロセスごと強制終了
    // されるため、この下のtry/catch（releaseSearch()の呼び出し）に一切到達できず、
    // reserveSearch()で確保した枠が解放されないまま残ってしまう（実機のタイムアウトで
    // 検索回数が消費される事故として確認済み）。maxDurationより先にこちら側で
    // タイムアウトさせれば、必ずcatchブロックを通って枠を解放できる。
    // 60秒との差(5秒)は、AbortController発火からreleaseSearch()の完了・レスポンス
    // 送出までの後処理に要する時間の余裕。
    const ANTHROPIC_TIMEOUT_MS = 55000;
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), ANTHROPIC_TIMEOUT_MS);

    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 1500,
          system: SYSTEM_PROMPT,
          messages: messages,
          tools: [
            {
              type: 'web_search_20250305',
              name: 'web_search'
            }
          ]
        }),
        signal: abortController.signal
      });
      const data = await response.json();
      if (!response.ok) {
        console.error('Anthropic API error:', data);
        // 調査結果を返せていないので回数は戻す（利用者から見れば検索は失敗している）。
        if (isTrial) {
          await releaseTrialSearch(email, reservation);
        } else {
          await releaseSearch({ email, period, counted: reservation.counted });
        }
        await clearDedupOnFailure(validRequestId, email);
        return res.status(response.status).json({
          error: data.error?.message || 'API error',
          ...(await buildSearchFailureBody({ isTrial, email, limits, period, campaign })),
        });
      }

      // response.ok（HTTP的な成功）だけでは「使える結果が返ってきた」ことを保証
      // しない。max_tokensでの打ち切り・web_search等のサーバー側ツールによる
      // pause_turn等、200のまま本文が完結していない場合がある（このファイルの
      // import元、lib/anthropicResult.jsの冒頭コメント参照）。画面側のJSON解析
      // （extractJSON()）と同じ基準でここでも検証し、使えない場合は回数を戻して
      // 失敗として返す。
      try {
        extractUsableResult(data);
      } catch (err) {
        if (!(err instanceof UnusableAnthropicResponseError)) throw err;
        console.error(
          `[analyze] ${email} の検索でAnthropicの応答が使えませんでした(stop_reason=${data?.stop_reason}): ${err.message}`
        );
        if (isTrial) {
          await releaseTrialSearch(email, reservation);
        } else {
          await releaseSearch({ email, period, counted: reservation.counted });
        }
        await clearDedupOnFailure(validRequestId, email);
        return res.status(502).json({
          error: 'incomplete_ai_response',
          ...(await buildSearchFailureBody({ isTrial, email, limits, period, campaign })),
        });
      }

      let responseBody;
      if (isTrial) {
        await recordTrialStatsEvent(email, 'searched');
        if (reservation.used === reservation.limit) {
          await recordTrialStatsEvent(email, 'exhausted');
        }
        responseBody = { ...data, quota: trialQuotaFromReservation(reservation) };
      } else {
        responseBody = { ...data, quota: quotaFromReservation(reservation, limits, campaign) };
      }
      if (validRequestId) {
        await completeRequestSlot({
          kind: 'analyze',
          email,
          requestId: validRequestId,
          contentPayload: dedupContentPayload,
          responseBody,
        });
      }
      return res.status(200).json(responseBody);
    } catch (err) {
      // Anthropicへの接続失敗・レスポンスのJSON解析失敗・上記タイムアウトによる
      // AbortError(err.name === 'AbortError')など。確保した枠を戻してから
      // 外側のcatchに投げ直す（500/504レスポンスの生成はそちらに任せる）。
      if (isTrial) {
        await releaseTrialSearch(email, reservation);
      } else {
        await releaseSearch({ email, period, counted: reservation.counted });
      }
      await clearDedupOnFailure(validRequestId, email);
      throw err;
    } finally {
      // fetch()が正常に終わった場合もタイムアウトを解除する（放置しても実害は
      // 無いが、関数終了まで残り続けるタイマーを明示的に片付ける）。
      clearTimeout(timeoutId);
    }
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    if (isTimeout) {
      console.error('Anthropic API timeout (>55s)');
    } else {
      console.error('Server error:', err);
    }
    // ここに来る時点で、直前にreserveした枠は（存在すれば）上のcatchで既に
    // releaseされている。失敗時は必ず回数を戻してから返す、という方針を
    // タイムアウト・想定外のエラーの両方に揃える。
    return res.status(isTimeout ? 504 : 500).json({
      error: isTimeout ? 'timeout' : 'server_error',
      ...(await buildSearchFailureBody({ isTrial, email, limits, period, campaign })),
    });
  }
}
