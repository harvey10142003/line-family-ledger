// 收據記帳的 LINE 回覆文字（純函式，測試直接比對輸出）。給消費者看的 LINE 訊息，沿用既有 emoji 風格。
// 一筆摘要（商店、時間、總額、付款方式、發票號碼）＋明細清單（0 元也列，套餐內含／附屬選項縮排）；
// 明細太長只列前 MAX_LINES 項＋「共 N 項，完整明細在記帳簿」。
import type { ReceiptNorm } from '../lib/receipt';
import { ymdTaipei } from '../lib/time-tw';

export const MAX_ITEM_LINES = 12;

const ntd = (n: number) => `$${n.toLocaleString('en-US')}`;

function hm(d: Date): string {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

export function receiptWhenText(norm: Pick<ReceiptNorm, 'paidAt' | 'hasTime'>): string {
  return norm.hasTime ? `${ymdTaipei(norm.paidAt)} ${hm(norm.paidAt)}` : ymdTaipei(norm.paidAt);
}

function itemLine(it: ReceiptNorm['items'][number], all: ReceiptNorm['items']): string {
  const parent = it.parentSeq != null ? all[it.parentSeq - 1] : undefined;
  const indent = !parent ? '・' : parent.parentSeq != null ? '　　└ ' : '　└ ';
  const qty = it.quantity && it.quantity !== 1 ? ` x${it.quantity}` : '';
  const price = it.amount === 0 ? (it.isOption ? '' : ' 0 元') : ` ${it.amount < 0 ? '-' : ''}${ntd(Math.abs(it.amount))}`;
  return `${indent}${it.name}${qty}${price}`;
}

export function buildReceiptReply(params: {
  norm: ReceiptNorm;
  memberName: string;
  paymentLabel: string | null;
  paymentMatched: boolean;
  categoryTotals: { name: string; icon: string | null; amount: number }[];
  budgetAlert?: string | null;
}): string {
  const { norm } = params;
  const merchant = [norm.merchantName, norm.merchantBranch].filter(Boolean).join(' ');
  const lines: string[] = ['已從收據記帳 📸✅（一張記成一筆）'];
  if (merchant) lines.push(`🏪 ${merchant}`);
  lines.push(`📅 ${receiptWhenText(norm)}`);
  lines.push(`💰 ${ntd(norm.paidAmount)}${norm.items.length ? `（${norm.items.length} 項明細）` : ''}`);
  if (norm.taxAmount != null && norm.salesAmount != null) lines.push(`　銷售額 ${ntd(norm.salesAmount)}／稅額 ${ntd(norm.taxAmount)}`);
  if (norm.discountAmount) lines.push(`　折扣 -${ntd(norm.discountAmount)}`);
  if (norm.serviceCharge) lines.push(`　服務費 ${ntd(norm.serviceCharge)}`);

  const payTo = params.paymentLabel ?? '未指定帳戶';
  if (norm.paymentRaw) lines.push(`💳 ${norm.paymentRaw} → ${payTo}`);
  else lines.push(`💳 ${payTo}`);
  if (norm.invoiceNo) lines.push(`🧾 發票 ${norm.invoiceNo}`);

  if (norm.items.length) {
    lines.push('', '明細：');
    for (const it of norm.items.slice(0, MAX_ITEM_LINES)) lines.push(itemLine(it, norm.items));
    if (norm.items.length > MAX_ITEM_LINES) lines.push(`…共 ${norm.items.length} 項，完整明細在記帳簿`);
  }

  const cats = params.categoryTotals;
  if (cats.length) {
    lines.push('', cats.length > 1 ? '分類（依品項）：' : '分類：');
    for (const c of cats) lines.push(`${c.icon ?? '・'} ${c.name} ${ntd(c.amount)}`);
  }
  lines.push(`記錄者：${params.memberName}`);

  const notes: string[] = [];
  if (norm.dateAdjusted) notes.push(`⚠️ 收據日期辨識為 ${norm.recognizedDate}，日期已改為今天，請確認。`);
  if (!params.paymentMatched) {
    notes.push(norm.paymentRaw ? `💡 付款方式「${norm.paymentRaw}」對不到帳戶或信用卡，先記在「${payTo}」。` : `💡 收據上看不出付款方式，先記在「${payTo}」。`);
  }
  if (notes.length) lines.push('', ...notes);
  if (params.budgetAlert) lines.push('', params.budgetAlert);
  lines.push('', '金額、分類、付款方式有誤可在記帳簿裡調整。');
  return lines.join('\n');
}

export function buildDuplicateReply(dup: { memberName: string | null; recordedAt: Date; amount: number }, norm: Pick<ReceiptNorm, 'invoiceNo' | 'merchantName'>): string {
  const who = dup.memberName ? `${dup.memberName} 在 ${ymdTaipei(dup.recordedAt).slice(5).replace('-', '/')} ${hm(dup.recordedAt)} 記過` : '家人已經記過';
  const what = norm.invoiceNo ? `發票 ${norm.invoiceNo}` : norm.merchantName ?? '這張收據';
  return `這張收據已經記過了 🙌\n${what}（${ntd(dup.amount)}）${who}，這次沒有重複記帳。\n\n要看明細請打開記帳簿。`;
}
