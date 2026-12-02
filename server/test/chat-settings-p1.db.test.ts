// 對話改設定 P1：停用／啟用帳戶、分類新增與改名、歸屬先問、D18 待對方確認、外幣不開、跨家庭隔離。
// 走真的 handler＋真的 PostgreSQL（同 P0）：LEDGER_TEST_DATABASE_URL=postgresql://ledger@127.0.0.1:55433/ledger_test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const DB_URL = process.env.LEDGER_TEST_DATABASE_URL ?? '';
const SKIP = !DB_URL ? 'LEDGER_TEST_DATABASE_URL 未設（需要本機拋棄式 PostgreSQL）' : false;
if (DB_URL && !/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL)) throw new Error('LEDGER_TEST_DATABASE_URL 只能指向 127.0.0.1／localhost 的測試庫');

const RUN = randomBytes(4).toString('hex');
const FAM = `famP1_${RUN}`;
const FAM2 = `famP1b_${RUN}`;
const SHARK = `msP1_${RUN}`;
const APPLE = `maP1_${RUN}`;
const OTHER = `moP1_${RUN}`;
const U_SHARK = `UP1_shark_${RUN}`;
const U_APPLE = `UP1_apple_${RUN}`;
const U_OTHER = `UP1_other_${RUN}`;
const USER: Record<string, string> = { shark: U_SHARK, apple: U_APPLE, other: U_OTHER };

let prisma: any;
let handleTextMessage: any;
let handlePostback: any;
let setSettingsHooks: any;
let setLedgerHooks: any;
let notifyExpired: any;
let createSettingRequest: any;
let cleanCategoryName: any;
let now = new Date('2026-11-28T10:00:00+08:00');

type Sent = { kind: 'reply' | 'push'; to?: string; messages: any[] };
const sent: Sent[] = [];
const last = () => [...sent].reverse().find((s) => s.kind === 'reply')!;
const lastText = () => last().messages.map((m: any) => m.text ?? '').join('\n');
const lastButtons = (): { label: string; data: string }[] => (last().messages[0]?.quickReply?.items ?? []).map((i: any) => ({ label: i.action.label, data: i.action.data }));
const button = (label: string) => {
  const b = lastButtons().find((x) => x.label === label);
  assert.ok(b, `找不到按鈕「${label}」，目前有：${lastButtons().map((x) => x.label).join('、')}`);
  return b!.data;
};
const lastPush = (to: string) => [...sent].reverse().find((s) => s.kind === 'push' && s.to === to);
const pushText = (to: string) => (lastPush(to)?.messages ?? []).map((m: any) => m.text ?? m.template?.text ?? '').join('\n');
const pushCardData = (to: string, label: string): string => {
  const a = lastPush(to)!.messages[0].template.actions.find((x: any) => x.label === label);
  assert.ok(a, `推播卡沒有「${label}」`);
  return a.data;
};

const blank = { intent: 'NOT_SETTING', accountNameText: '', typeText: '', currencyText: '', openingBalanceText: '', ownerText: '', targetText: '', newNameText: '', categoryNameText: '', categoryTypeText: '' };
const G: Record<string, any> = {
  '停用電子錢包帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: '電子錢包' },
  '停用國泰活存帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: '國泰活存' },
  '停用現金帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: '現金' },
  '停用待轉帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: '待轉帳戶' },
  '停用帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT' },
  '停用 Apple 玉山 帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: 'Apple 玉山' },
  '停用私房帳戶': { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: '私房' },
  '啟用舊戶頭帳戶': { ...blank, intent: 'ACTIVATE_ACCOUNT', targetText: '舊戶頭' },
  '啟用不存在帳戶': { ...blank, intent: 'ACTIVATE_ACCOUNT', targetText: '不存在' },
  '新增分類 寵物醫療': { ...blank, intent: 'ADD_CATEGORY', categoryNameText: '寵物醫療' },
  '新增收入分類 獎學金': { ...blank, intent: 'ADD_CATEGORY', categoryNameText: '獎學金', categoryTypeText: '收入' },
  '新增分類 餐飲': { ...blank, intent: 'ADD_CATEGORY', categoryNameText: '餐飲' },
  '新增分類': { ...blank, intent: 'ADD_CATEGORY' },
  '新增分類 幻覺': { ...blank, intent: 'ADD_CATEGORY', categoryNameText: '不在原句', categoryTypeText: '支出' },
  '把交通分類改名成通勤': { ...blank, intent: 'RENAME_CATEGORY', targetText: '交通', newNameText: '通勤' },
  '把交通分類改名成餐飲': { ...blank, intent: 'RENAME_CATEGORY', targetText: '交通', newNameText: '餐飲' },
  '把其他支出分類改名成雜項': { ...blank, intent: 'RENAME_CATEGORY', targetText: '其他支出', newNameText: '雜項' },
  '把醫療分類改名成健康': { ...blank, intent: 'RENAME_CATEGORY', targetText: '醫療', newNameText: '健康' },
  '把外國分類改名成通勤2': { ...blank, intent: 'RENAME_CATEGORY', targetText: '外國', newNameText: '通勤2' },
  '把別家專屬分類改名成偷改': { ...blank, intent: 'RENAME_CATEGORY', targetText: '別家專屬', newNameText: '偷改' },
  '把餐飲分類改名成偷改2': { ...blank, intent: 'RENAME_CATEGORY', targetText: '餐飲', newNameText: '偷改2' },
  '新增 悠遊付 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '悠遊付', typeText: '電子支付' },
  '新增 玉山 帳戶 銀行 共同': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '玉山', typeText: '銀行', ownerText: '共同' },
  '幫 Apple 新增 悠遊付 個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '悠遊付', typeText: '電子支付', ownerText: 'Apple' },
  '幫 Apple 新增 街口 個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '街口', typeText: '電子支付', ownerText: 'Apple' },
  '幫 Apple 新增 一卡通 個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '一卡通', typeText: '電子支付', ownerText: 'Apple' },
  '幫 Apple 新增 悠遊卡二 個人帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '悠遊卡二', typeText: '電子支付', ownerText: 'Apple' },
  '把 Apple 玉山 改名叫 Apple 薪轉': { ...blank, intent: 'RENAME_ACCOUNT', targetText: 'Apple 玉山', newNameText: 'Apple 薪轉' },
  '新增日圓現金帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: '日圓現金', typeText: '現金' },
  '新增 USD 帳戶': { ...blank, intent: 'ADD_ACCOUNT', accountNameText: 'USD', typeText: '銀行', currencyText: 'USD' },
};

const tick = () => (now = new Date(now.getTime() + 1000));
const say = (who: string, text: string) =>
  tick() && handleTextMessage({ type: 'message', replyToken: `rt-${Math.random()}`, source: { type: 'user', userId: USER[who] }, message: { type: 'text', id: 'x', text } });
const press = (who: string, data: string) => tick() && handlePostback({ type: 'postback', replyToken: `rt-${Math.random()}`, source: { type: 'user', userId: USER[who] }, postback: { data } });
const acct = (name: string) => prisma.account.findFirst({ where: { familyId: FAM, name } });
const cat = (name: string) => prisma.category.findFirst({ where: { familyId: FAM, name } });
const reqs = () => prisma.settingChangeRequest.findMany({ where: { familyId: FAM }, orderBy: { createdAt: 'asc' } });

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
  (lineClient as any).replyMessage = async (req: any) => (sent.push({ kind: 'reply', messages: req.messages }), {});
  (lineClient as any).pushMessage = async (req: any) => (sent.push({ kind: 'push', to: req.to, messages: req.messages }), {});
  (lineClient as any).getProfile = async () => ({ displayName: 'x' });
  ({ handleTextMessage } = await import('../src/line/handlers/message-text'));
  ({ handlePostback } = await import('../src/line/handlers/postback'));
  ({ __setSettingsTestHooks: setSettingsHooks } = await import('../src/line/handlers/chat-settings'));
  ({ __setLedgerTestHooks: setLedgerHooks } = await import('../src/line/handlers/text-ledger'));
  ({ notifyExpiredSettingRequests: notifyExpired } = await import('../src/jobs/setting-request-expire'));
  ({ createSettingRequest } = await import('../src/services/setting-request'));
  ({ cleanCategoryName } = await import('../src/services/categories'));
  setSettingsHooks({ clock: () => now, parser: async (masked: string) => G[masked] ?? { ...blank } });
  setLedgerHooks({ clock: () => now, parser: async () => ({ isLedger: false, sharedAccountText: '', sharedDateText: '', items: [] }) });

  await prisma.family.createMany({
    data: [
      { id: FAM, name: 'P1 測試家', familyCode: `A${RUN.slice(0, 5)}`.toUpperCase(), ownerLineId: U_SHARK },
      { id: FAM2, name: 'P1 別家', familyCode: `B${RUN.slice(0, 5)}`.toUpperCase(), ownerLineId: U_OTHER },
    ],
  });
  await prisma.familyMember.createMany({
    data: [
      { id: SHARK, familyId: FAM, lineUserId: U_SHARK, displayName: 'Shark', role: 'OWNER', joinedAt: new Date('2026-01-01T00:00:00Z') },
      { id: APPLE, familyId: FAM, lineUserId: U_APPLE, displayName: 'Apple', role: 'MEMBER', joinedAt: new Date('2026-01-02T00:00:00Z') },
      { id: OTHER, familyId: FAM2, lineUserId: U_OTHER, displayName: 'Other', role: 'OWNER', joinedAt: new Date('2026-01-03T00:00:00Z') },
    ],
  });
  const cats: [string, 'EXPENSE' | 'INCOME', number][] = [['餐飲', 'EXPENSE', 1], ['交通', 'EXPENSE', 2], ['醫療保健', 'EXPENSE', 3], ['醫療用品', 'EXPENSE', 4], ['其他支出', 'EXPENSE', 99], ['薪資', 'INCOME', 1], ['其他收入', 'INCOME', 99]];
  for (const [name, type, sortOrder] of cats) await prisma.category.create({ data: { familyId: FAM, name, type, sortOrder } });
  await prisma.category.create({ data: { familyId: FAM2, name: '別家專屬', type: 'EXPENSE', sortOrder: 1 } });
  const old = new Date('2026-09-01T00:00:00+08:00');
  const accs: [string, any, number, string | null, string, boolean, boolean][] = [
    ['現金', 'CASH', 5000, null, 'FAMILY_FULL', true, false],
    ['國泰活存', 'BANK', 100000, null, 'FAMILY_FULL', false, false],
    ['電子錢包', 'EPAYMENT', 0, null, 'FAMILY_FULL', false, false],
    ['待轉帳戶', 'BANK', 0, null, 'FAMILY_FULL', false, false],
    ['舊戶頭', 'BANK', 0, null, 'FAMILY_FULL', false, true],
    ['Apple 玉山', 'BANK', 30000, APPLE, 'FAMILY_TOTAL_ONLY', false, false],
    ['Apple 私房', 'BANK', 7000, APPLE, 'OWNER_ONLY', false, false],
  ];
  let i = 0;
  for (const [name, type, opening, owner, vis, isDefault, isArchived] of accs) {
    await prisma.account.create({ data: { familyId: FAM, name, type, openingBalance: opening, isDefault, isArchived, sortOrder: i++, createdAt: old, ...(owner ? { ownerMemberId: owner, visibility: vis } : {}) } });
  }
});

after(async () => {
  if (SKIP) return;
  for (const f of [FAM, FAM2]) {
    await prisma.settingChangeRequest.deleteMany({ where: { familyId: f } });
    await prisma.transfer.deleteMany({ where: { familyId: f } });
    await prisma.transaction.deleteMany({ where: { familyId: f } });
    await prisma.budget.deleteMany({ where: { familyId: f } });
    await prisma.account.deleteMany({ where: { familyId: f } });
    await prisma.category.deleteMany({ where: { familyId: f } });
    await prisma.familyMember.deleteMany({ where: { familyId: f } });
    await prisma.family.delete({ where: { id: f } });
  }
  await prisma.$disconnect();
});

// ================= 停用／啟用 =================
test('停用：出確認卡、按確認才寫入、不刪資料、稽核只留欄位名、30 分鐘內可復原', { skip: SKIP }, async () => {
  await say('shark', '停用電子錢包帳戶');
  assert.match(lastText(), /確認停用帳戶/);
  assert.match(lastText(), /不會刪除/);
  assert.equal((await acct('電子錢包')).isArchived, false, '沒按確認不寫入');
  await press('shark', button('確認停用'));
  assert.match(lastText(), /已停用帳戶「電子錢包」/);
  const a = await acct('電子錢包');
  assert.equal(a.isArchived, true);
  assert.equal(await prisma.account.count({ where: { familyId: FAM, name: '電子錢包' } }), 1, '沒有硬刪');
  const log = await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'EDIT', targetId: a.id } });
  assert.deepEqual(log.detail.fields, ['isArchived']);
  assert.ok(!JSON.stringify(log.detail).includes('電子錢包'));
  await press('shark', button('復原'));
  assert.match(lastText(), /恢復使用/);
  assert.equal((await acct('電子錢包')).isArchived, false);
  assert.ok(await prisma.auditLog.findFirst({ where: { familyId: FAM, action: 'UNDO', targetId: a.id } }));
});

test('停用的復原超過 30 分鐘失效', { skip: SKIP }, async () => {
  await say('shark', '停用電子錢包帳戶');
  await press('shark', button('確認停用'));
  const undo = button('復原');
  now = new Date(now.getTime() + 31 * 60 * 1000);
  await press('shark', undo);
  assert.match(lastText(), /不能用按鈕復原/);
  assert.equal((await acct('電子錢包')).isArchived, true);
});

test('啟用：停用中的帳戶重新啟用；可復原（再停用）；找不到時列出可啟用清單', { skip: SKIP }, async () => {
  await say('shark', '啟用舊戶頭帳戶');
  assert.match(lastText(), /確認重新啟用帳戶/);
  assert.equal((await acct('舊戶頭')).isArchived, true);
  await press('shark', button('確認啟用'));
  assert.match(lastText(), /重新啟用帳戶「舊戶頭」/);
  assert.equal((await acct('舊戶頭')).isArchived, false);
  await press('shark', button('復原'));
  assert.equal((await acct('舊戶頭')).isArchived, true);
  await say('shark', '啟用不存在帳戶');
  assert.match(lastText(), /找不到停用中的/);
  assert.ok(lastButtons().some((b) => b.label === '舊戶頭' || b.label === '電子錢包'));
  await say('shark', '取消');
});

test('停用：餘額非 0 先多問一次，說明餘額；問了才出確認卡', { skip: SKIP }, async () => {
  await say('shark', '停用國泰活存帳戶');
  assert.match(lastText(), /目前餘額 100,000 元/);
  assert.match(lastText(), /還要停用嗎/);
  assert.equal((await acct('國泰活存')).isArchived, false);
  await press('shark', button('仍要停用'));
  assert.match(lastText(), /確認停用帳戶/);
  await press('shark', button('確認停用'));
  assert.equal((await acct('國泰活存')).isArchived, true);
  await press('shark', button('復原'));
  assert.equal((await acct('國泰活存')).isArchived, false);
});

test('停用：預設帳戶、有待確認轉帳的帳戶不給停用', { skip: SKIP }, async () => {
  await say('shark', '停用現金帳戶');
  assert.match(lastText(), /預設帳戶/);
  assert.equal((await acct('現金')).isArchived, false);
  const a = await acct('待轉帳戶');
  const c = await acct('現金');
  const tr = await prisma.transfer.create({ data: { familyId: FAM, memberId: SHARK, fromAccountId: c.id, toAccountId: a.id, amount: 10, transferredAt: now, confirmStatus: 'PENDING' } });
  await say('shark', '停用待轉帳戶');
  assert.match(lastText(), /還在等對方確認/);
  assert.equal((await acct('待轉帳戶')).isArchived, false);
  await prisma.transfer.delete({ where: { id: tr.id } });
});

test('停用：沒說是哪一個就列出自己能停用的帳戶（不含別人的個人帳戶）', { skip: SKIP }, async () => {
  G['停用帳戶'] = { ...blank, intent: 'DEACTIVATE_ACCOUNT' };
  await say('shark', '停用帳戶');
  assert.match(lastText(), /要停用哪一個帳戶/);
  assert.ok(!lastButtons().some((b) => b.label.includes('Apple')));
  await say('shark', '取消');
});

// ================= 分類 =================
test('新增分類：沒說類型就問；確認才寫入；可復原（未被用到才撤）', { skip: SKIP }, async () => {
  await say('shark', '新增分類 寵物醫療');
  assert.match(lastText(), /是支出還是收入/);
  assert.equal(await cat('寵物醫療'), null);
  await press('shark', button('支出'));
  assert.match(lastText(), /確認新增分類/);
  assert.equal(await cat('寵物醫療'), null, '沒按確認不寫入');
  await press('shark', button('確認新增'));
  const c = await cat('寵物醫療');
  assert.equal(c.type, 'EXPENSE');
  assert.ok(c.sortOrder < 99, '排在「其他」前面');
  const log = await prisma.auditLog.findFirst({ where: { familyId: FAM, targetType: 'CATEGORY', targetId: c.id } });
  assert.deepEqual(log.detail.fields, ['name', 'type']);
  await press('shark', button('復原'));
  assert.equal(await cat('寵物醫療'), null, '剛建好、沒人用，撤掉');
});

test('新增分類：類型原句有說（收入）就不問；復原時已被交易用到就拒絕', { skip: SKIP }, async () => {
  await say('shark', '新增收入分類 獎學金');
  assert.match(lastText(), /類型：收入/);
  await press('shark', button('確認新增'));
  const undo = button('復原');
  const c = await cat('獎學金');
  await prisma.transaction.create({ data: { familyId: FAM, memberId: SHARK, categoryId: c.id, amount: 100, note: 't', paidAt: new Date(), source: 'TEXT' } });
  await press('shark', undo);
  assert.match(lastText(), /不能直接復原/);
  assert.ok(await cat('獎學金'));
});

test('新增分類：同名衝突先問，不新增；AI 編的名稱當沒說', { skip: SKIP }, async () => {
  const before = await prisma.category.count({ where: { familyId: FAM } });
  await say('shark', '新增分類 餐飲');
  assert.match(lastText(), /已經有「餐飲」這個支出分類/);
  await say('shark', '早餐店'); // 換名稱
  assert.match(lastText(), /是支出還是收入/);
  await say('shark', '取消');
  await say('shark', '新增分類 幻覺');
  assert.match(lastText(), /新分類要叫什麼名稱/, '不在原句的名稱當沒說');
  await say('shark', '取消');
  assert.equal(await prisma.category.count({ where: { familyId: FAM } }), before);
});

test('分類名稱：控制字元過濾、太長與長串數字拒絕', { skip: SKIP }, async () => {
  await say('shark', '新增分類');
  assert.match(lastText(), /新分類要叫什麼名稱/);
  await say('shark', '很長很長很長很長很長很長很長很長很長');
  assert.match(lastText(), /太長/);
  assert.throws(() => cleanCategoryName('12345678901'), /長串數字/); // 純數字答覆會被當成記帳金額放行，名稱規則由 service 把關
  await say('shark', '運\u0007動\u0000');
  assert.match(lastText(), /是支出還是收入/);
  await press('shark', button('支出'));
  assert.match(lastText(), /名稱：運動/);
  await press('shark', button('確認新增'));
  assert.ok(await cat('運動'), '控制字元被濾掉');
});

test('分類改名：確認後生效、可復原；同名衝突先問；其他支出不能改', { skip: SKIP }, async () => {
  await say('shark', '把交通分類改名成通勤');
  assert.match(lastText(), /原名稱：交通/);
  assert.match(lastText(), /新名稱：通勤/);
  assert.ok(await cat('交通'), '沒按確認不改');
  await press('shark', button('確認改名'));
  assert.match(lastText(), /改名為「通勤」/);
  assert.ok(await cat('通勤'));
  await press('shark', button('復原'));
  assert.ok(await cat('交通'));
  assert.equal(await cat('通勤'), null);

  await say('shark', '把交通分類改名成餐飲');
  assert.match(lastText(), /已經有「餐飲」這個分類/);
  await say('shark', '取消');
  assert.ok(await cat('交通'));

  await say('shark', '把其他支出分類改名成雜項');
  assert.match(lastText(), /不能改名/);
  assert.ok(await cat('其他支出'));
});

test('分類改名：多個候選列出來選；對不到列分類讓選', { skip: SKIP }, async () => {
  await say('shark', '把醫療分類改名成健康');
  assert.match(lastText(), /是哪一個分類/);
  assert.deepEqual(lastButtons().map((b) => b.label).sort(), ['取消', '醫療保健', '醫療用品'].sort());
  await press('shark', button('醫療用品'));
  assert.match(lastText(), /新名稱：健康/);
  await say('shark', '取消');
  await say('shark', '把外國分類改名成通勤2');
  assert.match(lastText(), /找不到「外國」/);
  await say('shark', '取消');
});

// ================= 歸屬先問 =================
test('歸屬沒說就先問（共同／我個人／家人）；原句有說就不問；文字答覆也行', { skip: SKIP }, async () => {
  await say('shark', '新增 悠遊付 帳戶');
  assert.match(lastText(), /是誰的帳戶/);
  assert.deepEqual(lastButtons().map((b) => b.label), ['共同', '我個人', 'Apple的', '取消']);
  await say('shark', '我個人');
  assert.match(lastText(), /我個人（其他成員只看得到總額）/);
  await say('shark', '取消');
  await say('shark', '新增 玉山 帳戶 銀行 共同');
  assert.match(lastText(), /確認新增帳戶/, '原句說了共同，不再問');
  await say('shark', '取消');
});

// ================= D18 =================
test('D18：幫 Apple 新增個人帳戶 → 待確認表＋推卡給 Apple；同意後才建立，結果回報發起人', { skip: SKIP }, async () => {
  await say('shark', '幫 Apple 新增 悠遊付 個人帳戶');
  assert.match(lastText(), /要Apple本人同意才會生效/);
  assert.ok(lastButtons().some((b) => b.label === '送給Apple確認'));
  await press('shark', button('送給Apple確認'));
  assert.match(lastText(), /已請Apple確認/);
  assert.equal(await acct('悠遊付'), null, '對方還沒同意，不建立');
  const [r] = (await reqs()).filter((x: any) => x.op === 'ADD_ACCOUNT');
  assert.equal(r.status, 'PENDING');
  assert.equal(r.requesterMemberId, SHARK);
  assert.equal(r.targetMemberId, APPLE);
  assert.match(pushText(U_APPLE), /Shark 想在你名下新增個人帳戶「悠遊付」/);
  // 別人（發起人本人、別家成員）按不動
  await press('shark', pushCardData(U_APPLE, '同意'));
  assert.match(lastText(), /已經失效/);
  await press('other', pushCardData(U_APPLE, '同意'));
  assert.match(lastText(), /已經失效/);
  assert.equal(await acct('悠遊付'), null);
  // Apple 同意；連點只生效一次
  const ok = pushCardData(U_APPLE, '同意');
  await press('apple', ok);
  assert.match(lastText(), /已同意/);
  const a = await acct('悠遊付');
  assert.equal(a.ownerMemberId, APPLE);
  await press('apple', ok);
  assert.match(lastText(), /已經失效/);
  assert.equal(await prisma.account.count({ where: { familyId: FAM, name: '悠遊付' } }), 1);
  assert.match(pushText(U_SHARK), /Apple 同意了，已完成/);
  assert.equal((await prisma.settingChangeRequest.findUnique({ where: { id: r.id } })).status, 'CONFIRMED');
  const logs = await prisma.auditLog.findMany({ where: { familyId: FAM, subjectMemberId: APPLE, action: { in: ['CREATE', 'CONFIRM'] } } });
  assert.ok(logs.some((l: any) => l.action === 'CONFIRM' && l.actorMemberId === APPLE));
  assert.ok(logs.some((l: any) => l.targetType === 'ACCOUNT' && l.actorMemberId === SHARK && l.detail.approvedBy === APPLE), '帳戶那筆稽核：發起人是 actor、記同意者');
  assert.ok(!JSON.stringify(logs.map((l: any) => l.detail)).includes('悠遊付'), '稽核不放名稱');
});

test('D18：Apple 拒絕 → 不寫入、通知發起人', { skip: SKIP }, async () => {
  await say('shark', '幫 Apple 新增 街口 個人帳戶');
  await press('shark', button('送給Apple確認'));
  await press('apple', pushCardData(U_APPLE, '拒絕'));
  assert.match(lastText(), /已拒絕/);
  assert.equal(await acct('街口'), null);
  assert.match(pushText(U_SHARK), /Apple 拒絕了/);
  assert.ok((await reqs()).some((r: any) => r.status === 'REJECTED'));
});

test('D18：改別人「看得到」的個人帳戶名稱 → 待確認，同意後生效；看不到的仍回找不到', { skip: SKIP }, async () => {
  await say('shark', '把 Apple 玉山 改名叫 Apple 薪轉');
  assert.match(lastText(), /要Apple本人同意/);
  await press('shark', button('送給Apple確認'));
  assert.ok(await acct('Apple 玉山'), '還沒同意不改名');
  assert.match(pushText(U_APPLE), /把你的帳戶「Apple 玉山」改名為「Apple 薪轉」/);
  await press('apple', pushCardData(U_APPLE, '同意'));
  assert.ok(await acct('Apple 薪轉'));
  assert.ok((await acct('Apple 薪轉')).aliases.length >= 1, '舊名留成別名');

  // 停用別人的個人帳戶：同樣走待確認
  G['停用 Apple 薪轉 帳戶'] = { ...blank, intent: 'DEACTIVATE_ACCOUNT', targetText: 'Apple 薪轉' };
  await say('shark', '停用 Apple 薪轉 帳戶');
  assert.match(lastText(), /確認停用帳戶/);
  await press('shark', button('送給Apple確認'));
  assert.equal((await acct('Apple 薪轉')).isArchived, false);
  await press('apple', pushCardData(U_APPLE, '同意'));
  assert.equal((await acct('Apple 薪轉')).isArchived, true);

  const privateAcc = await acct('Apple 私房');
  const before = (await reqs()).length;
  await say('shark', '停用私房帳戶');
  assert.doesNotMatch(lastText(), /Apple 私房/, '看不到的帳戶不洩漏名稱');
  assert.match(lastText(), /找不到/);
  await say('shark', '取消');
  const rows = await reqs();
  assert.equal(rows.length, before, '看不到的帳戶不會建待確認');
  assert.ok(!rows.some((r: any) => r.accountId === privateAcc.id));
});

test('D18：24 小時沒回 → 作廢；對方事後按卡失效；排程通知發起人；同一人對同一人最多 3 件待確認', { skip: SKIP }, async () => {
  const before = (await reqs()).length;
  for (const s of ['幫 Apple 新增 一卡通 個人帳戶', '幫 Apple 新增 悠遊卡二 個人帳戶']) {
    await say('shark', s);
    await press('shark', button('送給Apple確認'));
  }
  const rows = (await reqs()).slice(before);
  assert.equal(rows.length, 2);
  const stale = pushCardData(U_APPLE, '同意');
  now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
  await press('apple', stale);
  assert.match(lastText(), /已經失效/);
  assert.equal(await acct('悠遊卡二'), null);
  const out = await notifyExpired(now);
  assert.ok(out.expired >= 1);
  assert.match(pushText(U_SHARK), /24 小時內沒有回覆，已作廢/);
  assert.ok((await reqs()).slice(before).every((r: any) => r.status === 'EXPIRED'));
  // 洗版上限：同一人對同一人 3 件
  for (let i = 0; i < 3; i++) {
    const r = await createSettingRequest({ familyId: FAM, requesterMemberId: SHARK, targetMemberId: APPLE, op: 'ADD_ACCOUNT', payload: { name: `x${i}` }, now });
    assert.notEqual(r, 'TOO_MANY');
  }
  await say('shark', '幫 Apple 新增 街口 個人帳戶');
  await press('shark', button('送給Apple確認'));
  assert.match(lastText(), /好幾件事在等/);
});

// ================= 外幣 =================
test('外幣：AI 沒標幣別、原句寫了日圓／USD 也擋；回目前不支援，不寫入', { skip: SKIP }, async () => {
  const before = await prisma.account.count({ where: { familyId: FAM } });
  for (const s of ['新增日圓現金帳戶', '新增 USD 帳戶']) {
    await say('shark', s);
    assert.match(lastText(), /外幣帳戶目前還不支援/);
  }
  assert.equal(await prisma.account.count({ where: { familyId: FAM } }), before);
});

// ================= 跨家庭隔離 =================
test('跨家庭：別家成員的按鈕與 id 碰不到這個家庭的分類、帳戶、待確認', { skip: SKIP }, async () => {
  // 別家成員改自己家庭的分類：正常
  await say('other', '把別家專屬分類改名成偷改');
  assert.match(lastText(), /確認分類改名/);
  await press('other', button('確認改名'));
  assert.ok(await prisma.category.findFirst({ where: { familyId: FAM2, name: '偷改' } }));
  // 別家成員說這個家庭的分類名稱：找不到（只看自己家庭）
  await say('other', '把餐飲分類改名成偷改2');
  assert.match(lastText(), /找不到「餐飲」/);
  assert.ok(await cat('餐飲'));
  // 別家成員用這個家庭的分類 id 按選取鈕：草稿是他的，但分類不屬於他的家庭
  const famCat = await cat('餐飲');
  const draftId = new URLSearchParams(button('取消')).get('d')!;
  await press('other', `action=cs_cpick&d=${draftId}&c=${famCat.id}`);
  assert.match(lastText(), /找不到這個分類/);
  assert.ok(await cat('餐飲'));
  await say('other', '取消');
  // 別家成員拿這個家庭的待確認 id 按同意：失效
  const mine = await prisma.settingChangeRequest.create({ data: { familyId: FAM, requesterMemberId: SHARK, targetMemberId: APPLE, op: 'ADD_ACCOUNT', payload: { name: '跨家庭測試', type: 'BANK' }, expiresAt: new Date(now.getTime() + 3600_000) } });
  await press('other', `action=cs_rq_ok&r=${mine.id}`);
  assert.match(lastText(), /已經失效/);
  assert.equal((await prisma.settingChangeRequest.findUnique({ where: { id: mine.id } })).status, 'PENDING');
  assert.equal(await acct('跨家庭測試'), null);
  // 同家庭但不是對象（Shark 按給 Apple 的）也不行
  await press('shark', `action=cs_rq_ok&r=${mine.id}`);
  assert.match(lastText(), /已經失效/);
});
