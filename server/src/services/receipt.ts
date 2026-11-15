// 收據／發票入帳（11-15：一張記成一筆，明細完整保存，分類以品項為單位）。
//
// - recordReceipt：重複偵測 → 付款方式對應帳戶／信用卡 → 一個資料庫交易內建 Transaction＋Receipt＋ReceiptItem。
// - 重複偵測：同家庭同發票號碼、或同商店＋同時間（到分鐘）＋同總額已經記過 → 不重記（家人各拍一次同一張很常見）。
//   兩個人同時上傳：入帳的資料庫交易先拿「家庭＋收據鍵」的 advisory lock，鎖內再查一次（不用唯一約束：
//   開機 db push 加唯一約束會被 Prisma 當成資料遺失警告、不帶 --accept-data-loss 就起不來）。
// - 記帳簿：getReceiptDetail（看得到明細才給；隨機碼不回傳、載具只回遮罩）、updateReceiptItems（逐項改分類／品名／金額，
//   依交易金額重新分攤）、setReceiptCategory（整張改成同一分類：LINE 快速修正「改分類」、記帳簿改整筆分類）。
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { AccessError, type AccessScope } from '../lib/access';
import { normalizeName } from '../lib/account-match';
import { allocateAmounts, categoryTotals, merchantTimeKey, receiptDedupeKey, sanitizedParsedJson, type RawReceipt, type ReceiptNorm } from '../lib/receipt';
import { resolveAccountId } from './account';
import { auditCreateOp, txSubject } from './audit';

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface PaymentResolution {
  accountId: string | null;
  creditCardId: string | null;
  label: string | null; // 記到哪個帳戶／卡的名稱
  matched: boolean; // false＝付款方式對不到，用了預設帳戶（回覆要提示）
}

/** 付款方式 → 帳戶／信用卡。只考慮說話者可以記進去的（共同或自己的，D10）。 */
export async function resolveReceiptPayment(familyId: string, norm: Pick<ReceiptNorm, 'paymentKind' | 'paymentWalletHint' | 'paymentCardLast4' | 'paymentRaw'>, scope: AccessScope): Promise<PaymentResolution> {
  const fallback = async (): Promise<PaymentResolution> => {
    const id = await resolveAccountId(familyId, null, scope);
    const acc = id ? await prisma.account.findUnique({ where: { id }, select: { name: true } }) : null;
    return { accountId: id, creditCardId: null, label: acc?.name ?? null, matched: false };
  };
  if (!norm.paymentKind) return fallback();
  await resolveAccountId(familyId, null, scope); // 確保有預設帳戶（含電子錢包）

  if (norm.paymentKind === 'EPAYMENT' || norm.paymentKind === 'CASH') {
    const type = norm.paymentKind === 'CASH' ? 'CASH' : 'EPAYMENT';
    const accs = (
      await prisma.account.findMany({
        where: { familyId, isArchived: false, type },
        orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }],
        select: { id: true, name: true, aliases: true },
      })
    ).filter((a) => scope.canWriteAccount(a.id));
    if (accs.length === 0) return fallback();
    const hint = norm.paymentWalletHint ? normalizeName(norm.paymentWalletHint) : '';
    const named = hint ? accs.find((a) => normalizeName(a.name).includes(hint) || a.aliases.some((x) => normalizeName(x) === hint)) : undefined;
    const pick = named ?? accs[0];
    return { accountId: pick.id, creditCardId: null, label: pick.name, matched: true };
  }

  if (norm.paymentKind === 'CARD') {
    const cards = (
      await prisma.creditCard.findMany({ where: { familyId, isArchived: false }, select: { id: true, name: true, cardLast4: true, issuer: true, aliases: true } })
    ).filter((c) => scope.canWriteCard(c.id));
    let pick = norm.paymentCardLast4 ? cards.filter((c) => c.cardLast4 === norm.paymentCardLast4) : [];
    if (pick.length !== 1 && norm.paymentRaw) {
      const raw = normalizeName(norm.paymentRaw);
      pick = cards.filter((c) => [c.name, c.issuer ?? '', ...c.aliases].some((n) => normalizeName(n).length >= 2 && raw.includes(normalizeName(n))));
    }
    if (pick.length === 1) return { accountId: null, creditCardId: pick[0].id, label: pick[0].name, matched: true };
  }
  return fallback();
}

export interface DuplicateInfo {
  transactionId: string;
  memberName: string | null; // 看不到那筆明細時為 null（不洩漏是誰、記在哪）
  recordedAt: Date;
  amount: number;
}

/** 同家庭同發票號碼，或同商店＋同時間（到分鐘）＋同總額 → 已記過 */
type Db = Pick<typeof prisma, 'receipt'> | Prisma.TransactionClient;

export async function findDuplicateReceipt(familyId: string, norm: ReceiptNorm, scope: AccessScope, db: Db = prisma): Promise<DuplicateInfo | null> {
  const or: Prisma.ReceiptWhereInput[] = [];
  if (norm.invoiceNo) or.push({ invoiceNo: norm.invoiceNo }, { dedupeKey: `INV:${norm.invoiceNo}` });
  const mt = merchantTimeKey(norm);
  if (mt) or.push({ dedupeKey: mt });
  if (mt && norm.purchasedAt) {
    // 這張這次讀到了發票號碼、上次沒讀到（反之亦然）：用同商店＋同分鐘＋同總額再比一次
    or.push({ merchantName: norm.merchantName, purchasedAt: norm.purchasedAt, paidAmount: norm.paidAmount });
  }
  if (or.length === 0) return null;
  const hit = await db.receipt.findFirst({
    where: { familyId, OR: or },
    include: { transaction: { include: { member: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (!hit) return null;
  const tx = hit.transaction;
  const visible = scope.txLevel(tx) === 'DETAIL';
  return { transactionId: tx.id, memberName: visible ? tx.member.displayName : null, recordedAt: hit.createdAt, amount: Number(tx.amount) };
}

export type RecordReceiptResult =
  | { status: 'created'; transactionId: string; receiptId: string; payment: PaymentResolution; categoryTotals: { name: string; icon: string | null; amount: number }[]; primaryCategory: { name: string; icon: string | null } }
  | { status: 'duplicate'; duplicate: DuplicateInfo };

class DuplicateInTx extends Error {
  constructor(public dup: DuplicateInfo) {
    super('duplicate receipt');
  }
}

export async function recordReceipt(params: {
  familyId: string;
  memberId: string;
  scope: AccessScope;
  norm: ReceiptNorm;
  raw: RawReceipt;
  source: 'PHOTO' | 'MANUAL';
  imageUrl: string;
  sourceMessageId?: string | null;
}): Promise<RecordReceiptResult> {
  const { familyId, memberId, scope, norm } = params;

  const dup = await findDuplicateReceipt(familyId, norm, scope);
  if (dup) return { status: 'duplicate', duplicate: dup };

  const cats = await prisma.category.findMany({ where: { familyId, type: 'EXPENSE' } });
  const byName = new Map(cats.map((c) => [c.name, c]));
  const fallback = byName.get('其他支出') ?? cats[0];
  if (!fallback) throw new Error(`no expense category for family ${familyId}`);
  const catOf = (name: string) => byName.get(name) ?? byName.get(norm.suggestedCategory) ?? fallback;
  const primary = catOf(norm.primaryCategory);
  const payment = await resolveReceiptPayment(familyId, norm, scope);

  const merchant = [norm.merchantName, norm.merchantBranch].filter(Boolean).join(' ');
  const note = merchant || norm.items.find((i) => i.parentSeq == null)?.name || '收據';
  const dedupeKey = receiptDedupeKey(norm);

  try {
    const created = await prisma.$transaction(async (db) => {
      // 同一張收據的鍵（發票號碼與商店＋時間）各鎖一次，鎖內再查重複：兩位家人同時上傳只會記一筆
      const lockKeys = [norm.invoiceNo ? `INV:${norm.invoiceNo}` : null, merchantTimeKey(norm)].filter((k): k is string => !!k).sort();
      for (const k of lockKeys) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receipt|${familyId}|${k}`}))`;
      if (lockKeys.length) {
        const again = await findDuplicateReceipt(familyId, norm, scope, db);
        if (again) throw new DuplicateInTx(again);
      }
      const tx = await db.transaction.create({
        data: {
          familyId,
          memberId,
          categoryId: primary.id,
          amount: norm.paidAmount,
          note: note.slice(0, 120),
          paidAt: norm.paidAt,
          source: params.source,
          accountId: payment.creditCardId ? null : payment.accountId,
          creditCardId: payment.creditCardId,
          ...(norm.currency !== 'TWD' ? { originalCurrency: norm.currency } : {}),
        },
      });
      const receipt = await db.receipt.create({
        data: {
          transactionId: tx.id,
          imageUrl: params.imageUrl,
          aiParsedJson: sanitizedParsedJson(params.raw) as Prisma.InputJsonValue,
          familyId,
          dedupeKey,
          docType: norm.docType,
          merchantName: norm.merchantName,
          merchantBranch: norm.merchantBranch,
          merchantTaxId: norm.merchantTaxId,
          merchantAddress: norm.merchantAddress,
          merchantPhone: norm.merchantPhone,
          purchasedAt: norm.purchasedAt,
          printedAt: norm.printedAt,
          dateAdjusted: norm.dateAdjusted,
          recognizedDate: norm.recognizedDate,
          invoiceNo: norm.invoiceNo,
          invoiceRandomCode: norm.invoiceRandomCode,
          tradeSerial: norm.tradeSerial,
          machineNo: norm.machineNo,
          cashierNo: norm.cashierNo,
          pageInfo: norm.pageInfo,
          itemsSubtotal: norm.itemsSubtotal,
          salesAmount: norm.salesAmount,
          taxAmount: norm.taxAmount,
          discountAmount: norm.discountAmount,
          serviceCharge: norm.serviceCharge,
          totalAmount: norm.totalAmount,
          paidAmount: norm.paidAmount,
          currency: norm.currency,
          paymentRaw: norm.paymentRaw,
          paymentKind: norm.paymentKind,
          paymentCardLast4: norm.paymentCardLast4,
          carrierType: norm.carrierType,
          carrierMasked: norm.carrierMasked,
          donationCode: norm.donationCode,
          tableNo: norm.tableNo,
          guestCount: norm.guestCount,
          remark: norm.remark,
          confidence: norm.confidence,
          rawText: norm.rawTextMasked,
          imageUrls: [params.imageUrl],
          sourceMessageId: params.sourceMessageId ?? null,
        },
      });
      // 明細照順序建（子項要指到主品項的 id）
      const idBySeq = new Map<number, string>();
      for (const it of norm.items) {
        const row = await db.receiptItem.create({
          data: {
            receiptId: receipt.id,
            familyId,
            seq: it.seq,
            name: it.name,
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            amount: it.amount,
            allocatedAmount: it.allocatedAmount,
            taxFlag: it.taxFlag,
            parentId: it.parentSeq != null ? idBySeq.get(it.parentSeq) ?? null : null,
            isComboPart: it.isComboPart,
            isOption: it.isOption,
            categoryId: catOf(it.categoryName).id,
          },
          select: { id: true },
        });
        idBySeq.set(it.seq, row.id);
      }
      return { txId: tx.id, receiptId: receipt.id };
    }, { timeout: 20_000 }); // 明細最多 200 列逐列建（子項要指到主品項 id），預設 5 秒不夠保險

    const ct = categoryTotals(norm.items.map((i) => ({ categoryName: catOf(i.categoryName).name, allocatedAmount: i.allocatedAmount })));
    const totals = norm.items.length
      ? [...ct.totals.entries()].filter(([, a]) => Math.abs(a) > 0.004).map(([name, amount]) => ({ name, icon: byName.get(name)?.icon ?? null, amount })).sort((a, b) => b.amount - a.amount)
      : [{ name: primary.name, icon: primary.icon, amount: norm.paidAmount }];
    return { status: 'created', transactionId: created.txId, receiptId: created.receiptId, payment, categoryTotals: totals, primaryCategory: { name: primary.name, icon: primary.icon } };
  } catch (err) {
    if (err instanceof DuplicateInTx) return { status: 'duplicate', duplicate: err.dup };
    throw err;
  }
}

// ===================== 記帳簿 =====================

export class ReceiptEditError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function loadVisibleTx(scope: AccessScope, txId: string) {
  const tx = await prisma.transaction.findFirst({
    where: { id: txId, familyId: scope.familyId },
    include: {
      category: true,
      member: true,
      account: true,
      creditCard: true,
      receipt: { include: { items: { include: { category: true }, orderBy: { seq: 'asc' } } } },
    },
  });
  if (!tx || scope.txLevel(tx) !== 'DETAIL') throw new AccessError(404, 'not_found', 'transaction not found');
  return tx;
}

const dec = (v: Prisma.Decimal | null | undefined) => (v == null ? null : Number(v));

/** 一筆交易的收據明細（記帳簿點開）。隨機碼不回傳；載具只回遮罩；原始辨識文字不回傳。 */
export async function getReceiptDetail(scope: AccessScope, txId: string) {
  const tx = await loadVisibleTx(scope, txId);
  const r = tx.receipt;
  const items = r?.items ?? [];
  const itemSum = r2(items.reduce((s, i) => s + Number(i.amount), 0));
  const allocatedSum = r2(items.reduce((s, i) => s + Number(i.allocatedAmount), 0));
  const amount = Number(tx.amount);
  const ct = categoryTotals(items.map((i) => ({ categoryName: i.category.name, allocatedAmount: Number(i.allocatedAmount) })));
  return {
    transaction: {
      id: tx.id,
      amount,
      categoryName: tx.category.name,
      note: tx.note,
      paidAt: tx.paidAt.toISOString(),
      memberName: tx.member.displayName,
      accountName: tx.account?.name ?? tx.creditCard?.name ?? null,
      accountId: tx.accountId,
      creditCardId: tx.creditCardId,
      canEdit: scope.canWriteTx(tx),
    },
    receipt: r
      ? {
          id: r.id,
          hasImage: r.imageUrl.startsWith('line:'),
          docType: r.docType,
          merchantName: r.merchantName,
          merchantBranch: r.merchantBranch,
          merchantTaxId: r.merchantTaxId,
          merchantAddress: r.merchantAddress,
          merchantPhone: r.merchantPhone,
          purchasedAt: r.purchasedAt?.toISOString() ?? null,
          printedAt: r.printedAt?.toISOString() ?? null,
          dateAdjusted: r.dateAdjusted,
          recognizedDate: r.recognizedDate,
          invoiceNo: r.invoiceNo,
          tradeSerial: r.tradeSerial,
          machineNo: r.machineNo,
          cashierNo: r.cashierNo,
          pageInfo: r.pageInfo,
          itemsSubtotal: dec(r.itemsSubtotal),
          salesAmount: dec(r.salesAmount),
          taxAmount: dec(r.taxAmount),
          discountAmount: dec(r.discountAmount),
          serviceCharge: dec(r.serviceCharge),
          totalAmount: dec(r.totalAmount),
          paidAmount: dec(r.paidAmount),
          currency: r.currency,
          paymentRaw: r.paymentRaw,
          paymentKind: r.paymentKind,
          carrierType: r.carrierType,
          carrierMasked: r.carrierMasked,
          donationCode: r.donationCode,
          tableNo: r.tableNo,
          guestCount: r.guestCount,
          remark: r.remark,
        }
      : null,
    items: items.map((i) => ({
      id: i.id,
      seq: i.seq,
      name: i.name,
      quantity: dec(i.quantity),
      unitPrice: dec(i.unitPrice),
      amount: Number(i.amount),
      allocatedAmount: Number(i.allocatedAmount),
      taxFlag: i.taxFlag,
      parentId: i.parentId,
      isComboPart: i.isComboPart,
      isOption: i.isOption,
      categoryId: i.categoryId,
      categoryName: i.category.name,
    })),
    itemSum,
    allocatedSum,
    // 交易金額跟明細對不上（使用者改過總額或明細）→ 記帳簿提示；報表仍依明細比例分到交易金額
    mismatch: items.length > 0 && Math.abs(allocatedSum - amount) > 0.004,
    categoryTotals: [...ct.totals.entries()].map(([name, amt]) => ({ name, amount: amt })),
    multiCategory: ct.multi,
  };
}

/** 收據原圖：LINE 拍照存的是訊息 id，原圖由 LINE 保存一段時間。回 messageId（看不到明細 404；沒有圖 null）。 */
export async function getReceiptImageMessageId(scope: AccessScope, txId: string): Promise<string | null> {
  const tx = await loadVisibleTx(scope, txId);
  const url = tx.receipt?.imageUrl ?? '';
  return url.startsWith('line:') ? url.slice(5) : null;
}

export interface ItemEdit {
  id: string;
  categoryId?: string;
  name?: string;
  amount?: number;
}

/**
 * 逐項改明細（分類、品名、金額），改完依「交易金額」重新分攤（差額掛最大品項），各品項加總＝交易金額。
 * 交易的顯示分類改成分攤後金額最大的那個分類。權限同編輯交易（D10）。
 */
export async function updateReceiptItems(scope: AccessScope, actorMemberId: string, txId: string, edits: ItemEdit[], channel: 'LIFF' | 'LINE' = 'LIFF') {
  const tx = await loadVisibleTx(scope, txId);
  scope.assertTxWritable(tx);
  const items = tx.receipt?.items ?? [];
  if (!items.length) throw new ReceiptEditError(400, 'no_items', 'this transaction has no receipt items');
  const byId = new Map(items.map((i) => [i.id, i]));
  const cats = await prisma.category.findMany({ where: { familyId: scope.familyId } });
  const catById = new Map(cats.map((c) => [c.id, c]));

  const next = items.map((i) => ({ id: i.id, name: i.name, amount: Number(i.amount), categoryId: i.categoryId, parentId: i.parentId, isOption: i.isOption }));
  const nextById = new Map(next.map((n) => [n.id, n]));
  const fields = new Set<string>();
  for (const e of edits) {
    const cur = nextById.get(e.id);
    if (!cur || !byId.has(e.id)) throw new ReceiptEditError(400, 'invalid_item', 'item not in this receipt');
    if (e.categoryId !== undefined) {
      const c = catById.get(e.categoryId);
      if (!c || c.type !== tx.category.type) throw new ReceiptEditError(400, 'invalid_category', 'invalid categoryId');
      cur.categoryId = c.id;
      fields.add('categoryId');
      // 附屬選項跟著主品項
      for (const ch of next) if (ch.parentId === cur.id && ch.isOption) ch.categoryId = c.id;
    }
    if (e.name !== undefined) {
      const n = String(e.name).trim().slice(0, 120);
      if (!n) throw new ReceiptEditError(400, 'invalid_name', 'name required');
      cur.name = n;
      fields.add('name');
    }
    if (e.amount !== undefined) {
      if (typeof e.amount !== 'number' || !Number.isFinite(e.amount)) throw new ReceiptEditError(400, 'invalid_amount', 'amount must be a number');
      cur.amount = r2(e.amount);
      fields.add('amount');
    }
  }

  const alloc = allocateAmounts(
    next.map((n) => n.amount),
    Number(tx.amount),
  );
  const totals = new Map<string, number>();
  next.forEach((n, k) => totals.set(n.categoryId, r2((totals.get(n.categoryId) ?? 0) + alloc[k])));
  let primary = tx.categoryId;
  let best = -Infinity;
  for (const [cid, a] of totals) if (a > best) [primary, best] = [cid, a];

  await prisma.$transaction([
    ...next.map((n, k) =>
      prisma.receiptItem.update({ where: { id: n.id }, data: { name: n.name, amount: n.amount, allocatedAmount: alloc[k], categoryId: n.categoryId } }),
    ),
    prisma.transaction.update({ where: { id: tx.id }, data: { categoryId: primary } }),
    auditCreateOp({
      familyId: scope.familyId,
      actorMemberId,
      channel,
      action: 'EDIT',
      targetType: 'TRANSACTION',
      targetId: tx.id,
      subjectMemberId: txSubject(scope, tx),
      detail: { fields: [...fields].map((f) => `receiptItem.${f}`), items: edits.length },
    }),
  ]);
  return getReceiptDetail(scope, txId);
}

/**
 * 整張收據改成同一個分類（明細全部改）。給 LINE「改分類」與記帳簿改整筆分類用；
 * 沒有明細的交易不做事（回 false），呼叫端照舊只改 Transaction.categoryId。
 * 只回要一起執行的 prisma 操作，讓呼叫端跟交易更新、稽核放在同一個 $transaction。
 */
export async function receiptCategoryOps(txId: string, categoryId: string) {
  const r = await prisma.receipt.findUnique({ where: { transactionId: txId }, select: { id: true, _count: { select: { items: true } } } });
  if (!r || r._count.items === 0) return [];
  return [prisma.receiptItem.updateMany({ where: { receiptId: r.id }, data: { categoryId } })];
}

export async function setReceiptCategory(txId: string, categoryId: string) {
  const ops = await receiptCategoryOps(txId, categoryId);
  if (ops.length) await prisma.$transaction(ops);
  return ops.length > 0;
}

/** 交易金額被改時：明細依新金額重新分攤（同一個 $transaction 用） */
export async function receiptReallocateOps(txId: string, newAmount: number) {
  const r = await prisma.receipt.findUnique({ where: { transactionId: txId }, include: { items: { orderBy: { seq: 'asc' } } } });
  if (!r || r.items.length === 0) return [];
  const alloc = allocateAmounts(
    r.items.map((i) => Number(i.amount)),
    newAmount,
  );
  return r.items.map((i, k) => prisma.receiptItem.update({ where: { id: i.id }, data: { allocatedAmount: alloc[k] } }));
}
