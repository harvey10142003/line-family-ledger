-- 個資法落地（privacy-notice-consent-1203）：開機 `prisma db push`（不帶 --accept-data-loss）預期產生的 SQL。
-- 全部是「只加不改」：新增欄位（含預設值或可空）、新增兩張表、新增索引。沒有刪欄、改型別、改名，
-- 所以舊版程式碼不認得這些欄位也照常運作（回退安全）。
--
-- 對既有資料的影響：
--   Family.lastActiveAt 預設 now()：加欄位當下所有既有家庭一律「剛使用過」，等於從 push 當天重新起算 24 個月。
--   既有成員沒有 PrivacyConsent 紀錄：下次互動時被要求確認政策（閘門 PRIVACY_CONSENT_GATE，預設開）。
--
-- 另外，開機時 server/src/index.ts 會呼叫 ensurePrivacyConsentAppendOnly() 建立 PrivacyConsent 的
-- append-only trigger，並重新套用 ensureAuditAppendOnly()（AuditLog 的 DELETE 例外：
-- 僅在交易內設 ledger.audit_purge='on' 且列的 createdAt 早於 3 年前才放行）。那兩段是 CREATE OR REPLACE FUNCTION /
-- DROP TRIGGER IF EXISTS + CREATE TRIGGER，不屬於 db push。
--
-- 回退：設環境變數 SKIP_DB_PUSH=1 並換回上一版映像即可；新欄位與新表留著不影響舊版。
-- 不要用 DROP COLUMN 回退（會丟資料）。

-- AlterTable
ALTER TABLE "Family" ADD COLUMN     "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "inactiveNoticeAt" TIMESTAMP(3),
ADD COLUMN     "deleteScheduledAt" TIMESTAMP(3),
ADD COLUMN     "deleteRequestedByMemberId" TEXT;

-- AlterTable
ALTER TABLE "FamilyMember" ADD COLUMN     "isPlaceholder" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "PrivacyConsent" (
    "id" TEXT NOT NULL,
    "lineUserId" TEXT NOT NULL,
    "familyId" TEXT,
    "memberId" TEXT,
    "policyVersion" TEXT NOT NULL,
    "consentedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "channel" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "ageConfirmed" BOOLEAN NOT NULL,

    CONSTRAINT "PrivacyConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErasureRecord" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "erasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "purgeAfter" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ErasureRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PrivacyConsent_lineUserId_consentedAt_idx" ON "PrivacyConsent"("lineUserId", "consentedAt");

-- CreateIndex
CREATE INDEX "PrivacyConsent_familyId_idx" ON "PrivacyConsent"("familyId");

-- CreateIndex
CREATE INDEX "PrivacyConsent_memberId_idx" ON "PrivacyConsent"("memberId");

-- CreateIndex
CREATE INDEX "ErasureRecord_purgeAfter_idx" ON "ErasureRecord"("purgeAfter");

-- CreateIndex
CREATE INDEX "Family_lastActiveAt_idx" ON "Family"("lastActiveAt");

-- CreateIndex
CREATE INDEX "Family_deleteScheduledAt_idx" ON "Family"("deleteScheduledAt");
