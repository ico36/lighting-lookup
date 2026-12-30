// api/checkout.js
//
// 【SDKを上げるときの地雷】プラン変更(update-plan)は次の3つがAPIバージョンに依存する。
// lib/subscription.js の current_period_* と同じ性質の問題なので、SDKを上げるときは
// 3つとも型定義を確認すること。stripe 17.7.0 が固定するAPIバージョンは
// '2025-02-24.acacia'（node_modules/stripe/cjs/apiVersion.js）。
//
//   1. 日割り基準時刻のパラメータ名がプレビューと更新で非対称
//        プレビュー(invoices.createPreview) ... subscription_details.proration_date
//        更新(subscriptions.update)         ... proration_date（フラット）
//      揃えて書き間違えると、片方に効かず提示額と請求額がズレる。
//   2. プレビューは invoices.createPreview (POST /v1/invoices/create_preview) を使う。
//      invoices.retrieveUpcoming (GET /v1/invoices/upcoming) は
//      billing_mode = flexible のサブスクリプションでは使えず400になる
//      （Stripeのエラーメッセージが createPreview を使えと明示する）。実際に
//      テストモードの契約が flexible で、実機確認まで気づけなかった。
//      createPreview は classic でも動くので、billing_mode を問わずこちらに寄せる。
//      なお 17.7.0 の型定義には billing_mode という語自体が存在しない（SDKが概念より古い）。
//      戻り値の型も違う（retrieveUpcoming は UpcomingInvoice、createPreview は Invoice）が、
//      こちらが読む amount_due / currency / total_discount_amounts / total は同じキー。
//   3. 差し替えるアイテムのidの取り方(items.data)。取得は
//      lib/subscription.js の getActiveSubscriptionWithItem() に集約してある。
//
// クーポン(STRIPE_COUPON_ID)は subscriptions.update / createPreview の両方に
// 同じ discounts で渡す。片方だけだと「提示は定価・請求は割引後」またはその逆になる。
// なお update の coupon パラメータは型定義上deprecated（discountsを使えと明記）。

import Stripe from 'stripe';
import { requireAuth, requireAuthWithPlan } from './_auth';
import { redis, redisKey } from '../lib/redis';
import { getClientIp, checkRateLimit } from '../lib/rateLimit';
import {
  getStripeCustomerIdByEmail,
  getActiveSubscriptionWithItem,
  getSubscriptionStateCached,
  invalidateSubscriptionCache,
  planLimitsFromPrice,
  isEarlyBirdCouponAvailable,
  isWithinCampaign2xSignupWindow,
  isUnlimited,
  CAMPAIGN_2X_SIGNUP_MONTHS,
} from '../lib/subscription';
import { readQuota } from '../lib/quota';
import {
  createUpgradeQuote,
  verifyUpgradeQuote,
  idempotencyKeyFromQuote,
} from '../lib/upgradeQuote';
import { registerPendingSignupCustomer } from '../lib/signupCustomerCleanup';

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

// 現在のプランから移行できる先。プランの識別子(Stripe の Price metadata の plan)を
// キーにする。ここに無いプラン(pro / unknown / admin)は候補なしで、フロントは
// お問い合わせ導線を出す。
//   pro     ... 最上位なので移行先が無い
//   unknown ... metadata未設定の旧契約者。現在のプランを判定できない以上、移行先を
//               機械的に決めるべきではない
//   admin   ... そもそも上限に到達しないのでボタン自体が出ない
const UPGRADE_PATHS = {
  light: ['standard', 'pro'],
  standard: ['pro'],
};

// 現在のプランから予約できる下位プラン。UPGRADE_PATHSの逆方向。
//   light ... 既に最下位なので移行先が無い(お問い合わせ導線ではなく「既に最下位」の
//             表示に倒す。handleGetDowngradeOptions()のalreadyLowestで区別する)
//   unknown/admin ... UPGRADE_PATHSと同じ理由で移行先を機械的に決めない
const DOWNGRADE_PATHS = {
  pro: ['standard', 'light'],
  standard: ['light'],
};

// プラン識別子 → Price IDの環境変数。クライアントからPrice IDを受け取らないための対応表。
const PRICE_ID_ENV = {
  light: 'STRIPE_PRICE_ID_LIGHT',
  standard: 'STRIPE_PRICE_ID_STANDARD',
  pro: 'STRIPE_PRICE_ID_PRO',
};

// action ごとのハンドラ。新しいアクションを足すときはここに1行追加する。
//
// 【以前はフォールスルーだった】action が未指定でも不明な値でも
// 新規登録フローに落ちる形になっていた。タイプミスした action が黙って
// 新規登録フローに落ちるのを避けるため、全アクションを明示し、未知のものは400で弾く。
//
// 'get-signup-plans' と 'create-checkout' は未契約者(セッションを持てない)向けの
// 新規申し込み導線用で、この2つだけ requireAuth を要求しない。
const ACTIONS = {
  'create-portal-session': handleCreatePortalSession,
  'get-signup-plans': handleGetSignupPlans,
  'create-checkout': handleCreateCheckout,
  'get-upgrade-options': handleGetUpgradeOptions,
  'update-plan': handleUpdatePlan,
  'get-downgrade-options': handleGetDowngradeOptions,
  'schedule-downgrade': handleScheduleDowngrade,
  'cancel-downgrade-schedule': handleCancelDowngradeSchedule,
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { action } = req.body || {};
  const handle = ACTIONS[action];

  if (!handle) {
    return res.status(400).json({
      error: 'unknown_action',
      message: `action は ${Object.keys(ACTIONS).join(' / ')} のいずれかを指定してください`,
    });
  }

  return handle(req, res);
}

// 既存契約者の解約導線。ログイン済みセッション(Authorization: Bearer)の
// メールアドレスからStripe顧客IDを解決するため、リクエストボディのemailは信用しない
// (他人のメールアドレスを渡して他社の契約を解約できてしまうことを防ぐ)。
async function handleCreatePortalSession(req, res) {
  // 無料お試し(limits.plan === 'trial')を解約ページから弾くため、
  // limitsが必要なrequireAuthWithPlan()を使う(従来のrequireAuth()から変更)。
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return; // requireAuthWithPlan内で既に401/500レスポンス済み
  const { email, limits } = auth;

  // getStripeCustomerIdByEmail()は照明サーチのPriceへの絞り込みを行わない
  // (メールアドレスだけでStripe顧客を解決する)ため、KYノートだけの契約者が
  // お試しを使っている場合でもKYノートのStripe顧客が見つかってしまう。
  // お試し中は照明サーチの契約が無い(解約するものが無い)ため、Stripeへ
  // 問い合わせる前にここで弾く(決定事項)。
  if (limits.plan === 'trial') {
    return res.status(404).json({ error: '契約情報が見つかりませんでした' });
  }

  try {
    const customerId = await getStripeCustomerIdByEmail(email);
    if (!customerId) {
      return res.status(404).json({ error: '契約情報が見つかりませんでした' });
    }

    const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
    const host = req.headers.host;
    const baseUrl = `${protocol}://${host}`;

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      // ヘルプの「解約するには」セクションに戻ってくる
      return_url: `${baseUrl}/?help=cancel`,
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('Stripe Billing Portal エラー:', err);
    return res.status(500).json({ error: '解約ページの生成に失敗しました' });
  }
}

/**
 * アップグレード用のクーポン。プレビューと実際の変更の両方に同じものを渡す
 * （片方だけだと提示額と請求額がズレる）。未設定・不使用なら割引なしで動く。
 *
 * @param {boolean} available
 *   早期割引を適用してよいか。暗黙の既定値は持たない（呼び出し側に明示させる）。
 *     - handleGetUpgradeOptions ... fetchCouponState().available（枠切れ判定の結果）
 *     - handleUpdatePlan        ... 常に true。quote.couponSent による既存の
 *       409(coupon_unavailable)分岐がこの関数より前に効くため、この関数自体の
 *       挙動は工程E-5より前と変えない（環境変数の有無だけを見る）。
 */
function couponDiscounts(available) {
  if (!available) return null;
  return process.env.STRIPE_COUPON_ID ? [{ coupon: process.env.STRIPE_COUPON_ID }] : null;
}

/**
 * 利用者に見せるプラン名。StripeのProduct名をそのまま使う。
 *
 * プラン識別子(light/standard/pro)は内部用で、画面に出すと意味が通らない。かといって
 * 識別子→日本語名の対応表をコードに持つと、上限値のハードコードを潰した方針
 * （数値も名称もStripeを唯一の出所にする）の逆行になる。Price を expand:['product']
 * で引けば往復を増やさずに名前が取れるので、そちらを使う。
 *
 * 取れない場合（Productが削除済み＝DeletedProductにはnameが無い、名前が空、
 * expandし忘れでIDの文字列のまま）は識別子へフォールバックする。表示が消えるより
 * 名前が不格好でも選べる方が実害が小さい。フォールバックしたことはwarnで残す。
 */
/**
 * クーポンを適用したプレビュー。失敗したら割引なしで1回だけ再試行する。
 *
 * クーポンIDが解決できない（モード違い・削除済み・期限切れ）と createPreview 自体が
 * 例外になり、アップグレードのモーダル全体が500で開けなくなる。割引が出ないことより
 * 「アップグレードできない」ほうが実害が大きいので、割引なしで続行させる。
 *
 * 再試行も失敗した場合は元のエラーを投げる。クーポンと無関係な障害（サブスクの状態が
 * おかしい等）を「割引なし」で覆い隠さないため。
 *
 * @returns {Promise<{preview: object, couponSent: boolean}>}
 */
async function previewWithCouponFallback(params, discounts, context) {
  if (!discounts) {
    return { preview: await stripe.invoices.createPreview(params), couponSent: false };
  }

  try {
    return {
      preview: await stripe.invoices.createPreview({ ...params, discounts }),
      couponSent: true,
    };
  } catch (couponError) {
    let preview;
    try {
      preview = await stripe.invoices.createPreview(params);
    } catch (retryError) {
      // 割引なしでも失敗＝クーポンが原因ではない。元のエラーをそのまま上げる
      throw couponError;
    }

    console.error(
      `[checkout] クーポンを適用したプレビューが失敗したため、割引なしで続行します（${context}）: ` +
        `code=${couponError?.code || 'なし'} type=${couponError?.type || 'なし'} ` +
        `message=${couponError?.message || 'なし'}。STRIPE_COUPON_ID がこの環境の` +
        'Stripeモード（テスト/本番）に存在するIDか確認してください。'
    );
    return { preview, couponSent: false };
  }
}

/**
 * クーポンの現在の状態をまとめて取得する。確認ステップの表示文言
 * （percentOff / durationInMonths）と、早期割引の適用可否（available、工程E-5）を
 * 同じ1回の coupons.retrieve() で賄う。
 *
 * 【以前はここが2系統に分かれていた】表示用の本関数（旧 fetchCouponInfo）と、
 * discounts の生成（couponDiscounts()）が完全に独立していて、後者は環境変数の
 * 有無だけを見て無条件に割引を適用していた。枠が尽きても定価に落とせなかったのは
 * これが原因（工程E-5で直す対象そのもの）。ここで合流させ、discountsの生成も
 * この関数の結果（available）を経由させる。
 *
 * @returns {Promise<{available: boolean, percentOff: number|null, durationInMonths: number|null}>}
 *   available:
 *     - STRIPE_COUPON_ID 未設定    ... false（retrieveせず即return）
 *     - retrieve成功               ... isEarlyBirdCouponAvailable() の結果
 *     - retrieve失敗（Stripe障害） ... true（フェイルオープン。理由は
 *       lib/subscription.js の isEarlyBirdCouponAvailable() のコメント参照）
 */
async function fetchCouponState() {
  if (!process.env.STRIPE_COUPON_ID) {
    return { available: false, percentOff: null, durationInMonths: null };
  }

  try {
    const coupon = await stripe.coupons.retrieve(process.env.STRIPE_COUPON_ID);
    return {
      available: isEarlyBirdCouponAvailable(coupon),
      percentOff: coupon.percent_off ?? null,
      durationInMonths: coupon.duration_in_months ?? null,
    };
  } catch (err) {
    console.error(
      `[checkout] クーポンの取得に失敗しました: code=${err?.code || 'なし'} ${err?.message || ''}`
    );
    return { available: true, percentOff: null, durationInMonths: null };
  }
}

function planDisplayName(price, fallbackPlan) {
  const product = price?.product;
  const name = product && typeof product === 'object' ? product.name : null;

  if (typeof name === 'string' && name.trim() !== '') return name.trim();

  console.warn(
    `[checkout] Price ${price?.id || '(unknown)'} から表示名を取得できませんでした` +
      `（product=${typeof product}）。プラン識別子「${fallbackPlan}」を表示に使います。` +
      'StripeのProduct名が設定されているか確認してください。'
  );
  return fallbackPlan || null;
}

/**
 * 予約中のダウングレードがあれば、その内容を返す。
 *
 * 【Stripeを唯一の情報源にする】予約状態をこちら側のRedis等に持たず、
 * subscription.schedule(Subscription Scheduleが付いているか)を都度見る。
 * こうすることで、Customer Portalでの解約・当アプリでのrelease・実際の
 * フェーズ遷移のどれが起きても、次にこの関数を呼んだ時点で自動的に正しい
 * 状態になる(食い違ったキャッシュを消す処理が要らない)。
 *
 * 【対象プランの特定にmetadataを使う理由】スケジュールのphases[1].items[0].price
 * はPrice IDのみで、そこから何プランかを逆引きするより、schedule-downgrade
 * (handleScheduleDowngrade)を作る側で対象プラン名を直接metadataへ焼き込んで
 * おいた方が確実（PRICE_ID_ENVの環境変数が後から変わっても、既存の予約の
 * 表示が壊れない）。
 *
 * @param {Stripe.Subscription} subscription
 * @returns {Promise<{targetPlan: string, targetPlanName: string|null, effectiveAt: number|null, scheduleId: string} | null>}
 */
async function getPendingDowngradeInfo(subscription) {
  if (!subscription?.schedule) return null;

  const scheduleId = typeof subscription.schedule === 'string'
    ? subscription.schedule
    : subscription.schedule.id;

  const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
  const targetPlan = schedule.metadata?.app_downgrade_target_plan || null;
  if (!targetPlan) {
    // このアプリが作ったのではないスケジュール(手動でダッシュボードから
    // 付けた等)。ダウングレード予約としては扱わない。
    return null;
  }

  const effectivePhase = schedule.phases?.[1] || null;
  const effectiveAt = Number.isFinite(effectivePhase?.start_date)
    ? effectivePhase.start_date * 1000
    : null;

  let targetPlanName = null;
  const targetPriceId = process.env[PRICE_ID_ENV[targetPlan]];
  if (targetPriceId) {
    try {
      const targetPrice = await stripe.prices.retrieve(targetPriceId, { expand: ['product'] });
      targetPlanName = planDisplayName(targetPrice, targetPlan);
    } catch (err) {
      console.warn(
        `[checkout] 予約中ダウングレードの表示名取得に失敗しました(plan=${targetPlan}):`,
        err
      );
    }
  }

  return { targetPlan, targetPlanName, effectiveAt, scheduleId };
}

// 移行先の候補ごとに、Priceの内容と日割り額をまとめて返す。
// モーダルを開いたときに1回だけ叩かれる想定。
async function handleGetUpgradeOptions(req, res) {
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return;
  const { email, limits } = auth;

  try {
    const { subscription, item } = await getActiveSubscriptionWithItem(email);
    if (!subscription || !item) {
      return res.status(404).json({
        error: 'subscription_not_found',
        message: '契約情報が見つかりませんでした',
      });
    }

    // 現在のプランの表示名も同じ波で取る。subscriptions.list が返す price は
    // product がID文字列のままなので、名前を得るには expand した取得が要る。
    // 共有ヘルパー getActiveSubscriptionWithItem() 側にexpandを足す手もあるが、
    // あちらは認証のたびに通る経路(checkActiveSubscriptionLive)なので触らない。
    const currentPricePromise = item.price?.id
      ? stripe.prices.retrieve(item.price.id, { expand: ['product'] })
      : Promise.resolve(null);

    // 解約予約中(cancel_at_period_end/cancel_at設定済み)なら、そもそも候補を出さない。
    // ダウングレード側(isCancelPending, handleGetDowngradeOptions)と同じ扱い。
    // update-plan側もisCancelPending()で拒否する(フロントを経由しない呼び出しへの防御)。
    if (isCancelPending(subscription)) {
      const [currentPrice, pendingDowngrade] = await Promise.all([
        currentPricePromise,
        getPendingDowngradeInfo(subscription),
      ]);
      return res.status(200).json({
        currentPlan: limits.plan,
        currentPlanName: currentPrice ? planDisplayName(currentPrice, limits.plan) : null,
        currentLimits: limits,
        options: [],
        contactOnly: false,
        pendingDowngrade,
        cancelPending: true,
      });
    }

    const targets = UPGRADE_PATHS[limits.plan] || [];

    // pro（最上位）/ unknown（metadata未設定で現在のプランが判定できない）/ admin。
    // 移行先を機械的に決められないので、フロントはお問い合わせ導線を出す。
    // この分岐でも表示名を返す。候補カードが出ないぶん、ここが利用者に見える
    // 唯一のプラン名になるため（特にunknownでは識別子を見せても意味が通らない）。
    if (targets.length === 0) {
      const [currentPrice, pendingDowngrade] = await Promise.all([
        currentPricePromise,
        getPendingDowngradeInfo(subscription),
      ]);
      return res.status(200).json({
        currentPlan: limits.plan,
        currentPlanName: currentPrice ? planDisplayName(currentPrice, limits.plan) : null,
        currentLimits: limits,
        options: [],
        contactOnly: true,
        // 予約中のダウングレードがあれば、アップグレードの確認画面で
        // 「予約中のダウングレードは取り消されます」と案内するために使う。
        pendingDowngrade,
        cancelPending: false,
      });
    }

    // 早期割引の枠切れ判定（工程E-5）。discounts の生成に使うので、対象プランの
    // Promise.all より前に確定させる必要がある（直列に1本増える。表示用のcoupon
    // 取得と適用可否の判定を同じ1回のretrieveに合流させたため）。currentPricePromise
    // は既に発火済みで、このawaitの間も並行して進む。
    const couponState = await fetchCouponState();
    const discounts = couponDiscounts(couponState.available);

    // 候補どうしは独立で、1候補の中の prices.retrieve と createPreview も
    // 互いに依存しない（前者はPriceの内容、後者は日割り計算）。全部まとめて1波で投げる。
    // 直列だと候補2つで4往復ぶん待つことになる。Promise.all は順序を保つので、
    // UPGRADE_PATHS の並び（standard → pro）はそのまま維持される。
    const settled = await Promise.all(targets.map(async (plan) => {
      const priceId = process.env[PRICE_ID_ENV[plan]];
      if (!priceId) {
        console.warn(
          `[checkout] ${PRICE_ID_ENV[plan]} が未設定のため、移行先候補「${plan}」を出せません。`
        );
        return null;
      }

      const [price, previewResult] = await Promise.all([
        stripe.prices.retrieve(priceId, { expand: ['product'] }),
        // プレビューにも update と同じ条件を渡す。片方だけだと提示額と請求額がズレる。
        //   billing_cycle_anchor: 'now' ... 請求サイクルを本日から引き直す
        //   proration_behavior: 'none'  ... 日割りの調整行を作らない（満額1行だけになる）
        // preview_mode は既定（'next'＝いま発行される請求のプレビュー）のまま渡さない。
        // 'recurring' は次回以降の定期請求のプレビューになる。
        previewWithCouponFallback(
          {
            customer: subscription.customer,
            subscription: subscription.id,
            subscription_details: {
              items: [{ id: item.id, price: priceId }],
              proration_behavior: 'none',
              billing_cycle_anchor: 'now',
            },
          },
          discounts,
          `移行先: ${plan}`
        ),
      ]);

      const { preview, couponSent } = previewResult;
      const couponApplied = (preview.total_discount_amounts || []).some((d) => d.amount > 0);

      // 次回更新日。サイクルを引き直すので、プレビューの明細の期間終了が
      // そのまま次回の請求日になる。Stripeは秒で返すが、このリポジトリの時刻表現
      // （quota.resetAt など）に合わせてミリ秒へ直してから返す。
      const linePeriodEnd = preview.lines?.data?.[0]?.period?.end;
      const nextRenewalAt = Number.isFinite(linePeriodEnd) ? linePeriodEnd * 1000 : null;

      return {
        plan,
        // 画面に出す名前。プラン識別子ではなくStripeのProduct名
        displayName: planDisplayName(price, plan),
        priceLabel: { unitAmount: price.unit_amount, currency: price.currency },
        // 上限値はPrice metadataから作る。フロントに数値を持たせないため
        // （工程DでCASE_LIMITSのハードコードを潰したのと同じ理由）。
        limits: planLimitsFromPrice(price),
        amountDueNow: preview.amount_due,
        currency: preview.currency,
        couponApplied,
        nextRenewalAt,
        // 移行先と、変更前のPrice（二重アップグレード検出用）、提示額をまとめて
        // 署名したもの。update-plan はこれだけを受け取る。
        // 日割りをやめた（proration_behavior: 'none'）ので prorationDate は持たない。
        quote: createUpgradeQuote({
          email,
          fromPriceId: item.price?.id || null,
          toPriceId: priceId,
          toPlan: plan,
          amountDue: preview.amount_due,
          currency: preview.currency,
          // プレビューで実際に割引を渡せたかどうか。クーポンが解決できずフォールバック
          // した場合は false になり、update 側も割引なしで実行される（提示額と一致する）
          couponSent,
          couponApplied,
        }),
      };
    }));

    const options = settled.filter(Boolean);
    // couponState は上で既に await 済み（discounts の算出に使ったため）。
    // currentPricePromise とは独立に発火できるpendingDowngradeの取得も合流させる。
    const [currentPrice, pendingDowngrade] = await Promise.all([
      currentPricePromise,
      getPendingDowngradeInfo(subscription),
    ]);

    return res.status(200).json({
      // 割引の内容（percentOff / durationInMonths）。確認ステップの文言に使う。
      // 数値をフロントに持たせないため、Stripeのクーポンから取った値をそのまま返す。
      // available: false（枠切れ・未設定）でも percentOff/durationInMonths が null な
      // オブジェクトを返すだけで、フロントは option.couponApplied で既にゲートされて
      // いるため無改修で安全（public/index.html:2140-2146で確認済み）。
      coupon: { percentOff: couponState.percentOff, durationInMonths: couponState.durationInMonths },
      currentPlan: limits.plan,
      // 現在のプランの表示名。候補カードだけ日本語名で「現在のプラン」が識別子のまま、
      // という不揃いを避ける。metadata未設定(plan='unknown')の契約者にとっては、
      // ここが唯一意味の通るプラン名になる（Product名は metadata と無関係に付いている）。
      currentPlanName: currentPrice ? planDisplayName(currentPrice, limits.plan) : null,
      currentLimits: limits,
      options,
      contactOnly: false,
      // 予約中のダウングレードがあれば、アップグレードの確認画面で
      // 「予約中のダウングレードは取り消されます」と案内するために使う。
      pendingDowngrade,
      cancelPending: false,
    });
  } catch (err) {
    console.error('[checkout] アップグレード候補の取得に失敗しました:', err);
    return res.status(500).json({ error: 'internal_error', message: 'プラン情報の取得に失敗しました' });
  }
}

// 実際のプラン変更。受け取るのは get-upgrade-options が発行した quote だけ。
async function handleUpdatePlan(req, res) {
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return;
  const { email } = auth;

  const token = (req.body || {}).quote;
  const verified = verifyUpgradeQuote(token, email);

  if (!verified.ok) {
    if (verified.reason === 'expired') {
      return res.status(409).json({
        error: 'quote_expired',
        message: '見積の有効期限が切れました。もう一度プランを選び直してください。',
      });
    }
    return res.status(400).json({
      error: 'invalid_quote',
      message: 'プラン変更の情報が正しくありません。画面を開き直してください。',
    });
  }

  const quote = verified.quote;

  // プレビュー時にクーポンを渡していたのに、いまクーポンを用意できない
  // （環境変数が消えた・変わった）場合は中断する。ここを素通しすると、利用者には
  // 割引後の額を見せたまま定価で課金することになる。フロントは402と同じく
  // quoteを捨てて get-upgrade-options を叩き直す（取り直せば割引なしの正しい額が出る）。
  //
  // couponDiscounts(true): 工程E-5の枠切れ判定（isEarlyBirdCouponAvailable）は
  // ここでは呼ばない。quote.couponSent の時点で「見積り時には適用できていた」ことが
  // 保証されており、Stripeへの再照会を1本増やさずとも下の(quote.couponSent && !discounts)
  // チェックが「環境変数が消えた」ケースを既に捕捉する。工程E-5より前と同じ挙動。
  const discounts = couponDiscounts(true);
  if (quote.couponSent && !discounts) {
    console.error(
      '[checkout] 見積時にクーポンを適用したのに STRIPE_COUPON_ID が解決できません。' +
        'プラン変更を中断しました（定価で課金しないため）。'
    );
    return res.status(409).json({
      error: 'coupon_unavailable',
      message: '割引の適用状態が変わりました。もう一度プランを選び直してください。',
    });
  }

  try {
    const { subscription, item } = await getActiveSubscriptionWithItem(email);
    if (!subscription || !item) {
      return res.status(404).json({
        error: 'subscription_not_found',
        message: '契約情報が見つかりませんでした',
      });
    }

    // 見積を出したあとに別のタブ・端末でプランが変わっていないか。
    // 変わっていたら古い見積で上書きしてしまうので中断する。
    if (item.price?.id !== quote.fromPriceId) {
      return res.status(409).json({
        error: 'plan_changed',
        message: 'プランが変更されています。画面を更新してもう一度お試しください。',
      });
    }

    // 解約予約中はダウングレードと同じ扱いで拒否する(handleScheduleDowngrade参照)。
    // get-upgrade-optionsがcancelPendingを返すためフロント経由では通常ここに来ないが、
    // フロントを経由しない呼び出しへの防御として残す。
    if (isCancelPending(subscription)) {
      return res.status(409).json({
        error: 'cancel_pending',
        message: '解約手続き済みのため、プランの変更はできません。',
      });
    }

    // ダウングレード予約中(Subscription Scheduleが付いている)なら、アップグレード
    // する以上その予約は意味を失うため先に取り消す。スケジュール管理下のサブスクは
    // このあとの subscriptions.update() で直接プランを変更できない可能性が高い
    // （要Preview確認）ため、その回避も兼ねる。release()は予約を取り消すだけで
    // サブスク自体はそのまま残る(handleCancelDowngradeScheduleと同じ操作)。
    if (subscription.schedule) {
      const scheduleId = typeof subscription.schedule === 'string'
        ? subscription.schedule
        : subscription.schedule.id;
      await stripe.subscriptionSchedules.release(scheduleId);
    }

    const updated = await stripe.subscriptions.update(
      subscription.id,
      {
        items: [{ id: item.id, price: quote.toPriceId }],
        // プレビューと同じ条件。片方だけだと提示額と請求額がズレる。
        //   billing_cycle_anchor: 'now' ... 請求サイクルを本日から引き直して満額請求する
        //   proration_behavior: 'none'  ... 日割りの調整行を作らない
        // 日割りにしない理由: 支払いは日数で按分されるのに検索回数は按分されないため、
        // 上げるタイミングで「同じ回数」の値段が何倍も変わる歪みが出る。満額なら
        // 常に1ヶ月ぶん払って1ヶ月ぶんの回数になり、タイミングに依存しない。
        // ヘルプの解約説明「期間終了まで利用可・日割り返金なし」とも一貫する。
        billing_cycle_anchor: 'now',
        proration_behavior: 'none',
        // 支払いが完了しない場合はプラン変更自体を行わせない。既定(allow_incomplete)
        // だと「プランは上がったが未払い」という中途半端な状態になる。
        payment_behavior: 'error_if_incomplete',
        // プレビューで渡したかどうかに合わせる（片方だけだと額が食い違う）
        ...(quote.couponSent ? { discounts } : {}),
        // 実際に発行された請求書を突き合わせるため。往復は増えない
        expand: ['latest_invoice'],
      },
      { idempotencyKey: idempotencyKeyFromQuote(token) }
    );

    // 提示額と実請求額の突き合わせ。クーポンの枠切れ・日割り基準時刻のズレ・税率の変更
    // など原因を問わず「見せた額と違う額を請求した」ことを検知する。止めることはできない
    // （すでに課金済み）ので、ログに両方の値を残し、レスポンスにも実額を載せて
    // 完了画面で正直に出せるようにする。
    const invoice = updated?.latest_invoice || null;
    const amountCharged = invoice && Number.isFinite(invoice.amount_due) ? invoice.amount_due : null;

    if (amountCharged !== null && amountCharged !== quote.amountDue) {
      console.error(
        `[checkout] 提示額と実請求額が食い違いました（${email}）: ` +
          `提示 ${quote.amountDue} / 実請求 ${amountCharged}（invoice.total=${invoice.total}, ` +
          `invoice=${invoice.id}）。クーポンの引き換え枠切れ、日割り基準時刻のズレ、` +
          '税率の変更などが原因になりえます。'
      );
    } else if (amountCharged === null && quote.amountDue > 0) {
      console.warn(
        `[checkout] 請求書を確認できませんでした（${email}）。提示額 ${quote.amountDue} との突き合わせをスキップします。`
      );
    }

    // 新しい上限を次のリクエストが見られるようにキャッシュを捨てる
    await invalidateSubscriptionCache(email);

    // 変更後の値は getSubscriptionStateCached() で取り直す。自前で組み立てると
    // Price metadata → limits の変換が2経路になるため（工程Cで quota の形が
    // 2種類できた反省）。この呼び出しでStripeへ再照会が入るが、アップグレードは
    // 滅多に起きない操作なので許容する。
    const state = await getSubscriptionStateCached(email);
    const quota = await readQuota({ email, limits: state.limits, period: state.period, campaign: state.campaign });

    return res.status(200).json({
      success: true,
      plan: state.limits.plan,
      limits: state.limits,
      quota,
      // 完了画面には提示額ではなく実際に請求された額を出す
      amountCharged,
      currency: quote.currency,
    });
  } catch (err) {
    // カード拒否・3Dセキュア必須など、支払いが完了しなかった場合。
    // error_if_incomplete なのでプラン変更は行われていない（＝何も変わっていない）。
    if (err?.type === 'StripeCardError' || err?.statusCode === 402) {
      console.warn('[checkout] プラン変更の支払いが完了しませんでした:', err.code || err.message);
      return res.status(402).json({
        error: 'payment_failed',
        message: 'お支払いを完了できませんでした。支払い方法を更新してから、もう一度お試しください。',
        code: err.code || null,
      });
    }
    // err.code を明示的に出す。クーポンの引き換え枠が尽きた場合もここに落ちるが、
    // Stripeが返すコードを実測できていないため専用の分岐はまだ作っていない
    // （推測でコード名を書かない）。実際に起きたときにこのログでコードが分かるので、
    // そこで分岐を足すこと。この経路では課金は発生していない。
    console.error(
      `[checkout] プラン変更に失敗しました（code=${err?.code || 'なし'}, type=${err?.type || 'なし'}）:`,
      err
    );
    return res.status(500).json({ error: 'internal_error', message: 'プラン変更に失敗しました' });
  }
}

// 下位プランの候補ごとに、Priceの内容をまとめて返す。アップグレードと違い、
// その場では課金が発生しない(次回更新日から適用)ため、invoices.createPreview は
// 呼ばない。
// 解約予約中(Customer Portal等でcancel_at_period_end/cancel_atが設定済み)か。
// この状態のサブスクにダウングレードを予約させると、解約日とダウングレードの
// 適用日のどちらが先に来るか・スケジュールと解約予約が競合しないかが不明瞭になる
// (要Preview確認事項でもある)ため、そもそも候補を出さない・予約もさせない。
function isCancelPending(subscription) {
  return Boolean(subscription?.cancel_at_period_end || subscription?.cancel_at);
}

/**
 * サブスクリプションに今まさに適用されている割引(早期割引)の詳細を取る。
 *
 * subscription.discounts は(未expandでも)IDの配列として常に入っているため、
 * 空ならStripeへ問い合わせずnoneを返す(早期割引の対象外・期間終了後の大半の
 * 契約者はここで止まり、追加の問い合わせが発生しない)。
 *
 * 値があるときだけ expand:['discounts'] で詳細を取りに行く。この1回の追加
 * 問い合わせが失敗した場合、または percent_off・end のどちらかが欠けている
 * 場合は 'unknown' を返す。'unknown' は「割引があるのは分かっているが
 * 金額を確定できない」状態で、呼び出し側(buildCurrentPriceDisplay)はこの場合
 * 定価も出さない(定価を見せると実際の請求より高く見えるため)。
 *
 * @returns {Promise<{status: 'none'} | {status: 'unknown'} | {status: 'ok', percentOff: number, endAt: number}>}
 */
async function fetchCurrentDiscountRaw(subscription) {
  const discountRefs = subscription?.discounts || [];
  if (discountRefs.length === 0) return { status: 'none' };

  let expandedSub;
  try {
    expandedSub = await stripe.subscriptions.retrieve(subscription.id, { expand: ['discounts'] });
  } catch (err) {
    console.error('[checkout] 現在の割引情報の取得に失敗しました:', err);
    return { status: 'unknown' };
  }

  const discount = (expandedSub.discounts || [])[0];
  const percentOff = discount?.coupon?.percent_off;
  const endAt = Number.isFinite(discount?.end) ? discount.end * 1000 : null;
  if (typeof percentOff !== 'number' || endAt == null) {
    return { status: 'unknown' };
  }

  return { status: 'ok', percentOff, endAt };
}

/**
 * currentPriceLabel(定価)・currentDiscount(割引後金額・終了日)を組み立てる。
 *
 * 'unknown'(問い合わせ失敗・詳細不備)のときと、割引額が割り切れない
 * (discountedAmountOrNullがnullを返す)ときは、どちらも「割引が効いているのは
 * 分かっているが金額を確定できない」という同じ状況のため、同じ扱いで
 * currentPriceLabel自体をnullにする(定価だけを見せると実際の請求より
 * 高く見えてしまうため、行ごと出さない)。
 */
function buildCurrentPriceDisplay(currentPrice, discountRaw) {
  if (!currentPrice) return { currentPriceLabel: null, currentDiscount: null };

  if (discountRaw.status === 'unknown') {
    return { currentPriceLabel: null, currentDiscount: null };
  }

  const currentPriceLabel = { unitAmount: currentPrice.unit_amount, currency: currentPrice.currency };

  if (discountRaw.status === 'none') {
    return { currentPriceLabel, currentDiscount: null };
  }

  const discountedAmount = discountedAmountOrNull(currentPrice.unit_amount, discountRaw.percentOff);
  if (discountedAmount == null) {
    return { currentPriceLabel: null, currentDiscount: null };
  }

  return {
    currentPriceLabel,
    currentDiscount: { discountedAmount, endAt: discountRaw.endAt },
  };
}

async function handleGetDowngradeOptions(req, res) {
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return;
  const { email, limits } = auth;

  try {
    const { subscription, item } = await getActiveSubscriptionWithItem(email);
    if (!subscription || !item) {
      return res.status(404).json({
        error: 'subscription_not_found',
        message: '契約情報が見つかりませんでした',
      });
    }

    const currentPricePromise = item.price?.id
      ? stripe.prices.retrieve(item.price.id, { expand: ['product'] })
      : Promise.resolve(null);
    const pendingDowngradePromise = getPendingDowngradeInfo(subscription);
    const currentDiscountRawPromise = fetchCurrentDiscountRaw(subscription);

    const nextRenewalAt = Number.isFinite(subscription.current_period_end)
      ? subscription.current_period_end * 1000
      : null;
    // cancel_atは月の途中の日付になることがあるため(Customer Portal等で即時
    // 解約相当の予約をした場合)、current_period_endと同じとはみなさず、
    // 無ければnextRenewalAtへフォールバックする。
    const cancelEffectiveAt = isCancelPending(subscription)
      ? (Number.isFinite(subscription.cancel_at) ? subscription.cancel_at * 1000 : nextRenewalAt)
      : null;

    const [currentPrice, pendingDowngrade, currentDiscountRaw] = await Promise.all([
      currentPricePromise,
      pendingDowngradePromise,
      currentDiscountRawPromise,
    ]);

    const { currentPriceLabel, currentDiscount } = buildCurrentPriceDisplay(currentPrice, currentDiscountRaw);

    const base = {
      currentPlan: limits.plan,
      currentPlanName: currentPrice ? planDisplayName(currentPrice, limits.plan) : null,
      currentLimits: limits,
      currentPriceLabel,
      currentDiscount,
      nextRenewalAt,
      cancelEffectiveAt,
      pendingDowngrade,
    };

    if (isCancelPending(subscription)) {
      return res.status(200).json({
        ...base,
        options: [],
        contactOnly: false,
        alreadyLowest: false,
        cancelPending: true,
      });
    }

    const targets = DOWNGRADE_PATHS[limits.plan] || [];
    // light（既に最下位）と unknown/admin（現在のプランを判定できない）は
    // どちらも候補が空になるが、意味が違うのでフロント側で文言を出し分けられる
    // よう区別して返す。
    const alreadyLowest = limits.plan === 'light';

    if (targets.length === 0) {
      return res.status(200).json({
        ...base,
        options: [],
        contactOnly: !alreadyLowest,
        alreadyLowest,
        cancelPending: false,
      });
    }

    // 候補どうしは独立。日割り計算が無い分、アップグレードよりシンプル。
    const settled = await Promise.all(targets.map(async (plan) => {
      const priceId = process.env[PRICE_ID_ENV[plan]];
      if (!priceId) {
        console.warn(
          `[checkout] ${PRICE_ID_ENV[plan]} が未設定のため、ダウングレード候補「${plan}」を出せません。`
        );
        return null;
      }

      const price = await stripe.prices.retrieve(priceId, { expand: ['product'] });

      return {
        plan,
        displayName: planDisplayName(price, plan),
        priceLabel: { unitAmount: price.unit_amount, currency: price.currency },
        limits: planLimitsFromPrice(price),
        // update-plan と同じ quote 機構を流用する。ダウングレードはその場で
        // 課金しないため amountDue は 0 固定(schedule-downgrade側では読まない)。
        // couponSent/couponApplied も同じ理由で常に false
        // （早期割引はライトへは引き継がせない方針。handleScheduleDowngrade参照）。
        quote: createUpgradeQuote({
          email,
          fromPriceId: item.price?.id || null,
          toPriceId: priceId,
          toPlan: plan,
          amountDue: 0,
          currency: price.currency,
          couponSent: false,
          couponApplied: false,
        }),
      };
    }));

    const options = settled.filter(Boolean);

    return res.status(200).json({
      ...base,
      options,
      contactOnly: false,
      alreadyLowest: false,
      cancelPending: false,
    });
  } catch (err) {
    console.error('[checkout] ダウングレード候補の取得に失敗しました:', err);
    return res.status(500).json({ error: 'internal_error', message: 'プラン情報の取得に失敗しました' });
  }
}

// ダウングレードの予約。get-downgrade-options が発行した quote を、
// Subscription Schedule として確定する。この時点では課金しない。
async function handleScheduleDowngrade(req, res) {
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return;
  const { email } = auth;

  const token = (req.body || {}).quote;
  const verified = verifyUpgradeQuote(token, email);

  if (!verified.ok) {
    if (verified.reason === 'expired') {
      return res.status(409).json({
        error: 'quote_expired',
        message: '見積の有効期限が切れました。もう一度プランを選び直してください。',
      });
    }
    return res.status(400).json({
      error: 'invalid_quote',
      message: 'プラン変更の情報が正しくありません。画面を開き直してください。',
    });
  }

  const quote = verified.quote;

  try {
    const { subscription, item } = await getActiveSubscriptionWithItem(email);
    if (!subscription || !item) {
      return res.status(404).json({
        error: 'subscription_not_found',
        message: '契約情報が見つかりませんでした',
      });
    }

    if (item.price?.id !== quote.fromPriceId) {
      return res.status(409).json({
        error: 'plan_changed',
        message: 'プランが変更されています。画面を更新してもう一度お試しください。',
      });
    }

    if (isCancelPending(subscription)) {
      return res.status(409).json({
        error: 'cancel_pending',
        message: '解約手続き済みのため、プランの変更はできません。',
      });
    }

    if (subscription.schedule) {
      return res.status(409).json({
        error: 'downgrade_already_scheduled',
        message: '既にダウングレードが予約されています。先に取り消してから選び直してください。',
      });
    }

    if (!Number.isFinite(subscription.current_period_end)) {
      console.error(`[checkout] ダウングレード予約に必要な current_period_end を取得できませんでした（${email}）`);
      return res.status(500).json({ error: 'internal_error', message: 'プラン情報の取得に失敗しました' });
    }

    // 現行フェーズ(更新日まで)には、いま実際に適用されている割引をそのまま
    // 引き継がせる。省略すると「顧客単位の割引を継承する」という挙動になり
    // （Stripeの型コメント）、このアプリがsubscription単位で付けている早期割引と
    // 一致する保証がない(要Preview確認)ため、既存のdiscount idを明示的に渡す。
    const currentDiscounts = (subscription.discounts || [])
      .map((d) => (typeof d === 'string' ? d : d.id))
      .filter(Boolean)
      .map((discountId) => ({ discount: discountId }));

    const schedule = await stripe.subscriptionSchedules.create(
      { from_subscription: subscription.id },
      { idempotencyKey: idempotencyKeyFromQuote(token) }
    );

    await stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: 'release',
      // 予約中の表示(getPendingDowngradeInfo)がPrice IDの逆引きをせずに
      // 済むよう、対象プラン識別子をここへ焼き込む。
      metadata: { app_downgrade_target_plan: quote.toPlan },
      phases: [
        {
          items: [{ price: quote.fromPriceId }],
          start_date: schedule.phases[0].start_date,
          end_date: subscription.current_period_end,
          discounts: currentDiscounts.length ? currentDiscounts : '',
        },
        {
          items: [{ price: quote.toPriceId }],
          // 早期割引はスタンダード/プロ限定の方針(api/checkout.jsのcouponDiscounts
          // 呼び出し箇所を参照)。「指定しなければ顧客の割引を継承する」という
          // 既定に任せず、ライトへの移行後は割引が一切乗らないことを明示する。
          discounts: '',
        },
      ],
    });

    return res.status(200).json({
      success: true,
      targetPlan: quote.toPlan,
      effectiveAt: subscription.current_period_end * 1000,
    });
  } catch (err) {
    console.error(
      `[checkout] ダウングレードの予約に失敗しました（code=${err?.code || 'なし'}, type=${err?.type || 'なし'}）:`,
      err
    );
    return res.status(500).json({ error: 'internal_error', message: 'ダウングレードの予約に失敗しました' });
  }
}

// 予約中のダウングレードの取り消し。Subscription Scheduleをreleaseするだけで、
// サブスクリプション自体(現在のプラン)はそのまま残る。
async function handleCancelDowngradeSchedule(req, res) {
  const email = await requireAuth(req, res);
  if (!email) return;

  try {
    const { subscription } = await getActiveSubscriptionWithItem(email);
    if (!subscription) {
      return res.status(404).json({
        error: 'subscription_not_found',
        message: '契約情報が見つかりませんでした',
      });
    }

    if (!subscription.schedule) {
      return res.status(404).json({
        error: 'no_pending_downgrade',
        message: '予約中のダウングレードが見つかりませんでした',
      });
    }

    const scheduleId = typeof subscription.schedule === 'string'
      ? subscription.schedule
      : subscription.schedule.id;
    await stripe.subscriptionSchedules.release(scheduleId);

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('[checkout] ダウングレード予約の取り消しに失敗しました:', err);
    return res.status(500).json({ error: 'internal_error', message: '取り消しに失敗しました' });
  }
}

function isValidEmailFormat(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// api/company.jsのname検証と同じ規則(空文字のみ拒否。上限文字数は無し)。
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 同一メールでのcreate-checkoutを直列化するロック。lib/memberNo.jsの
 * ls_member_no:lockと同じSETNX+TTL方式(redis.set({nx:true, ex}))。
 *
 * 【なぜ要るか】handleCreateCheckoutは「契約中かの確認→既存顧客があればupdate、
 * 無ければcreate→Checkoutセッション作成」をこの順で行う。二重送信や並行リクエストが
 * このブロックを同時に走ると、どちらも「既存顧客なし」と判定して2回customers.create()
 * してしまい、同じメールに空のStripe Customerが複数できる(契約済みの顧客を
 * getStripeCustomerIdByEmail()の先頭1件取得が見落とす事故につながる)。
 *
 * ロックが取れなかった場合は一度だけ短く待って再試行し、それでも取れなければ
 * 呼び出し側に処理中であることを返させる(無限リトライはしない)。
 */
const SIGNUP_CUSTOMER_LOCK_TTL_SECONDS = 10;
const SIGNUP_CUSTOMER_LOCK_RETRY_DELAY_MS = 300;

async function acquireSignupCustomerLock(email) {
  const lockKey = redisKey('signup-customer', 'lock', email);

  const first = await redis.set(lockKey, '1', { nx: true, ex: SIGNUP_CUSTOMER_LOCK_TTL_SECONDS });
  if (first) return lockKey;

  await new Promise((resolve) => setTimeout(resolve, SIGNUP_CUSTOMER_LOCK_RETRY_DELAY_MS));
  const retry = await redis.set(lockKey, '1', { nx: true, ex: SIGNUP_CUSTOMER_LOCK_TTL_SECONDS });
  return retry ? lockKey : null;
}

async function releaseSignupCustomerLock(lockKey) {
  await redis.del(lockKey);
}

// 申し込み可能なプランの一覧。PRICE_ID_ENVのキー(light/standard/pro)と常に一致させる
// (別の配列を持つとプランを増減したときに片方だけ直す事故になる)。
const SIGNUP_PLANS = Object.keys(PRICE_ID_ENV);

// get-signup-plansにメールアドレスが渡されたときだけ、早期割引・回数2倍の対象
// (新規かどうか)を判定するためStripeへ照会する(handleGetSignupPlans参照)。
// 任意のメールアドレスの契約有無を無制限に照会できてしまうことを防ぐため、
// IP単位のレート制限をかける(値は旧OTP方式のrequest-otp発行制限だった頃と同じ、
// 「普通に使っていて到達しない」程度まで緩めたもの)。
const SIGNUP_PLANS_LOOKUP_LIMIT_IP = 40;
const SIGNUP_PLANS_LOOKUP_WINDOW_SECONDS = 60 * 60; // 1時間

/**
 * 早期割引適用後の初回金額。unitAmount(Priceの定価、最小通貨単位)から
 * percentOff(%)ぶんを差し引いた額が整数で割り切れる場合だけ返す。
 *
 * 【なぜ割り切れない場合はnullにするのか】Stripeが percent_off を実際にいくらへ
 * 丸めるか(四捨五入/切り捨て/切り上げ)は公式ドキュメントに明記が無く確認できな
 * かった。割り切れる場合は丸めの余地が無く一意に決まるためどのアルゴリズムでも
 * 結果は一致するが、割り切れない場合に自前の丸めがStripeの実請求額とズレる
 * リスクを避けるため、確証が持てる場合だけ値を返し、それ以外は定価表示に
 * フォールバックする(誤った金額を見せるより、割引額を出さない方が実害が小さい)。
 * 現行の設定(50%オフ・偶数円のPrice)では常に割り切れるため実害は無い。
 *
 * @param {number} unitAmount Priceの定価(最小通貨単位)
 * @param {number|null} percentOff クーポンの割引率。amount_off方式のクーポン
 *   (percentOffがnull)には対応しない。
 * @returns {number|null}
 */
function discountedAmountOrNull(unitAmount, percentOff) {
  if (typeof percentOff !== 'number') return null;

  const rawDiscount = (unitAmount * percentOff) / 100;
  if (!Number.isInteger(rawDiscount)) {
    console.warn(
      '[checkout] 早期割引の割引額が割り切れないため、割引後金額の表示を見送ります' +
        `(unitAmount=${unitAmount}, percentOff=${percentOff})。定価を表示します。`
    );
    return null;
  }

  return unitAmount - rawDiscount;
}

// プラン選択モーダル用。ログイン前(未契約)のリクエストなので認証は要求しない。
// 表示するプラン名・金額・上限値はStripeのPrice/Productから取得し、コード側に
// プラン名や金額の対応表を持たない(handleGetUpgradeOptionsと同じ方針)。
//
// 【emailは任意】フロントは、メール欄が有効な形式になったときだけemailを付けて
// このactionを呼び直す(確認画面に進む前に、早期割引・回数2倍が「新規」かどうかで
// 食い違わないようにするため。handleCreateCheckout と同じisNewCustomer判定をここでも
// 使う)。email無し(未入力・形式不正)のときは「新規かどうか不明」として、
// 割引・2倍とも出さない安全側で返す。
async function handleGetSignupPlans(req, res) {
  const { email } = req.body || {};
  const hasValidEmail = typeof email === 'string' && isValidEmailFormat(email.trim());

  try {
    // 「新規」(照明サーチの契約履歴が一度もない)かどうかは、handleCreateCheckout と
    // 同じ getActiveSubscriptionWithItem() の historyCount で判定する。emailが
    // 無い・不正な場合は照会自体を行わず、isNewCustomer: false(割引・2倍とも
    // 出さない)のまま進む。
    let isNewCustomer = false;

    if (hasValidEmail) {
      // 任意のメールアドレスの契約有無を無制限に照会できてしまうことを防ぐため、
      // IP単位のレート制限をかける(lib/rateLimit.jsのcheckRateLimit()、呼ぶたびに数える方式)。
      const ip = getClientIp(req);
      const ipOk = await checkRateLimit(
        redisKey('ratelimit', 'signup-plans-lookup', 'ip', ip),
        SIGNUP_PLANS_LOOKUP_LIMIT_IP,
        SIGNUP_PLANS_LOOKUP_WINDOW_SECONDS
      );

      if (ipOk) {
        const normalizedEmail = email.trim().toLowerCase();
        const { historyCount } = await getActiveSubscriptionWithItem(normalizedEmail);
        isNewCustomer = historyCount === 0;
      }
      // レート制限に達した場合はStripeに照会せず、email無しと同じ
      // (isNewCustomer: false、割引・2倍とも出さない)安全側で返す。価格を見るだけの
      // 操作を429で止める必要はないため、一覧の取得自体は失敗させない。
    }

    const couponState = await fetchCouponState();
    const campaignWindowActive = isWithinCampaign2xSignupWindow(Date.now());

    const plans = await Promise.all(SIGNUP_PLANS.map(async (plan) => {
      const priceId = process.env[PRICE_ID_ENV[plan]];
      if (!priceId) {
        console.warn(
          `[checkout] ${PRICE_ID_ENV[plan]} が未設定のため、申し込み候補「${plan}」を出せません。`
        );
        return null;
      }

      const price = await stripe.prices.retrieve(priceId, { expand: ['product'] });
      // ライトは方針上クーポン対象外。早期割引の存在自体を見せない。
      // 新規でない(解約して申し込み直した)場合も、handleCreateCheckout側で
      // クーポンを当てない方針に合わせ、ここでも出さない。
      const couponEligible = plan !== 'light' && isNewCustomer && couponState.available;
      // 回数2倍キャンペーンの案内も同様。
      const campaignEligible = plan !== 'light' && isNewCustomer && campaignWindowActive;

      return {
        plan,
        displayName: planDisplayName(price, plan),
        priceLabel: { unitAmount: price.unit_amount, currency: price.currency },
        limits: planLimitsFromPrice(price),
        couponEligible,
        // couponEligibleがfalseの時点でnull。trueでも割り切れなければnullになりうる
        // (discountedAmountOrNull()参照)。フロントはこの値の有無だけで出し分ける。
        discountedAmount: couponEligible
          ? discountedAmountOrNull(price.unit_amount, couponState.percentOff)
          : null,
        campaignEligible,
      };
    }));

    return res.status(200).json({
      // available はメール未入力時の案内文(フロントのsignup-email-hint)が、
      // 終了済みの特典まで案内し続けないようにするために使う(新規かどうかに
      // 関わらず「特典自体が今あるか」を示すだけなので、isNewCustomerとは無関係)。
      coupon: {
        available: couponState.available,
        percentOff: couponState.percentOff,
        durationInMonths: couponState.durationInMonths,
      },
      // 同じ理由でキャンペーンの開催期間中かどうかもトップレベルに返す
      // (plans[].campaignEligibleはisNewCustomerも条件に含むため、メール未入力時の
      // 案内文言の判定には使えない)。
      campaignWindowActive,
      // 案内文言「新規お申し込みの方は最初のXヶ月、検索回数2倍」のXをフロントに
      // 持たせない(CAMPAIGN_2X_SIGNUP_MONTHSを唯一の出所にする)ため、ここで返す。
      campaignMonths: CAMPAIGN_2X_SIGNUP_MONTHS,
      plans: plans.filter(Boolean),
    });
  } catch (err) {
    console.error('[checkout] 申し込みプラン一覧の取得に失敗しました:', err);
    return res.status(500).json({ error: 'internal_error', message: 'プラン情報の取得に失敗しました' });
  }
}

// 新規申し込み(未契約者向け)のCheckoutセッション作成。ログイン前なのでrequireAuthは
// 呼ばない(未契約者はセッションを持てないため)。
async function handleCreateCheckout(req, res) {
  const { email, plan, companyName } = req.body || {};

  if (!isValidEmailFormat(email)) {
    return res.status(400).json({ error: 'invalid_email', message: 'メールアドレスの形式が正しくありません' });
  }
  if (!SIGNUP_PLANS.includes(plan)) {
    return res.status(400).json({
      error: 'invalid_plan',
      message: `plan は ${SIGNUP_PLANS.join(' / ')} のいずれかを指定してください`,
    });
  }
  if (!isNonEmptyString(companyName)) {
    return res.status(400).json({ error: 'invalid_company_name', message: '社名・屋号を入力してください' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedCompanyName = companyName.trim();

  const priceId = process.env[PRICE_ID_ENV[plan]];
  if (!priceId) {
    console.error(`[checkout] ${PRICE_ID_ENV[plan]} が未設定のため、申し込み(plan=${plan})を作成できません。`);
    return res.status(500).json({ error: 'internal_error', message: '決済画面の生成に失敗しました' });
  }

  // 顧客の検索〜作成/更新〜Checkoutセッション作成を1つの処理として直列化する
  // (acquireSignupCustomerLock()のコメント参照)。
  const lockKey = await acquireSignupCustomerLock(normalizedEmail);
  if (!lockKey) {
    return res.status(409).json({
      error: 'processing',
      message: '処理中です。少し待ってから再度お試しください',
    });
  }

  try {
    // 既存顧客の解決と、有効な契約が既にあるかの確認を1回のStripe往復
    // (customers.list + subscriptions.list)にまとめる(lib/subscription.jsの共有ヘルパー)。
    const { customerId, subscription, historyCount, hasAnyLiveOrPastDue } =
      await getActiveSubscriptionWithItem(normalizedEmail);

    if (subscription) {
      return res.status(409).json({
        error: 'already_subscribed',
        message: 'すでにご契約があります。ログインしてください',
      });
    }

    // ここまでで照明サーチの契約中でないことを確認できた。これより後だけが
    // 顧客オブジェクトに書き込む。社名をcustomer.nameに反映し、初回の請求書・
    // 領収書の宛名を決済画面のカード名義ではなく社名にするための対応
    // (customer_updateは指定しない=既定のnever。Checkoutがカード名義で上書きするのを防ぐ)。
    //
    // 【他製品(KYノート等)の契約が生きている既存顧客は、決済完了後に反映を遅らせる】
    // (2026-12の修正)。hasAnyLiveOrPastDueは製品を問わず有効/支払い遅延中の契約が
    // 1つでもあるかどうか(照明サーチを解約済みでKYノートだけ契約中の人も対象になる)。
    // この場合、支払い前・本人確認なしの時点で他製品側の顧客名・metadataを書き換える
    // (新しい顧客を別に作る案は不採用。同じメールの顧客が2つになりログインできなく
    // なる恐れがあるため)。代わりにsubscription_data.metadataへ社名を乗せ、
    // api/stripe-webhook.jsが照明サーチの有効な契約を確認できてから反映する。
    // 有効/支払い遅延中の契約が無い既存顧客・新規顧客は、従来どおり即時に反映する
    // (初回の請求書の宛名が元の名前のままになる可能性はこの対象だけに限定され、許容する)。
    let resolvedCustomerId;
    let deferCompanyNameUpdate = false;
    if (customerId) {
      if (hasAnyLiveOrPastDue) {
        deferCompanyNameUpdate = true;
      } else {
        await stripe.customers.update(customerId, {
          name: normalizedCompanyName,
          metadata: { signup_company_name: normalizedCompanyName },
        });
      }
      resolvedCustomerId = customerId;
    } else {
      const createdCustomer = await stripe.customers.create({
        email: normalizedEmail,
        name: normalizedCompanyName,
        metadata: { signup_company_name: normalizedCompanyName },
      });
      resolvedCustomerId = createdCustomer.id;
      // 決済を完了しないまま放置された場合の掃除対象として登録する
      // (lib/signupCustomerCleanup.js。7日経っても契約が無ければ削除候補になる)。
      await registerPendingSignupCustomer(resolvedCustomerId);
    }

    // 「新規」= 照明サーチのPriceでの契約履歴が一度もない(解約済みも含む)。
    // 早期割引クーポンは新規申し込みのみ対象で、解約して申し込み直した人には
    // 当てない方針のため、ここで判定して以降の両方(クーポン・将来のキャンペーン判定)
    // から参照する。
    const isNewCustomer = historyCount === 0;

    // standard/proのみクーポン対象(ライトは方針上対象外)。新規でない(解約して
    // 申し込み直した)場合もクーポンを当てない。枠切れ・未設定ならdiscountsを付けない。
    const couponState = (plan !== 'light' && isNewCustomer) ? await fetchCouponState() : { available: false };
    const discounts = couponDiscounts(couponState.available);

    // 回数2倍キャンペーンの対象判定。「新規でスタンダード/プロに申し込んだ」ことは
    // 申し込み後のStripeのサブスクリプションのスナップショットだけからは判定できない
    // (items.dataは現在のPriceしか見えない)ため、この瞬間にしか分からない事実を
    // サブスクリプションのmetadataに刻む。以降の上限計算(lib/subscription.jsの
    // resolveCampaign2x)はこのフラグとsubscription.start_dateだけを見る。
    const isCampaignEligible =
      plan !== 'light' && isNewCustomer && isWithinCampaign2xSignupWindow(Date.now());

    // キャンペーン対象のときだけ、Stripeの決済画面(custom_text.submit)に
    // 「新規お申し込み特典：最初のXヶ月は検索回数が2倍（毎月Y回）になります」を
    // 出す。Yの算出に申し込み先PriceのmetadataのsearchLimitが要るため、対象の
    // ときだけ追加で1回 prices.retrieve する(対象外の大半の申し込みでは
    // この往復は発生しない)。無制限プラン(searchLimit: -1)は「2倍」という
    // 表現が成立しないため、その場合は文言自体を出さない
    // (lib/subscription.jsのresolveCampaign2xも無制限プランは2倍にしない)。
    let campaignSubmitMessage = null;
    if (isCampaignEligible) {
      const campaignPrice = await stripe.prices.retrieve(priceId);
      const { searchLimit } = planLimitsFromPrice(campaignPrice);
      if (Number.isInteger(searchLimit) && !isUnlimited(searchLimit)) {
        campaignSubmitMessage =
          `新規お申し込み特典：最初の${CAMPAIGN_2X_SIGNUP_MONTHS}ヶ月は検索回数が2倍` +
          `（毎月${searchLimit * 2}回）になります`;
      }
    }

    // サイトのURLを動的に取得（ローカル環境とVercel環境の両方に対応）
    const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
    const host = req.headers.host;
    const baseUrl = `${protocol}://${host}`;

    // サブスクリプションのmetadataへそのまま引き継がれる項目をまとめる
    // (Checkout完了後に実際に作られるサブスクリプションへ、Webhookを使わずに
    // 渡せるStripe Checkoutの標準機能)。回数2倍キャンペーンの対象フラグと、
    // 顧客名の反映を遅らせた場合の社名(app_signup_company_name、
    // api/stripe-webhook.jsが読む)を両方ここに乗せる。
    const subscriptionMetadata = {
      ...(isCampaignEligible ? { app_campaign_2x: 'true' } : {}),
      ...(deferCompanyNameUpdate ? { app_signup_company_name: normalizedCompanyName } : {}),
    };

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      // 顧客は上で確定済み(既存ならupdate、無ければcreate)。customer_emailは使わない
      // (customer_emailを使うとCheckout自身が新規Customerを作ってしまい、社名を
      // 先にcustomer.nameへ入れておく今回の対応と衝突する)。
      customer: resolvedCustomerId,
      line_items: [{ price: priceId, quantity: 1 }],
      ...(discounts ? { discounts } : {}),
      ...(Object.keys(subscriptionMetadata).length > 0 ? { subscription_data: { metadata: subscriptionMetadata } } : {}),
      // 利用規約への同意を必須にする。Stripeダッシュボード(設定 > 契約条件)に
      // 利用規約URLを登録していないとこのセッション作成自体がエラーになる。
      // このURLはStripe側の設定項目でコードからは組み立てられないため、
      // ドメインを変更した場合はダッシュボード側を手動で差し替えること
      // (下のcustom_textのプライバシーポリシーURLはbaseUrlから動的に組み立てているため
      // 手動差し替え不要だが、こちらは対象外)。同意結果は完了後のセッションの
      // consent.terms_of_service に残り、lib/legalConsent.js の
      // detectAndRecordCheckoutConsent() がログイン時にそれを検出してtos:{email}へ
      // 記録する(このファイル側では何も保存しない)。
      consent_collection: { terms_of_service: 'required' },
      // custom_textはMarkdownのリンク記法(https://stripe.com/docs/payments/checkout/customization/policies)
      // に対応しているため、リンクテキストとして表示させる。
      //
      // submitは決済確定ボタンのそばに表示される別枠(terms_of_service_acceptanceとは
      // 独立したフィールド)で、キャンペーン対象のときだけここに案内を追加する。
      // 利用規約の同意文言とは表示位置が別なので干渉しない。
      custom_text: {
        terms_of_service_acceptance: {
          message: `[利用規約](${baseUrl}/terms.html)および[プライバシーポリシー](${baseUrl}/privacy.html)（外国にある第三者への個人情報の提供を含みます）に同意します`,
        },
        ...(campaignSubmitMessage ? { submit: { message: campaignSubmitMessage } } : {}),
      },
      success_url: `${baseUrl}/?checkout=success`,
      cancel_url: `${baseUrl}/?checkout=cancel`,
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('[checkout] 新規申し込みのCheckoutセッション作成に失敗しました:', err);
    return res.status(500).json({ error: 'internal_error', message: '決済画面の生成に失敗しました' });
  } finally {
    await releaseSignupCustomerLock(lockKey);
  }
}
