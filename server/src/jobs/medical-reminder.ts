// 回診提醒（12-20）：每天 09:00（台北）把「明天回診」的就診人推一則 LINE。
// - 只推給就診人本人（已同意醫療功能、沒撤回）；家庭設定關掉提醒就不推。
// - 先「認領」（nextVisitRemindedAt 條件更新）再推：重跑、多台機器不會重複推；推失敗只記錄。
// - 推播文字只放日期、院所、科別，不放診斷與藥品；LINE 上別人看不到本人手機以外的內容。
import { prisma } from '../prisma';
import { logger } from '../logger';
import { ymdTaipei } from '../lib/time-tw';
import { MEDICAL_NOTICE_VERSION } from '../lib/medical';

export interface MedicalReminderReport {
  date: string;
  due: number;
  pushed: number;
  skipped: number;
  failed: number;
}

export type MedicalPusher = (lineUserId: string, text: string) => Promise<void>;

const defaultPusher: MedicalPusher = async (to, text) => {
  const { lineClient } = await import('../line/client');
  await lineClient.pushMessage({ to, messages: [{ type: 'text', text }] });
};

export async function sendMedicalFollowUpReminders(opts: { now?: Date; push?: MedicalPusher } = {}): Promise<MedicalReminderReport> {
  const now = opts.now ?? new Date();
  const push = opts.push ?? defaultPusher;
  const tomorrow = ymdTaipei(new Date(now.getTime() + 24 * 3600_000));
  const start = new Date(`${tomorrow}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 24 * 3600_000);
  const report: MedicalReminderReport = { date: tomorrow, due: 0, pushed: 0, skipped: 0, failed: 0 };
  const docs = await prisma.medicalDocument.findMany({ where: { nextVisitDate: { gte: start, lt: end }, nextVisitRemindedAt: null, patientMemberId: { not: null } } });
  report.due = docs.length;
  for (const d of docs) {
    try {
      const [setting, consent, patient] = await Promise.all([
        prisma.medicalFamilySetting.findUnique({ where: { familyId: d.familyId } }),
        prisma.medicalConsent.findUnique({ where: { memberId: d.patientMemberId as string } }),
        prisma.familyMember.findUnique({ where: { id: d.patientMemberId as string } }),
      ]);
      if (setting && !setting.reminderEnabled) { report.skipped++; continue; }
      if (!consent || consent.withdrawnAt || consent.noticeVersion !== MEDICAL_NOTICE_VERSION || !patient || patient.isPlaceholder) { report.skipped++; continue; }
      const claimed = await prisma.medicalDocument.updateMany({ where: { id: d.id, nextVisitRemindedAt: null }, data: { nextVisitRemindedAt: now } });
      if (claimed.count !== 1) continue;
      const where = [d.facility, d.department].filter(Boolean).join(' ');
      try {
        await push(patient.lineUserId, `回診提醒：明天（${tomorrow}）有回診${where ? `，${where}` : ''}。\n記得帶健保卡與相關單據。`);
        report.pushed++;
      } catch (err) {
        report.failed++;
        logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical reminder push failed');
      }
    } catch (err) {
      report.failed++;
      logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical reminder failed');
    }
  }
  logger.info({ medicalReminder: report }, 'medical follow-up reminders');
  return report;
}
