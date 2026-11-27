// D18：動到「別人的個人帳戶」的設定變更，先寫成待確認，本人在 LINE 按確認才生效（規格第 6 節）。
// 表 SettingChangeRequest 是 P1 新增（expand-contract 第一步，沒動任何舊表舊欄）。
// 所有查詢都帶 familyId，狀態轉換用 updateMany 的條件式一次搶下來（連點、重送只會生效一次）。
import { prisma } from '../prisma';
import type { SettingChangeRequest } from '@prisma/client';

export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_PER_PAIR = 3; // 同一人對同一人最多同時 3 件待確認，避免洗版

export type RequestOp = 'ADD_ACCOUNT' | 'RENAME_ACCOUNT' | 'DEACTIVATE_ACCOUNT' | 'ACTIVATE_ACCOUNT';
export type RequestPayload = { name?: string; type?: string; opening?: number };

export async function createSettingRequest(p: {
  familyId: string;
  requesterMemberId: string;
  targetMemberId: string;
  op: RequestOp;
  accountId?: string | null;
  payload: RequestPayload;
  now: Date;
}): Promise<SettingChangeRequest | 'TOO_MANY'> {
  const pending = await prisma.settingChangeRequest.count({
    where: { familyId: p.familyId, requesterMemberId: p.requesterMemberId, targetMemberId: p.targetMemberId, status: 'PENDING', expiresAt: { gt: p.now } },
  });
  if (pending >= MAX_PENDING_PER_PAIR) return 'TOO_MANY';
  return prisma.settingChangeRequest.create({
    data: {
      familyId: p.familyId,
      requesterMemberId: p.requesterMemberId,
      targetMemberId: p.targetMemberId,
      op: p.op,
      accountId: p.accountId ?? null,
      payload: p.payload as object,
      expiresAt: new Date(p.now.getTime() + REQUEST_TTL_MS),
    },
  });
}

/** 對方按確認／拒絕：必須是這個家庭、這位對象、仍在待確認、沒過期，才搶得到（回該列）；否則回 null。 */
export async function claimRequest(id: string, familyId: string, targetMemberId: string, to: 'CONFIRMED' | 'REJECTED', now: Date): Promise<SettingChangeRequest | null> {
  const r = await prisma.settingChangeRequest.updateMany({
    where: { id, familyId, targetMemberId, status: 'PENDING', expiresAt: { gt: now } },
    data: { status: to, resolvedAt: now },
  });
  if (r.count !== 1) return null;
  return prisma.settingChangeRequest.findUnique({ where: { id } });
}

export async function markCancelled(id: string, now: Date): Promise<void> {
  await prisma.settingChangeRequest.updateMany({ where: { id, status: 'CONFIRMED' }, data: { status: 'CANCELLED', resolvedAt: now } });
}

/** 把逾時的待確認標成 EXPIRED 並回傳（給排程通知發起人）。先撈再用條件式更新，只回自己真的改到的那幾筆。 */
export async function expireOldRequests(now: Date): Promise<SettingChangeRequest[]> {
  const due = await prisma.settingChangeRequest.findMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, take: 200 });
  const out: SettingChangeRequest[] = [];
  for (const r of due) {
    const u = await prisma.settingChangeRequest.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status: 'EXPIRED', resolvedAt: now } });
    if (u.count === 1) out.push(r);
  }
  return out;
}
