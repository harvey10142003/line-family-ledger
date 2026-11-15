// 收據一張記成一筆（11-15）純函式測試：固定的辨識結果 JSON，不打 Gemini、不需要資料庫。
// 肯德基樣本：一筆 224、9 項明細（0 元也留）、LINE Pay→電子錢包、年份誤讀 2023→今天、載具遮罩、隨機碼不外流。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  allocateAmounts,
  classifyPayment,
  maskCarrier,
  normalizeReceipt,
  receiptDedupeKey,
  resolveReceiptDate,
  sanitizedParsedJson,
  type RawReceipt,
} from '../src/lib/receipt';
import { categorySlices } from '../src/lib/category-amounts';
import { buildDuplicateReply, buildReceiptReply } from '../src/line/receipt-reply';
import { ymdTaipei } from '../src/lib/time-tw';
import { withTimeout, BootTimeoutError, bootTimeoutMessage, BOOT_TIMEOUT_MS } from '../../web/lib/boot';
import { inviteCodeFromSearch, joinErrorText } from '../../web/lib/invite';

const KFC = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'receipt-kfc-2026-11-15.json'), 'utf8')) as RawReceipt;
const EXPENSE = ['餐飲', '交通', '購物', '生活', '娛樂', '醫療', '教育', '寵物', '其他支出'];
const SENT = new Date('2026-11-15T14:55:00+08:00'); // Apple 拍照送出的時間
const tp = (s: string) => new Date(`${s}:00+08:00`);

test('肯德基樣本：一筆 224、9 項明細全留（0 元也在）、套餐內含掛在主品項下', () => {
  const n = normalizeReceipt(KFC, { expenseNames: EXPENSE, sentAt: SENT })!;
  assert.ok(n);
  assert.equal(n.paidAmount, 224);
  assert.equal(n.items.length, 9);
  assert.equal(n.items.filter((i) => i.amount === 0).length, 7, '7 個 0 元品項都保存');
  assert.deepEqual(
    n.items.map((i) => i.parentSeq),
    [null, 1, 1, 1, 1, 1, 1, 1, 8],
    '套餐內含掛 #1；去冰掛冰檸檬紅茶（#8）',
  );
  assert.equal(n.items[8].categoryName, '餐飲', '附屬選項跟著主品項分類（AI 給的「其他支出」不採用）');
  assert.deepEqual(n.items.map((i) => i.allocatedAmount), [217, 0, 7, 0, 0, 0, 0, 0, 0]);
  assert.equal(n.items.reduce((s, i) => s + i.allocatedAmount, 0), 224, '分攤加總＝實付');
  assert.equal(n.primaryCategory, '餐飲');
  assert.equal(n.multiCategory, false);
  assert.equal(n.invoiceNo, 'HP30575429', '發票號碼去掉連字號');
  assert.equal(n.docType, 'E_INVOICE');
  assert.equal(n.salesAmount, 214);
  assert.equal(n.taxAmount, 10);
  assert.equal(n.tradeSerial, '081-2754');
  assert.equal(n.machineNo, '002');
  assert.equal(n.cashierNo, '038');
});

test('肯德基樣本：年份誤讀 2023-11-15 → 改成送出當天 2026-11-15，保留收據時間 13:20', () => {
  const n = normalizeReceipt(KFC, { expenseNames: EXPENSE, sentAt: SENT })!;
  assert.equal(n.dateAdjusted, true);
  assert.equal(n.recognizedDate, '2023-11-15 13:20');
  assert.equal(n.paidAt.toISOString(), tp('2026-11-15T13:20').toISOString());
  assert.equal(n.hasTime, true);
});

test('肯德基樣本：付款 Kiosk LinePay-D/I → 電子支付（LINE Pay）；載具 /ZMO***Q；隨機碼與載具全碼不進存檔 JSON／原始文字', () => {
  const n = normalizeReceipt(KFC, { expenseNames: EXPENSE, sentAt: SENT })!;
  assert.equal(n.paymentRaw, 'Kiosk LinePay-D/I');
  assert.equal(n.paymentKind, 'EPAYMENT');
  assert.equal(n.paymentWalletHint, 'LINE Pay');
  assert.equal(n.carrierMasked, '/ZMO***Q');
  assert.ok(n.rawTextMasked);
  assert.ok(!n.rawTextMasked!.includes('/ZMOFN6Q'), '原始文字的載具已遮');
  assert.ok(!n.rawTextMasked!.includes('4821'), '原始文字的隨機碼已拿掉');
  const saved = JSON.stringify(sanitizedParsedJson(KFC));
  assert.ok(!saved.includes('ZMOFN6Q') && !saved.includes('4821') && !saved.includes('rawText'));
  assert.equal(receiptDedupeKey(n), 'INV:HP30575429');
});

test('肯德基樣本：LINE 回覆＝一筆摘要＋全部明細（0 元標示）＋日期已改提示', () => {
  const n = normalizeReceipt(KFC, { expenseNames: EXPENSE, sentAt: SENT })!;
  const text = buildReceiptReply({ norm: n, memberName: 'Apple', paymentLabel: '電子錢包', paymentMatched: true, categoryTotals: [{ name: '餐飲', icon: '🍱', amount: 224 }] });
  if (process.env.PRINT_RECEIPT_REPLY) console.log(`\n----- LINE 回覆範例 -----\n${text}\n-------------------------`);
  assert.match(text, /富利餐飲 肯德基 高雄橋頭/);
  assert.match(text, /📅 2026-11-15 13:20/);
  assert.match(text, /💰 \$224（9 項明細）/);
  assert.match(text, /Kiosk LinePay-D\/I → 電子錢包/);
  assert.match(text, /發票 HP30575429/);
  assert.match(text, /・青花椒醬脆雞飯XL 全明星餐 \$217/);
  assert.match(text, /　└ 青花椒醬脆雞飯 0 元/);
  assert.match(text, /　└ 青花椒香麻脆雞\(辣\) \$7/);
  assert.match(text, /　　└ 去冰/);
  assert.match(text, /日期已改為今天，請確認/);
  assert.ok(!text.includes('ZMOFN6Q') && !text.includes('4821'), '回覆不含載具全碼與隨機碼');
  assert.equal((text.match(/\$224/g) ?? []).length >= 1, true);
});

test('LINE 回覆：明細太長只列前 12 項＋「共 N 項，完整明細在記帳簿」；付款對不到要提示', () => {
  const raw: RawReceipt = { isReceipt: true, totalAmount: 300, paymentRaw: '禮券', items: Array.from({ length: 15 }, (_, i) => ({ name: `品項${i + 1}`, amount: 20 })) };
  const n = normalizeReceipt(raw, { expenseNames: EXPENSE, sentAt: SENT })!;
  const text = buildReceiptReply({ norm: n, memberName: 'Shark', paymentLabel: '現金', paymentMatched: false, categoryTotals: [] });
  assert.match(text, /品項12 \$20/);
  assert.ok(!text.includes('品項13 '));
  assert.match(text, /共 15 項，完整明細在記帳簿/);
  assert.match(text, /付款方式「禮券」對不到帳戶或信用卡，先記在「現金」/);
});

test('重複回覆：說誰在何時記過；看不到那筆明細就不說是誰', () => {
  const at = tp('2026-11-15T14:56');
  assert.match(buildDuplicateReply({ memberName: 'Shark', recordedAt: at, amount: 224 }, { invoiceNo: 'HP30575429', merchantName: null }), /發票 HP30575429（\$224）Shark 在 11\/15 14:56 記過，這次沒有重複記帳/);
  assert.match(buildDuplicateReply({ memberName: null, recordedAt: at, amount: 224 }, { invoiceNo: null, merchantName: '全聯' }), /全聯（\$224）家人已經記過/);
});

test('日期合理性：早於今天一年以上、或晚於今天 → 改用送出當天；剛好一年內不動；民國年換算；沒日期用送出時間', () => {
  const sent = tp('2026-11-15T14:55');
  assert.equal(resolveReceiptDate('2025-11-15', sent).adjusted, false, '剛好一年前那天不算超過');
  assert.equal(resolveReceiptDate('2025-11-14', sent).adjusted, true);
  assert.equal(resolveReceiptDate('2026-11-16 09:00', sent).adjusted, true, '晚於今天');
  const fut = resolveReceiptDate('2026-11-16 18:00', sent);
  assert.equal(fut.paidAt.toISOString(), sent.toISOString().replace(':55:00.000', ':55:00.000'), '收據時分晚於送出時間 → 用送出時間');
  assert.equal(ymdTaipei(resolveReceiptDate('115/11/15 13:20', sent).paidAt), '2026-11-15', '民國 115 年');
  assert.equal(resolveReceiptDate('115/11/15 13:20', sent).adjusted, false);
  assert.equal(resolveReceiptDate('', sent).paidAt.getTime(), sent.getTime());
  assert.equal(resolveReceiptDate('2026-02-30', sent).purchasedAt, null, '不存在的日期當作沒有');
  // 台北日界：UTC 還是 11-14 的時候，「今天」是台北 11-15
  const earlyTaipei = tp('2026-11-15T01:00');
  assert.equal(resolveReceiptDate('2026-11-15 00:30', earlyTaipei).adjusted, false);
});

test('分攤：未稅明細＋稅、整單折扣、服務費依比例分到品項，差額掛最大品項，加總＝實付；0 元與折扣列分 0', () => {
  assert.deepEqual(allocateAmounts([100, 200, 0], 315), [105, 210, 0]);
  const a = allocateAmounts([33.33, 33.33, 33.34, -10], 90);
  assert.equal(Math.round(a.reduce((s, x) => s + x, 0) * 100) / 100, 90);
  assert.equal(a[3], 0, '折扣列不分');
  const b = allocateAmounts([1, 1, 1], 10);
  assert.equal(b.reduce((s, x) => s + x, 0), 10);
  assert.deepEqual(b, [3.34, 3.33, 3.33], '差額掛第一個最大的');
  assert.deepEqual(allocateAmounts([0, 0], 50), [50, 0], '全部 0 元 → 整筆掛第一個');
});

test('多分類發票（家樂福 1,200＝食品 800＋日用品 400，含 5% 稅外加）：各分類加總＝實付，主分類取金額大的', () => {
  const raw: RawReceipt = {
    isReceipt: true,
    merchantName: '家樂福',
    purchasedAt: '2026-11-15 10:05',
    salesAmount: 1143,
    taxAmount: 57,
    totalAmount: 1200,
    paidAmount: 1200,
    items: [
      { name: '鮮奶', amount: 381, categoryName: '餐飲' },
      { name: '吐司', amount: 381, categoryName: '餐飲' },
      { name: '衛生紙', amount: 381, categoryName: '生活' },
      { name: '購物袋', amount: 0, categoryName: '生活' },
    ],
  };
  const n = normalizeReceipt(raw, { expenseNames: EXPENSE, sentAt: SENT })!;
  assert.equal(n.paidAmount, 1200);
  assert.equal(n.multiCategory, true);
  assert.equal(n.primaryCategory, '餐飲');
  const sum = n.items.reduce((s, i) => s + i.allocatedAmount, 0);
  assert.equal(Math.round(sum * 100) / 100, 1200);
  assert.deepEqual(n.items.map((i) => i.allocatedAmount), [400, 400, 400, 0]);
});

test('分類金額來源 categorySlices：有明細依品項、沒明細整筆；總額被改過依比例重分，加總永遠＝交易金額', () => {
  assert.deepEqual(categorySlices({ categoryId: 'food', amount: 120 }), [{ categoryId: 'food', amount: 120 }]);
  const tx = { categoryId: 'food', amount: 1200, receipt: { items: [{ categoryId: 'food', allocatedAmount: 800 }, { categoryId: 'home', allocatedAmount: 400 }, { categoryId: 'home', allocatedAmount: 0 }] } };
  assert.deepEqual(categorySlices(tx), [
    { categoryId: 'food', amount: 800 },
    { categoryId: 'home', amount: 400 },
  ]);
  const edited = { ...tx, amount: 1000 };
  const s = categorySlices(edited);
  assert.equal(s.reduce((a, x) => a + x.amount, 0), 1000);
  assert.deepEqual(s, [
    { categoryId: 'food', amount: 666.67 },
    { categoryId: 'home', amount: 333.33 },
  ]);
  assert.deepEqual(categorySlices({ categoryId: 'x', amount: 50, receipt: { items: [] } }), [{ categoryId: 'x', amount: 50 }], '只有總額的收據照舊整筆');
});

test('付款方式分類：LINE Pay／街口→電子支付、VISA 末四碼→信用卡、現金、其他', () => {
  assert.deepEqual(classifyPayment('Kiosk LinePay-D/I'), { kind: 'EPAYMENT', walletHint: 'LINE Pay', cardLast4: null });
  assert.equal(classifyPayment('街口支付').walletHint, '街口支付');
  assert.deepEqual(classifyPayment('VISA ****1234'), { kind: 'CARD', walletHint: null, cardLast4: '1234' });
  assert.deepEqual(classifyPayment('信用卡', '5678'), { kind: 'CARD', walletHint: null, cardLast4: '5678' });
  assert.equal(classifyPayment('現金').kind, 'CASH');
  assert.equal(classifyPayment('禮券').kind, 'OTHER');
  assert.equal(classifyPayment(null).kind, null);
});

test('載具遮罩：手機條碼留 / 加前 3 碼與最後 1 碼；其他留前後各 2', () => {
  assert.equal(maskCarrier('/ZMOFN6Q'), '/ZMO***Q');
  assert.equal(maskCarrier('AB12345678901234'), 'AB************34');
  assert.equal(maskCarrier(''), null);
});

test('不是收據／看不出金額 → null；明細有、總額沒寫 → 用明細加總', () => {
  assert.equal(normalizeReceipt({ isReceipt: false }, { expenseNames: EXPENSE, sentAt: SENT }), null);
  assert.equal(normalizeReceipt({ isReceipt: true, totalAmount: 0, items: [] }, { expenseNames: EXPENSE, sentAt: SENT }), null);
  const n = normalizeReceipt({ isReceipt: true, totalAmount: 0, items: [{ name: 'A', amount: 30 }, { name: 'B', amount: 45 }] }, { expenseNames: EXPENSE, sentAt: SENT })!;
  assert.equal(n.paidAmount, 75);
});

// ---------- 記帳簿開機逾時（web/lib/boot.ts）----------

test('記帳簿開機逾時：initLiff／getProfile／第一次 API 超過時限 → BootTimeoutError 帶卡住的步驟；畫面文字說卡在哪', async () => {
  assert.equal(BOOT_TIMEOUT_MS, 15_000);
  const never = new Promise<never>(() => {});
  await assert.rejects(withTimeout(never, 'init', 20), (e: unknown) => e instanceof BootTimeoutError && e.step === 'init');
  await assert.rejects(withTimeout(never, 'profile', 20), (e: unknown) => e instanceof BootTimeoutError && e.step === 'profile');
  const err = await withTimeout(never, 'me', 20).catch((e) => e as BootTimeoutError);
  const msg = bootTimeoutMessage(err);
  assert.match(msg.detail, /卡在「讀取家庭資料」這一步/);
  assert.match(msg.detail, /重新載入/);
  assert.equal(await withTimeout(Promise.resolve(42), 'init', 20), 42, '時限內完成照常回傳');
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 'init', 20), /boom/, '原本的錯誤照丟（不是逾時）');
});

// ---------- 邀請連結（web/lib/invite.ts）----------

test('邀請連結：?code= 與 LIFF 轉成的 liff.state 都讀得到；格式不對回 null；錯誤代碼有中文提示', () => {
  assert.equal(inviteCodeFromSearch('?code=AB23CD'), 'AB23CD');
  assert.equal(inviteCodeFromSearch('?code=ab23cd'), 'AB23CD');
  assert.equal(inviteCodeFromSearch('?liff.state=%3Fcode%3DAB23CD'), 'AB23CD');
  assert.equal(inviteCodeFromSearch(`?liff.state=${encodeURIComponent('/?code=AB23CD')}`), 'AB23CD');
  assert.equal(inviteCodeFromSearch('?code=AB0CD1'), null, '0 和 1 不在家庭碼字母表');
  assert.equal(inviteCodeFromSearch('?code=ABC'), null);
  assert.equal(inviteCodeFromSearch(''), null);
  assert.match(joinErrorText('not_found'), /找不到這個家庭碼/);
  assert.match(joinErrorText('already_in_family', '施家'), /已經在「施家」裡，不能重複加入/);
  assert.match(joinErrorText('invalid_code'), /格式不對/);
});
