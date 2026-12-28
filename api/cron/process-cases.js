// api/cron/process-cases.js
// 日次で実行するバッチ処理。
//   1. 承認待ち/承認済みのまま AUTO_LOSE_GRACE_DAYS 日動きがない案件を
//      自動的に「失注・キャンセル」にする
//   2. 完了/失注・キャンセルになってから retentionDays 日を超えた案件を
//      自動的にアーカイブ(非表示)にする
//   3. 解約(契約終了)から6か月経ったオーナーのデータを全削除する
//      (lib/ownerDeletion.js。当時はVercel HobbyのFunction数上限12/12のため
//      新規APIエンドポイントを作れず既存cronへ統合した。2026-11-01にProへ
//      移行しこの上限は無くなったが、構成はそのまま変えていない)
//   4. 未決済の申し込みで作られたStripe顧客を、7日経っても契約が無ければ掃除する
//      (lib/signupCustomerCleanup.js)
//   5. 会員番号の採番(保険)と合わせて、ウェルカムメールの送信保険も行う
//      (lib/welcomeEmail.js。Webhookが届かなかった/送信に失敗した場合の再試行)
//   6. 経営統計(lib/contractStats.js)の「現在有効」SETの保険(バックフィル・
//      取りこぼしの除去)。ステップ5と同じcandidatesを使い回す
//   7. 経営統計の週次レポート(lib/statsWeeklyEmail.js)。JST月曜だけ動く
//
// 【2で見るのは案件に焼き込まれた retentionDays だけ】所有者のプランは引かない。
// 走査対象は全アカウントの完了/失注案件なので、ここでプランを引くと案件数だけ
// Stripe/Redisへの問い合わせが発生する。また「完了にした時点のプランの保持期間」で
// 判定したいので、あとからプランを変更しても既に確定した案件の期限は動かさない。
// 焼き込みは lib/cases.js のステータス変更時に行う。
//
// vercel.json の crons 設定で毎日1回叩く。Vercel Cron以外からの
// 呼び出しは CRON_SECRET で拒否する（Vercel環境変数への追加が必要）。

// 【Stripeへの依存について】lib/cases.js が UNLIMITED / isUnlimited() のために
// lib/subscription.js を読むため、このcronもStripeクライアントの生成を巻き込む
// （subscription.js はトップレベルで Stripe() を生成し、キーが無いと構築時点で落ちる）。
// D-2ではステップ1で所有者のプランを実際に引くので、この依存は意図的なものになった。
// ステップ2(自動アーカイブ)はプランを引かない。理由は下のコメント参照。
import {
  STATUS,
  GLOBAL_OPEN_KEY,
  GLOBAL_TERMINAL_KEY,
  getCase,
  updateCaseStatus,
  archiveCase,
} from '../../lib/cases';
import { AUTO_LOSE_GRACE_DAYS, DAY_MS } from '../../lib/planLimits';
import {
  isUnlimited,
  getSubscriptionStateCached,
  OWNER_STATUS,
  resolveAutoLoseRetentionDays,
  getLightPlanRetentionDaysFallback,
  stripe,
  getLightingSearchPriceIds,
  LIVE_STATUSES,
} from '../../lib/subscription';
import { redis, redisKey } from '../../lib/redis';
import {
  discoverAndScheduleOwnerDeletions,
  processDueOwnerDeletions,
  warnIfOwnerDeletionPreviewGraceEnabled,
  discoverAndScheduleTrialDeletions,
  processDueTrialDeletions,
} from '../../lib/ownerDeletion';
import { processPendingSignupCustomers } from '../../lib/signupCustomerCleanup';
import { assignMemberNoIfMissing, getMemberNo } from '../../lib/memberNo';
import { maybeSendWelcomeEmail, welcomeEmailSentKey } from '../../lib/welcomeEmail';
import { CONTRACT_STATUS_ACTIVE_KEY, reconcileActiveSet } from '../../lib/contractStats';
import { runWeeklyStatsEmail } from '../../lib/statsWeeklyEmail';
import { TRIAL_INDEX_KEY, TRIAL_RETENTION_DAYS, isConfirmedTrialUser } from '../../lib/trial';
import { convertTrialIfEligible } from '../../lib/trialStats';

export default async function handler(req, res) {
  // CRON_SECRET が未設定/空文字だと、比較対象の期待値が文字列
  // "Bearer undefined" に固定され、その文字列を送れば誰でも通ってしまう。
  // 環境変数が消えたときに「認証なし」側へ倒れるのを避けるため、
  // secret が無ければ比較する前に必ず401にする。
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[cron/process-cases] CRON_SECRET が未設定のため、リクエストを拒否しました');
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }
  if (req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }

  const now = Date.now();
  const results = {
    autoLost: [],
    deferred: [],   // プランを引けず、自動失注を次回に見送った案件
    archived: [],
    pruned: [],     // 実体が無いのにZSETに残っていた残骸（掃除した）
    // 「保持期間が不明」と「無期限で期限が来ない」は意味が違うので分けて数える。
    // noRetention は焼き込み(D-2)導入前に確定した案件の残数＝移行状況の指標で、
    // 時間とともに減っていくはずのもの。unlimited は無制限プランの正常な状態で、
    // ずっと残り続けるのが正しい。同じ数字に混ぜると前者の異常を後者が覆い隠す。
    skipped: { noRetention: 0, unlimited: 0 },
    errors: [],
  };

  // --- 1. 自動失注化 -------------------------------------------------
  // 失注・キャンセルは終了ステータスなので、ここでも retentionDays の焼き込みが要る。
  // 焼き込む値は所有者のプラン由来だが、対象は「30日動きがない案件」で日次では数件
  // （多くの日は0件）。所有者ごとにまとめて1回だけ引けば、Stripeへの往復はほぼ発生
  // しない(getSubscriptionStateCached はRedisに1時間キャッシュする)。
  // ステップ2でプランを引かない理由とは条件が違う（詳細はステップ2のコメント参照）。
  const loseThreshold = now - AUTO_LOSE_GRACE_DAYS * DAY_MS;
  const openCandidates = await redis.zrange(GLOBAL_OPEN_KEY, 0, loseThreshold, {
    byScore: true,
  });

  // 所有者ごとにグルーピング（同じ所有者で複数件あってもプラン取得は1回）
  const byOwner = new Map();
  for (const caseId of openCandidates) {
    try {
      const record = await getCase(caseId);
      if (!record) {
        // 案件の実体が無いのにZSETに残っている＝不整合の残骸。deleteCase()は
        // 両方消すので通常は発生しないが、途中で失敗した場合などに残りうる。
        // 放置すると毎回getCaseされ続けるので、ここで掃除する。
        await redis.zrem(GLOBAL_OPEN_KEY, caseId);
        results.pruned.push(caseId);
        continue;
      }
      if (!byOwner.has(record.email)) byOwner.set(record.email, []);
      byOwner.get(record.email).push(caseId);
    } catch (err) {
      console.error('[cron/process-cases] auto-lose lookup failed', caseId, err);
      results.errors.push({ caseId, step: 'auto-lose', message: err.message });
    }
  }

  // 解約済み/顧客なしの所有者向けフォールバック(ライトプランのretention_days)。
  // この実行で最初に必要になった時点で1回だけStripeに問い合わせ、以降は使い回す
  // （lib/subscription.js の getLightPlanRetentionDaysFallback() のコメント参照）。
  let lightRetentionDaysFallback = null;

  for (const [email, caseIds] of byOwner) {
    let retentionDays;
    try {
      // 【お試し中はgetSubscriptionStateCached()を呼ばない(工程11)】お試しユーザーは
      // Stripe顧客を持たないため、呼べば必ずNO_CUSTOMER(active:false)として1時間の
      // サブスク状態キャッシュ(subcheck:*)に書き込んでしまう。このキャッシュは
      // api/_auth.jsのauthenticate()等、ログイン後の通常リクエストとも共有している
      // ため、ここでキャッシュした直後に契約(convert)されると、最大1時間その
      // 事実が反映されず「契約なし」のまま扱われてしまう。お試しの保持期間は
      // Stripeの契約内容に関係なく固定(lib/trial.jsのTRIAL_RETENTION_DAYS=30日)
      // なので、そもそも問い合わせる必要が無い。
      if (await isConfirmedTrialUser(email)) {
        retentionDays = TRIAL_RETENTION_DAYS;
        // 以降の判定(degraded・CANCELED/NO_CUSTOMER等)は不要。下の共通の更新ループへ
        // そのまま進む(非お試しの経路と同じ、重複したcase更新コードは書かない)。
      } else {
        const { limits, degraded, status, lastPlanLimits } = await getSubscriptionStateCached(email);
        if (degraded) {
          // Stripeに聞けなかっただけで、本当に無制限とは限らない。ここで既定値(-1)を
          // 焼き込むと「二度とアーカイブされない案件」が恒久的に残るため、ステータス
          // 変更ごと見送って次回のcronに回す（案件は開いたままなので実害はない）。
          console.warn(
            `[cron/process-cases] ${email} のプランを取得できなかったため、` +
              `自動失注を見送りました（対象 ${caseIds.length} 件）。次回のcronで再試行します。`
          );
          results.deferred.push(...caseIds);
          continue;
        }

        // 解約済み/顧客なしのときだけ、ライトプランの予備値を(1回だけ)取得しておく。
        // 有効な契約者・支払い遅延中・管理者はresolveAutoLoseRetentionDays()内で
        // state.limits.retentionDaysをそのまま使うため、ここには来ない。
        if (status === OWNER_STATUS.CANCELED || status === OWNER_STATUS.NO_CUSTOMER) {
          if (lightRetentionDaysFallback === null) {
            lightRetentionDaysFallback = await getLightPlanRetentionDaysFallback();
          }
        }

        retentionDays = await resolveAutoLoseRetentionDays(
          { status, limits, lastPlanLimits },
          { fallbackRetentionDays: lightRetentionDaysFallback }
        );
      }
    } catch (err) {
      console.error('[cron/process-cases] plan lookup failed', email, err);
      results.errors.push({ email, step: 'plan-lookup', message: err.message });
      results.deferred.push(...caseIds);
      continue;
    }

    for (const caseId of caseIds) {
      try {
        await updateCaseStatus(caseId, STATUS.LOST, 'auto', { retentionDays });
        results.autoLost.push(caseId);
      } catch (err) {
        console.error('[cron/process-cases] auto-lose failed', caseId, err);
        results.errors.push({ caseId, step: 'auto-lose', message: err.message });
      }
    }
  }

  // --- 2. 自動アーカイブ化 -------------------------------------------
  // 【ここでは絶対にプランを引かない】ステップ1と扱いが違う理由:
  //   ステップ1の対象は「30日動きがない案件」で日次では数件（多くの日は0件）。
  //   ステップ2の対象は全アカウントにまたがり、しかも保持期間が切れた案件が同じ日に
  //   まとまって期限を迎えることがある（同じ日に完了した案件は同じ日に期限が来る）。
  //   ここで所有者を引くと、その日の対象件数に比例して問い合わせが増える。
  //   加えて「完了にした時点のプランの保持期間」で判定したいので、後からプランを
  //   変更しても確定済み案件の期限は動かさない。判定材料は案件へ焼き込んだ
  //   retentionDays だけにする。
  //
  // cases:terminal のスコアはアーカイブ予定時刻(statusUpdatedAt + retentionDays日)
  // なので、zrange(0, now) で期限が来たものだけが返る。無期限の案件と保持期間が
  // 不明な案件はそもそも登録されない。
  //
  // ただしD-2より前に確定した案件は、スコアが statusUpdatedAt（旧仕様）のまま
  // 入っている。新しい意味では「とっくに期限到来」と解釈されて毎回候補に挙がるが、
  // retentionDays を持たないので下の noRetention で弾かれる。ここが唯一の防壁。
  const terminalCandidates = await redis.zrange(GLOBAL_TERMINAL_KEY, 0, now, {
    byScore: true,
  });

  for (const caseId of terminalCandidates) {
    try {
      const record = await getCase(caseId);
      // 実体が消えている（物理削除済みなど）ZSETの残骸。ステップ1と同じく掃除する
      if (!record) {
        await redis.zrem(GLOBAL_TERMINAL_KEY, caseId);
        results.pruned.push(caseId);
        continue;
      }

      const { retentionDays } = record;

      // retentionDays を持たない案件はアーカイブ対象外。ここを「値が無い＝0日」と
      // 解釈すると完了/失注の案件が一斉に非表示になる。フィールドを持つのは
      // 焼き込み導入後に完了/失注へ遷移した案件だけで、それ以前の既存案件と、
      // 焼き込みを入れる前のデプロイで確定した案件はすべて undefined になる。
      // フォールバック値は入れず、明示的にスキップする。
      if (!Number.isInteger(retentionDays)) {
        results.skipped.noRetention++;
        continue;
      }

      // -1 は無制限。期限が来ないので何もしない。
      // （スコアの計算対象外なので通常はZSETに入っていないが、旧スコアのまま残って
      //   いる案件が無期限で再確定された場合などに備えてここでも弾く）
      if (isUnlimited(retentionDays)) {
        results.skipped.unlimited++;
        continue;
      }

      // 安全網。スコアは書き込み時点の予定時刻なので、焼き込んだ retentionDays を
      // あとから変えた場合や、旧スコアのまま残っている案件では実際の期限とズレうる。
      // レコード側を正としてもう一度判定する（スコアはあくまで走査を絞るための索引）。
      // statusUpdatedAt は完了/失注に確定した時刻。
      if (record.statusUpdatedAt > now - retentionDays * DAY_MS) continue;

      await archiveCase(caseId);
      results.archived.push(caseId);
    } catch (err) {
      console.error('[cron/process-cases] auto-archive failed', caseId, err);
      results.errors.push({ caseId, step: 'auto-archive', message: err.message });
    }
  }

  // --- 3. 解約から6か月後の自動削除 -----------------------------------
  // lib/ownerDeletion.js のコメント参照。ステップ1・2の案件処理とは独立した
  // オーナー単位の処理で、失敗してもステップ1・2の結果には影響させない
  // (try/catchで個別に囲み、失敗してもcron全体は200を返す)。
  try {
    warnIfOwnerDeletionPreviewGraceEnabled();
    const discovered = await discoverAndScheduleOwnerDeletions();
    const processed = await processDueOwnerDeletions({ now });
    results.ownerDeletion = {
      scheduled: discovered.scheduled,
      canceled: processed.canceled,
      postponed: processed.postponed,
      deleted: processed.deleted,
      dryRunTargets: processed.dryRunTargets,
      errors: [...discovered.errors, ...processed.errors],
    };
  } catch (err) {
    console.error('[cron/process-cases] owner-deletion failed', err);
    results.errors.push({ step: 'owner-deletion', message: err.message });
  }

  // --- 3b. 無料お試し専用の削除(契約に至らなかった人、工程10) ------------
  // ステップ3(owner-deletion)とは別の予定(TRIAL_DELETION_SCHEDULE_KEY、
  // 起点=trial:{email}.confirmedAt)を使う。lib/ownerDeletion.jsのコメント参照。
  try {
    const discovered = await discoverAndScheduleTrialDeletions();
    const processed = await processDueTrialDeletions({ now });
    results.trialDeletion = {
      scheduled: discovered.scheduled,
      canceled: [...discovered.canceled, ...processed.canceled],
      deleted: processed.deleted,
      dryRunTargets: processed.dryRunTargets,
      errors: [...discovered.errors, ...processed.errors],
    };
  } catch (err) {
    console.error('[cron/process-cases] trial-deletion failed', err);
    results.errors.push({ step: 'trial-deletion', message: err.message });
  }

  // --- 4. 未決済の申し込みで作られたStripe顧客の掃除 -------------------
  // lib/signupCustomerCleanup.js のコメント参照。ステップ1〜3とは独立した処理で、
  // 失敗してもここまでの結果には影響させない。
  try {
    const cleaned = await processPendingSignupCustomers({ now });
    results.signupCustomerCleanup = cleaned;
  } catch (err) {
    console.error('[cron/process-cases] signup-customer-cleanup failed', err);
    results.errors.push({ step: 'signup-customer-cleanup', message: err.message });
  }

  // --- 5. 会員番号の採番(保険) ----------------------------------------
  // Webhook(api/stripe-webhook.js)・ログイン時フォールバック(api/login.js)で
  // 既に付いているはずだが、両方が届かなかった場合の保険として、照明サーチの
  // 3Priceの有効なサブスクを申し込み順(start_date昇順)で走査し、未採番また
  // ずれているものだけ発番・修復する。
  //
  // 【ステータスをLIVE_STATUSES(active/trialing)にする理由】ログイン可否判定
  // (lib/subscription.jsのgetActiveSubscriptionWithItem)が「有効」とみなす定義と
  // 揃える。現状trialingの契約は作っていないが、将来トライアル期間を設定した
  // 場合に、この保険だけ対象から漏れる(Webhook/ログインは既にLIVE_STATUSESで
  // 判定しているため漏れない)事故を防ぐ。Stripeのstatusフィルタは1値しか
  // 渡せないため、Price×ステータスの組ごとに個別に問い合わせる(status:'all'に
  // すると解約済み等の履歴も全部返ってきてしまい、契約者が増えるほど無駄に
  // 大きくなるため避ける)。
  //
  // 【全件取得】limit:100は1ページあたりの件数で、100件を超えても
  // autoPagingToArray()が続きのページを自動で取得する(Stripe SDKの機能)。
  // 上限はlimitオプションで安全装置として10000に設定(実運用でここに達することは
  // 想定していない)。
  results.memberNo = { checked: 0, errors: [] };
  // 自社情報の社名(company:{email}.name)のStripe同期(保険)。会員番号の採番と
  // 同じcandidates(照明サーチの有効な契約者)を使い回すため、Stripeへの追加往復は
  // 発生しない(customerオブジェクトは既にexpand/retrieve済み)。
  results.companyNameSync = { checked: 0, synced: 0, errors: [] };
  // ウェルカムメールの送信保険(lib/welcomeEmail.js)。会員番号の採番と同じ
  // candidatesを使い回すため、Stripeへの追加往復は発生しない。
  results.welcomeEmail = { checked: 0, sent: 0, errors: [] };
  try {
    const priceIds = [...getLightingSearchPriceIds()];
    const candidates = [];
    for (const priceId of priceIds) {
      for (const status of LIVE_STATUSES) {
        const subs = await stripe.subscriptions
          .list({ price: priceId, status, limit: 100, expand: ['data.customer'] })
          .autoPagingToArray({ limit: 10000 });
        candidates.push(...subs);
      }
    }
    candidates.sort((a, b) => (a.start_date || 0) - (b.start_date || 0));

    const seenCustomerIds = new Set();
    // 経営統計(lib/contractStats.js)の「現在有効」SETの保険(ステップ6)用。
    // このcron実行で「現在有効」と確認できたメールアドレスを集め、ループの後で
    // reconcileActiveSet()に渡す(SETに残り続けている取りこぼしを除去するため)。
    const seenEmails = new Set();
    for (const sub of candidates) {
      const customerRef = sub.customer;
      const customerId = typeof customerRef === 'string' ? customerRef : customerRef?.id;
      if (!customerId || seenCustomerIds.has(customerId)) continue;
      seenCustomerIds.add(customerId);

      // expandが効いていれば(通常はこちら)、customerオブジェクトから
      // email・metadataの両方が1回のsubscriptions.listだけで手に入る。
      // 効いていない場合だけ、customers.retrieve()で両方まとめて取り直す。
      // customerNameは会員番号採番(保険)では使わないが、自社情報の社名同期(保険)が
      // Stripeへ追加で往復しなくて済むよう、同じexpand/retrieveの結果からここで
      // 一緒に取り出しておく。
      let email = typeof customerRef === 'object' ? customerRef.email : null;
      let stripeNo = typeof customerRef === 'object' ? (customerRef.metadata?.ls_member_no || null) : null;
      let customerName = typeof customerRef === 'object' ? (customerRef.name || null) : null;
      if (!email) {
        try {
          const customer = await stripe.customers.retrieve(customerId);
          email = customer?.email;
          stripeNo = customer?.metadata?.ls_member_no || null;
          customerName = customer?.name || null;
        } catch (err) {
          console.error(`[cron/process-cases] customer(${customerId})の取得に失敗しました:`, err);
          results.memberNo.errors.push({ customerId, step: 'member-no-customer', message: err.message });
          continue;
        }
      }
      if (!email) continue;

      seenEmails.add(email);
      // 経営統計(lib/contractStats.js)の「現在有効」SETへの追加(ステップ6の
      // バックフィル本体)。candidatesは既にStripeから取得済みのため、追加の
      // Stripe往復は発生しない。
      await redis.sadd(CONTRACT_STATUS_ACTIVE_KEY, email);

      // 自社情報(company:{email})の社名をStripe顧客のcustomer.nameに同期する(保険)。
      // api/company.jsの保存時に即時反映されるはずだが、既に自社情報を登録済みの
      // 契約者(機能追加前からの既存データ)には、次に自社情報を保存するまで反映され
      // ないため、その保険としてここで1日1回確認する。キーの組み立てはapi/company.js
      // と同じredisKey('company', email)を使う(Preview接頭辞の扱いも揃う)。
      // 会員番号の採番ロジック(上記)には影響させないよう、独立したtry/catchにする
      // (失敗しても後続の会員番号処理・次の契約者の処理は続ける)。
      try {
        const company = await redis.get(redisKey('company', email));
        results.companyNameSync.checked++;
        if (company?.name && company.name !== customerName) {
          await stripe.customers.update(customerId, { name: company.name });
          results.companyNameSync.synced++;
        }
      } catch (err) {
        console.error(`[cron/process-cases] ${email} の自社情報のStripe同期(保険)に失敗しました:`, err);
        results.companyNameSync.errors.push({ email, step: 'company-name-sync', message: err.message });
      }

      try {
        // RedisとStripeの両方に番号があり、かつ一致していれば既に同期済み。
        // assignMemberNoIfMissing()(Stripeへの往復3回)を呼ばずに済ませる。
        const redisNo = await getMemberNo(email);
        if (redisNo && stripeNo && redisNo === stripeNo) {
          results.memberNo.checked++;
        } else {
          await assignMemberNoIfMissing(email);
          results.memberNo.checked++;
        }
      } catch (err) {
        console.error(`[cron/process-cases] ${email} の会員番号採番(保険)に失敗しました:`, err);
        results.memberNo.errors.push({ email, step: 'member-no', message: err.message });
      }

      // ウェルカムメールの送信保険(lib/welcomeEmail.js)。会員番号の採番(上記)の
      // あとに行う。独立したtry/catchにして、失敗しても次の契約者の処理は続ける。
      //
      // 【送信済みフラグを先に見る】maybeSendWelcomeEmail()は呼ぶたびにStripeへ
      // 契約を取り直すため、送信済みの契約者にも毎日Stripeへ問い合わせてしまう
      // (2026-11-02の「cronのStripe問い合わせを減らす」方針と食い違う)。候補一覧
      // (candidates、ここのsub)が既に持つsubscription.id(sub.id)でフラグだけを
      // 先に確認し、無い場合だけmaybeSendWelcomeEmail()を呼ぶ。
      try {
        results.welcomeEmail.checked++;
        const alreadySent = await redis.get(welcomeEmailSentKey(sub.id));
        if (!alreadySent) {
          const result = await maybeSendWelcomeEmail(email);
          if (result.sent) results.welcomeEmail.sent++;
        }
      } catch (err) {
        console.error(`[cron/process-cases] ${email} のウェルカムメール送信確認(保険)に失敗しました:`, err);
        results.welcomeEmail.errors.push({ email, step: 'welcome-email', message: err.message });
      }
    }

    // --- 6. 経営統計「現在有効」SETの保険(取りこぼしの除去) -----------
    // Webhook(customer.subscription.deleted等)が届かず、既に有効でなくなった
    // 契約がSETに残り続けるのを防ぐ。今回のcandidatesに出てこなかった
    // メールアドレスだけをSREMする(追加のStripe往復は発生しない)。
    try {
      const reconciled = await reconcileActiveSet(seenEmails);
      results.contractStatusReconcile = reconciled;
    } catch (err) {
      console.error('[cron/process-cases] 経営統計の「現在有効」SETの保険に失敗しました:', err);
      results.errors.push({ step: 'contract-status-reconcile', message: err.message });
    }

    // --- 6b. 無料お試しから契約への切り替えの保険(工程9、決定事項5・6) ---
    // Webhook・申し込み完了の戻り先(api/trial-convert.js)が取りこぼした場合の
    // 保険。trial:indexに登録されている(確認メール送信済み以降の)メールアドレスを
    // 1人ずつStripeに問い合わせるのではなく、このcronが既に取得済みのcandidates
    // (seenEmails、照明サーチの有効な契約者)と照合するだけにする(追加のStripe
    // 往復は発生しない)。convertTrialIfEligible()はべき等なので、Webhook・
    // 戻り先と重複して呼んでもtrial:{email}の状態・集計は1回しか変化しない。
    results.trialConvert = { checked: 0, converted: 0, errors: [] };
    try {
      const trialEmails = await redis.smembers(TRIAL_INDEX_KEY);
      for (const email of trialEmails) {
        if (!seenEmails.has(email)) continue;
        results.trialConvert.checked++;
        try {
          const record = await convertTrialIfEligible(email);
          if (record) results.trialConvert.converted++;
        } catch (err) {
          console.error(`[cron/process-cases] ${email} のお試しから契約への切り替えに失敗しました:`, err);
          results.trialConvert.errors.push({ email, step: 'trial-convert', message: err.message });
        }
      }
    } catch (err) {
      console.error('[cron/process-cases] trial:indexの取得に失敗しました:', err);
      results.trialConvert.errors.push({ step: 'trial-convert-list', message: err.message });
    }
  } catch (err) {
    console.error('[cron/process-cases] 会員番号採番(保険)のサブスク一覧取得に失敗しました:', err);
    results.memberNo.errors.push({ step: 'member-no-list', message: err.message });
    results.companyNameSync.errors.push({ step: 'company-name-sync-list', message: err.message });
    results.welcomeEmail.errors.push({ step: 'welcome-email-list', message: err.message });
  }

  // --- 7. 経営統計の週次レポート ---------------------------------------
  // lib/statsWeeklyEmail.js のコメント参照。JST月曜以外は何もしない。
  // ステップ1〜6とは独立した処理で、失敗してもここまでの結果には影響させない。
  // 宛先ごとの成否・エラーはresults.weeklyStatsEmailにそのまま残し、Vercelの
  // Logsで確認できるようにする。
  try {
    results.weeklyStatsEmail = await runWeeklyStatsEmail({ now });
  } catch (err) {
    console.error('[cron/process-cases] 経営統計の週次レポートに失敗しました:', err);
    results.errors.push({ step: 'weekly-stats-email', message: err.message });
  }

  return res.status(200).json(results);
}
