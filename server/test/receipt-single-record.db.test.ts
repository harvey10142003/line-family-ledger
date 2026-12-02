// 收據一張記成一筆（11-15）＋邀請連結加入：走真的 services／/api/liff 路由＋真的 PostgreSQL。
//   LEDGER_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/ledger_test npm --workspace server test
// 沒設就整支跳過。只接受 127.0.0.1／localhost。辨識結果用固定 JSON（不打 Gemini）。
//
// 驗：
// - 肯德基樣本 → 一筆 224、9 項明細（0 元也存）、記到電子錢包、日期 2026-11-15 13:20、載具遮罩、隨機碼不從 API 出去
// - 同一張再傳（另一位家人）→ 不重記、回誰記過；同時兩個人傳 → 只有一筆
// - 多分類發票：分類占比（/summary）、分類預算（/budget-status）、月報 Top（buildMonthlyFlex）三處一致，加總＝實付；匯出 CSV 拆列加總＝實付
// - 記帳簿逐項改分類 → 三處跟著變；改總額 → 明細重新分攤；LINE「改分類」→ 明細全改
// - 邀請連結：/invite 預覽、/join 加入；家庭碼錯、格式錯、已在別的家庭都擋
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DB_URL = process.env.LEDGER_TEST_DATABASE_URL ?? '';
const SKIP = !DB_URL ? 'LEDGER_TEST_DATABASE_URL 未設（需要本機拋棄式 PostgreSQL）' : false;
if (DB_URL && !/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL)) {
  throw new Error('LEDGER_TEST_DATABASE_URL 只能指向 127.0.0.1／localhost 的測試庫');
}

const CHANNEL = '1234567890';
const RUN = randomBytes(4).toString('hex');
const FAM = `famR_${RUN}`;
const FAM2 = `famR2_${RUN}`;
const APPLE = `maR_${RUN}`;
const SHARK = `msR_${RUN}`;
const OTHER = `moR_${RUN}`;
const SUB = { apple: `UR_apple_${RUN}`, shark: `UR_shark_${RUN}`, newbie: `UR_new_${RUN}`, other: `UR_other_${RUN}` };
// 家庭碼字母表（避開 0/O/1/I）
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const code6 = () => Array.from(randomBytes(6), (b) => ALPHA[b % ALPHA.length]).join('');
const CODE1 = code6();
const CODE2 = code6();
const SENT = new Date('2026-11-15T14:55:00+08:00');
const MONTH = '2026-11';

let prisma: any;
let base = '';
let server: any;
let svc: any;
let lib: any;
let reminders: any;
let access: any;
let walletId = '';
const KFC = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'receipt-kfc-2026-11-15.json'), 'utf8'));
const EXPENSE = ['餐飲', '交通', '購物', '生活', '娛樂', '醫療', '教育', '寵物', '其他支出'];

async function call(who: keyof typeof SUB, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}/api/liff${path}`, {
    method,
    headers: { authorization: `Bearer tok-${who}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json, text };
}

async function record(raw: any, memberId: string, sentAt = SENT) {
  const norm = lib.normalizeReceipt(raw, { expenseNames: EXPENSE, sentAt });
  const scope = await access.loadAccessScope(FAM, memberId);
  return { norm, res: await svc.recordReceipt({ familyId: FAM, memberId, scope, norm, raw, source: 'PHOTO', imageUrl: `line:msg_${RUN}_${Math.random()}`, sourceMessageId: 'm' }) };
}

before(async () => {
  if (SKIP) return;
  process.env.DATABASE_URL = DB_URL;
  process.env.PRIVACY_CONSENT_GATE = 'off'; // 這支測收據一筆化，不測隱私權同意閘門（閘門見 privacy-erase.db.test.ts）
  process.env.LINE_LOGIN_CHANNEL_ID = CHANNEL;
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= `${CHANNEL}-test`;
  process.env.GEMINI_API_KEY ??= 'test-gemini';

  ({ prisma } = await import('../src/prisma'));
  svc = await import('../src/services/receipt');
  lib = await import('../src/lib/receipt');
  reminders = await import('../src/jobs/reminders');
  access = await import('../src/services/access');
  const { buildLiffRouter } = await import('../src/routes/liff');
  const { createLiffAuth } = await import('../src/lib/liff-auth');
  const fakeFetch = (async (_url: any, init?: any) => {
    const tok = new URLSearchParams(String(init?.body ?? '')).get('id_token') ?? '';
    const who = tok.replace(/^tok-/, '') as keyof typeof SUB;
    const sub = SUB[who];
    const json = sub ? { sub, aud: CHANNEL, exp: Math.floor(Date.now() / 1000) + 3600 } : { error: 'invalid_request' };
    return new Response(JSON.stringify(json), { status: sub ? 200 : 400, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api/liff', buildLiffRouter(createLiffAuth({ channelId: CHANNEL, fetchImpl: fakeFetch })));
  server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { DEFAULT_CATEGORIES } = await import('../src/services/categories');
  for (const [id, name, code, owner] of [
    [FAM, '收據測試家', CODE1, SUB.shark],
    [FAM2, '別的家', CODE2, SUB.other],
  ] as const) {
    await prisma.family.create({ data: { id, name, familyCode: code, ownerLineId: owner } });
    await prisma.category.createMany({ data: DEFAULT_CATEGORIES.map((c: any) => ({ familyId: id, name: c.name, icon: c.icon, type: c.type, sortOrder: c.sortOrder, isDefault: true })) });
  }
  await prisma.familyMember.create({ data: { id: SHARK, familyId: FAM, lineUserId: SUB.shark, displayName: 'Shark', role: 'OWNER', joinedAt: new Date('2026-01-01T00:00:00Z') } });
  await prisma.familyMember.create({ data: { id: APPLE, familyId: FAM, lineUserId: SUB.apple, displayName: 'Apple', role: 'MEMBER', joinedAt: new Date('2026-01-02T00:00:00Z') } });
  await prisma.familyMember.create({ data: { id: OTHER, familyId: FAM2, lineUserId: SUB.other, displayName: 'Other', role: 'OWNER' } });
  const { ensureDefaultAccounts } = await import('../src/services/account');
  await ensureDefaultAccounts(FAM);
  walletId = (await prisma.account.findFirst({ where: { familyId: FAM, type: 'EPAYMENT' } })).id;
});

after(async () => {
  if (SKIP) return;
  await new Promise<void>((r) => server.close(() => r()));
  for (const f of [FAM, FAM2]) {
    await prisma.transaction.deleteMany({ where: { familyId: f } }); // Receipt、ReceiptItem 跟著 cascade
    await prisma.budget.deleteMany({ where: { familyId: f } });
    await prisma.account.deleteMany({ where: { familyId: f } });
    await prisma.familyMember.deleteMany({ where: { familyId: f } });
    await prisma.category.deleteMany({ where: { familyId: f } });
    await prisma.family.delete({ where: { id: f } });
  }
  await prisma.$disconnect();
});

let kfcTxId = '';

test('肯德基樣本：一筆 224、9 項明細（0 元也存）、電子錢包、日期 2026-11-15 13:20、載具遮罩、隨機碼不從 API 出去', { skip: SKIP }, async () => {
  const { res } = await record(KFC, APPLE);
  assert.equal(res.status, 'created');
  assert.equal(res.payment.accountId, walletId, 'LINE Pay → 電子錢包');
  assert.equal(res.payment.matched, true);
  kfcTxId = res.transactionId;
  const txs = await prisma.transaction.findMany({ where: { familyId: FAM } });
  assert.equal(txs.length, 1, '一張收據＝一筆（不是 217＋7 兩筆）');
  assert.equal(Number(txs[0].amount), 224);
  assert.equal(txs[0].paidAt.toISOString(), new Date('2026-11-15T13:20:00+08:00').toISOString());
  const items = await prisma.receiptItem.findMany({ where: { receipt: { transactionId: kfcTxId } }, orderBy: { seq: 'asc' } });
  assert.equal(items.length, 9);
  assert.equal(items.filter((i: any) => Number(i.amount) === 0).length, 7);
  assert.equal(items[1].parentId, items[0].id, '套餐內含掛主品項');
  assert.equal(items[8].parentId, items[7].id, '去冰掛冰檸檬紅茶');
  const r = await prisma.receipt.findUnique({ where: { transactionId: kfcTxId } });
  assert.equal(r.invoiceNo, 'HP30575429');
  assert.equal(r.carrierMasked, '/ZMO***Q');
  assert.equal(r.dateAdjusted, true);
  assert.ok(!JSON.stringify(r.aiParsedJson).includes('ZMOFN6Q'));

  const d = await call('shark', 'GET', `/transactions/${kfcTxId}/receipt`);
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.items.length, 9);
  assert.equal(d.json.receipt.paymentRaw, 'Kiosk LinePay-D/I');
  assert.equal(d.json.receipt.carrierMasked, '/ZMO***Q');
  assert.ok(!d.text.includes('4821') && !d.text.includes('invoiceRandomCode') && !d.text.includes('ZMOFN6Q'), '隨機碼、載具全碼不出 API');
  assert.equal(d.json.mismatch, false);

  const list = await call('shark', 'GET', `/transactions?month=${MONTH}`);
  const row = list.json.items.find((t: any) => t.id === kfcTxId);
  assert.equal(row.receipt.merchant, '富利餐飲 肯德基 高雄橋頭');
  assert.match(row.receipt.itemSummary, /青花椒醬脆雞飯XL 全明星餐 共 9 項/);
});

test('同一張再傳（Shark 也拍一次）→ 不重記、回 Apple 記過；兩人同時傳只會記一筆', { skip: SKIP }, async () => {
  const { res } = await record(KFC, SHARK);
  assert.equal(res.status, 'duplicate');
  assert.equal(res.duplicate.memberName, 'Apple');
  assert.equal(res.duplicate.transactionId, kfcTxId);
  // 沒發票號碼、同商店＋同分鐘＋同總額也算同一張
  const noInv = { ...KFC, invoiceNo: '' };
  assert.equal((await record(noInv, SHARK)).res.status, 'duplicate');

  const race = { ...KFC, invoiceNo: 'ZZ12345678', purchasedAt: '2026-11-14 12:00', merchantName: '同時上傳店' };
  const [a, b] = await Promise.all([record(race, APPLE), record(race, SHARK)]);
  assert.deepEqual([a.res.status, b.res.status].sort(), ['created', 'duplicate']);
  assert.equal(await prisma.receipt.count({ where: { familyId: FAM, invoiceNo: 'ZZ12345678' } }), 1);
  await prisma.transaction.delete({ where: { id: (a.res.status === 'created' ? a.res : b.res).transactionId } });
});

const amountOf = (arr: any[], name: string) => arr.find((c: any) => c.name === name)?.amount ?? 0;

test('多分類發票（家樂福 1,200＝餐飲 800＋生活 400）：分類占比、分類預算、月報 Top 三處一致，加總＝實付；CSV 拆列加總＝實付', { skip: SKIP }, async () => {
  const cf = {
    isReceipt: true,
    merchantName: '家樂福',
    merchantBranch: '高雄鼎山',
    purchasedAt: '2026-11-15 10:05',
    invoiceNo: 'AB11112222',
    salesAmount: 1143,
    taxAmount: 57,
    totalAmount: 1200,
    paidAmount: 1200,
    paymentRaw: '現金',
    items: [
      { name: '鮮奶', amount: 381, categoryName: '餐飲' },
      { name: '吐司', amount: 381, categoryName: '餐飲' },
      { name: '衛生紙', amount: 381, categoryName: '生活' },
      { name: '購物袋', amount: 0, categoryName: '生活' },
    ],
  };
  const { res } = await record(cf, SHARK);
  assert.equal(res.status, 'created');
  const cfTx = res.transactionId;
  const food = await prisma.category.findFirst({ where: { familyId: FAM, name: '餐飲' } });
  const life = await prisma.category.findFirst({ where: { familyId: FAM, name: '生活' } });
  assert.equal((await prisma.transaction.findUnique({ where: { id: cfTx } })).categoryId, food.id, '主分類＝金額大的');
  await call('shark', 'PUT', '/budgets', { categoryId: food.id, amount: 5000 });
  await call('shark', 'PUT', '/budgets', { categoryId: life.id, amount: 1000 });

  const check = async (foodAmt: number, lifeAmt: number) => {
    const s = (await call('shark', 'GET', `/summary?month=${MONTH}`)).json;
    assert.equal(s.totalExpense, 224 + 1200);
    assert.equal(amountOf(s.byCategory, '餐飲'), foodAmt, '分類占比');
    assert.equal(amountOf(s.byCategory, '生活'), lifeAmt);
    assert.equal(
      s.byCategory.reduce((a: number, c: any) => a + c.amount, 0),
      s.totalExpense,
      '各分類加總＝總支出（＝各張實付加總）',
    );
    const b = (await call('shark', 'GET', `/budget-status?month=${MONTH}`)).json;
    assert.equal(b.byCategory.find((x: any) => x.categoryId === food.id).spent, foodAmt, '分類預算');
    assert.equal(b.byCategory.find((x: any) => x.categoryId === life.id).spent, lifeAmt);
    // 月報 Flex 用同一份 summary：Top 列出的金額
    const scope = await access.loadAccessScope(FAM, SHARK);
    const { getMonthlySummary } = await import('../src/services/transaction');
    const flex = reminders.buildMonthlyFlex('收據測試家', MONTH, await getMonthlySummary(FAM, MONTH, scope));
    const flat = JSON.stringify(flex);
    assert.ok(flat.includes(`"text":"🍱 餐飲"`) && flat.includes(`"text":"$${foodAmt.toLocaleString('en-US')}"`), '月報 Top 餐飲金額');
    assert.ok(flat.includes(`"text":"$${lifeAmt.toLocaleString('en-US')}"`), '月報 Top 生活金額');
  };
  await check(224 + 800, 400);

  // CSV：家樂福拆成兩列（800＋400），加總＝實付
  const csv = (await call('shark', 'GET', `/export?month=${MONTH}`)).text;
  const rows = csv.slice(1).split('\r\n').slice(1);
  const cfRows = rows.filter((l) => l.includes('家樂福'));
  assert.equal(cfRows.length, 2);
  const amt = (l: string) => Number(l.split(',')[5]);
  assert.deepEqual(cfRows.map(amt).sort((x, y) => x - y), [400, 800]);
  assert.ok(cfRows.every((l) => l.includes('發票 AB11112222')));

  // 記帳簿逐項改分類：吐司改生活 → 餐飲 400、生活 800；主分類跟著換
  const d = (await call('shark', 'GET', `/transactions/${cfTx}/receipt`)).json;
  const toast = d.items.find((i: any) => i.name === '吐司');
  const up = await call('shark', 'PATCH', `/transactions/${cfTx}/receipt-items`, { items: [{ id: toast.id, categoryId: life.id }] });
  assert.equal(up.status, 200, up.text);
  assert.equal((await prisma.transaction.findUnique({ where: { id: cfTx } })).categoryId, life.id);
  await check(224 + 400, 800);

  // 改總額 1,200 → 1,000：明細依比例重新分攤，三處加總仍＝實付
  const pt = await call('shark', 'PATCH', `/transactions/${cfTx}`, { amount: 1000 });
  assert.equal(pt.status, 200, pt.text);
  const after = (await call('shark', 'GET', `/transactions/${cfTx}/receipt`)).json;
  assert.equal(after.allocatedSum, 1000);
  assert.equal(after.mismatch, false);
  const s = (await call('shark', 'GET', `/summary?month=${MONTH}`)).json;
  assert.equal(amountOf(s.byCategory, '餐飲') + amountOf(s.byCategory, '生活'), 224 + 1000);

  // 整筆改分類（LIFF 表單／LINE「改分類」同一條）→ 明細全改
  await call('shark', 'PATCH', `/transactions/${cfTx}`, { categoryId: food.id });
  const s2 = (await call('shark', 'GET', `/summary?month=${MONTH}`)).json;
  assert.equal(amountOf(s2.byCategory, '餐飲'), 224 + 1000);
  assert.equal(amountOf(s2.byCategory, '生活'), 0);

  // 別的家庭的分類不能塞進來
  const bad = await call('shark', 'PATCH', `/transactions/${cfTx}/receipt-items`, { items: [{ id: toast.id, categoryId: (await prisma.category.findFirst({ where: { familyId: FAM2, name: '生活' } })).id }] });
  assert.equal(bad.status, 400);
  // 別的家庭看不到這張收據
  assert.equal((await call('other', 'GET', `/transactions/${cfTx}/receipt`)).status, 404);
});

test('邀請連結：/invite 預覽、/join 加入；家庭碼錯、格式錯、已在別的家庭都擋（身分只信 ID token）', { skip: SKIP }, async () => {
  assert.equal((await call('newbie', 'GET', '/invite?code=ABC')).status, 400);
  assert.equal((await call('newbie', 'GET', '/invite?code=ZZZZZZ')).status, 404);
  const pv = await call('newbie', 'GET', `/invite?code=${CODE1.toLowerCase()}`);
  assert.equal(pv.status, 200, pv.text);
  assert.equal(pv.json.family.name, '收據測試家');
  assert.equal(pv.json.status, 'can_join');
  assert.ok(!pv.text.includes('Shark') && !pv.text.includes(FAM), '預覽不給成員名單與家庭 id');

  const other = await call('other', 'GET', `/invite?code=${CODE1}`);
  assert.equal(other.json.status, 'already_in_family');
  assert.equal(other.json.currentFamilyName, '別的家');
  const consent = { policyVersion: '1.0', ageConfirmed: true };
  const j409 = await call('other', 'POST', '/join', { code: CODE1, displayName: 'Other', consent });
  assert.equal(j409.status, 409);
  assert.equal(j409.json.code, 'already_in_family');
  assert.equal(await prisma.familyMember.count({ where: { familyId: FAM, lineUserId: SUB.other } }), 0);

  assert.equal((await call('newbie', 'POST', '/join', { code: 'ZZZZZZ', consent })).json.code, 'not_found');
  const ok = await call('newbie', 'POST', '/join', { code: CODE1, displayName: '新家人', pictureUrl: 'https://evil.example/x.png', consent });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.family.name, '收據測試家');
  const m = await prisma.familyMember.findFirst({ where: { familyId: FAM, lineUserId: SUB.newbie } });
  assert.equal(m.displayName, '新家人');
  assert.equal(m.avatarUrl, null, '頭像只收 LINE 的網址');
  const again = await call('newbie', 'POST', '/join', { code: CODE1, consent });
  assert.equal(again.json.code, 'already_joined');
  const me = await call('newbie', 'GET', '/me');
  assert.equal(me.json.joined, true);
  const audit = await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'MEMBER_JOIN', targetId: m.id } });
  assert.equal(audit.channel, 'LIFF');
  // 沒有 ID token → 401
  const anon = await fetch(`${base}/api/liff/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: CODE1 }) });
  assert.equal(anon.status, 401);
});
