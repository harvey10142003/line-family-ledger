// 收據／發票「一張記成一筆」的純函式（11-15，docs/plans/2026-11-15-receipt-single-record.md）。
//
// 1. normalizeReceipt：把 Gemini 回的辨識結果整理成固定結構（表頭＋全部明細含 0 元＋付款＋發票號碼），
//    數字、日期、遮罩、套餐／附屬選項的上下層都由程式決定，不直接信 AI。
// 2. 日期合理性：辨識日期比今天（Asia/Taipei，以訊息送出時間為準）早超過一年、或晚於今天 → 改用訊息送出當天。
// 3. allocateItems：稅、整單折扣、服務費依品項金額比例分攤（四捨五入差額掛金額最大的品項），各品項加總＝實付。
// 4. classifyPayment：付款方式原文 → 現金／信用卡／電子支付（LINE Pay→電子錢包）＋卡號末四碼。
// 5. 個資：載具號碼遮罩保存（/ZMO***Q）；發票隨機碼只存不顯示；原始辨識文字遮罩後才存。
// 不碰資料庫，測試直接餵固定 JSON。
import { ymdTaipei } from './time-tw';
import { maskSensitive } from './mask';

// ---------- Gemini 回來的原始形狀（欄位都可能缺、型別都可能錯）----------
export interface RawReceiptItem {
  name?: unknown;
  quantity?: unknown;
  unitPrice?: unknown;
  amount?: unknown;
  taxFlag?: unknown;
  isOption?: unknown;
  isComboPart?: unknown;
  parentIndex?: unknown;
  categoryName?: unknown;
}

export interface RawReceipt {
  isReceipt?: unknown;
  docType?: unknown;
  merchantName?: unknown;
  merchantBranch?: unknown;
  merchantTaxId?: unknown;
  merchantAddress?: unknown;
  merchantPhone?: unknown;
  purchasedAt?: unknown; // "YYYY-MM-DD HH:mm" 或 "YYYY-MM-DD"
  printedAt?: unknown;
  invoiceNo?: unknown;
  randomCode?: unknown;
  tradeSerial?: unknown;
  machineNo?: unknown;
  cashierNo?: unknown;
  pageInfo?: unknown;
  itemsSubtotal?: unknown;
  salesAmount?: unknown;
  taxAmount?: unknown;
  discountAmount?: unknown;
  serviceCharge?: unknown;
  totalAmount?: unknown;
  paidAmount?: unknown;
  currency?: unknown;
  paymentRaw?: unknown;
  cardLast4?: unknown;
  carrierType?: unknown;
  carrierNo?: unknown;
  donationCode?: unknown;
  tableNo?: unknown;
  guestCount?: unknown;
  remark?: unknown;
  confidence?: unknown;
  rawText?: unknown;
  suggestedCategory?: unknown;
  items?: unknown;
}

// ---------- 整理後 ----------
export type PaymentKind = 'CASH' | 'CARD' | 'EPAYMENT' | 'OTHER';
export type DocType = 'E_INVOICE' | 'RECEIPT' | 'DETAIL' | 'BILL_PDF';

export interface ReceiptItemNorm {
  seq: number; // 1 起
  name: string;
  quantity: number | null;
  unitPrice: number | null;
  amount: number; // 收據上的小計（0 元也留）
  allocatedAmount: number; // 分攤後
  taxFlag: string | null;
  parentSeq: number | null;
  isComboPart: boolean;
  isOption: boolean;
  categoryName: string;
}

export interface ReceiptNorm {
  docType: DocType;
  merchantName: string | null;
  merchantBranch: string | null;
  merchantTaxId: string | null;
  merchantAddress: string | null;
  merchantPhone: string | null;
  paidAt: Date; // 交易時間（已過日期合理性檢查）
  purchasedAt: Date | null; // 收據上的消費時間（調整後；沒有日期＝null）
  hasTime: boolean; // 收據上有時間（到分鐘）
  printedAt: Date | null;
  dateAdjusted: boolean;
  recognizedDate: string | null; // 辨識出的原日期（YYYY-MM-DD[ HH:mm]）
  invoiceNo: string | null;
  invoiceRandomCode: string | null;
  tradeSerial: string | null;
  machineNo: string | null;
  cashierNo: string | null;
  pageInfo: string | null;
  itemsSubtotal: number | null;
  salesAmount: number | null;
  taxAmount: number | null;
  discountAmount: number | null;
  serviceCharge: number | null;
  totalAmount: number | null;
  paidAmount: number; // ＝交易金額
  currency: string; // TWD／外幣
  paymentRaw: string | null;
  paymentKind: PaymentKind | null;
  paymentWalletHint: string | null; // 例「LINE Pay」：用來對同名的電子支付帳戶
  paymentCardLast4: string | null;
  carrierType: string | null;
  carrierMasked: string | null;
  donationCode: string | null;
  tableNo: string | null;
  guestCount: number | null;
  remark: string | null;
  confidence: number | null;
  rawTextMasked: string | null;
  suggestedCategory: string;
  primaryCategory: string; // 分攤後金額最大的分類（Transaction.categoryId 顯示用）
  multiCategory: boolean;
  items: ReceiptItemNorm[];
}

export const MAX_RECEIPT_ITEMS = 200;
const FALLBACK_CATEGORY = '其他支出';

const r2 = (n: number) => Math.round(n * 100) / 100;

function str(v: unknown, max = 200): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.replace(/[,\s$＄元NT]/gi, '');
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
    return Number(s);
  }
  return null;
}

function pos(v: unknown): number | null {
  const n = num(v);
  return n != null && n > 0 ? r2(n) : null;
}

function nonNeg(v: unknown): number | null {
  const n = num(v);
  return n != null && n >= 0 ? r2(n) : null;
}

// ---------- 日期 ----------

/** "2026-11-15 13:20"、"2026/11/15 13:20"、"115/11/15"（民國）→ { ymd, hm }；不合法回 null */
export function parseReceiptDateTime(v: unknown): { ymd: string; hm: string | null } | null {
  const s = str(v, 40);
  if (!s) return null;
  const m = s.match(/^(\d{2,4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]+(\d{1,2})[:：](\d{2})(?::\d{2})?)?/);
  if (!m) return null;
  let y = Number(m[1]);
  if (y >= 100 && y < 1000) y += 1911; // 民國年
  if (y < 1000) return null;
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ymd = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const probe = new Date(`${ymd}T12:00:00+08:00`);
  if (Number.isNaN(probe.getTime()) || ymdTaipei(probe) !== ymd) return null;
  let hm: string | null = null;
  if (m[4] != null) {
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    if (hh <= 23 && mm <= 59) hm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }
  return { ymd, hm };
}

function hmTaipei(d: Date): string {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

/** 今天往前一年的同一天（2/29 → 2/28） */
function oneYearBefore(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const py = y - 1;
  const last = new Date(Date.UTC(py, m, 0)).getUTCDate();
  return `${py}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export interface ResolvedDate {
  paidAt: Date;
  purchasedAt: Date | null;
  hasTime: boolean;
  adjusted: boolean;
  recognized: string | null;
}

/**
 * 收據日期合理性：比今天早超過一年、或晚於今天（台北）→ 改用訊息送出當天。
 * 改用當天時保留收據上的時分（年份誤讀通常時間是對的），但時分晚於送出時間就用送出時間。
 * 沒有日期 → 用訊息送出時間。只有日期沒有時間 → 當天中午（跟其他記帳一致）。
 */
export function resolveReceiptDate(raw: unknown, sentAt: Date): ResolvedDate {
  const p = parseReceiptDateTime(raw);
  if (!p) return { paidAt: sentAt, purchasedAt: null, hasTime: false, adjusted: false, recognized: null };
  const today = ymdTaipei(sentAt);
  const recognized = p.hm ? `${p.ymd} ${p.hm}` : p.ymd;
  const tooOld = p.ymd < oneYearBefore(today);
  const future = p.ymd > today;
  if (!tooOld && !future) {
    const at = new Date(`${p.ymd}T${p.hm ?? '12:00'}:00+08:00`);
    return { paidAt: at, purchasedAt: at, hasTime: !!p.hm, adjusted: false, recognized };
  }
  const sentHm = hmTaipei(sentAt);
  const hm = p.hm && p.hm <= sentHm ? p.hm : sentHm;
  const at = new Date(`${today}T${hm}:00+08:00`);
  return { paidAt: at, purchasedAt: at, hasTime: true, adjusted: true, recognized };
}

// ---------- 付款方式 ----------

const WALLETS: [RegExp, string][] = [
  [/line\s*pay/i, 'LINE Pay'],
  [/街口|jko\s*pay|jkopay/i, '街口支付'],
  [/悠遊付|easy\s*wallet/i, '悠遊付'],
  [/全支付|px\s*pay|pxpay/i, '全支付'],
  [/icash\s*pay/i, 'icash Pay'],
  [/全盈/i, '全盈支付'],
  [/一卡通\s*money|ipass\s*money/i, '一卡通 MONEY'],
  [/台灣\s*pay|臺灣\s*pay|taiwan\s*pay/i, '台灣 Pay'],
  [/pi\s*(拍)?錢包/i, 'Pi 錢包'],
  [/橘子支付|gama\s*pay/i, '橘子支付'],
  [/歐付寶|allpay|o'?pay/i, '歐付寶'],
  [/悠遊卡|easycard|easy\s*card/i, '悠遊卡'],
  [/一卡通|ipass/i, '一卡通'],
];
const CARD_RE = /信用卡|刷卡|visa|master|jcb|amex|美國運通|銀聯|union\s*pay|apple\s*pay|google\s*pay|samsung\s*pay|credit|\bcard\b|卡號/i;
const CASH_RE = /現金|cash|收現|找零/i;

export function classifyPayment(rawPayment: string | null, cardLast4Raw?: unknown): { kind: PaymentKind | null; walletHint: string | null; cardLast4: string | null } {
  const explicit = str(cardLast4Raw, 10);
  let cardLast4 = explicit && /^\d{4}$/.test(explicit) ? explicit : null;
  if (!rawPayment) return { kind: cardLast4 ? 'CARD' : null, walletHint: null, cardLast4 };
  for (const [re, name] of WALLETS) if (re.test(rawPayment)) return { kind: 'EPAYMENT', walletHint: name, cardLast4: null };
  if (CARD_RE.test(rawPayment) || cardLast4) {
    if (!cardLast4) {
      const m = rawPayment.match(/(\d{4})(?!.*\d)/);
      if (m) cardLast4 = m[1];
    }
    return { kind: 'CARD', walletHint: null, cardLast4 };
  }
  if (CASH_RE.test(rawPayment)) return { kind: 'CASH', walletHint: null, cardLast4: null };
  return { kind: 'OTHER', walletHint: null, cardLast4: null };
}

// ---------- 個資 ----------

/** 載具號碼遮罩：/ZMOFN6Q → /ZMO***Q；其他（自然人憑證等）留前 2 後 2 */
export function maskCarrier(v: unknown): string | null {
  const s = str(v, 64)?.replace(/\s+/g, '');
  if (!s) return null;
  if (s.startsWith('/') && s.length >= 6) return `${s.slice(0, 4)}${'*'.repeat(s.length - 5)}${s.slice(-1)}`;
  if (s.length <= 4) return '*'.repeat(s.length);
  return `${s.slice(0, 2)}${'*'.repeat(s.length - 4)}${s.slice(-2)}`;
}

/** 原始辨識文字：載具換成遮罩、隨機碼拿掉，再過一般遮罩（卡號、手機、地址…） */
export function maskReceiptText(text: unknown, carrierRaw: unknown, randomCode: unknown): string | null {
  let s = typeof text === 'string' ? text : null;
  if (!s || !s.trim()) return null;
  const carrier = str(carrierRaw, 64)?.replace(/\s+/g, '');
  if (carrier && carrier.length >= 4) s = s.split(carrier).join(maskCarrier(carrier) ?? '***');
  const rc = str(randomCode, 16);
  if (rc && rc.length >= 3) s = s.split(rc).join('****');
  s = s.replace(/(隨機碼\s*[:：]?\s*)\S+/g, '$1****');
  return maskSensitive(s.slice(0, 4000)).text;
}

// ---------- 分攤 ----------

/**
 * 依品項金額比例把實付總額分到每個品項：正金額品項當權重，0 元與負數（折扣列）分到 0；
 * 四捨五入差額掛到金額最大的品項（同額取第一個），保證加總＝total。
 * 全部品項都是 0 元（例如收據只有總額）→ 整筆掛第一個品項。
 */
export function allocateAmounts(amounts: number[], total: number): number[] {
  const out = amounts.map(() => 0);
  if (amounts.length === 0) return out;
  const weights = amounts.map((a) => (a > 0 ? a : 0));
  const sum = weights.reduce((s, a) => s + a, 0);
  let maxIdx = 0;
  for (let i = 1; i < weights.length; i++) if (weights[i] > weights[maxIdx]) maxIdx = i;
  if (sum <= 0) {
    out[maxIdx] = r2(total);
    return out;
  }
  let acc = 0;
  for (let i = 0; i < weights.length; i++) {
    out[i] = weights[i] > 0 ? r2((total * weights[i]) / sum) : 0;
    acc += out[i];
  }
  out[maxIdx] = r2(out[maxIdx] + (total - acc));
  return out;
}

/** 分攤後依分類加總（插入順序），回傳金額最大的分類與是否多分類 */
export function categoryTotals(items: { categoryName: string; allocatedAmount: number }[]): { totals: Map<string, number>; primary: string | null; multi: boolean } {
  const totals = new Map<string, number>();
  for (const it of items) totals.set(it.categoryName, r2((totals.get(it.categoryName) ?? 0) + it.allocatedAmount));
  let primary: string | null = null;
  for (const [k, v] of totals) if (primary == null || v > (totals.get(primary) ?? 0)) primary = k;
  const nonZero = [...totals.values()].filter((v) => Math.abs(v) > 0.004).length;
  return { totals, primary, multi: nonZero > 1 };
}

// ---------- 主函式 ----------

const DOC_TYPES: DocType[] = ['E_INVOICE', 'RECEIPT', 'DETAIL', 'BILL_PDF'];

function bool(v: unknown): boolean {
  return v === true || v === 'true';
}

/**
 * 整理辨識結果。回 null＝不是收據或看不出金額。
 * opts.expenseNames：家庭的支出分類（AI 給的分類不在清單內就退回建議分類／其他支出）
 * opts.sentAt：LINE 訊息送出時間（日期合理性的「今天」）
 */
export function normalizeReceipt(raw: RawReceipt | null | undefined, opts: { expenseNames: string[]; sentAt: Date; docType?: DocType }): ReceiptNorm | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.isReceipt === false) return null;
  const names = new Set(opts.expenseNames);
  const fallback = names.has(FALLBACK_CATEGORY) ? FALLBACK_CATEGORY : opts.expenseNames[0] ?? FALLBACK_CATEGORY;
  const suggestedRaw = str(raw.suggestedCategory, 40);
  const suggested = suggestedRaw && names.has(suggestedRaw) ? suggestedRaw : fallback;

  // 明細：全部保留（0 元也留），沒名稱又 0 元的空列才丟
  const rawItems = Array.isArray(raw.items) ? (raw.items as RawReceiptItem[]).slice(0, MAX_RECEIPT_ITEMS) : [];
  type Tmp = Omit<ReceiptItemNorm, 'allocatedAmount' | 'seq' | 'parentSeq'> & { srcIndex: number; parentSrc: number | null };
  const tmp: Tmp[] = [];
  rawItems.forEach((it, i) => {
    if (!it || typeof it !== 'object') return;
    const name = str(it.name, 120);
    const amount = r2(num(it.amount) ?? 0);
    if (!name && amount === 0) return;
    const cat = str(it.categoryName, 40);
    const pIdx = num(it.parentIndex);
    tmp.push({
      srcIndex: i,
      parentSrc: pIdx != null && Number.isInteger(pIdx) && pIdx >= 0 && pIdx < i ? pIdx : null,
      name: name ?? '（未命名品項）',
      quantity: (() => {
        const q = num(it.quantity);
        return q != null && q > 0 ? Math.round(q * 1000) / 1000 : null;
      })(),
      unitPrice: nonNeg(it.unitPrice),
      amount,
      taxFlag: str(it.taxFlag, 8),
      isComboPart: bool(it.isComboPart),
      isOption: bool(it.isOption),
      categoryName: cat && names.has(cat) ? cat : suggested,
    });
  });

  // 上下層：parentIndex 指到的品項（要是保留下來的、且自己不是子項）；附屬／套餐但沒指 → 掛最近的上一個主品項
  const bySrc = new Map(tmp.map((t, k) => [t.srcIndex, k]));
  const parentOf: (number | null)[] = tmp.map(() => null);
  let lastTop: number | null = null;
  tmp.forEach((t, k) => {
    let p: number | null = t.parentSrc != null ? bySrc.get(t.parentSrc) ?? null : null;
    // 最多三層：套餐 → 內含品項 → 附屬選項（冰檸檬紅茶 → 去冰）；其他孫項掛回主品項
    if (p != null && parentOf[p] != null && !(t.isOption && parentOf[parentOf[p] as number] == null)) p = parentOf[p];
    if (p == null && (t.isOption || t.isComboPart)) p = lastTop;
    parentOf[k] = p;
    if (p == null) lastTop = k;
  });
  // 附屬選項跟著主品項的分類（去冰算飲料那一項）
  tmp.forEach((t, k) => {
    const p = parentOf[k];
    if (p != null && t.isOption) t.categoryName = tmp[p].categoryName;
  });

  const itemSum = r2(tmp.reduce((s, t) => s + t.amount, 0));
  const positiveSum = r2(tmp.reduce((s, t) => s + (t.amount > 0 ? t.amount : 0), 0));
  const paid = pos(raw.paidAmount) ?? pos(raw.totalAmount) ?? (itemSum > 0 ? itemSum : positiveSum > 0 ? positiveSum : null);
  if (paid == null) return null;

  const alloc = allocateAmounts(
    tmp.map((t) => t.amount),
    paid,
  );
  const items: ReceiptItemNorm[] = tmp.map((t, k) => ({
    seq: k + 1,
    name: t.name,
    quantity: t.quantity,
    unitPrice: t.unitPrice,
    amount: t.amount,
    allocatedAmount: alloc[k],
    taxFlag: t.taxFlag,
    parentSeq: parentOf[k] != null ? (parentOf[k] as number) + 1 : null,
    isComboPart: t.isComboPart,
    isOption: t.isOption,
    categoryName: t.categoryName,
  }));

  const ct = categoryTotals(items);
  const date = resolveReceiptDate(raw.purchasedAt, opts.sentAt);
  const printed = parseReceiptDateTime(raw.printedAt);
  const paymentRaw = str(raw.paymentRaw, 80);
  const pay = classifyPayment(paymentRaw, raw.cardLast4);
  const docTypeRaw = str(raw.docType, 20)?.toUpperCase() as DocType | undefined;
  const currency = (str(raw.currency, 8) ?? 'TWD').toUpperCase();
  const invoiceNo = (() => {
    const s = str(raw.invoiceNo, 20)?.replace(/[\s-]/g, '').toUpperCase();
    return s && /^[A-Z]{2}\d{8}$/.test(s) ? s : s && s.length >= 4 ? s : null;
  })();
  const conf = num(raw.confidence);
  const guests = num(raw.guestCount);

  return {
    docType: opts.docType ?? (docTypeRaw && DOC_TYPES.includes(docTypeRaw) ? docTypeRaw : invoiceNo && /^[A-Z]{2}\d{8}$/.test(invoiceNo) ? 'E_INVOICE' : 'RECEIPT'),
    merchantName: str(raw.merchantName, 80),
    merchantBranch: str(raw.merchantBranch, 80),
    merchantTaxId: (() => {
      const s = str(raw.merchantTaxId, 12)?.replace(/\D/g, '');
      return s && s.length === 8 ? s : null;
    })(),
    merchantAddress: str(raw.merchantAddress, 120),
    merchantPhone: str(raw.merchantPhone, 30),
    paidAt: date.paidAt,
    purchasedAt: date.purchasedAt,
    hasTime: date.hasTime,
    printedAt: printed ? new Date(`${printed.ymd}T${printed.hm ?? '12:00'}:00+08:00`) : null,
    dateAdjusted: date.adjusted,
    recognizedDate: date.recognized,
    invoiceNo,
    invoiceRandomCode: str(raw.randomCode, 8),
    tradeSerial: str(raw.tradeSerial, 40),
    machineNo: str(raw.machineNo, 20),
    cashierNo: str(raw.cashierNo, 20),
    pageInfo: str(raw.pageInfo, 20),
    itemsSubtotal: tmp.length ? itemSum : nonNeg(raw.itemsSubtotal),
    salesAmount: pos(raw.salesAmount),
    taxAmount: pos(raw.taxAmount),
    discountAmount: (() => {
      const d = num(raw.discountAmount);
      return d != null && d !== 0 ? r2(Math.abs(d)) : null;
    })(),
    serviceCharge: pos(raw.serviceCharge),
    totalAmount: pos(raw.totalAmount),
    paidAmount: paid,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : 'TWD',
    paymentRaw,
    paymentKind: pay.kind,
    paymentWalletHint: pay.walletHint,
    paymentCardLast4: pay.cardLast4,
    carrierType: str(raw.carrierType, 30),
    carrierMasked: maskCarrier(raw.carrierNo),
    donationCode: str(raw.donationCode, 10),
    tableNo: str(raw.tableNo, 20),
    guestCount: guests != null && guests > 0 && guests < 1000 ? Math.round(guests) : null,
    remark: str(raw.remark, 200),
    confidence: conf != null && conf >= 0 && conf <= 1 ? conf : null,
    rawTextMasked: maskReceiptText(raw.rawText, raw.carrierNo, raw.randomCode),
    suggestedCategory: suggested,
    primaryCategory: ct.primary ?? suggested,
    multiCategory: ct.multi,
    items,
  };
}

// ---------- 重複偵測 ----------

function normMerchant(s: string): string {
  return s.replace(/[\s()（）\-_.、,，]/g, '').toLowerCase();
}

/** 唯一鍵：有發票號碼用 INV:號碼；沒有但有商店＋到分鐘的時間 → MT:商店|時間|總額；都沒有 → null（不擋重複） */
export function receiptDedupeKey(r: Pick<ReceiptNorm, 'invoiceNo' | 'merchantName' | 'purchasedAt' | 'hasTime' | 'paidAmount'>): string | null {
  if (r.invoiceNo) return `INV:${r.invoiceNo}`;
  const mt = merchantTimeKey(r);
  return mt;
}

export function merchantTimeKey(r: Pick<ReceiptNorm, 'merchantName' | 'purchasedAt' | 'hasTime' | 'paidAmount'>): string | null {
  if (!r.merchantName || !r.purchasedAt || !r.hasTime) return null;
  const t = new Date(r.purchasedAt.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16);
  return `MT:${normMerchant(r.merchantName)}|${t}|${r.paidAmount.toFixed(2)}`;
}

/** 隨機碼、載具全碼不能出現在要存的辨識 JSON 裡 */
export function sanitizedParsedJson(raw: RawReceipt): Record<string, unknown> {
  const { randomCode: _rc, carrierNo, rawText: _rt, ...rest } = raw as Record<string, unknown>;
  return { ...rest, carrierNo: maskCarrier(carrierNo) };
}
