// 存取與操作紀錄（AuditLog）保存 3 年，期滿刪除（個資法落地 E-2，政策第四點）。
//
// 這是全專案「唯一」能刪 AuditLog 的地方：在同一個交易內先設 ledger.audit_purge=on，資料庫 trigger
// （services/audit.ts ensureAuditAppendOnly）才放行，而且只放行 createdAt 已超過 3 年的列——
// 就算這裡的 WHERE 寫錯，trigger 也會把還沒期滿的列擋下來（整個交易失敗，什麼都不刪）。
// 刪除請求（刪個人資料、刪整個家庭）不走這裡：AuditLog 沒有外鍵，那些路徑碰不到它（政策第八點）。
import { prisma } from '../prisma';
import { logger } from '../logger';
import { AUDIT_RETENTION_YEARS, addYears } from '../lib/privacy';

export interface AuditPurgeResult {
  cutoff: string;
  expired: number;
  deleted: number;
}

export function auditCutoff(now: Date): Date {
  return addYears(now, -AUDIT_RETENTION_YEARS);
}

export async function purgeExpiredAudit(opts: { now?: Date; dryRun?: boolean } = {}): Promise<AuditPurgeResult> {
  const now = opts.now ?? new Date();
  const cutoff = auditCutoff(now);
  const expired = await prisma.auditLog.count({ where: { createdAt: { lt: cutoff } } });
  if (opts.dryRun || expired === 0) return { cutoff: cutoff.toISOString(), expired, deleted: 0 };

  const deleted = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('ledger.audit_purge', 'on', true)`;
    return tx.$executeRaw`DELETE FROM "AuditLog" WHERE "createdAt" < ${cutoff}`;
  });
  logger.info({ expired, deleted }, 'audit log retention purge');
  return { cutoff: cutoff.toISOString(), expired, deleted };
}
