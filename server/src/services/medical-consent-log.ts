// 醫療同意證據（12-20，法務審查 M4）：append-only。每次同意、撤回、就診人同意或拒絕、替家人上傳聲明各寫一列，
// 含管道、告知版本、告知全文雜湊、勾選文字版本；LIFF 路徑另記 User-Agent，不記 IP。
// MedicalConsent 只是「現在狀態」（可被覆蓋），不能當證據；證據以這張表為準。
// trigger 比照 PrivacyConsent：UPDATE、TRUNCATE 一律擋；DELETE 只在同一個交易內設了 ledger.consent_erase=on 才放行
// （成員自助刪除個人資料、刪除整個家庭；privacy-erase.ts 的 allowConsentDelete 已會設）。
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../prisma';
import { MEDICAL_CHECKBOX_VERSION, MEDICAL_DECLARATION_VERSION, medicalNoticeSha256 } from '../lib/medical';

export type MedicalConsentAction = 'grant' | 'withdraw' | 'withdraw_erase' | 'patient_accept' | 'patient_decline' | 'upload_declaration';
export type MedicalConsentChannel = 'liff' | 'line_postback';

type Db = Prisma.TransactionClient | typeof prisma;

export async function appendMedicalConsentLog(
  db: Db,
  member: { id: string; familyId: string; lineUserId?: string },
  p: { action: MedicalConsentAction; channel: MedicalConsentChannel; noticeVersion: string; documentId?: string | null; userAgent?: string | null },
): Promise<void> {
  const lineUserId = member.lineUserId ?? (await db.familyMember.findUnique({ where: { id: member.id }, select: { lineUserId: true } }))?.lineUserId ?? '';
  await db.medicalConsentLog.create({
    data: {
      familyId: member.familyId,
      memberId: member.id,
      lineUserId,
      action: p.action,
      channel: p.channel,
      noticeVersion: p.noticeVersion,
      noticeSha256: medicalNoticeSha256(p.noticeVersion) ?? '',
      checkboxVersion: p.action === 'upload_declaration' ? MEDICAL_DECLARATION_VERSION : p.action === 'grant' ? MEDICAL_CHECKBOX_VERSION : null,
      documentId: p.documentId ?? null,
      // 只有 LIFF 記 User-Agent，截短；絕不記 IP
      userAgent: p.channel === 'liff' && p.userAgent ? p.userAgent.slice(0, 300) : null,
    },
  });
}

/** 這位成員有沒有聲明過「替家人上傳」（任一管道、任一時間）。LINE 第一次用「醫療」指令才需要按鈕確認。 */
export async function hasUploadDeclaration(memberId: string): Promise<boolean> {
  return (await prisma.medicalConsentLog.count({ where: { memberId, action: 'upload_declaration' } })) > 0;
}

/** 開機時建 trigger（重複執行沒關係）。 */
export async function ensureMedicalConsentLogAppendOnly(db: Pick<PrismaClient, '$executeRawUnsafe'> = prisma): Promise<void> {
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION ledger_medical_consent_log_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('ledger.consent_erase', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'MedicalConsentLog is append-only (% blocked)', TG_OP USING ERRCODE = 'P0001';
    END
    $fn$`);
  await db.$executeRawUnsafe(`
    DO $do$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'medical_consent_log_guard_row' AND tgrelid = '"MedicalConsentLog"'::regclass) THEN
        CREATE TRIGGER medical_consent_log_guard_row BEFORE UPDATE OR DELETE ON "MedicalConsentLog"
          FOR EACH ROW EXECUTE FUNCTION ledger_medical_consent_log_guard();
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'medical_consent_log_guard_truncate' AND tgrelid = '"MedicalConsentLog"'::regclass) THEN
        CREATE TRIGGER medical_consent_log_guard_truncate BEFORE TRUNCATE ON "MedicalConsentLog"
          FOR EACH STATEMENT EXECUTE FUNCTION ledger_medical_consent_log_guard();
      END IF;
    END
    $do$`);
}
