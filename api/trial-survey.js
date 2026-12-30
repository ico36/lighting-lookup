// api/trial-survey.js
// 無料お試しの検索5回使い切り画面に出す、任意の1問アンケート(工程14、質問9)。
// GET: 既に回答済みかどうかを返す(画面を開き直しても再表示しないための判定)。
// POST: 回答を記録する(1人1回。2回目以降はrecorded:falseを返すだけで、
// エラーにはしない)。
//
// お試し中(limits.plan === 'trial')以外からは404にする(存在自体を見せない、
// 他の管理者専用エンドポイントと同じ方針)。

import { requireAuthWithPlan } from './_auth';
import { hasSubmittedTrialSurvey, recordTrialSurveyResponse } from '../lib/trialStats';

export default async function handler(req, res) {
  const auth = await requireAuthWithPlan(req, res);
  if (!auth) return; // requireAuthWithPlan内で既に401/500レスポンス済み
  const { email, limits } = auth;

  if (limits.plan !== 'trial') {
    return res.status(404).json({ error: 'Not found' });
  }

  if (req.method === 'GET') {
    const answered = await hasSubmittedTrialSurvey(email);
    return res.status(200).json({ answered });
  }

  if (req.method === 'POST') {
    const { reason, freeText } = req.body || {};
    const result = await recordTrialSurveyResponse(email, { reason, freeText });
    return res.status(200).json(result);
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
