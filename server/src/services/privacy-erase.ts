// 自助刪除（個資法落地 D，政策第八點）：
//
// 1. 刪除我的資料／離開家庭（任何成員）：同一個交易內
//    - 刪成員身分（lineUserId、displayName、avatarUrl）、帳單戶名密文、個人帳戶／個人信用卡／個人負債及其交易、轉帳、
//      快照、設定變更請求、固定收支、同意紀錄。
//    - 共同帳務裡他記錄的交易去識別化後保留：記錄者改指向家庭裡的「已離開的成員」占位（FamilyMember.isPlaceholder），
//      清掉該筆收據的原圖連結與辨識文字；金額、日期、分類、商店名稱、備註保留。
//    - 寫 AuditLog（MEMBER_ERASE，只記內部編號與筆數）。
//    - 家庭最後一人 → 直接走整個家庭刪除（不需等待期）；建立者且還有其他人 → 先指定新建立者（transferOwnership），或改刪整個家庭。
// 2. 刪除整個家庭（限建立者）：提出後排定 14 日（Family.deleteScheduledAt），LINE 通知全部成員；14 日內建立者可撤回；
//    到期由排程（jobs/privacy-retention.ts）呼叫 eraseFamily。
// 3. 同意紀錄的 DELETE 只在這裡的交易內放行（set_config ledger.consent_erase）。AuditLog 不在這裡動（沒有外鍵，期滿才由
//    services/audit-retention.ts 刪）。
// 4. 每次刪除另寫 ErasureRecord（只有內部編號與時間，保存到備份期滿 30 日），備份還原後要重跑刪除用。
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { logger } from '../logger';
import { writeAudit } from './audit';
import { eraseMemberMedical } from './medical';
import {
  ERASURE_LIST_DAYS,
  FAMILY_DELETE_WAIT_DAYS,
  LEFT_MEMBER_NAME,
  addDays,
  familyDeletionCancelledText,
  familyDeletionScheduledText,
  leftMemberLineId,
} from '../lib/privacy';

export type EraseErrorCode = 'not_found' | 'invalid_target' | 'owner_must_transfer' | 'not_owner' | 'not_scheduled' | 'invalid_new_owner';

export class EraseError extends Error {
  constructor(public code: EraseErrorCode, message: string) {
    super(message);
  }
}

/** 推播給一批 LINE 使用者。測試換成假的；失敗只記錄、不影響刪除與期限（落地清單 E-1）。 */
export type Notifier = (lineUserIds: string[], text: string) => Promise<void>;

export const pushNotifier: Notifier = async (to, text) => {
  if (to.length === 0) return;
  const { lineClient } = await import('../line/client'); // 延遲載入：開機才需要 LINE 金鑰
  for (let i = 0; i < to.length; i += 500) {
    await lineClient.multicast({ to: to.slice(i, i + 500), messages: [{ type: 'text', text }] });
  }
};

export async function safeNotify(notify: Notifier, to: string[], text: string, what: string): Promise<boolean> {
  try {
    await notify(to, text);
    return true;
  } catch (err) {
    logger.error({ what, count: to.length, error: err instanceof Error ? err.name : typeof err }, 'privacy notify failed');
    return false;
  }
}

export async function liffUrl(): Promise<string> {
  const { config } = await import('../config');
  return `https://liff.line.me/${config.line.liffId}`;
}

type Tx = Prisma.TransactionClient;
const TX_OPTS = { timeout: 120_000, maxWait: 10_000 } as const;

function chunk<T>(arr: T[], n = 5000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function allowConsentDelete(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT set_config('ledger.consent_erase', 'on', true)`;
}

async function realMembers(familyId: string) {
  return prisma.familyMember.findMany({ where: { familyId, isPlaceholder: false }, select: { id: true, lineUserId: true, role: true, displayName: true } });
}

// ===== 個人刪除預覽 =====

export interface ErasePreview {
  personalAccounts: number;
  personalCards: number;
  personalLiabilities: number;
  personalTransactions: number;
  personalTransfers: number;
  /** 去識別化後保留的共同交易筆數（記錄者改「已離開的成員」） */
  retainedSharedTransactions: number;
  isLastMember: boolean;
  isOwner: boolean;
  /** 建立者且還有其他人：要先指定新建立者或改刪整個家庭 */
  blocked: 'owner_must_transfer' | null;
  otherMembers: { id: string; displayName: string }[];
}

interface PersonalSets {
  accountIds: string[];
  cardIds: string[];
  liabilityIds: string[];
}

async function personalSets(db: Tx | typeof prisma, familyId: string, memberId: string): Promise<PersonalSets> {
  const [a, c, l] = await Promise.all([
    db.account.findMany({ where: { familyId, ownerMemberId: memberId }, select: { id: true } }),
    db.creditCard.findMany({ where: { familyId, ownerMemberId: memberId }, select: { id: true } }),
    db.liability.findMany({ where: { familyId, ownerMemberId: memberId }, select: { id: true } }),
  ]);
  return { accountIds: a.map((x) => x.id), cardIds: c.map((x) => x.id), liabilityIds: l.map((x) => x.id) };
}

const personalTxWhere = (familyId: string, s: PersonalSets): Prisma.TransactionWhereInput => ({
  familyId,
  OR: [{ accountId: { in: s.accountIds } }, { creditCardId: { in: s.cardIds } }],
});

const personalTransferWhere = (familyId: string, s: PersonalSets): Prisma.TransferWhereInput => ({
  familyId,
  OR: [
    { fromAccountId: { in: s.accountIds } },
    { toAccountId: { in: s.accountIds } },
    { toCreditCardId: { in: s.cardIds } },
    { fromLiabilityId: { in: s.liabilityIds } },
    { toLiabilityId: { in: s.liabilityIds } },
  ],
});

export async function previewMemberErasure(memberId: string): Promise<ErasePreview> {
  const m = await prisma.familyMember.findUnique({ where: { id: memberId } });
  if (!m) throw new EraseError('not_found', 'member not found');
  if (m.isPlaceholder) throw new EraseError('invalid_target', 'placeholder cannot be erased');
  const s = await personalSets(prisma, m.familyId, memberId);
  const members = await realMembers(m.familyId);
  const [personalTransactions, personalTransfers, retained] = await Promise.all([
    prisma.transaction.count({ where: personalTxWhere(m.familyId, s) }),
    prisma.transfer.count({ where: personalTransferWhere(m.familyId, s) }),
    // 不用 NOT(...)：帳戶／信用卡欄位為 NULL 時 NOT 會變 NULL 而漏算；改成「牽涉此成員的全部」減「其中屬於個人帳戶的」
    prisma.transaction.count({ where: { familyId: m.familyId, OR: [{ memberId }, { recordedByMemberId: memberId }] } }),
  ]);
  const involvedInPersonal = await prisma.transaction.count({
    where: { AND: [personalTxWhere(m.familyId, s), { OR: [{ memberId }, { recordedByMemberId: memberId }] }] },
  });
  const isLast = members.length <= 1;
  return {
    personalAccounts: s.accountIds.length,
    personalCards: s.cardIds.length,
    personalLiabilities: s.liabilityIds.length,
    personalTransactions,
    personalTransfers,
    retainedSharedTransactions: retained - involvedInPersonal,
    isLastMember: isLast,
    isOwner: m.role === 'OWNER',
    blocked: m.role === 'OWNER' && !isLast ? 'owner_must_transfer' : null,
    otherMembers: members.filter((x) => x.id !== memberId).map((x) => ({ id: x.id, displayName: x.displayName })),
  };
}

// ===== 個人刪除 =====

export interface EraseMemberResult {
  familyErased: boolean;
  personalTransactions: number;
  personalTransfers: number;
  retainedSharedTransactions: number;
  personalAccounts: number;
  personalCards: number;
  personalLiabilities: number;
}

export async function eraseMember(memberId: string, opts: { channel?: 'LIFF' | 'LINE' | 'SYSTEM'; now?: Date } = {}): Promise<EraseMemberResult> {
  const now = opts.now ?? new Date();
  const m = await prisma.familyMember.findUnique({ where: { id: memberId } });
  if (!m) throw new EraseError('not_found', 'member not found');
  if (m.isPlaceholder) throw new EraseError('invalid_target', 'placeholder cannot be erased');

  const members = await realMembers(m.familyId);
  if (members.length <= 1) {
    // 家庭最後一人 → 整個家庭一起刪（不需等待期）
    const r = await eraseFamily(m.familyId, { kind: 'FAMILY', requestedByMemberId: memberId, now });
    return { familyErased: r.deleted, personalTransactions: 0, personalTransfers: 0, retainedSharedTransactions: 0, personalAccounts: 0, personalCards: 0, personalLiabilities: 0 };
  }
  if (m.role === 'OWNER') throw new EraseError('owner_must_transfer', 'owner must transfer ownership or delete the whole family first');

  const familyId = m.familyId;
  return prisma.$transaction(async (tx) => {
    const placeholder = await tx.familyMember.upsert({
      where: { familyId_lineUserId: { familyId, lineUserId: leftMemberLineId(familyId) } },
      create: { familyId, lineUserId: leftMemberLineId(familyId), displayName: LEFT_MEMBER_NAME, role: 'MEMBER', isPlaceholder: true },
      update: {},
    });

    const s = await personalSets(tx, familyId, memberId);

    // 1. 個人帳戶／卡／負債相關的轉帳（含別人建的、動到我個人帳戶的）
    const transfers = await tx.transfer.findMany({ where: personalTransferWhere(familyId, s), select: { id: true } });
    const transferIds = transfers.map((t) => t.id);
    for (const ids of chunk(transferIds)) {
      // 別人負債上、由這些轉帳沖的還款紀錄：標記撤銷（不刪資料），避免餘額對不上
      await tx.liabilityPayment.updateMany({ where: { transferId: { in: ids }, undoneAt: null }, data: { undoneAt: now } });
      await tx.transfer.deleteMany({ where: { id: { in: ids } } });
    }

    // 2. 個人帳戶／卡上的交易（收據、明細連帶刪除）
    const delTx = await tx.transaction.deleteMany({ where: personalTxWhere(familyId, s) });

    // 3. 固定收支（會繼續用他的名字產生交易）、設定變更請求
    await tx.recurringRule.deleteMany({ where: { familyId, OR: [{ memberId }, { accountId: { in: s.accountIds } }, { creditCardId: { in: s.cardIds } }] } });
    await tx.settingChangeRequest.deleteMany({ where: { familyId, OR: [{ requesterMemberId: memberId }, { targetMemberId: memberId }] } });

    // 4. 個人負債、信用卡（帳單連帶）、帳戶
    await tx.liability.deleteMany({ where: { id: { in: s.liabilityIds } } });
    await tx.creditCard.deleteMany({ where: { id: { in: s.cardIds } } });
    await tx.account.deleteMany({ where: { id: { in: s.accountIds } } });

    // 5. 共同帳務：他記錄的交易去識別化後保留
    const retained = await tx.transaction.findMany({ where: { familyId, OR: [{ memberId }, { recordedByMemberId: memberId }] }, select: { id: true } });
    for (const ids of chunk(retained.map((t) => t.id))) {
      await tx.receipt.updateMany({
        where: { transactionId: { in: ids } },
        data: { imageUrl: '', imageUrls: [], rawText: null, aiParsedJson: Prisma.DbNull, sourceMessageId: null, carrierMasked: null, paymentCardLast4: null },
      });
    }
    await tx.transaction.updateMany({ where: { familyId, memberId }, data: { memberId: placeholder.id } });
    await tx.transaction.updateMany({ where: { familyId, recordedByMemberId: memberId }, data: { recordedByMemberId: placeholder.id } });
    await tx.transfer.updateMany({ where: { familyId, memberId }, data: { memberId: placeholder.id } });
    await tx.transfer.updateMany({ where: { familyId, undoneByMemberId: memberId }, data: { undoneByMemberId: null } });
    await tx.transfer.updateMany({ where: { familyId, counterpartMemberId: memberId }, data: { counterpartMemberId: null } });

    // 6. 淨資產快照：每人各存一份、明細列可能含他的個人帳戶名稱 → 整個家庭的快照一起清（要看歷史可手動重算）
    await tx.netWorthSnapshot.deleteMany({ where: { familyId } });

    // 6.5 醫療資料（12-20）：我是就診人的、我上傳的整份刪（檔案連帶）；就診人是別人的改由對方保管；醫療同意一併刪
    await eraseMemberMedical(tx, familyId, memberId);
    await tx.medicalConsent.deleteMany({ where: { memberId } });

    // 7. 同意紀錄（只在這個交易內放行 DELETE）、身分資料
    await allowConsentDelete(tx);
    await tx.medicalConsentLog.deleteMany({ where: { OR: [{ memberId }, { lineUserId: m.lineUserId }] } }); // 醫療同意證據：只在自助刪除的交易內放行
    await tx.privacyConsent.deleteMany({ where: { OR: [{ memberId }, { lineUserId: m.lineUserId }] } });
    await tx.familyMember.delete({ where: { id: memberId } });

    await tx.erasureRecord.create({ data: { kind: 'MEMBER', targetId: memberId, familyId, purgeAfter: addDays(now, ERASURE_LIST_DAYS) } });

    const result: EraseMemberResult = {
      familyErased: false,
      personalTransactions: delTx.count,
      personalTransfers: transferIds.length,
      retainedSharedTransactions: retained.length,
      personalAccounts: s.accountIds.length,
      personalCards: s.cardIds.length,
      personalLiabilities: s.liabilityIds.length,
    };
    await writeAudit(
      {
        familyId,
        actorMemberId: memberId,
        channel: opts.channel ?? 'LIFF',
        action: 'MEMBER_ERASE',
        targetType: 'MEMBER',
        targetId: memberId,
        subjectMemberId: memberId,
        detail: {
          accounts: result.personalAccounts,
          cards: result.personalCards,
          liabilities: result.personalLiabilities,
          transactions: result.personalTransactions,
          transfers: result.personalTransfers,
          retained: result.retainedSharedTransactions,
        },
      },
      tx,
    );
    return result;
  }, TX_OPTS);
}

// ===== 指定新建立者 =====

export async function transferOwnership(p: { familyId: string; fromMemberId: string; toMemberId: string }): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [from, to] = await Promise.all([
      tx.familyMember.findFirst({ where: { id: p.fromMemberId, familyId: p.familyId } }),
      tx.familyMember.findFirst({ where: { id: p.toMemberId, familyId: p.familyId, isPlaceholder: false } }),
    ]);
    if (!from || from.role !== 'OWNER') throw new EraseError('not_owner', 'only the owner can transfer ownership');
    if (!to || to.id === from.id) throw new EraseError('invalid_new_owner', 'new owner must be another member of this family');
    await tx.familyMember.update({ where: { id: from.id }, data: { role: 'MEMBER' } });
    await tx.familyMember.update({ where: { id: to.id }, data: { role: 'OWNER' } });
    await tx.family.update({ where: { id: p.familyId }, data: { ownerLineId: to.lineUserId } });
    await writeAudit(
      { familyId: p.familyId, actorMemberId: from.id, channel: 'LIFF', action: 'PERMISSION_CHANGE', targetType: 'MEMBER', targetId: to.id, subjectMemberId: to.id, detail: { roleAfter: 'OWNER', roleBefore: 'MEMBER' } },
      tx,
    );
  });
}

// ===== 刪除整個家庭：提出、撤回、執行 =====

export interface FamilyDeletionState {
  scheduled: boolean;
  dueAt: string | null;
  requestedByMe: boolean;
}

export async function getFamilyDeletionState(familyId: string, memberId: string): Promise<FamilyDeletionState> {
  const f = await prisma.family.findUnique({ where: { id: familyId }, select: { deleteScheduledAt: true, deleteRequestedByMemberId: true } });
  return { scheduled: !!f?.deleteScheduledAt, dueAt: f?.deleteScheduledAt?.toISOString() ?? null, requestedByMe: f?.deleteRequestedByMemberId === memberId };
}

export async function requestFamilyDeletion(p: {
  familyId: string;
  requesterMemberId: string;
  now?: Date;
  notify?: Notifier;
}): Promise<{ dueAt: Date; alreadyScheduled: boolean; notified: boolean }> {
  const now = p.now ?? new Date();
  const notify = p.notify ?? pushNotifier;
  const requester = await prisma.familyMember.findFirst({ where: { id: p.requesterMemberId, familyId: p.familyId, isPlaceholder: false } });
  if (!requester || requester.role !== 'OWNER') throw new EraseError('not_owner', 'only the family owner can delete the whole family');
  const fam = await prisma.family.findUnique({ where: { id: p.familyId } });
  if (!fam) throw new EraseError('not_found', 'family not found');
  if (fam.deleteScheduledAt) return { dueAt: fam.deleteScheduledAt, alreadyScheduled: true, notified: false };

  const dueAt = addDays(now, FAMILY_DELETE_WAIT_DAYS);
  const claimed = await prisma.$transaction(async (tx) => {
    const r = await tx.family.updateMany({ where: { id: p.familyId, deleteScheduledAt: null }, data: { deleteScheduledAt: dueAt, deleteRequestedByMemberId: p.requesterMemberId } });
    if (r.count === 1) {
      await writeAudit(
        { familyId: p.familyId, actorMemberId: p.requesterMemberId, channel: 'LIFF', action: 'FAMILY_ERASE_SCHEDULE', targetType: 'FAMILY', targetId: p.familyId, detail: { dueAt: dueAt.toISOString(), waitDays: FAMILY_DELETE_WAIT_DAYS } },
        tx,
      );
    }
    return r.count === 1;
  });
  if (!claimed) {
    const again = await prisma.family.findUnique({ where: { id: p.familyId }, select: { deleteScheduledAt: true } });
    return { dueAt: again?.deleteScheduledAt ?? dueAt, alreadyScheduled: true, notified: false };
  }
  const members = await realMembers(p.familyId);
  const notified = await safeNotify(notify, members.map((m) => m.lineUserId), familyDeletionScheduledText({ familyName: fam.name, dueAt, liffUrl: await liffUrl() }), 'family-delete-scheduled');
  return { dueAt, alreadyScheduled: false, notified };
}

export async function cancelFamilyDeletion(p: { familyId: string; requesterMemberId: string; notify?: Notifier }): Promise<{ notified: boolean }> {
  const notify = p.notify ?? pushNotifier;
  const requester = await prisma.familyMember.findFirst({ where: { id: p.requesterMemberId, familyId: p.familyId, isPlaceholder: false } });
  if (!requester || requester.role !== 'OWNER') throw new EraseError('not_owner', 'only the family owner can cancel the deletion');
  const fam = await prisma.family.findUnique({ where: { id: p.familyId } });
  if (!fam) throw new EraseError('not_found', 'family not found');
  if (!fam.deleteScheduledAt) throw new EraseError('not_scheduled', 'no deletion is scheduled');

  await prisma.$transaction(async (tx) => {
    await tx.family.update({ where: { id: p.familyId }, data: { deleteScheduledAt: null, deleteRequestedByMemberId: null } });
    await writeAudit({ familyId: p.familyId, actorMemberId: p.requesterMemberId, channel: 'LIFF', action: 'FAMILY_ERASE_CANCEL', targetType: 'FAMILY', targetId: p.familyId }, tx);
  });
  const members = await realMembers(p.familyId);
  const notified = await safeNotify(notify, members.map((m) => m.lineUserId), familyDeletionCancelledText(fam.name), 'family-delete-cancelled');
  return { notified };
}

export interface EraseFamilyResult {
  deleted: boolean;
  members: number;
  transactions: number;
}

/**
 * 刪除整個家庭的全部資料（到期、不活躍、最後一人離開都走這裡）。冪等：家庭已不存在就回 deleted:false。
 * 順序照外鍵（Restrict）由內往外刪；AuditLog 不動（期滿才刪）。
 */
export async function eraseFamily(
  familyId: string,
  opts: { kind: 'FAMILY' | 'INACTIVE'; requestedByMemberId?: string | null; now?: Date },
): Promise<EraseFamilyResult> {
  const now = opts.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const fam = await tx.family.findUnique({ where: { id: familyId }, select: { id: true } });
    if (!fam) return { deleted: false, members: 0, transactions: 0 };

    const memberCount = await tx.familyMember.count({ where: { familyId, isPlaceholder: false } });
    const txCount = await tx.transaction.count({ where: { familyId } });

    await tx.transfer.deleteMany({ where: { familyId } });
    await tx.transaction.deleteMany({ where: { familyId } }); // 收據、明細連帶
    await tx.recurringRule.deleteMany({ where: { familyId } });
    await tx.savingsGoal.deleteMany({ where: { familyId } });
    await tx.budget.deleteMany({ where: { familyId } });
    await tx.cardStatement.deleteMany({ where: { familyId } });
    await tx.creditCard.deleteMany({ where: { familyId } });
    await tx.liability.deleteMany({ where: { familyId } }); // 利率變更、還款紀錄連帶
    await tx.account.deleteMany({ where: { familyId } });
    await tx.netWorthSnapshot.deleteMany({ where: { familyId } });
    await tx.category.deleteMany({ where: { familyId } });
    await tx.inviteLink.deleteMany({ where: { familyId } });
    await tx.settingChangeRequest.deleteMany({ where: { familyId } });
    await tx.medicalDocument.deleteMany({ where: { familyId } }); // 檔案連帶
    await tx.medicalConsent.deleteMany({ where: { familyId } });
    await tx.medicalFamilySetting.deleteMany({ where: { familyId } });
    await allowConsentDelete(tx);
    await tx.medicalConsentLog.deleteMany({ where: { familyId } });
    await tx.privacyConsent.deleteMany({ where: { familyId } });
    await tx.familyMember.deleteMany({ where: { familyId } });
    await tx.family.delete({ where: { id: familyId } });

    await tx.erasureRecord.create({ data: { kind: 'FAMILY', targetId: familyId, familyId, purgeAfter: addDays(now, ERASURE_LIST_DAYS) } });
    await writeAudit(
      {
        familyId,
        actorMemberId: opts.requestedByMemberId ?? null,
        channel: opts.requestedByMemberId ? 'LIFF' : 'SYSTEM',
        action: opts.kind === 'INACTIVE' ? 'FAMILY_ERASE_INACTIVE' : 'FAMILY_ERASE',
        targetType: 'FAMILY',
        targetId: familyId,
        detail: { members: memberCount, transactions: txCount },
      },
      tx,
    );
    return { deleted: true, members: memberCount, transactions: txCount };
  }, TX_OPTS);
}
