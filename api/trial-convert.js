// api/trial-convert.js
// 無料お試しユーザーが新規お申し込み(Stripe Checkout)から戻ってきたときに叩く
// エンドポイント(工程9、決定事項5・6)。
//
// 【なぜWebhookだけに頼らないか】Webhookの到達は非同期で、戻ってきた直後は
// まだ届いていないことがある。セッションで本人を確認し、Stripeの最新状態
// (checkActiveSubscriptionLive()、キャッシュは経由しない)を直接確かめてから
// trial:{email}をconvertedにすることで、戻り先の画面がすぐに「契約後」の
// 状態(検索5回ではなく契約プランの回数)を表示できるようにする。
//
// 【未決済なら何も変えない】Checkoutをキャンセルした・3Dセキュア確認待ちなどで
// まだ照明サーチの有効な契約が確認できない場合は、trial:{email}はpending/
// confirmedのまま変更しない(確定を急がない。Webhook・日次cronが後から拾う)。
//
// 【何度呼ばれても安全】lib/trialStats.jsのconvertTrialIfEligible()が
// markTrialConverted()のべき等性に乗っているため、Webhook・日次cronと重複して
// 呼ばれても trial:{email} の状態・集計はどちらも1回しか変化しない(決定事項)。
//
// 必要な環境変数: SESSION_SECRET（requireAuth経由）。

import { requireAuth } from './_auth';
import { checkActiveSubscriptionLive, invalidateSubscriptionCache } from '../lib/subscription';
import { convertTrialIfEligible } from '../lib/trialStats';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const email = await requireAuth(req, res);
  if (!email) return; // requireAuth内で既に401/500レスポンス済み

  let state;
  try {
    state = await checkActiveSubscriptionLive(email);
  } catch (err) {
    console.error(`[trial-convert] ${email} の契約状態確認に失敗しました:`, err);
    return res.status(503).json({
      error: 'TRIAL_CONVERT_UNAVAILABLE',
      message: 'ただいま確認処理が混み合っています。しばらく時間をおいて再度お試しください',
    });
  }

  if (!state.active) {
    // 未決済・確認待ち等。trial:{email}は変更しない(Webhook・日次cronに委ねる)。
    return res.status(200).json({ converted: false });
  }

  try {
    await invalidateSubscriptionCache(email);
  } catch (err) {
    console.error(`[trial-convert] ${email} のサブスク状態キャッシュ破棄に失敗しました:`, err);
  }

  try {
    await convertTrialIfEligible(email);
  } catch (err) {
    console.error(`[trial-convert] ${email} のお試しから契約への切り替えに失敗しました:`, err);
    return res.status(503).json({
      error: 'TRIAL_CONVERT_UNAVAILABLE',
      message: 'ただいま確認処理が混み合っています。しばらく時間をおいて再度お試しください',
    });
  }

  return res.status(200).json({ converted: true, plan: state.limits.plan });
}
