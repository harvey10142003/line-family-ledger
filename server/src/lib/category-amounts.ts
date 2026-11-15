// 「分類金額來源」唯一出口（11-15 Shark 決定：分類看品項，不看發票）。
//
// 一筆交易在分類統計裡要算成哪些分類、各多少：
// - 有收據明細（ReceiptItem）→ 依每個品項的 categoryId 加總 allocatedAmount（稅、折扣、服務費已分攤）。
//   交易金額後來被改過、跟明細加總對不上 → 依明細比例重新分到交易金額（差額掛最大的），保證各分類加總＝交易金額。
// - 沒有明細（打字記帳、舊資料、只有總額的收據）→ 整筆算 Transaction.categoryId。
// 分類占比、月報 Top、分類預算、預算週報、CSV 匯出都走這支（services/transaction.ts getMonthlySummary、lib/csv.ts 匯出）。
// 成員占比、帳戶餘額、分帳結算仍以整筆 Transaction 計（付款是一次付的），不走這支。
import { allocateAmounts } from './receipt';

type Num = number | string | { toString(): string };

export interface SliceItem {
  categoryId: string;
  allocatedAmount: Num;
}

export interface SliceSource {
  categoryId: string;
  amount: Num;
  receipt?: { items?: SliceItem[] | null } | null;
}

export interface CategorySlice {
  categoryId: string;
  amount: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function categorySlices(tx: SliceSource): CategorySlice[] {
  const total = r2(Number(tx.amount));
  const items = tx.receipt?.items ?? [];
  if (!items.length) return [{ categoryId: tx.categoryId, amount: total }];
  const weights = items.map((it) => Number(it.allocatedAmount));
  const sum = r2(weights.reduce((s, a) => s + a, 0));
  const amounts = Math.abs(sum - total) < 0.005 ? weights : allocateAmounts(weights, total);
  const map = new Map<string, number>();
  items.forEach((it, i) => map.set(it.categoryId, r2((map.get(it.categoryId) ?? 0) + amounts[i])));
  return [...map.entries()].filter(([, a]) => Math.abs(a) > 0.004).map(([categoryId, amount]) => ({ categoryId, amount }));
}

/** 這筆交易的明細是不是跨了兩個以上分類（記帳簿顯示「多分類」） */
export function isMultiCategory(tx: SliceSource): boolean {
  return categorySlices(tx).length > 1;
}

/** Prisma include：要算分類金額的查詢一律帶這段 */
export const SLICE_INCLUDE = { receipt: { select: { items: { select: { categoryId: true, allocatedAmount: true } } } } } as const;
