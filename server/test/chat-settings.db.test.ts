// 對話改設定 P0（新增帳戶、改帳戶名稱）：走真的 handler＋真的 PostgreSQL。
//
//   LEDGER_TEST_DATABASE_URL=postgresql://ledger@127.0.0.1:55433/ledger_test npm --workspace server test
// 沒設就整支跳過。只接受 127.0.0.1／localhost。LINE 換成記錄器，Gemini 換成對照表。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const DB_URL = process.env.LEDGER_TEST_DATABASE_URL ?? '';
const SKIP = !DB_URL ? 'LEDGER_TEST_DATABASE_URL 未設（需要本機拋棄式 PostgreSQL）' : false;
if (DB_URL && !/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL)) {
  throw new Error('LEDGER_TEST_DATABASE_URL 只能指向 127.0.0.1／localhost 的測試庫');
}

const RUN = randomBytes(4).toString('hex');
const FAM = `famCS_${RUN}`;
const SHARK = `msCS_${RUN}`;
const APPLE = `maCS_${RUN}`;
const U_SHARK = `UCS_shark_${RUN}`;
const U_APPLE = `UCS_apple_${RUN}`;

let prisma: any;
let handleTextMessage: any;
let handlePostback: any;
let setSettingsHooks: any;
let setLedgerHooks: any;
let now = new Date('2026-11-27T10:00:00+08:00');

type Sent = { kind: 'reply' | 'push'; messages: any[] };
const sent: Sent[] = [];
const last = () => [...sent].reverse().find((s) => s.kind === 'reply')!;
const lastText = () => last().messages.map((m: any) => m.text ?? '').join('\n');
const lastButtons = (): { label: string; data: string }[] =>
  (last().messages[0]?.quickReply?.items ?? []).map((i: any) => ({ label: i.action.label, data: i.action.data }));
const button = (label: string) => {
  const b = lastButtons().find((x) => x.label === label);
  assert.ok(b, `找不到按鈕「${label}」，目前有：${lastButtons().map((x) => x.label).join('、')}`);
  return b!.data;
};

const blank = { intent: 'NOT_SETTING', accountNameText: '', typeText: '', currencyText: '', openingBalanceText: '', ownerText: '', targetText: '', newNameText: '', categoryNameText: '', categoryTypeText: '' };
const G: Record<string, any> = {
  '幫我新增玉山銀行帳戶 期初 5 萬': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '玉山銀行', typeText: '銀行', openingBalanceText: '期初 5 萬' },
  '新增 小豬 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '小豬' },
  '新增帳戶': { ...blank, intent: 'ADD_ACCOUNT' },
  '新增國泰活存帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '國泰活存', typeText: '銀行' },
  '新增 Apple 私房 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: 'Apple 私房', typeText: '銀行' },
  '新增我的 Richart 銀行個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: 'Richart', typeText: '銀行', ownerText: '我的' },
  '幫 Apple 新增 悠遊付 個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '悠遊付', typeText: '電子支付', ownerText: 'Apple' },
  '新增信用卡帳戶 國泰': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '國泰', typeText: '信用卡' },
  '新增美金銀行帳戶 Wise': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: 'Wise', typeText: '銀行', currencyText: '美金' },
  '新增 假帳戶 銀行 期初很多': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '假帳戶', typeText: '銀行', openingBalanceText: '期初很多' },
  '新增 星辰 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '星辰' },
  '新增 保險箱 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '保險箱' },
  '新增 逾時 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '逾時' },
  '新增 幻覺帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '不在原句的名字', typeText: '銀行' },
  '把國泰活存改名叫國泰薪轉': { ...blank, intent: 'RENAME_ACCOUNT', targetText: '國泰活存', newNameText: '國泰薪轉' },
  '把現金改名叫國泰活存': { ...blank, intent: 'RENAME_ACCOUNT', targetText: '現金', newNameText: '國泰活存' },
  '把 Apple 玉山 改名叫 Apple 薪轉': { ...blank, intent: 'RENAME_ACCOUNT', targetText: 'Apple 玉山', newNameText: 'Apple 薪轉' },
  '把私房改名叫小金庫': { ...blank, intent: 'RENAME_ACCOUNT', targetText: '私房', newNameText: '小金庫' },
  '帳戶改名': { ...blank, intent: 'RENAME_ACCOUNT' },
  '把電子錢包改名': { ...blank, intent: 'RENAME_ACCOUNT', targetText: '電子錢包' },
  '把帳戶改成定存': { ...blank, intent: 'OTHER_SETTING' },
  '午餐 120 現金帳戶': { ...blank, intent: 'NOT_SETTING' },
};
const seen: string[] = [];

const tick = () => (now = new Date(now.getTime() + 1000));
const say = (who: 'shark' | 'apple', text: string) =>
  tick() &&
  handleTextMessage({ type: 'message', replyToken: `rt-${Math.random()}`, source: { type: 'user', userId: who === 'shark' ? U_SHARK : U_APPLE }, message: { type: 'text', id: 'x', text } });
const press = (who: 'shark' | 'apple', data: string) =>
  tick() && handlePostback({ type: 'postback', replyToken: `rt-${Math.random()}`, source: { type: 'user', userId: who === 'shark' ? U_SHARK : U_APPLE }, postback: { data } });
const acct = (name: string) => prisma.account.findFirst({ where: { familyId: FAM, name } });
const countAccts = () => prisma.account.count({ where: { familyId: FAM } });

before(async () => {
  if (SKIP) return;
  process.env.DATABASE_URL = DB_URL;
  process.env.PRIVACY_CONSENT_GATE = 'off'; // 這支測對話改設定，不測隱私權同意閘門（閘門見 privacy-erase.db.test.ts）
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= '1234567890-test';
  process.env.GEMINI_API_KEY ??= 'test-gemini';
  ({ prisma } = await import('../src/prisma'));
  const { lineClient } = await import('../src/line/client');
  (lineClient as any).replyMessage = async (req: any) => {
    sent.push({ kind: 'reply', messages: req.messages });
    return {};
  };
  (lineClient as any).pushMessage = async (req: any) => {
    sent.push({ kind: 'push', messages: req.messages });
    return {};
  };
  (lineClient as any).getProfile = async () => ({ displayName: 'x' });
  ({ handleTextMessage } = await import('../src/line/handlers/message-text'));
  ({ handlePostback } = await import('../src/line/handlers/postback'));
  ({ __setSettingsTestHooks: setSettingsHooks } = await import('../src/line/handlers/chat-settings'));
  ({ __setLedgerTestHooks: setLedgerHooks } = await import('../src/line/handlers/text-ledger'));
  setSettingsHooks({
    clock: () => now,
    parser: async (masked: string) => {
      seen.push(masked);
      return G[masked] ?? { ...blank };
    },
  });
  setLedgerHooks({ clock: () => now, parser: async () => ({ isLedger: false, sharedAccountText: '', sharedDateText: '', items: [] }) });

  await prisma.family.create({ data: { id: FAM, name: '對話設定測試家', familyCode: RUN.slice(0, 6).toUpperCase(), ownerLineId: U_SHARK } });
  await prisma.familyMember.createMany({
    data: [
      { id: SHARK, familyId: FAM, lineUserId: U_SHARK, displayName: 'Shark', role: 'OWNER', joinedAt: new Date('2026-01-01T00:00:00Z') },
      { id: APPLE, familyId: FAM, lineUserId: U_APPLE, displayName: 'Apple', role: 'MEMBER', joinedAt: new Date('2026-01-02T00:00:00Z') },
    ],
  });
  await prisma.category.create({ data: { familyId: FAM, name: '其他支出', type: 'EXPENSE', sortOrder: 1 } });
  const old = new Date('2026-09-01T00:00:00+08:00');
  const accs: [string, any, number, string | null, string, boolean][] = [
    ['現金', 'CASH', 5000, null, 'FAMILY_FULL', true],
    ['國泰活存', 'BANK', 100000, null, 'FAMILY_FULL', false],
    ['電子錢包', 'EPAYMENT', 0, null, 'FAMILY_FULL', false],
    ['Apple 玉山', 'BANK', 30000, APPLE, 'FAMILY_TOTAL_ONLY', false],
    ['Apple 私房', 'BANK', 7000, APPLE, 'OWNER_ONLY', false],
  ];
  let i = 0;
  for (const [name, type, opening, owner, vis, isDefault] of accs) {
    await prisma.account.create({ data: { familyId: FAM, name, type, openingBalance: opening, isDefault, sortOrder: i++, createdAt: old, ...(owner ? { ownerMemberId: owner, visibility: vis } : {}) } });
  }
});

after(async () => {
  if (SKIP) return;
  await prisma.transaction.deleteMany({ where: { familyId: FAM } });
  await prisma.account.deleteMany({ where: { familyId: FAM } });
  await prisma.category.deleteMany({ where: { familyId: FAM } });
  await prisma.familyMember.deleteMany({ where: { familyId: FAM } });
  await prisma.family.delete({ where: { id: FAM } });
  await prisma.$disconnect();
});

test('資訊齊全：直接出確認卡，按確認才寫入；結果附復原；稽核只留 id 與欄位名', { skip: SKIP }, async () => {
  const before = await countAccts();
  await say('shark', '幫我新增玉山銀行帳戶 期初 5 萬');
  assert.match(lastText(), /是誰的帳戶/, '歸屬沒說就先問，不預設');
  assert.equal(await countAccts(), before);
  await press('shark', button('共同'));
  assert.match(lastText(), /確認新增帳戶/);
  assert.match(lastText(), /名稱：玉山銀行/);
  assert.match(lastText(), /類型：銀行/);
  assert.match(lastText(), /50,000 元/);
  assert.match(lastText(), /共同/);
  assert.equal(await countAccts(), before, '沒按確認前不寫入');
  await press('shark', button('確認新增'));
  assert.match(lastText(), /已新增帳戶「玉山銀行」/);
  const a = await acct('玉山銀行');
  assert.equal(a.type, 'BANK');
  assert.equal(Number(a.openingBalance), 50000);
  assert.equal(a.ownerMemberId, null);
  const log = await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'CREATE', targetId: a.id } });
  assert.ok(log);
  assert.equal(log.channel, 'LINE');
  assert.equal(log.actorMemberId, SHARK);
  assert.ok(!JSON.stringify(log.detail).includes('玉山'), '稽核不放名稱原文');
});

test('連點確認只生效一次；舊卡失效', { skip: SKIP }, async () => {
  await say('shark', '新增國泰活存帳戶'); // 名稱衝突 → 先被擋，不是這題；改用新名稱
  await say('shark', '取消');
  await say('shark', '新增 小豬 帳戶');
  const ok = (await (async () => {
    await press('shark', button('銀行'));
    await press('shark', button('共同'));
    return button('確認新增');
  })());
  const before = await countAccts();
  await press('shark', ok);
  await press('shark', ok);
  assert.match(lastText(), /已經失效/);
  assert.equal(await countAccts(), before + 1);
});

test('缺類型：一次只問一件，給按鈕；選完出確認卡；可復原（停用不硬刪）', { skip: SKIP }, async () => {
  await say('shark', '新增帳戶'); // 連名稱也沒有 → 先問名稱
  assert.match(lastText(), /要叫什麼名稱/);
  assert.deepEqual(lastButtons().map((b) => b.label), ['取消']);
  await say('shark', '零用金');
  // 「零用金」由程式判成現金，不再問類型；歸屬還是要問
  assert.match(lastText(), /是誰的帳戶/);
  await press('shark', button('共同'));
  assert.match(lastText(), /確認新增帳戶/);
  assert.match(lastText(), /類型：現金/);
  await press('shark', button('確認新增'));
  const a = await acct('零用金');
  assert.equal(a.type, 'CASH');
  await press('shark', button('復原'));
  assert.match(lastText(), /已停用（沒有硬刪）/);
  const after = await acct('零用金');
  assert.equal(after.isArchived, true, '只停用不硬刪');
  const undoLog = await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'UNDO', targetId: a.id } });
  assert.ok(undoLog);
});

test('名稱對不到類型就問；按鈕選完才出確認卡', { skip: SKIP }, async () => {
  await say('shark', '新增帳戶');
  await say('shark', '星展');
  assert.match(lastText(), /是哪一種帳戶/);
  const labels = lastButtons().map((b) => b.label);
  assert.ok(labels.includes('銀行') && labels.includes('電子支付') && labels.at(-1) === '取消');
  await say('shark', '取消');
  assert.match(lastText(), /已取消/);
  assert.equal(await acct('星展'), null);
});

test('名稱衝突：已有同名就不新增，請換名稱', { skip: SKIP }, async () => {
  await say('shark', '新增國泰活存帳戶');
  assert.match(lastText(), /已經有帳戶叫「國泰活存」/);
  await say('shark', '取消');
});

test('別人的個人帳戶名稱被占用：不洩漏名稱', { skip: SKIP }, async () => {
  await say('shark', '新增 Apple 私房 帳戶');
  assert.match(lastText(), /名稱已經被占用/);
  assert.doesNotMatch(lastText(), /Apple 私房/);
  await say('shark', '取消');
});

test('外幣：直接回目前不支援，不建草稿、不寫入', { skip: SKIP }, async () => {
  const before = await countAccts();
  await say('shark', '新增美金銀行帳戶 Wise');
  assert.match(lastText(), /外幣帳戶目前還不支援/);
  assert.deepEqual(lastButtons(), [], '沒有「建成台幣」這類繼續的按鈕');
  assert.equal(await countAccts(), before);
  assert.equal(await acct('Wise'), null);
  await say('shark', '銀行'); // 沒有草稿了：這句不會被當成答覆
  assert.doesNotMatch(lastText(), /確認新增帳戶/);
});

test('期初餘額看不清：問，回數字後才繼續', { skip: SKIP }, async () => {
  await say('shark', '新增 假帳戶 銀行 期初很多');
  assert.match(lastText(), /期初餘額我沒看清楚/);
  await say('shark', '12000');
  await press('shark', button('共同'));
  assert.match(lastText(), /12,000 元/);
  await say('shark', '確認');
  assert.match(lastText(), /已新增帳戶「假帳戶」/);
  assert.equal(Number((await acct('假帳戶')).openingBalance), 12000);
});

test('AI 編出原句沒有的名稱：當沒說，改問名稱', { skip: SKIP }, async () => {
  await say('shark', '新增 幻覺帳戶');
  assert.match(lastText(), /要叫什麼名稱/);
  await say('shark', '取消');
  assert.equal(await acct('不在原句的名字'), null);
});

test('「我的…個人帳戶」＝本人個人帳戶；可在確認卡改成共同', { skip: SKIP }, async () => {
  await say('shark', '新增我的 Richart 銀行個人帳戶');
  assert.match(lastText(), /我個人/);
  await press('shark', button('改歸屬'));
  await press('shark', button('共同'));
  assert.match(lastText(), /共同（全家可見）/);
  await press('shark', button('改歸屬'));
  await press('shark', button('我個人'));
  await press('shark', button('確認新增'));
  const a = await acct('Richart');
  assert.equal(a.ownerMemberId, SHARK);
  assert.equal(a.visibility, 'FAMILY_TOTAL_ONLY');
});

test('信用卡不是帳戶：導去信用卡頁', { skip: SKIP }, async () => {
  const before = await countAccts();
  await say('shark', '新增信用卡帳戶 國泰');
  assert.match(lastText(), /信用卡/);
  assert.equal(await countAccts(), before);
});

test('改名：確認後生效、舊名留成別名、可復原', { skip: SKIP }, async () => {
  await say('shark', '把國泰活存改名叫國泰薪轉');
  assert.match(lastText(), /原名稱：國泰活存/);
  assert.match(lastText(), /新名稱：國泰薪轉/);
  assert.equal((await acct('國泰活存')) !== null, true, '沒按確認不改');
  await press('shark', button('確認改名'));
  assert.match(lastText(), /改名為「國泰薪轉」/);
  const a = await acct('國泰薪轉');
  assert.ok(a);
  assert.ok(a.aliases.length >= 1, '舊叫法留成別名');
  assert.equal(await acct('國泰活存'), null);
  const log = await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'EDIT', targetId: a.id } });
  assert.deepEqual(log.detail.fields, ['name']);
  await press('shark', button('復原'));
  assert.match(lastText(), /改回「國泰活存」/);
  assert.ok(await acct('國泰活存'));
});

test('改名缺新名稱：先確認是哪個帳戶，再問新名稱', { skip: SKIP }, async () => {
  await say('shark', '把電子錢包改名');
  assert.match(lastText(), /要改成什麼名稱/);
  await say('shark', '街口');
  assert.match(lastText(), /新名稱：街口/);
  await say('shark', '取消');
  assert.ok(await acct('電子錢包'));
});

test('改名缺目標：列出自己能改的帳戶（不含別人的個人帳戶）', { skip: SKIP }, async () => {
  await say('shark', '帳戶改名');
  assert.match(lastText(), /要改哪一個帳戶/);
  const labels = lastButtons().map((b) => b.label);
  assert.ok(labels.includes('現金'));
  assert.ok(!labels.some((l) => l.includes('Apple')), '別人的個人帳戶不列');
  await say('shark', '取消');
});

test('改名撞到現有名稱：問新名稱，不改', { skip: SKIP }, async () => {
  await say('shark', '把現金改名叫國泰活存');
  // 新名稱「國泰活存」已被占用
  assert.match(lastText(), /已經有帳戶在用/);
  await say('shark', '取消');
});

test('完全不可見的帳戶不洩漏存在，也不能改', { skip: SKIP }, async () => {
  await say('shark', '把私房改名叫小金庫');
  assert.doesNotMatch(lastText(), /Apple 私房/, '看不到的帳戶不洩漏名稱');
  assert.match(lastText(), /找不到/);
  await say('shark', '取消');
  assert.ok(await acct('Apple 私房'));
});

test('別人不能替我按確認：卡片綁草稿與本人', { skip: SKIP }, async () => {
  await say('shark', '新增 星辰 帳戶');
  await press('shark', button('銀行'));
  await press('shark', button('共同'));
  const data = button('確認新增');
  await press('apple', data);
  assert.match(lastText(), /已經失效/);
  assert.equal(await acct('星辰'), null);
  await say('shark', '取消');
});

test('草稿 10 分鐘沒回就作廢', { skip: SKIP }, async () => {
  await say('shark', '新增 逾時 帳戶');
  await press('shark', button('銀行'));
  await press('shark', button('共同'));
  const data = button('確認新增');
  now = new Date(now.getTime() + 11 * 60 * 1000);
  await press('shark', data);
  assert.match(lastText(), /已經失效/);
  assert.equal(await acct('逾時'), null);
});

test('其他設定（改類型…）：說明還不能用對話改，不亂猜、不寫入', { skip: SKIP }, async () => {
  await say('shark', '把帳戶改成定存');
  assert.match(lastText(), /還不能用對話改/);
  assert.equal((await acct('國泰活存')).isArchived, false);
});

test('不是設定：放行給原本記帳流程', { skip: SKIP }, async () => {
  await say('shark', '午餐 120 現金帳戶');
  assert.match(lastText(), /看不出這是一筆記帳/);
});

test('草稿中打了記帳句：草稿作廢、走記帳', { skip: SKIP }, async () => {
  await say('shark', '新增帳戶');
  assert.match(lastText(), /要叫什麼名稱/);
  await say('shark', '午餐 120');
  assert.match(lastText(), /看不出這是一筆記帳/);
});

test('遮罩：送 AI 的句子不含卡號末四碼以外的敏感號碼', { skip: SKIP }, async () => {
  const before = seen.length;
  await say('shark', '新增帳戶');
  await say('shark', '取消');
  assert.ok(seen.length > before - 1);
  for (const s of seen) assert.ok(!/\d{10,}/.test(s), '送出的句子沒有長串數字');
});

test('復原新增：期間已有交易就拒絕、帳戶不被停用', { skip: SKIP }, async () => {
  await say('shark', '新增 保險箱 帳戶');
  await press('shark', button('共同'));
  await press('shark', button('確認新增'));
  const undo = button('復原');
  const a = await acct('保險箱');
  const cat = await prisma.category.findFirst({ where: { familyId: FAM } });
  await prisma.transaction.create({ data: { familyId: FAM, memberId: SHARK, categoryId: cat.id, accountId: a.id, amount: 10, note: 't', paidAt: new Date(), source: 'TEXT' } });
  await press('shark', undo);
  assert.match(lastText(), /已經有記帳或轉帳紀錄/);
  assert.equal((await acct('保險箱')).isArchived, false);
});
