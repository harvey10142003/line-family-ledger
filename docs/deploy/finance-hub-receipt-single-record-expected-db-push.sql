-- 財務中樞：收據一張記成一筆（feat/finance-hub-receipt-single-record，11-15）從 origin/main 75e2569（目前正式）結構執行 prisma db push 時的預期 SQL
-- 產生方式：prisma migrate diff --from-url <已套 75e2569 結構的庫> --to-schema-datamodel prisma/schema.prisma --script
--
-- 只加不改，不刪資料：
--   1. Receipt 加 40 個表頭欄位（全部可為 null；dateAdjusted NOT NULL DEFAULT false、imageUrls DEFAULT 空陣列，舊列自動帶預設）
--   2. 新表 ReceiptItem（明細列，外鍵：Receipt CASCADE、自己的 parentId SET NULL、Category RESTRICT——同 Transaction.categoryId）
--   3. 兩個一般索引（Receipt familyId+invoiceNo、familyId+dedupeKey），ReceiptItem 兩個索引
-- 刻意不加唯一約束：Prisma 把「新增唯一約束」當成資料遺失警告，開機 db push（不帶 --accept-data-loss）會失敗、容器起不來。
-- 同一張收據不重記改由入帳時 advisory lock＋交易內再查（services/receipt.ts）。
--
-- 本機驗證（WSL PostgreSQL 18，11-15）：
--   - 75e2569 結構＋舊資料（2 筆 Transaction、1 筆舊格式 Receipt）→ db push（不帶 --accept-data-loss）通過，
--     舊 Transaction 每列 md5 相同、舊 Receipt 原欄位值不變
--   - 升級後結構與乾淨庫 db push 的結構 migrate diff --exit-code＝0（完全一致）
--
-- 回退注意：舊映像的 db push 會想刪 ReceiptItem 表與 Receipt 新欄位 → 不帶 --accept-data-loss 會失敗。
--   回退一律帶 SKIP_DB_PUSH=1（docs/deploy/rollback.md）。舊程式讀不到 ReceiptItem：回退期間新收據的分類占比會變回整筆算主要分類（金額總數不變）。

-- AlterTable
ALTER TABLE "Receipt" ADD COLUMN     "carrierMasked" TEXT,
ADD COLUMN     "carrierType" TEXT,
ADD COLUMN     "cashierNo" TEXT,
ADD COLUMN     "confidence" DOUBLE PRECISION,
ADD COLUMN     "currency" TEXT,
ADD COLUMN     "dateAdjusted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "dedupeKey" TEXT,
ADD COLUMN     "discountAmount" DECIMAL(12,2),
ADD COLUMN     "docType" TEXT,
ADD COLUMN     "donationCode" TEXT,
ADD COLUMN     "familyId" TEXT,
ADD COLUMN     "guestCount" INTEGER,
ADD COLUMN     "imageUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "invoiceNo" TEXT,
ADD COLUMN     "invoiceRandomCode" TEXT,
ADD COLUMN     "itemsSubtotal" DECIMAL(12,2),
ADD COLUMN     "machineNo" TEXT,
ADD COLUMN     "merchantAddress" TEXT,
ADD COLUMN     "merchantBranch" TEXT,
ADD COLUMN     "merchantName" TEXT,
ADD COLUMN     "merchantPhone" TEXT,
ADD COLUMN     "merchantTaxId" TEXT,
ADD COLUMN     "originalAmount" DECIMAL(14,2),
ADD COLUMN     "pageInfo" TEXT,
ADD COLUMN     "paidAmount" DECIMAL(12,2),
ADD COLUMN     "paymentCardLast4" TEXT,
ADD COLUMN     "paymentKind" TEXT,
ADD COLUMN     "paymentRaw" TEXT,
ADD COLUMN     "printedAt" TIMESTAMP(3),
ADD COLUMN     "purchasedAt" TIMESTAMP(3),
ADD COLUMN     "rawText" TEXT,
ADD COLUMN     "recognizedDate" TEXT,
ADD COLUMN     "remark" TEXT,
ADD COLUMN     "salesAmount" DECIMAL(12,2),
ADD COLUMN     "serviceCharge" DECIMAL(12,2),
ADD COLUMN     "sourceMessageId" TEXT,
ADD COLUMN     "tableNo" TEXT,
ADD COLUMN     "taxAmount" DECIMAL(12,2),
ADD COLUMN     "totalAmount" DECIMAL(12,2),
ADD COLUMN     "tradeSerial" TEXT;

-- CreateTable
CREATE TABLE "ReceiptItem" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" DECIMAL(10,3),
    "unitPrice" DECIMAL(12,2),
    "amount" DECIMAL(12,2) NOT NULL,
    "allocatedAmount" DECIMAL(12,2) NOT NULL,
    "taxFlag" TEXT,
    "parentId" TEXT,
    "isComboPart" BOOLEAN NOT NULL DEFAULT false,
    "isOption" BOOLEAN NOT NULL DEFAULT false,
    "categoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReceiptItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReceiptItem_receiptId_idx" ON "ReceiptItem"("receiptId");

-- CreateIndex
CREATE INDEX "ReceiptItem_familyId_categoryId_idx" ON "ReceiptItem"("familyId", "categoryId");

-- CreateIndex
CREATE INDEX "Receipt_familyId_dedupeKey_idx" ON "Receipt"("familyId", "dedupeKey");

-- CreateIndex
CREATE INDEX "Receipt_familyId_invoiceNo_idx" ON "Receipt"("familyId", "invoiceNo");

-- AddForeignKey
ALTER TABLE "ReceiptItem" ADD CONSTRAINT "ReceiptItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "Receipt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceiptItem" ADD CONSTRAINT "ReceiptItem_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ReceiptItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceiptItem" ADD CONSTRAINT "ReceiptItem_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

