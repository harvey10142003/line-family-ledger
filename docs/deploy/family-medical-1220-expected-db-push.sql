-- 家庭醫療管理（family-medical-1220）：開機 `prisma db push`（不帶 --accept-data-loss）預期產生的 SQL。
-- 全部是「只加不改」：4 個新列舉、5 張新表（MedicalConsent、MedicalConsentLog、MedicalFamilySetting、MedicalDocument、MedicalFile）、索引與外鍵。
-- 既有表沒有任何欄位變動（Family 只多一個 Prisma 反向關聯，資料庫沒有變化）。沒有 DROP、沒有改型別。
-- 舊版程式碼不認得這些表，照常運作（回退安全）；但舊映像開機的 db push 會想刪掉這 5 張表而被擋住起不來 →
-- 回退必須 SKIP_DB_PUSH=1（見 rollback.md「家庭醫療」一節）。不要手動 DROP 這 5 張表回退，會丟醫療資料與同意證據。
-- MedicalConsentLog 的 append-only trigger 不在 db push 內：由程式開機時建立（services/medical-consent-log.ts，
-- CREATE OR REPLACE FUNCTION ＋ 條件式 CREATE TRIGGER，可重複執行；與 PrivacyConsent、AuditLog 同做法）。

-- CreateEnum
CREATE TYPE "MedicalDocType" AS ENUM ('OUTPATIENT_RECEIPT', 'INPATIENT_RECEIPT', 'DIAGNOSIS_CERT', 'PRESCRIPTION', 'LAB_REPORT', 'VACCINE', 'REFERRAL', 'INSURANCE_CLAIM', 'OTHER');

-- CreateEnum
CREATE TYPE "MedicalStatus" AS ENUM ('PENDING_MANUAL', 'NEEDS_REVIEW', 'READY');

-- CreateEnum
CREATE TYPE "MedicalVisibility" AS ENUM ('PRIVATE', 'FAMILY');

-- CreateEnum
CREATE TYPE "MedicalCoverage" AS ENUM ('NHI', 'SELF_PAY', 'MIXED', 'UNKNOWN');

-- CreateTable
CREATE TABLE "MedicalConsent" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "noticeVersion" TEXT NOT NULL,
    "consentedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "withdrawnAt" TIMESTAMP(3),

    CONSTRAINT "MedicalConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MedicalConsentLog" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "lineUserId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "noticeVersion" TEXT NOT NULL,
    "noticeSha256" TEXT NOT NULL,
    "checkboxVersion" TEXT,
    "documentId" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MedicalConsentLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MedicalFamilySetting" (
    "familyId" TEXT NOT NULL,
    "reminderEnabled" BOOLEAN NOT NULL DEFAULT true,
    "retentionYears" INTEGER,
    "showFacilityInNote" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MedicalFamilySetting_pkey" PRIMARY KEY ("familyId")
);

-- CreateTable
CREATE TABLE "MedicalDocument" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "uploaderMemberId" TEXT NOT NULL,
    "patientMemberId" TEXT,
    "requestedPatientMemberId" TEXT,
    "patientDeclined" BOOLEAN NOT NULL DEFAULT false,
    "visibility" "MedicalVisibility" NOT NULL DEFAULT 'PRIVATE',
    "docType" "MedicalDocType" NOT NULL DEFAULT 'OTHER',
    "status" "MedicalStatus" NOT NULL DEFAULT 'PENDING_MANUAL',
    "source" TEXT NOT NULL,
    "visitDate" TIMESTAMP(3),
    "facility" TEXT,
    "department" TEXT,
    "doctor" TEXT,
    "diagnosisEnc" TEXT,
    "medicationsEnc" TEXT,
    "totalAmount" DECIMAL(12,2),
    "selfPayAmount" DECIMAL(12,2),
    "coverage" "MedicalCoverage" NOT NULL DEFAULT 'UNKNOWN',
    "nextVisitDate" TIMESTAMP(3),
    "nextVisitRemindedAt" TIMESTAMP(3),
    "unverified" TEXT[],
    "linkedTransactionId" TEXT,
    "expenseClaimed" BOOLEAN NOT NULL DEFAULT false,
    "aiSent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MedicalDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MedicalFile" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "mimeType" TEXT NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MedicalFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MedicalConsent_memberId_key" ON "MedicalConsent"("memberId");

-- CreateIndex
CREATE INDEX "MedicalConsent_familyId_idx" ON "MedicalConsent"("familyId");

-- CreateIndex
CREATE INDEX "MedicalConsentLog_familyId_idx" ON "MedicalConsentLog"("familyId");

-- CreateIndex
CREATE INDEX "MedicalConsentLog_memberId_createdAt_idx" ON "MedicalConsentLog"("memberId", "createdAt");

-- CreateIndex
CREATE INDEX "MedicalDocument_familyId_visitDate_idx" ON "MedicalDocument"("familyId", "visitDate");

-- CreateIndex
CREATE INDEX "MedicalDocument_familyId_patientMemberId_idx" ON "MedicalDocument"("familyId", "patientMemberId");

-- CreateIndex
CREATE INDEX "MedicalDocument_uploaderMemberId_idx" ON "MedicalDocument"("uploaderMemberId");

-- CreateIndex
CREATE INDEX "MedicalDocument_nextVisitDate_idx" ON "MedicalDocument"("nextVisitDate");

-- CreateIndex
CREATE INDEX "MedicalFile_documentId_idx" ON "MedicalFile"("documentId");

-- AddForeignKey
ALTER TABLE "MedicalDocument" ADD CONSTRAINT "MedicalDocument_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "Family"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalFile" ADD CONSTRAINT "MedicalFile_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "MedicalDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

