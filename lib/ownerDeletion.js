// lib/ownerDeletion.js
// 「解約から6か月後の自動削除」。api/cron/process-cases.js のステップ3から呼ばれる
// (当時はVercel HobbyプランのFunction数上限12/12のため新規APIエンドポイントを
// 作れず、既存cronへ統合した。2026-11-01にProへ移行しこの上限自体は無くなったが、
// 構成はそのまま変えていない)。
//
// 【全体の流れ(2パス)】
//   discoverAndScheduleOwnerDeletions() ... 新規解約オーナーの発見。company:*・tos:*を
//     SCANして全オーナーを列挙し、まだ owner-deletion:schedule に登録されていない
//     オーナーだけ Stripe状態を確認する(登録済みオーナーは問い合わせない＝
//     「以降は期日が来た人だけ確認し直す」という決定Fを満たし、毎日全員分の
//     Stripe往復が積み上がるのを防ぐ)。解約済み/顧客なしなら削除予定日を登録する。
//   processDueOwnerDeletions() ... 期日が来たオーナーの処理。削除直前にキャッシュを
//     通さずStripeへ直接、かつ同一メールの全顧客を再確認する(決定E)。
//       - 有効/支払い遅延中の契約が見つかった → 再契約とみなし予定を取り消す
//       - 契約終了時刻が更新されていた(再契約→再解約) → その時刻+6か月へ
//         予定日を書き直して先送りする(削除しない・取り消しもしない)
//       - それ以外(期日到来・解約継続) → 削除(ドライラン時は対象を記録するだけ)
//
// 【Redisキー】
//   owner-deletion:schedule ... ZSET。member=email, score=削除予定時刻(ms epoch)。
//     TTLなし(cases:open/cases:terminalと同じ設計。取り消し時にzrem、削除完了時にも
//     zremする)。起点・理由などのメタデータは別キーに永続化せず、登録・更新のたびに
//     console.logへ出す(cases:terminalも案件本体を読み直すだけで専用メタを
//     持たないのと同じ方針)。

import { redis, redisKey } from './redis';
import { isAdminEmail } from './adminEmails';
import {
  getSubscriptionStateCached,
  checkActiveSubscriptionLive,
  resolveOwnerDeletionRecheck,
  listStripeCustomerIdsByEmail,
  OWNER_STATUS,
  stripe,
} from './subscription';
import { deleteCase, visibleKey, activeKey, archivedKey } from './cases';
import { listPasskeys } from './passkeyStore';
import { extractEmailFromCompanyKey } from './companyStats';
import { extractEmailFromTosKey } from './legalConsent';
import { del as deleteBlob } from '@vercel/blob';
import { addCalendarMonthsJST } from './dateMath';
import { TRIAL_INDEX_KEY, isConfirmedTrialUser, getTrialRecord, trialCanonicalKey } from './trial';
import { convertTrialIfEligible } from './trialStats';

export const OWNER_DELETION_SCHEDULE_KEY = redisKey('owner-deletion', 'schedule');

// 無料お試し(工程9/工程10)専用の削除予定ZSET。owner-deletion:scheduleと分けている
// 理由は、起点が違うため(契約終了時刻ではなくtrial:{email}.confirmedAt)。
// confirmed(お試し開始)のまま契約に至らなかった人だけがここに乗る。converted
// (契約した)人はStripe契約を持つ通常のオーナーとして owner-deletion:schedule 側
// (起点=実際の契約終了時刻)に委ねる。
export const TRIAL_DELETION_SCHEDULE_KEY = redisKey('trial-deletion', 'schedule');

// 利用規約第6条「解約日から6か月」に合わせる。暦月で加算する(addCalendarMonthsJST()参照)。
export const OWNER_DELETION_RETENTION_MONTHS = 6;

// 1回のcron実行で実削除(ドライランでの対象記録を含む)まで進めるオーナー数の上限。
// 期日到来のオーナーがこれを超える日があっても、超過分は翌日以降のcronへ持ち越す
// (「取り消し」「先送り」の判定だけの軽い処理は上限に含めない。重いのは
// 案件・Blobまで含めた削除本体のため)。
export const MAX_OWNER_DELETIONS_PER_RUN = 10;

/**
 * 解約から自動削除までのドライラン切り替え。'false'という文字列と厳密一致した
 * ときだけ実削除にする(CRON_SECRETの「falsyなら安全側」とは対称的に、
 * こちらは「明示的にfalseでなければ安全側」。未設定・'true'・誤字は全てドライラン)。
 * 本番でこの機能を有効化する初期値は必ずドライランにする(決定C)。
 */
export function isOwnerDeletionDryRun() {
  return process.env.OWNER_DELETION_DRY_RUN !== 'false';
}

/**
 * Preview環境限定の実機確認用の猶予期間短縮(分)。暦6か月では確認に半年待たされる
 * ため、Previewでだけ「契約終了(NO_CUSTOMERは検知時刻)＋N分」に短縮できる。
 *
 * 【VERCEL_ENV==='preview'のときだけ読む】production/development/未設定では
 * 値が入っていても完全に無視する(誤って本番用の環境変数に設定してしまっても
 * 本番の6か月保持には一切影響しない設計にするため)。
 * 【正の整数のみ】0・負数・小数・数字以外はすべて無視してnullを返す
 * (無視した場合のフォールバックはresolveOwnerDeletionTargetDate()の暦6か月)。
 *
 * @returns {number|null}
 */
export function getOwnerDeletionPreviewGraceMinutes() {
  if (process.env.VERCEL_ENV !== 'preview') return null;

  const raw = process.env.OWNER_DELETION_PREVIEW_GRACE_MINUTES;
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null; // 負数(-)・小数(.)・数字以外を弾く

  const value = Number(trimmed);
  return value > 0 ? value : null; // 0は無視
}

/**
 * 削除予定日(ms epoch)を計算する。起点(originMs)は契約終了時刻、または
 * NO_CUSTOMER時は検知時刻。Preview環境でOWNER_DELETION_PREVIEW_GRACE_MINUTESが
 * 有効なときだけ暦6か月の代わりにその分数を使う(discoverAndScheduleOwnerDeletions()の
 * 新規登録、processDueOwnerDeletions()の先送り再計算の両方から呼ぶ)。
 */
function resolveOwnerDeletionTargetDate(originMs) {
  const previewGraceMinutes = getOwnerDeletionPreviewGraceMinutes();
  if (previewGraceMinutes !== null) {
    return originMs + previewGraceMinutes * 60 * 1000;
  }
  return addCalendarMonthsJST(originMs, OWNER_DELETION_RETENTION_MONTHS);
}

/**
 * 猶予期間短縮が有効なときだけ、cronの実行ごとに1回console.warnで通知する。
 * api/cron/process-cases.js のステップ3から1回だけ呼ぶ想定(discover/process側の
 * オーナーごとのループでは呼ばない。ログが人数分積み上がるのを避けるため)。
 */
export function warnIfOwnerDeletionPreviewGraceEnabled() {
  const previewGraceMinutes = getOwnerDeletionPreviewGraceMinutes();
  if (previewGraceMinutes !== null) {
    console.warn(
      `[ownerDeletion] Preview環境向けの猶予期間の短縮が有効です` +
        `(OWNER_DELETION_PREVIEW_GRACE_MINUTES=${previewGraceMinutes}分)。` +
        '本番環境ではこの環境変数を絶対に設定しないこと。'
    );
  }
}

// addCalendarMonthsJST() は lib/dateMath.js に切り出した(lib/subscription.js の
// 回数2倍キャンペーン判定からも暦月加算が必要になり、subscription.js は既に
// このファイルからimportされているため、ここに残すと循環importになるため)。
// 既存の呼び出し元(このファイル内・tests/api/cron.owner-deletion.test.mjs)が
// 引き続き './ownerDeletion' から import できるよう re-export する。
export { addCalendarMonthsJST } from './dateMath';

async function scanKeysByPrefix(matchPattern) {
  const keys = [];
  let cursor = '0';
  do {
    const [nextCursor, batch] = await redis.scan(cursor, { match: matchPattern, count: 100 });
    keys.push(...batch);
    cursor = nextCursor;
  } while (String(cursor) !== '0');
  return keys;
}

/**
 * 全利用者一覧の代わり。company:*とtos:*をSCANしてメールアドレスの和集合を返す。
 * company:未設定(会社情報保存前にログイン解約した等)でtos:だけ残っているオーナーも
 * 削除予定のスキャン対象に含めるため、company:*だけでなくtos:*も見る。
 */
export async function discoverOwnerEmails() {
  const [companyKeys, tosKeys] = await Promise.all([
    scanKeysByPrefix(redisKey('company', '*')),
    scanKeysByPrefix(redisKey('tos', '*')),
  ]);
  const emails = new Set([
    ...companyKeys.map(extractEmailFromCompanyKey),
    ...tosKeys.map(extractEmailFromTosKey),
  ]);
  return [...emails];
}

/**
 * Pass 3a: 新規に解約済み/顧客なしと判明したオーナーの削除予定日を登録する。
 * 既に owner-deletion:schedule に登録済みのオーナーはStripeに問い合わせない
 * (F: 以降は期日が来た人だけ確認し直す)。
 */
export async function discoverAndScheduleOwnerDeletions() {
  const results = { scheduled: [], errors: [] };

  const [emails, alreadyScheduled] = await Promise.all([
    discoverOwnerEmails(),
    redis.zrange(OWNER_DELETION_SCHEDULE_KEY, 0, -1),
  ]);
  const scheduledSet = new Set(alreadyScheduled);

  for (const email of emails) {
    if (isAdminEmail(email)) continue;
    if (scheduledSet.has(email)) continue;

    // 【お試し確定中(未契約)のオーナーはここでは扱わない】お試し開始時に
    // 自社情報・ToS同意を保存するため(決定事項:お試しのデータは契約後そのまま
    // 引き継ぐ)、お試し中のメールアドレスもcompany:*/tos:*のSCANに出てくる。
    // Stripe顧客を持たないためこのままではNO_CUSTOMER扱いになり、「検知した
    // 今の時刻」を起点に誤って6か月の予定が登録されてしまう(正しい起点は
    // trial:{email}.confirmedAt)。お試し専用の削除予定(discoverAndScheduleTrialDeletions()、
    // TRIAL_DELETION_SCHEDULE_KEY)に任せ、ここでは何もせずスキップする。
    // 契約した(converted)後は isConfirmedTrialUser() が false になるため、
    // 通常どおりこのループで扱われる(起点は実際の契約終了時刻になる)。
    if (await isConfirmedTrialUser(email)) continue;

    try {
      const state = await getSubscriptionStateCached(email);
      if (state.degraded) continue; // UNKNOWN: 何もしない(要件5)

      if (state.status === OWNER_STATUS.CANCELED || state.status === OWNER_STATUS.NO_CUSTOMER) {
        // ended_atが取れない(NO_CUSTOMER、またはCANCELEDでも最後の契約候補が
        // 無い)場合は、検知した今の時刻を起点にする(要件4)。
        const origin = state.endedAt ?? Date.now();
        const deleteAt = resolveOwnerDeletionTargetDate(origin);
        await redis.zadd(OWNER_DELETION_SCHEDULE_KEY, { score: deleteAt, member: email });
        results.scheduled.push({ email, deleteAt });
        console.log(
          `[ownerDeletion] ${email} の削除予定を登録しました` +
            `(status=${state.status}, 起点=${new Date(origin).toISOString()}, ` +
            `予定日=${new Date(deleteAt).toISOString()})`
        );
      }
      // ACTIVE/ADMIN/PAST_DUE: 未登録オーナーなので取り消す予定も無く、何もしない。
    } catch (err) {
      console.error(`[ownerDeletion] ${email} の状態確認に失敗しました:`, err);
      results.errors.push({ email, step: 'discover', message: err.message });
    }
  }

  return results;
}

/**
 * 削除対象の中身を集める(読み取りのみ、副作用なし)。ドライラン・実削除の両方が
 * この関数の結果を使う(ドライランはログ・レスポンスに出すだけ、実削除は
 * executeOwnerDeletion()に渡す)。
 */
export async function collectOwnerDeletionTargets(email) {
  const [visibleIds, activeIds, archivedIds, company, tosConsent, memberNo, password, passkeys] = await Promise.all([
    redis.zrange(visibleKey(email), 0, -1),
    redis.zrange(activeKey(email), 0, -1),
    redis.zrange(archivedKey(email), 0, -1),
    redis.get(redisKey('company', email)),
    redis.get(redisKey('tos', email)),
    redis.get(redisKey('ls_member_no', 'by_email', email)),
    redis.get(redisKey('password', email)),
    listPasskeys(email),
  ]);

  const caseIds = [...new Set([...visibleIds, ...activeIds, ...archivedIds])];
  const logoUrl =
    company && typeof company === 'object' && typeof company.logoUrl === 'string' && company.logoUrl.trim() !== ''
      ? company.logoUrl.trim()
      : null;

  return {
    email,
    caseIds,
    hasCompany: !!company,
    hasTos: !!tosConsent,
    logoUrl,
    hasMemberNo: !!memberNo,
    hasPassword: !!password,
    passkeyCount: passkeys.length,
  };
}

/**
 * 実削除本体。Blob→案件→索引/会員番号→パスワード→パスキー→company/tosの順で消す。
 *
 * 【company・tosのキーは最後に消す】discoverOwnerEmails()はcompany・tosそれぞれの
 * プレフィックスのSCANで全利用者を発見する(ファイル冒頭コメント参照)。
 *
 * 【各ステップは独立している】下の各try/catchは互いに独立しており、1つが失敗
 * しても後続のステップは続行する(blob-logo失敗時もcase削除を続行する既存の
 * 方針と同じ)。そのため「あるステップが失敗したらcompany・tosは消さない」
 * わけではなく、company・tosの削除自体が失敗しない限り他のステップの成否に
 * 関わらず削除される。途中の失敗で予定(owner-deletion:schedule、ZSET)を残して
 * 翌日に再試行するかどうかの判定はZSETの登録状況だけで行っており、
 * company・tosのキーの有無には依存しない。
 *
 * それでも順序として最後に置いているのは、万一ZSET側の予定が何らかの理由
 * (手動操作・未知の不具合等)で失われた場合の保険のため。その場合でも
 * company・tosのキーがまだ残っていれば、discoverOwnerEmails()が次回の
 * cronで再発見でき、「静かに取りこぼされたまま誰にも気づかれない」事態を
 * 避けられる(再発見された場合は起点が検知時刻にリセットされ、6か月分
 * 保持期間が延びるが、取りこぼされ続けるよりは安全側)。
 *
 * 【Blob失敗の扱い(要確認①の合意)】Blobはcompanyを消す前に削除を試みる。
 * 失敗してもRedis側の削除は続行する(email・logoUrlをconsole.errorとエラー配列に
 * 残す。company削除後はlogoUrlが失われ再試行できないため、ここがログに残す
 * 最後の機会)。Blobだけの失敗であれば呼び出し側は owner-deletion:schedule を
 * zremしてよい(手作業でBlobを消す前提)。
 *
 * 【案件削除の冪等性】deleteCase()がCASE_NOT_FOUNDを投げた場合は「既に削除済み」
 * として成功扱いにする。前日の実行が案件削除まで終えた後にRedis側で失敗し、
 * 予定が残ったまま翌日再試行されるケースで、二重削除エラーにならないようにするため。
 *
 * 【パスワード・パスキーも削除対象】元々このファイルの削除対象に含まれておらず
 * (companyプレフィックス・tosプレフィックスのSCANで見つけた利用者の案件・自社情報・
 * ToS同意・会員番号のみを消していた)、解約から6か月後に自動削除しても password:{email}・passkeys:{email}・
 * passkeyOwner:{credentialID}・webauthnUserId:{email}・passkeyPrompt:{email}が
 * 残り続けていた(2026-12の無料お試し機能の設計時の洗い出しで発覚)。利用規約・
 * プライバシーポリシーの「メールアドレスに紐づく情報をすべて削除する」という
 * 記載に合わせ、ここで一緒に削除する。
 *
 * @returns {Promise<Array<object>>} 発生したエラーの一覧(空なら全て成功)
 */
export async function executeOwnerDeletion(email, targets) {
  const errors = [];

  if (targets.logoUrl) {
    try {
      await deleteBlob(targets.logoUrl);
    } catch (err) {
      console.error(
        `[ownerDeletion] ${email} のロゴ削除に失敗しました(logoUrl=${targets.logoUrl}):`,
        err
      );
      errors.push({ email, step: 'blob-logo', logoUrl: targets.logoUrl, message: err.message });
    }
  }

  for (const caseId of targets.caseIds) {
    try {
      await deleteCase(caseId);
    } catch (err) {
      if (err.code === 'CASE_NOT_FOUND') continue; // 既に削除済み(再試行時の冪等性)
      console.error(`[ownerDeletion] ${email} の案件削除に失敗しました:`, caseId, err);
      errors.push({ email, step: 'case', caseId, message: err.message });
    }
  }

  try {
    await redis.del(visibleKey(email), activeKey(email), archivedKey(email));
    await redis.del(redisKey('ls_member_no', 'by_email', email));
  } catch (err) {
    console.error(`[ownerDeletion] ${email} の索引/会員番号削除に失敗しました:`, err);
    errors.push({ email, step: 'redis-cleanup', message: err.message });
  }

  try {
    await redis.del(redisKey('password', email));
    // scripts/migrate-existing-users-to-password.jsの送信済みフラグ(TTL無し)。
    // 2026-12のキー洗い出しで、文字列検索(api/・lib/限定)では見つからず
    // scripts/配下の確認で発覚した。
    await redis.del(redisKey('pwreset-migration', 'sent', email));
  } catch (err) {
    console.error(`[ownerDeletion] ${email} のパスワード関連データ削除に失敗しました:`, err);
    errors.push({ email, step: 'password', message: err.message });
  }

  try {
    // 【削除順序】passkeyOwner:{credentialID}(credentialIDからemailへの逆引き)を
    // 1件ずつ消してから、最後にpasskeys:{email}(Hash本体)を消す。逆の順序(Hash本体を
    // 先に消す、または両方を気にせず並行に試みる)だと、途中の1件が失敗した場合に
    // 「どのcredentialIDがまだ残っているか」をHash側からもう分からなくなり、
    // passkeyOwner側だけが孤児として残り続けてしまう。
    // listPasskeys()でcredentialID一覧を読む→1件ずつpasskeyOwnerを消す→最後に
    // passkeys:{email}を消す、という順を守ることで、途中で失敗してもHashには
    // 消せなかった分のcredentialIDがそのまま残り、翌日の再試行でlistPasskeys()が
    // 再び見つけられる(deletePasskey()のhdel+del併用ヘルパーは使わない。
    // 既に消えた側だけ先に進んでしまい、この順序保証が崩れるため)。
    const passkeys = await listPasskeys(email);
    for (const { credentialID } of passkeys) {
      await redis.del(redisKey('passkeyOwner', credentialID));
    }
    await redis.del(redisKey('passkeys', email));
    await redis.del(redisKey('webauthnUserId', email));
    // パスキー案内バナーの表示状態(「今はしない」の記録)もパスキー関連の個人データ。
    await redis.del(redisKey('passkeyPrompt', email));
  } catch (err) {
    console.error(`[ownerDeletion] ${email} のパスキー関連データ削除に失敗しました:`, err);
    errors.push({ email, step: 'passkey', message: err.message });
  }

  // company:*/tos:*は最後に消す(ファイル冒頭のコメント参照)。
  try {
    await redis.del(redisKey('company', email));
    await redis.del(redisKey('tos', email));
  } catch (err) {
    console.error(`[ownerDeletion] ${email} のcompany/tos削除に失敗しました:`, err);
    errors.push({ email, step: 'company-tos', message: err.message });
  }

  // 【無料お試し関連のキーも削除対象(工程10)】お試しを一度でも使った形跡が
  // あるメールアドレスは、confirmed(未契約のまま)・converted(契約済み)の
  // どちらの経路でここに来ても対象になる(前者はprocessDueTrialDeletions()から、
  // 後者はこのprocessDueOwnerDeletions()の通常の6か月削除から呼ばれる)。
  // trial:device:{token}・ratelimit:trial-confirm:ip:{ip}はメール本体をキーに
  // 持たず、それぞれ独自のTTL(6か月/30日)で自然に消えるためここでは扱わない。
  try {
    await redis.del(redisKey('trial', email));
    await redis.srem(TRIAL_INDEX_KEY, email);
    await redis.del(redisKey('trial', 'counted', email));
    const canonicalKey = trialCanonicalKey(email);
    if (canonicalKey) {
      await redis.del(canonicalKey);
    }
    await redis.del(redisKey('trial', 'quota', 'search', email));
    await redis.del(redisKey('trial', 'quota', 'detail', email));
  } catch (err) {
    console.error(`[ownerDeletion] ${email} のお試し関連データ削除に失敗しました:`, err);
    errors.push({ email, step: 'trial', message: err.message });
  }

  // 【会員番号(ls_member_no)のStripe写しも消す】利用規約・プライバシーポリシーの
  // 「メールアドレスに紐づく情報をすべて削除する」という記載に合わせ、Stripe顧客
  // metadataの写しも空文字で上書きして消す。ここを消さないと、6か月超での
  // 再契約時にlib/memberNo.jsの予備ロジック(Redisに無ければStripeの写しを見る)が
  // 元の番号を復活させてしまい、規約どおり削除したことにならない。消した人の番号は
  // 欠番のままで構わない(決定事項)。同じメールに紐づく全Stripe顧客(重複があれば
  // それも含む)を対象にする。
  try {
    const customerIds = await listStripeCustomerIdsByEmail(email);
    for (const customerId of customerIds) {
      try {
        await stripe.customers.update(customerId, { metadata: { ls_member_no: '' } });
      } catch (err) {
        console.error(`[ownerDeletion] ${email} のStripe顧客(${customerId})の会員番号削除に失敗しました:`, err);
        errors.push({ email, step: 'stripe-member-no', customerId, message: err.message });
      }
    }
  } catch (err) {
    console.error(`[ownerDeletion] ${email} のStripe顧客一覧取得(会員番号削除用)に失敗しました:`, err);
    errors.push({ email, step: 'stripe-member-no-list', message: err.message });
  }

  return errors;
}

/**
 * Pass 3b: 期日(score<=now)が来たオーナーを処理する。1回の呼び出しで最大
 * MAX_OWNER_DELETIONS_PER_RUN人まで(超過分は翌日以降のcronに残す。
 * owner-deletion:scheduleのscoreは変更しないので、翌日も同じ人がscore昇順の
 * 先頭付近に来て優先的に処理される)。
 *
 * @param {{now?: number}} options
 */
export async function processDueOwnerDeletions({ now = Date.now() } = {}) {
  const results = { canceled: [], postponed: [], deleted: [], dryRunTargets: [], errors: [] };
  const dryRun = isOwnerDeletionDryRun();

  const dueEmails = (
    await redis.zrange(OWNER_DELETION_SCHEDULE_KEY, 0, now, { byScore: true })
  ).slice(0, MAX_OWNER_DELETIONS_PER_RUN);

  for (const email of dueEmails) {
    let recheck;
    try {
      recheck = await resolveOwnerDeletionRecheck(email);
    } catch (err) {
      // Stripe障害等。予定は変更せず翌日再試行(要件5と同じ「statusが分からなければ何もしない」方針)。
      console.error(`[ownerDeletion] ${email} の削除直前の再確認に失敗しました:`, err);
      results.errors.push({ email, step: 'recheck', message: err.message });
      continue;
    }

    if (recheck.hasLiveOrPastDue) {
      // 再契約済み(または支払い遅延中で契約継続中)。削除を取り消す。
      await redis.zrem(OWNER_DELETION_SCHEDULE_KEY, email);
      results.canceled.push(email);
      console.log(`[ownerDeletion] ${email} は再契約が確認できたため削除予定を取り消しました`);
      continue;
    }

    if (recheck.latestEndedAt !== null) {
      // 「解約→予定登録→再契約→再解約」で契約終了日が更新されているケースに
      // 対応する。最新のended_atから予定日を計算し直し、まだ未来なら先送りする
      // (削除しない・取り消しもしない)。
      const recomputedDeleteAt = resolveOwnerDeletionTargetDate(recheck.latestEndedAt);
      if (recomputedDeleteAt > now) {
        await redis.zadd(OWNER_DELETION_SCHEDULE_KEY, { score: recomputedDeleteAt, member: email });
        results.postponed.push({ email, newDeleteAt: recomputedDeleteAt });
        console.log(
          `[ownerDeletion] ${email} は契約終了日が更新されていたため削除予定を先送りしました` +
            `(新しい予定日=${new Date(recomputedDeleteAt).toISOString()})`
        );
        continue;
      }
    }

    const targets = await collectOwnerDeletionTargets(email);

    if (dryRun) {
      const entry = {
        email,
        caseCount: targets.caseIds.length,
        caseIds: targets.caseIds,
        hasCompany: targets.hasCompany,
        hasTos: targets.hasTos,
        logoUrl: targets.logoUrl,
        hasMemberNo: targets.hasMemberNo,
        hasPassword: targets.hasPassword,
        passkeyCount: targets.passkeyCount,
      };
      results.dryRunTargets.push(entry);
      console.log(
        `[ownerDeletion] (dry-run) ${email} は削除対象: 案件${targets.caseIds.length}件, ` +
          `company=${targets.hasCompany}, tos=${targets.hasTos}, logo=${targets.logoUrl ? 'あり' : 'なし'}, ` +
          `memberNo=${targets.hasMemberNo}, password=${targets.hasPassword}, passkey=${targets.passkeyCount}件`
      );
      continue;
    }

    const execErrors = await executeOwnerDeletion(email, targets);
    results.errors.push(...execErrors);

    // Blob単体の失敗は続行してよい(要確認①の合意)。Redis側(case/redis-cleanup)の
    // 失敗が1つでもあれば、予定を残して翌日再試行する。
    const hasNonBlobFailure = execErrors.some((e) => e.step !== 'blob-logo');
    if (hasNonBlobFailure) {
      console.error(`[ownerDeletion] ${email} の削除が一部失敗したため、予定を残して翌日再試行します`);
      continue;
    }

    await redis.zrem(OWNER_DELETION_SCHEDULE_KEY, email);
    results.deleted.push(email);
    console.log(`[ownerDeletion] ${email} のデータを削除しました(案件${targets.caseIds.length}件)`);
  }

  return results;
}

/**
 * 無料お試し専用の削除予定(工程10)。Pass 3a相当。trial:indexをSCANではなく
 * SMEMBERSで読む(discoverOwnerEmails()と違い、お試しの発見はcompanyキー・tosキーの
 * SCANに頼らない。お試し開始直後、まだ自社情報を保存していない段階でも
 * trial:indexには載っているため)。
 *
 *   - confirmed(未契約) ... confirmedAtを起点に削除予定日を登録する(暦6か月、
 *     Preview環境での短縮はresolveOwnerDeletionTargetDate()で共通化済み)。
 *     ZADDは同じスコアで呼んでも副作用が無いため、discoverAndScheduleOwnerDeletions()の
 *     ような「既に登録済みならスキップ」は行わない(Stripeへの問い合わせを
 *     伴わないため、毎日呼び直しても損が無い)。
 *   - converted(契約済み) ... もう「お試し専用」の対象ではない。万一
 *     TRIAL_DELETION_SCHEDULE_KEY に予定が残っていれば取り消す(以後は
 *     discoverAndScheduleOwnerDeletions()/processDueOwnerDeletions()側の、
 *     実際の契約終了時刻を起点にした通常の削除に委ねる)。
 *   - pending・記録なし ... 対象外(pendingは30日TTLで自然に消える)。
 */
export async function discoverAndScheduleTrialDeletions() {
  const results = { scheduled: [], canceled: [], errors: [] };

  const emails = await redis.smembers(TRIAL_INDEX_KEY);

  for (const email of emails) {
    try {
      const record = await getTrialRecord(email);
      if (!record) continue; // 既に削除済み等

      if (record.status === 'converted') {
        const removed = await redis.zrem(TRIAL_DELETION_SCHEDULE_KEY, email);
        if (removed) {
          results.canceled.push(email);
          console.log(
            `[ownerDeletion] ${email} は契約済みのため、お試し専用の削除予定を取り消しました` +
              '(以後は通常の契約終了時刻起点の削除に委ねます)'
          );
        }
        continue;
      }

      if (record.status !== 'confirmed') continue;

      const origin = record.confirmedAt ?? record.createdAt;
      const deleteAt = resolveOwnerDeletionTargetDate(origin);
      await redis.zadd(TRIAL_DELETION_SCHEDULE_KEY, { score: deleteAt, member: email });
      results.scheduled.push({ email, deleteAt });
    } catch (err) {
      console.error(`[ownerDeletion] ${email} のお試し削除予定の確認に失敗しました:`, err);
      results.errors.push({ email, step: 'trial-discover', message: err.message });
    }
  }

  return results;
}

/**
 * 無料お試し専用の削除予定の処理(工程10)。Pass 3b相当。
 *
 * 【削除直前の再確認にcheckActiveSubscriptionLive()を使う理由】
 * processDueOwnerDeletions()のresolveOwnerDeletionRecheck()は同一メールの
 * **全て**のStripe顧客・サブスクを見るため、KYノートなど他製品だけが有効な
 * 顧客でも「契約が生きている」と判定してしまう(lib/subscription.jsの
 * getActiveSubscriptionWithItem()と違い、照明サーチのPrice IDで絞り込んで
 * いないため)。お試しは「照明サーチの契約があるかどうか」だけが判定対象
 * なので、price-scopedなcheckActiveSubscriptionLive()(ログイン可否判定と
 * 同じ、キャッシュを経由しない版)を使う。これによりKYノートだけの契約者を
 * 誤って「契約中」と判定することはない。
 *
 * 【activeならその場でconvertTrialIfEligible()も呼ぶ】Webhook・申し込み完了の
 * 戻り先・日次cronのstep 6bのいずれもがまだ反映していないだけの可能性がある
 * ため、削除を取り消すついでに保険として変換も試みる(convertTrialIfEligible()は
 * べき等なので、何度呼んでも安全)。
 */
export async function processDueTrialDeletions({ now = Date.now() } = {}) {
  const results = { canceled: [], deleted: [], dryRunTargets: [], errors: [] };
  const dryRun = isOwnerDeletionDryRun();

  const dueEmails = (
    await redis.zrange(TRIAL_DELETION_SCHEDULE_KEY, 0, now, { byScore: true })
  ).slice(0, MAX_OWNER_DELETIONS_PER_RUN);

  for (const email of dueEmails) {
    let liveState;
    try {
      liveState = await checkActiveSubscriptionLive(email);
    } catch (err) {
      console.error(`[ownerDeletion] ${email} のお試し削除直前の契約確認に失敗しました:`, err);
      results.errors.push({ email, step: 'trial-recheck', message: err.message });
      continue;
    }

    if (liveState.active) {
      try {
        await convertTrialIfEligible(email);
      } catch (err) {
        console.error(
          `[ownerDeletion] ${email} のお試しから契約への切り替え(削除直前の保険)に失敗しました:`,
          err
        );
        results.errors.push({ email, step: 'trial-convert', message: err.message });
      }
      await redis.zrem(TRIAL_DELETION_SCHEDULE_KEY, email);
      results.canceled.push(email);
      console.log(`[ownerDeletion] ${email} は契約が確認できたため、お試し専用の削除予定を取り消しました`);
      continue;
    }

    const targets = await collectOwnerDeletionTargets(email);

    if (dryRun) {
      const entry = {
        email,
        caseCount: targets.caseIds.length,
        caseIds: targets.caseIds,
        hasCompany: targets.hasCompany,
        hasTos: targets.hasTos,
        logoUrl: targets.logoUrl,
        hasMemberNo: targets.hasMemberNo,
        hasPassword: targets.hasPassword,
        passkeyCount: targets.passkeyCount,
      };
      results.dryRunTargets.push(entry);
      console.log(
        `[ownerDeletion] (dry-run) ${email} はお試しの削除対象: 案件${targets.caseIds.length}件, ` +
          `company=${targets.hasCompany}, tos=${targets.hasTos}, logo=${targets.logoUrl ? 'あり' : 'なし'}, ` +
          `password=${targets.hasPassword}, passkey=${targets.passkeyCount}件`
      );
      continue;
    }

    const execErrors = await executeOwnerDeletion(email, targets);
    results.errors.push(...execErrors);

    const hasNonBlobFailure = execErrors.some((e) => e.step !== 'blob-logo');
    if (hasNonBlobFailure) {
      console.error(`[ownerDeletion] ${email} のお試しデータ削除が一部失敗したため、予定を残して翌日再試行します`);
      continue;
    }

    await redis.zrem(TRIAL_DELETION_SCHEDULE_KEY, email);
    results.deleted.push(email);
    console.log(`[ownerDeletion] ${email} のお試しデータを削除しました(案件${targets.caseIds.length}件)`);
  }

  return results;
}
