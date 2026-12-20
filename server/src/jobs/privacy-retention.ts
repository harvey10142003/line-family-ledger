// 個資保存期限排程（個資法落地 E，政策第四點）。每天跑一次，也可由 POST /jobs/privacy-retention 手動觸發。
//
// 做五件事（順序固定；每一件獨立 try/catch，一個家庭失敗不擋其他）：
// 1. 刪除整個家庭到期：deleteScheduledAt <= now → eraseFamily（建立者提出、14 日等待期滿）。
// 2. 不活躍家庭刪除：inactiveNoticeAt 已過 30 日，而且通知後沒人使用（lastActiveAt 沒有比通知晚）→ eraseFamily。
// 3. 不活躍家庭通知：lastActiveAt 超過 24 個月、還沒通知、沒有排定刪除 → 先「認領」（inactiveNoticeAt）再推播全部成員。
//    推播失敗（封鎖等）只記錄，不影響期限（30 日從 inactiveNoticeAt 起算）。
// 4. 已刪除內部編號清單：purgeAfter 已過的清掉。
// 5. AuditLog 3 年期滿刪除（唯一例外路徑，services/audit-retention.ts）。
//
// 冪等：重跑不會重複通知（認領用條件更新）、不會重複刪除（家庭不在就略過）。
// 乾跑（dryRun）：只查、只回報「會做什麼」，不寫資料庫、不推播、不刪任何東西。
import { prisma } from '../prisma';
import { logger } from '../logger';
import { INACTIVE_FAMILY_MONTHS, INACTIVE_NOTICE_DAYS, addDays, addMonths, inactiveNoticeText } from '../lib/privacy';
import { eraseFamily, liffUrl, pushNotifier, safeNotify, type Notifier } from '../services/privacy-erase';
import { purgeExpiredAudit } from '../services/audit-retention';
import { purgeExpiredMedical } from '../services/medical';

export interface RetentionReport {
  dryRun: boolean;
  at: string;
  scheduledDeletions: string[]; // 到期而刪除（或乾跑時「會」刪除）的家庭內部編號
  inactiveDeletions: string[];
  inactiveNotices: string[];
  noticePushFailed: number;
  erasureRecordsPurged: number;
  auditExpired: number;
  auditDeleted: number;
  medicalExpired: number;
  medicalDeleted: number;
  errors: number;
}

export async function runPrivacyRetention(opts: { now?: Date; dryRun?: boolean; notify?: Notifier } = {}): Promise<RetentionReport> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const notify = opts.notify ?? pushNotifier;
  const report: RetentionReport = {
    dryRun,
    at: now.toISOString(),
    scheduledDeletions: [],
    inactiveDeletions: [],
    inactiveNotices: [],
    noticePushFailed: 0,
    erasureRecordsPurged: 0,
    auditExpired: 0,
    auditDeleted: 0,
    medicalExpired: 0,
    medicalDeleted: 0,
    errors: 0,
  };

  // 1. 排定刪除到期
  const due = await prisma.family.findMany({ where: { deleteScheduledAt: { lte: now } }, select: { id: true, deleteRequestedByMemberId: true } });
  for (const f of due) {
    try {
      if (!dryRun) {
        const r = await eraseFamily(f.id, { kind: 'FAMILY', requestedByMemberId: f.deleteRequestedByMemberId, now });
        if (!r.deleted) continue;
      }
      report.scheduledDeletions.push(f.id);
    } catch (err) {
      report.errors++;
      logger.error({ familyId: f.id, error: err instanceof Error ? err.name : typeof err }, 'scheduled family erase failed');
    }
  }

  // 2. 不活躍：通知滿 30 日且之後沒人使用 → 刪除
  const deleteBefore = addDays(now, -INACTIVE_NOTICE_DAYS);
  const overdue = await prisma.family.findMany({
    where: { inactiveNoticeAt: { not: null, lte: deleteBefore }, deleteScheduledAt: null },
    select: { id: true, inactiveNoticeAt: true, lastActiveAt: true },
  });
  for (const f of overdue) {
    if (f.inactiveNoticeAt && f.lastActiveAt.getTime() > f.inactiveNoticeAt.getTime()) continue; // 通知後有人用過（touch 會清標記，這裡再保險一次）
    try {
      if (!dryRun) {
        const r = await eraseFamily(f.id, { kind: 'INACTIVE', requestedByMemberId: null, now });
        if (!r.deleted) continue;
      }
      report.inactiveDeletions.push(f.id);
    } catch (err) {
      report.errors++;
      logger.error({ familyId: f.id, error: err instanceof Error ? err.name : typeof err }, 'inactive family erase failed');
    }
  }

  // 3. 不活躍：超過 24 個月 → 通知（先認領再推，重跑不會重複推）
  const inactiveBefore = addMonths(now, -INACTIVE_FAMILY_MONTHS);
  const stale = await prisma.family.findMany({
    where: { lastActiveAt: { lt: inactiveBefore }, inactiveNoticeAt: null, deleteScheduledAt: null },
    select: { id: true, name: true },
  });
  for (const f of stale) {
    try {
      if (dryRun) {
        report.inactiveNotices.push(f.id);
        continue;
      }
      const claimed = await prisma.family.updateMany({ where: { id: f.id, inactiveNoticeAt: null, lastActiveAt: { lt: inactiveBefore } }, data: { inactiveNoticeAt: now } });
      if (claimed.count !== 1) continue; // 別台機器剛處理、或剛好有人用了
      report.inactiveNotices.push(f.id);
      const members = await prisma.familyMember.findMany({ where: { familyId: f.id, isPlaceholder: false }, select: { lineUserId: true } });
      const ok = await safeNotify(
        notify,
        members.map((m) => m.lineUserId),
        inactiveNoticeText({ familyName: f.name, deleteAt: addDays(now, INACTIVE_NOTICE_DAYS), liffUrl: await liffUrl() }),
        'inactive-notice',
      );
      if (!ok) report.noticePushFailed++;
    } catch (err) {
      report.errors++;
      logger.error({ familyId: f.id, error: err instanceof Error ? err.name : typeof err }, 'inactive notice failed');
    }
  }

  // 4. 已刪除內部編號清單（備份期滿）
  try {
    if (dryRun) report.erasureRecordsPurged = await prisma.erasureRecord.count({ where: { purgeAfter: { lt: now } } });
    else report.erasureRecordsPurged = (await prisma.erasureRecord.deleteMany({ where: { purgeAfter: { lt: now } } })).count;
  } catch (err) {
    report.errors++;
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'erasure record purge failed');
  }

  // 5. AuditLog 3 年期滿
  try {
    const a = await purgeExpiredAudit({ now, dryRun });
    report.auditExpired = a.expired;
    report.auditDeleted = a.deleted;
  } catch (err) {
    report.errors++;
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'audit retention purge failed');
  }

  // 6. 醫療文件保存年限（家庭設定了 retentionYears 的才處理；沒設＝不自動刪）
  try {
    const m = await purgeExpiredMedical({ now, dryRun });
    report.medicalExpired = m.expired;
    report.medicalDeleted = m.deleted;
  } catch (err) {
    report.errors++;
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical retention purge failed');
  }

  logger.info({ retention: report }, 'privacy retention run');
  return report;
}

/** 排程用：預設真的執行；PRIVACY_RETENTION_DRY_RUN=true 時只乾跑（上線前驗證、緊急停手用）。 */
export function retentionDryRunFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PRIVACY_RETENTION_DRY_RUN === 'true';
}
