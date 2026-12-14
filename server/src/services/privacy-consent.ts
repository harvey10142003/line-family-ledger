// 隱私權政策同意紀錄（個資法落地 C）。
//
// 規則：
// - 沒同意（沒勾、沒確認年滿 18、版本不是現行版）就不能建立 FamilyMember：createFamily／joinFamily 一開頭就驗，
//   驗不過直接丟 ConsentError，資料庫一個字都不寫。
// - 同意紀錄只增不改：程式只有 create（這支與 privacy-erase.ts 刪除用），資料庫 trigger 擋 UPDATE／TRUNCATE，
//   DELETE 只有當事人刪除個人資料或刪除整個家庭的交易內（ledger.consent_erase=on）才放行。
// - 同一個交易內同時寫 AuditLog（CONSENT，detail 只放版本與動作）。
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../prisma';
import { PRIVACY_POLICY_VERSION, consentGateOn, isConsentVersionValid } from '../lib/privacy';
import { writeAudit } from './audit';

export type ConsentChannel = 'line_postback' | 'liff';
export type ConsentAction = 'create_family' | 'join_family' | 'reconsent';

export interface ConsentInput {
  policyVersion: string;
  ageConfirmed: boolean;
  channel: ConsentChannel;
}

export type ConsentErrorCode = 'consent_required' | 'age_not_confirmed' | 'version_mismatch';

export class ConsentError extends Error {
  constructor(public code: ConsentErrorCode, message: string) {
    super(message);
  }
}

/** 驗證同意內容（純函式，不碰資料庫）。回傳可寫入的值；不合格丟 ConsentError。 */
export function validateConsentInput(input: unknown): ConsentInput {
  if (!input || typeof input !== 'object') throw new ConsentError('consent_required', 'privacy consent required');
  const c = input as Partial<ConsentInput>;
  if (c.ageConfirmed !== true) throw new ConsentError('age_not_confirmed', 'age confirmation (18+) required');
  if (c.policyVersion !== PRIVACY_POLICY_VERSION) throw new ConsentError('version_mismatch', `policy version must be ${PRIVACY_POLICY_VERSION}`);
  const channel = c.channel === 'liff' ? 'liff' : 'line_postback';
  return { policyVersion: c.policyVersion, ageConfirmed: true, channel };
}

type Tx = Prisma.TransactionClient;

/** 在呼叫端的交易內寫一筆同意紀錄＋稽核。 */
export async function writeConsentTx(
  tx: Tx,
  p: { lineUserId: string; familyId: string; memberId: string; action: ConsentAction; consent: ConsentInput },
): Promise<void> {
  await tx.privacyConsent.create({
    data: {
      lineUserId: p.lineUserId,
      familyId: p.familyId,
      memberId: p.memberId,
      policyVersion: p.consent.policyVersion,
      channel: p.consent.channel,
      action: p.action,
      ageConfirmed: p.consent.ageConfirmed,
    },
  });
  await writeAudit(
    {
      familyId: p.familyId,
      actorMemberId: p.memberId,
      channel: p.consent.channel === 'liff' ? 'LIFF' : 'LINE',
      action: 'CONSENT',
      targetType: 'PRIVACY',
      targetId: p.memberId,
      subjectMemberId: p.memberId,
      detail: { policyVersion: p.consent.policyVersion, consentAction: p.action },
    },
    tx,
  );
}

/** 既有成員重新確認（政策改版，或政策上線前就加入的成員）。 */
export async function recordReconsent(member: { id: string; familyId: string; lineUserId: string }, input: unknown): Promise<void> {
  const consent = validateConsentInput(input);
  await prisma.$transaction((tx) => writeConsentTx(tx, { lineUserId: member.lineUserId, familyId: member.familyId, memberId: member.id, action: 'reconsent', consent }));
}

export interface ConsentStatus {
  valid: boolean;
  version: string | null;
  consentedAt: string | null;
}

export async function getConsentStatus(lineUserId: string, db: Pick<PrismaClient, 'privacyConsent'> = prisma): Promise<ConsentStatus> {
  const last = await db.privacyConsent.findFirst({
    where: { lineUserId, ageConfirmed: true },
    orderBy: { consentedAt: 'desc' },
    select: { policyVersion: true, consentedAt: true },
  });
  return { valid: isConsentVersionValid(last?.policyVersion), version: last?.policyVersion ?? null, consentedAt: last?.consentedAt.toISOString() ?? null };
}

/** 閘門：這位成員現在能不能用（沒同意現行版本 → false）。閘門關掉（測試）一律 true。 */
export async function memberMayUse(lineUserId: string): Promise<boolean> {
  if (!consentGateOn()) return true;
  return (await getConsentStatus(lineUserId)).valid;
}

/**
 * 開機時建 trigger（重複執行沒關係）：
 * - UPDATE、TRUNCATE 一律擋。
 * - DELETE 只在同一個交易內設了 ledger.consent_erase=on 才放行（當事人刪除個人資料、刪除整個家庭）。
 */
export async function ensurePrivacyConsentAppendOnly(db: Pick<PrismaClient, '$executeRawUnsafe'> = prisma): Promise<void> {
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION ledger_privacy_consent_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('ledger.consent_erase', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'PrivacyConsent is append-only (% blocked)', TG_OP USING ERRCODE = 'P0001';
    END
    $fn$`);
  await db.$executeRawUnsafe(`
    DO $do$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'privacy_consent_guard_row' AND tgrelid = '"PrivacyConsent"'::regclass) THEN
        CREATE TRIGGER privacy_consent_guard_row BEFORE UPDATE OR DELETE ON "PrivacyConsent"
          FOR EACH ROW EXECUTE FUNCTION ledger_privacy_consent_guard();
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'privacy_consent_guard_truncate' AND tgrelid = '"PrivacyConsent"'::regclass) THEN
        CREATE TRIGGER privacy_consent_guard_truncate BEFORE TRUNCATE ON "PrivacyConsent"
          FOR EACH STATEMENT EXECUTE FUNCTION ledger_privacy_consent_guard();
      END IF;
    END
    $do$`);
}
