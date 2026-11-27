// 對話改設定 D18：待對方確認超過 24 小時 → 作廢，推播通知發起人。
import { lineClient } from '../line/client';
import { logger } from '../logger';
import { prisma } from '../prisma';
import { expireOldRequests } from '../services/setting-request';

export async function notifyExpiredSettingRequests(now: Date = new Date()): Promise<{ expired: number }> {
  const rows = await expireOldRequests(now);
  for (const r of rows) {
    try {
      const [req, tgt] = await Promise.all([
        prisma.familyMember.findFirst({ where: { id: r.requesterMemberId, familyId: r.familyId }, select: { lineUserId: true } }),
        prisma.familyMember.findFirst({ where: { id: r.targetMemberId, familyId: r.familyId }, select: { displayName: true } }),
      ]);
      if (!req) continue;
      await lineClient.pushMessage({ to: req.lineUserId, messages: [{ type: 'text', text: `你請${tgt?.displayName ?? '對方'}確認的設定變更，24 小時內沒有回覆，已作廢，沒有改動任何東西。需要的話請再說一次。` }] });
    } catch (err) {
      logger.error({ err, requestId: r.id }, 'expired setting request notify failed');
    }
  }
  return { expired: rows.length };
}
