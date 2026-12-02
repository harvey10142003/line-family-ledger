// 個資法落地 B～E 端到端：真的 LINE 處理器＋真的 /api/liff/* 路由＋真的 PostgreSQL。
//
//   LEDGER_TEST_DATABASE_URL=postgresql://user@127.0.0.1:55433/ledger_test npm --workspace server test
// 沒設就整支跳過。只接受 127.0.0.1／localhost。
//
// 涵蓋：
// 1. 新使用者加好友 → 看到政策連結；沒同意前資料庫沒有 FamilyMember；舊版本號被拒；同意後有版本、時間、ageConfirmed。
// 2. 同意紀錄只增不改（資料庫 trigger）。
// 3. 既有成員（政策上線前加入）閘門：只能查看／匯出／刪除；LINE 只回確認卡；重新確認後放行。
// 4. 離開家庭：去識別化後查不到原姓名（整個資料庫掃過）、共同交易仍在且顯示「已離開的成員」、收據原圖與辨識文字清空。
// 5. 刪除整個家庭：通知全員、14 日等待期、撤回、到期刪除。
// 6. 不活躍：乾跑不刪、真跑通知與刪除、重跑冪等、通知失敗不影響期限。
// 7. AuditLog：一般路徑仍擋；只刪 3 年前；刪除請求碰不到它。
// 8. 影像開關：關閉時圖片與 PDF 不會送出、不會去 LINE 抓檔，並回「目前暫停影像辨識，請手動輸入」。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

const DB_URL = process.env.LEDGER_TEST_DATABASE_URL ?? '';
const SKIP = !DB_URL ? 'LEDGER_TEST_DATABASE_URL 未設（需要本機拋棄式 PostgreSQL）' : false;
if (DB_URL && !/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL)) {
  throw new Error('LEDGER_TEST_DATABASE_URL 只能指向 127.0.0.1／localhost 的測試庫');
}

const CHANNEL = '1234567890';
const RUN = randomBytes(4).toString('hex');
const NAME_APPLE = `ZQX蘋果原名${RUN}`; // 刪除後整個資料庫都不能再找到
const U_NEW = `U_new_${RUN}`;
const U_NEW2 = `U_new2_${RUN}`;
const U_OLD = `U_old_${RUN}`;
const MONTH_TX = new Date('2026-11-10T04:00:00Z');

let prisma: any;
let svc: {
  family: typeof import('../src/services/family');
  erase: typeof import('../src/services/privacy-erase');
  consent: typeof import('../src/services/privacy-consent');
  retention: typeof import('../src/jobs/privacy-retention');
  audit: typeof import('../src/services/audit');
  activity: typeof import('../src/services/family-activity');
  privacy: typeof import('../src/lib/privacy');
};
let hp: { follow: any; postback: any; text: any; image: any; file: any };
let base = '';
let server: any;
const createdFamilies = new Set<string>();

type Sent = { kind: 'reply' | 'multicast'; messages: any[]; to?: string[] };
const sent: Sent[] = [];
const lastReply = () => [...sent].reverse().find((s) => s.kind === 'reply')!;
const replyText = () => lastReply().messages.map((m: any) => m.text ?? '').join('\n');
const buttons = (): { label: string; data: string }[] => (lastReply().messages[0]?.quickReply?.items ?? []).map((i: any) => ({ label: i.action.label, data: i.action.data }));
let blobCalls = 0;
let blobMode: 'fail' | 'image' = 'fail';
const profileName: Record<string, string> = {};

const rt = () => `rt-${Math.random()}`;
const follow = (u: string) => hp.follow({ type: 'follow', replyToken: rt(), source: { type: 'user', userId: u } });
const press = (u: string, data: string) => hp.postback({ type: 'postback', replyToken: rt(), source: { type: 'user', userId: u }, postback: { data } });
const say = (u: string, text: string) => hp.text({ type: 'message', replyToken: rt(), source: { type: 'user', userId: u }, message: { type: 'text', id: 'x', text } });

async function call(who: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}/api/liff${path}`, {
    method,
    headers: { authorization: `Bearer tok-${who}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* CSV 等 */
  }
  return { status: r.status, json };
}

const tokens: Record<string, string> = {};

let codeSeq = 0;
// familyCode 全表唯一：每個測試家庭一個不重複的 6 碼
const familyCodeFor = (_label: string) => `P${RUN.slice(0, 3).toUpperCase()}${String(++codeSeq).padStart(2, '0')}`;

async function mkFamily(label: string, opts: { lastActiveAt?: Date; inactiveNoticeAt?: Date | null; deleteScheduledAt?: Date | null; members?: { id: string; line: string; name: string; role: 'OWNER' | 'MEMBER' }[]; consented?: boolean } = {}) {
  const id = `fam_${label}_${RUN}`;
  createdFamilies.add(id);
  await prisma.family.create({
    data: {
      id,
      name: `${label}家`,
      familyCode: familyCodeFor(label),
      ownerLineId: opts.members?.[0]?.line ?? `U_${label}_${RUN}`,
      ...(opts.lastActiveAt ? { lastActiveAt: opts.lastActiveAt } : {}),
      ...(opts.inactiveNoticeAt !== undefined ? { inactiveNoticeAt: opts.inactiveNoticeAt } : {}),
      ...(opts.deleteScheduledAt !== undefined ? { deleteScheduledAt: opts.deleteScheduledAt } : {}),
    },
  });
  const members = opts.members ?? [{ id: `m_${label}_${RUN}`, line: `U_${label}_${RUN}`, name: `${label}成員`, role: 'OWNER' as const }];
  for (const m of members) {
    await prisma.familyMember.create({ data: { id: m.id, familyId: id, lineUserId: m.line, displayName: m.name, role: m.role } });
    if (opts.consented !== false) await prisma.privacyConsent.create({ data: { lineUserId: m.line, familyId: id, memberId: m.id, policyVersion: '1.0', channel: 'line_postback', action: 'join_family', ageConfirmed: true } });
  }
  const cat = await prisma.category.create({ data: { familyId: id, name: '餐飲', type: 'EXPENSE', sortOrder: 1 } });
  const acc = await prisma.account.create({ data: { familyId: id, name: '現金', type: 'CASH', isDefault: true } });
  await prisma.transaction.create({ data: { familyId: id, memberId: members[0].id, categoryId: cat.id, accountId: acc.id, amount: 100, note: '共同午餐', paidAt: MONTH_TX } });
  return { id, members, categoryId: cat.id, accountId: acc.id };
}

// 掃整個資料庫所有文字欄位，數有幾處含這個字串
async function scanDb(needle: string): Promise<{ where: string; n: number }[]> {
  const cols: { table_name: string; column_name: string }[] = await prisma.$queryRawUnsafe(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'jsonb', 'ARRAY')`,
  );
  const hits: { where: string; n: number }[] = [];
  for (const c of cols) {
    const r: { n: number }[] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${c.table_name}" WHERE "${c.column_name}"::text LIKE $1`, `%${needle}%`);
    if (r[0].n > 0) hits.push({ where: `${c.table_name}.${c.column_name}`, n: r[0].n });
  }
  return hits;
}

before(async () => {
  if (SKIP) return;
  process.env.DATABASE_URL = DB_URL;
  process.env.LINE_LOGIN_CHANNEL_ID = CHANNEL;
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= `${CHANNEL}-test`;
  process.env.GEMINI_API_KEY ??= 'test-gemini';
  delete process.env.PRIVACY_CONSENT_GATE; // 這支就是要測閘門：預設開
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;

  ({ prisma } = await import('../src/prisma'));
  svc = {
    family: await import('../src/services/family'),
    erase: await import('../src/services/privacy-erase'),
    consent: await import('../src/services/privacy-consent'),
    retention: await import('../src/jobs/privacy-retention'),
    audit: await import('../src/services/audit'),
    activity: await import('../src/services/family-activity'),
    privacy: await import('../src/lib/privacy'),
  };
  await svc.audit.ensureAuditAppendOnly();
  await svc.consent.ensurePrivacyConsentAppendOnly();

  const { lineClient, lineBlobClient } = await import('../src/line/client');
  (lineClient as any).replyMessage = async (req: any) => {
    sent.push({ kind: 'reply', messages: req.messages });
    return {};
  };
  (lineClient as any).multicast = async (req: any) => {
    sent.push({ kind: 'multicast', messages: req.messages, to: req.to });
    return {};
  };
  (lineClient as any).getProfile = async (u: string) => ({ displayName: profileName[u] ?? '路人', pictureUrl: undefined });
  (lineBlobClient as any).getMessageContent = async () => {
    blobCalls++;
    if (blobMode === 'fail') throw new Error('should not fetch');
    return Readable.from([Buffer.alloc(300, 1)]);
  };
  hp = {
    follow: (await import('../src/line/handlers/follow')).handleFollow,
    postback: (await import('../src/line/handlers/postback')).handlePostback,
    text: (await import('../src/line/handlers/message-text')).handleTextMessage,
    image: (await import('../src/line/handlers/message-image')).handleImageMessage,
    file: (await import('../src/line/handlers/message-file')).handleFileMessage,
  };

  const { buildLiffRouter } = await import('../src/routes/liff');
  const { createLiffAuth } = await import('../src/lib/liff-auth');
  const fakeFetch = (async (_url: any, init?: any) => {
    const sub = tokens[new URLSearchParams(String(init?.body ?? '')).get('id_token') ?? ''];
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
});

after(async () => {
  if (SKIP) return;
  server?.close();
  for (const id of createdFamilies) await svc.erase.eraseFamily(id, { kind: 'FAMILY' }).catch(() => undefined);
  await prisma.$disconnect();
});

// ===== 1. 加好友、同意、建立／加入家庭 =====

test('新使用者：加好友看到政策連結；沒按同意前資料庫沒有任何成員與同意紀錄；舊版本號被拒', { skip: SKIP }, async () => {
  profileName[U_NEW] = '新人甲';
  await follow(U_NEW);
  assert.ok(replyText().includes('https://money.ugomk.com/privacy'));
  assert.ok(replyText().includes('年滿 18 歲'));
  assert.deepEqual(buttons().map((b) => b.data), ['action=create_family', 'action=join_family']);

  await press(U_NEW, 'action=create_family');
  assert.ok(replyText().includes('https://money.ugomk.com/privacy'));
  assert.deepEqual(buttons().map((b) => b.label), ['我同意，已滿 18 歲', '不同意']);
  assert.ok(replyText().includes('我已閱讀並同意隱私權政策（v1.0），並確認已年滿 18 歲'));

  // 沒按同意就直接打家庭名稱：只會再看到選單，什麼都不建立
  await say(U_NEW, '偷跑家');
  assert.equal(await prisma.familyMember.count({ where: { lineUserId: U_NEW } }), 0);
  assert.equal(await prisma.family.count({ where: { name: '偷跑家' } }), 0);

  // 舊版本號：拒絕並請重新確認，仍然沒有資料
  await press(U_NEW, 'action=consent&next=create_family&v=0.9');
  assert.ok(replyText().includes('版本已更新'));
  assert.equal(await prisma.familyMember.count({ where: { lineUserId: U_NEW } }), 0);
  assert.equal(await prisma.privacyConsent.count({ where: { lineUserId: U_NEW } }), 0);

  // 按「不同意」：什麼都不建立
  await press(U_NEW, 'action=consent_decline');
  assert.ok(replyText().includes('沒有建立或加入任何家庭'));
  await say(U_NEW, '拒絕後的名字');
  assert.equal(await prisma.family.count({ where: { name: '拒絕後的名字' } }), 0);

  // 同意 → 問名稱 → 建立；同意紀錄有版本、時間、ageConfirmed，稽核同交易
  const t0 = Date.now();
  await press(U_NEW, 'action=create_family');
  await press(U_NEW, 'action=consent&next=create_family&v=1.0');
  assert.ok(replyText().includes('請輸入家庭名稱'));
  assert.equal(await prisma.familyMember.count({ where: { lineUserId: U_NEW } }), 0, '還沒輸入名稱前仍不建立');
  await say(U_NEW, `甲家${RUN}`);
  const m = await prisma.familyMember.findFirst({ where: { lineUserId: U_NEW } });
  assert.ok(m);
  createdFamilies.add(m.familyId);
  const c = await prisma.privacyConsent.findMany({ where: { lineUserId: U_NEW } });
  assert.equal(c.length, 1);
  assert.equal(c[0].policyVersion, '1.0');
  assert.equal(c[0].ageConfirmed, true);
  assert.equal(c[0].action, 'create_family');
  assert.equal(c[0].channel, 'line_postback');
  assert.equal(c[0].familyId, m.familyId);
  assert.equal(c[0].memberId, m.id);
  assert.ok(Math.abs(c[0].consentedAt.getTime() - t0) < 60_000, '時間是伺服器寫入當下');
  const au = await prisma.auditLog.findMany({ where: { familyId: m.familyId, action: 'CONSENT' } });
  assert.equal(au.length, 1);
  assert.deepEqual(au[0].detail, { policyVersion: '1.0', consentAction: 'create_family' });
  assert.ok(!JSON.stringify(au[0].detail).includes('新人甲'), '稽核不放姓名');
});

test('加入家庭：LINE 流程同意後才加入；LIFF 加入沒勾同意、沒確認年齡、舊版本都 400 且不建立成員', { skip: SKIP }, async () => {
  const owner = await prisma.familyMember.findFirst({ where: { lineUserId: U_NEW }, include: { family: true } });
  const code = owner.family.familyCode;
  profileName[U_NEW2] = '新人乙';
  await press(U_NEW2, 'action=join_family');
  await press(U_NEW2, 'action=consent&next=join_family&v=1.0');
  assert.ok(replyText().includes('6 碼家庭碼'));
  await say(U_NEW2, code);
  const m2 = await prisma.familyMember.findFirst({ where: { lineUserId: U_NEW2 } });
  assert.equal(m2.familyId, owner.familyId);
  const c = await prisma.privacyConsent.findFirst({ where: { lineUserId: U_NEW2 } });
  assert.equal(c.action, 'join_family');
  assert.equal(c.memberId, m2.id);

  // LIFF 加入
  const U_LIFF = `U_liff_${RUN}`;
  tokens['tok-liff'] = U_LIFF;
  const join = (consent: unknown) => call('liff', 'POST', '/join', { code, displayName: '路人丙', ...(consent === undefined ? {} : { consent }) });
  for (const bad of [undefined, { policyVersion: '1.0', ageConfirmed: false }, { policyVersion: '0.5', ageConfirmed: true }]) {
    const r = await join(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(['consent_required', 'age_not_confirmed', 'version_mismatch'].includes(r.json.code));
    assert.equal(await prisma.familyMember.count({ where: { lineUserId: U_LIFF } }), 0);
    assert.equal(await prisma.privacyConsent.count({ where: { lineUserId: U_LIFF } }), 0);
  }
  const ok = await join({ policyVersion: '1.0', ageConfirmed: true });
  assert.equal(ok.status, 200);
  const lc = await prisma.privacyConsent.findFirst({ where: { lineUserId: U_LIFF } });
  assert.equal(lc.channel, 'liff');
  assert.equal(lc.action, 'join_family');
});

// ===== 2. 同意紀錄只增不改 =====

test('同意紀錄只增不改：UPDATE、一般 DELETE、TRUNCATE 都被資料庫擋下', { skip: SKIP }, async () => {
  const c = await prisma.privacyConsent.findFirst({ where: { lineUserId: U_NEW } });
  await assert.rejects(prisma.privacyConsent.update({ where: { id: c.id }, data: { policyVersion: '9.9' } }), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "PrivacyConsent" SET "ageConfirmed" = false WHERE id = '${c.id}'`), /append-only/);
  await assert.rejects(prisma.privacyConsent.delete({ where: { id: c.id } }), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe(`TRUNCATE "PrivacyConsent"`), /append-only/);
  const again = await prisma.privacyConsent.findUnique({ where: { id: c.id } });
  assert.equal(again.policyVersion, '1.0');
  assert.equal(again.ageConfirmed, true);
});

// ===== 3. 既有成員閘門 =====

test('既有成員（政策上線前加入、沒有同意紀錄）：LIFF 只能查看；LINE 只回確認卡；重新確認後放行', { skip: SKIP }, async () => {
  const f = await mkFamily('old', { consented: false, members: [{ id: `m_old_${RUN}`, line: U_OLD, name: '老用戶', role: 'OWNER' }] });
  tokens['tok-old'] = U_OLD;

  const me = await call('old', 'GET', '/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.consentValid, false);
  assert.equal(me.json.policyVersion, '1.0');

  // 查看（GET）與匯出放行
  assert.equal((await call('old', 'GET', '/summary?month=2026-11')).status, 200);
  assert.equal((await call('old', 'GET', '/export?month=2026-11')).status, 200);
  assert.equal((await call('old', 'GET', '/privacy/erase-preview')).status, 200);
  // 寫入一律擋
  const w = await call('old', 'POST', '/transactions', { amount: 50, categoryId: f.categoryId, note: 'x' });
  assert.equal(w.status, 403);
  assert.equal(w.json.code, 'consent_required');
  assert.equal(await prisma.transaction.count({ where: { familyId: f.id, note: 'x' } }), 0);

  // 同意版本不對、沒確認年齡 → 400
  assert.equal((await call('old', 'POST', '/privacy/consent', { policyVersion: '0.9', ageConfirmed: true })).json.code, 'version_mismatch');
  assert.equal((await call('old', 'POST', '/privacy/consent', { policyVersion: '1.0', ageConfirmed: false })).json.code, 'age_not_confirmed');

  // LINE：記帳訊息只回確認卡，不處理
  await say(U_OLD, '午餐 120');
  assert.ok(replyText().includes('隱私權政策已更新到 v1.0'));
  assert.ok(replyText().includes('查看、匯出或刪除'));
  assert.deepEqual(buttons().map((b) => b.label), ['我同意，已滿 18 歲', '不同意']);
  assert.equal(await prisma.transaction.count({ where: { familyId: f.id, amount: 120 } }), 0);

  // LINE 按同意（reconsent）→ 有紀錄 → LIFF 放行
  await press(U_OLD, 'action=consent&next=reconsent&v=1.0');
  assert.ok(replyText().includes('已記錄您同意'));
  const rc = await prisma.privacyConsent.findFirst({ where: { lineUserId: U_OLD } });
  assert.equal(rc.action, 'reconsent');
  assert.equal(rc.memberId, f.members[0].id);
  assert.equal((await call('old', 'GET', '/me')).json.consentValid, true);
  assert.equal((await call('old', 'POST', '/transactions', { amount: 50, categoryId: f.categoryId, note: 'y' })).status, 200);
});

// ===== 4. 離開家庭：去識別化 =====

test('離開家庭：個人資料全無、整個資料庫查不到原姓名；共同交易仍在、記錄者改「已離開的成員」、收據原圖與辨識文字清空', { skip: SKIP }, async () => {
  const OWN = `m_own_${RUN}`;
  const APL = `m_apl_${RUN}`;
  const KID = `m_kid_${RUN}`;
  const U_APL = `U_apl_${RUN}`;
  const f = await mkFamily('erase', {
    members: [
      { id: OWN, line: `U_own_${RUN}`, name: '建立者', role: 'OWNER' },
      { id: APL, line: U_APL, name: NAME_APPLE, role: 'MEMBER' },
      { id: KID, line: `U_kid2_${RUN}`, name: '另一位', role: 'MEMBER' },
    ],
  });
  const F = f.id;
  const cat = f.categoryId;
  const sa = f.accountId;
  const sb = (await prisma.account.create({ data: { familyId: F, name: '共同銀行', type: 'BANK' } })).id;
  const pa = (await prisma.account.create({ data: { familyId: F, name: '個人戶', type: 'BANK', ownerMemberId: APL, visibility: 'FAMILY_FULL' } })).id;
  const pc = (await prisma.creditCard.create({ data: { familyId: F, name: '個人卡', ownerMemberId: APL } })).id;
  const pl = (await prisma.liability.create({ data: { familyId: F, name: '個人借款', ownerMemberId: APL, principal: 1000, currentPrincipal: 1000 } })).id;

  const shared = await prisma.transaction.create({ data: { familyId: F, memberId: APL, categoryId: cat, accountId: sa, amount: 120, note: '共同晚餐', paidAt: MONTH_TX } });
  await prisma.receipt.create({
    data: { transactionId: shared.id, imageUrl: 'line:MSG-APL', rawText: `收據 ${NAME_APPLE} 王小明`, aiParsedJson: { who: NAME_APPLE }, sourceMessageId: 'MSG-APL', carrierMasked: '/ABC***1', paymentCardLast4: '1234', merchantName: '全家便利商店' },
  });
  const byKidForApl = await prisma.transaction.create({ data: { familyId: F, memberId: KID, recordedByMemberId: APL, categoryId: cat, accountId: sa, amount: 80, note: '幫忙記', paidAt: MONTH_TX } });
  const personalTx = await prisma.transaction.create({ data: { familyId: F, memberId: APL, categoryId: cat, accountId: pa, amount: 999, note: '私人', paidAt: MONTH_TX } });
  const cardTx = await prisma.transaction.create({ data: { familyId: F, memberId: APL, categoryId: cat, creditCardId: pc, amount: 500, note: '刷卡', paidAt: MONTH_TX } });
  const ownTx = await prisma.transaction.create({ data: { familyId: F, memberId: OWN, categoryId: cat, accountId: sa, amount: 60, note: '建立者的', paidAt: MONTH_TX } });
  const keepTransfer = await prisma.transfer.create({ data: { familyId: F, memberId: APL, fromAccountId: sa, toAccountId: sb, amount: 300, transferredAt: MONTH_TX } });
  const dropTransfer = await prisma.transfer.create({ data: { familyId: F, memberId: APL, fromAccountId: pa, toAccountId: sa, amount: 70, transferredAt: MONTH_TX } });
  await prisma.recurringRule.create({ data: { familyId: F, memberId: APL, categoryId: cat, amount: 10 } });
  await prisma.netWorthSnapshot.create({ data: { familyId: F, month: '2026-10', viewerMemberId: APL, assets: 1, liabilities: 0, netWorth: 1, breakdown: { rows: [{ name: '個人戶' }] }, asOf: MONTH_TX } });
  await prisma.settingChangeRequest.create({ data: { familyId: F, requesterMemberId: OWN, targetMemberId: APL, op: 'ADD_ACCOUNT', payload: {}, expiresAt: new Date(Date.now() + 3600_000) } });
  await prisma.auditLog.create({ data: { familyId: F, actorMemberId: APL, channel: 'LIFF', action: 'EDIT', targetType: 'TRANSACTION', targetId: shared.id } });

  assert.ok((await scanDb(NAME_APPLE)).length > 0, '刪除前一定查得到（確認掃描有效）');
  assert.ok((await scanDb(U_APL)).length > 0);

  // 預覽：個人要刪的數量、共同交易要去識別化保留的筆數
  const pv = await svc.erase.previewMemberErasure(APL);
  assert.deepEqual(
    { a: pv.personalAccounts, c: pv.personalCards, l: pv.personalLiabilities, tx: pv.personalTransactions, tr: pv.personalTransfers, kept: pv.retainedSharedTransactions, blocked: pv.blocked },
    { a: 1, c: 1, l: 1, tx: 2, tr: 1, kept: 2, blocked: null },
  );

  // 建立者還有其他人 → 不能直接刪
  await assert.rejects(svc.erase.eraseMember(OWN), (e: any) => e instanceof svc.erase.EraseError && e.code === 'owner_must_transfer');

  const r = await svc.erase.eraseMember(APL, { channel: 'LIFF' });
  assert.equal(r.familyErased, false);
  assert.equal(r.retainedSharedTransactions, 2);

  // 身分、同意、個人資料全無
  assert.equal(await prisma.familyMember.count({ where: { id: APL } }), 0);
  assert.equal(await prisma.privacyConsent.count({ where: { lineUserId: U_APL } }), 0);
  assert.equal(await prisma.account.count({ where: { id: pa } }), 0);
  assert.equal(await prisma.creditCard.count({ where: { id: pc } }), 0);
  assert.equal(await prisma.liability.count({ where: { id: pl } }), 0);
  assert.equal(await prisma.transaction.count({ where: { id: { in: [personalTx.id, cardTx.id] } } }), 0);
  assert.equal(await prisma.transfer.count({ where: { id: dropTransfer.id } }), 0);
  assert.equal(await prisma.recurringRule.count({ where: { familyId: F } }), 0);
  assert.equal(await prisma.netWorthSnapshot.count({ where: { familyId: F } }), 0);
  assert.equal(await prisma.settingChangeRequest.count({ where: { familyId: F } }), 0);

  // 整個資料庫（所有文字欄位）查不到原姓名與 LINE 識別碼
  assert.deepEqual(await scanDb(NAME_APPLE), [], '原姓名不得出現在任何資料表');
  assert.deepEqual(await scanDb(U_APL), [], 'LINE 識別碼不得出現在任何資料表');
  assert.deepEqual(await scanDb('王小明'), [], '收據辨識文字裡的姓名一併清掉');

  // 共同交易保留，金額、日期、分類、商店名稱、備註都在，記錄者是「已離開的成員」
  const ph = await prisma.familyMember.findFirst({ where: { familyId: F, isPlaceholder: true } });
  assert.equal(ph.displayName, '已離開的成員');
  assert.equal(ph.lineUserId, `left:${F}`);
  const s2 = await prisma.transaction.findUnique({ where: { id: shared.id }, include: { receipt: true } });
  assert.equal(s2.memberId, ph.id);
  assert.equal(Number(s2.amount), 120);
  assert.equal(s2.note, '共同晚餐');
  assert.equal(s2.categoryId, cat);
  assert.equal(s2.paidAt.getTime(), MONTH_TX.getTime());
  assert.equal(s2.receipt.imageUrl, '');
  assert.equal(s2.receipt.rawText, null);
  assert.equal(s2.receipt.aiParsedJson, null);
  assert.equal(s2.receipt.sourceMessageId, null);
  assert.equal(s2.receipt.carrierMasked, null);
  assert.equal(s2.receipt.paymentCardLast4, null);
  assert.equal(s2.receipt.merchantName, '全家便利商店', '商店名稱保留');
  const k2 = await prisma.transaction.findUnique({ where: { id: byKidForApl.id } });
  assert.equal(k2.memberId, KID);
  assert.equal(k2.recordedByMemberId, ph.id);
  assert.equal((await prisma.transaction.findUnique({ where: { id: ownTx.id } })).memberId, OWN);
  assert.equal((await prisma.transfer.findUnique({ where: { id: keepTransfer.id } })).memberId, ph.id);

  // 顯示層：列表上看到「已離開的成員」；稽核紀錄裡他的舊操作也顯示「已離開的成員」；分帳不把占位算進人數
  const { getMonthlyTransactions, getSettlement } = await import('../src/services/transaction');
  const { loadAccessScope } = await import('../src/services/access');
  const scope = await loadAccessScope(F, OWN);
  const list = await getMonthlyTransactions(F, '2026-11', scope);
  assert.equal(list.find((t: any) => t.id === shared.id)!.memberName, '已離開的成員');
  assert.equal((await getSettlement(F, '2026-11', scope)).memberCount, 2);
  const log = await svc.audit.listAuditForMember(F, OWN, 'family');
  assert.ok(log.some((x) => x.actorName === '已離開的成員'));

  // 稽核：只記內部編號與筆數；刪除請求碰不到稽核紀錄（舊紀錄還在）
  const ea = await prisma.auditLog.findMany({ where: { familyId: F, action: 'MEMBER_ERASE' } });
  assert.equal(ea.length, 1);
  assert.deepEqual(ea[0].detail, { accounts: 1, cards: 1, liabilities: 1, transactions: 2, transfers: 1, retained: 2 });
  assert.equal(ea[0].targetId, APL);
  assert.equal(await prisma.auditLog.count({ where: { familyId: F, actorMemberId: APL, action: 'EDIT' } }), 1);
  assert.equal(await prisma.erasureRecord.count({ where: { kind: 'MEMBER', targetId: APL } }), 1);

  // 建立者：先指定新建立者才能離開；之後家庭只剩一人再離開 → 整個家庭一起刪（不需等待期）
  await assert.rejects(svc.erase.transferOwnership({ familyId: F, fromMemberId: KID, toMemberId: OWN }), (e: any) => e.code === 'not_owner');
  await svc.erase.transferOwnership({ familyId: F, fromMemberId: OWN, toMemberId: KID });
  assert.equal((await prisma.family.findUnique({ where: { id: F } })).ownerLineId, `U_kid2_${RUN}`);
  const r2 = await svc.erase.eraseMember(OWN);
  assert.equal(r2.familyErased, false);
  const r3 = await svc.erase.eraseMember(KID);
  assert.equal(r3.familyErased, true);
  assert.equal(await prisma.family.count({ where: { id: F } }), 0);
  assert.equal(await prisma.familyMember.count({ where: { familyId: F } }), 0, '占位成員也一併刪除');
  assert.equal(await prisma.transaction.count({ where: { familyId: F } }), 0);
  assert.equal(await prisma.privacyConsent.count({ where: { familyId: F } }), 0);
});

// ===== 5. 刪除整個家庭：14 日等待期 =====

test('刪除整個家庭：限建立者、通知全員、14 日等待期、可撤回、到期才刪', { skip: SKIP }, async () => {
  const OWN = `m_o3_${RUN}`;
  const MEM = `m_m3_${RUN}`;
  const f = await mkFamily('wait', {
    members: [
      { id: OWN, line: `U_o3_${RUN}`, name: '建立者', role: 'OWNER' },
      { id: MEM, line: `U_m3_${RUN}`, name: '成員', role: 'MEMBER' },
    ],
  });
  const F = f.id;
  const calls: { to: string[]; text: string }[] = [];
  const notify = async (to: string[], text: string) => {
    calls.push({ to, text });
  };
  const DAY = 24 * 3600 * 1000;
  const T0 = new Date('2026-12-03T10:00:00Z');

  await assert.rejects(svc.erase.requestFamilyDeletion({ familyId: F, requesterMemberId: MEM, now: T0, notify }), (e: any) => e.code === 'not_owner');
  assert.equal((await prisma.family.findUnique({ where: { id: F } })).deleteScheduledAt, null);
  assert.equal(calls.length, 0);

  const r = await svc.erase.requestFamilyDeletion({ familyId: F, requesterMemberId: OWN, now: T0, notify });
  assert.equal(r.dueAt.getTime(), T0.getTime() + 14 * DAY, '等待期正好 14 日');
  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0].to].sort(), [`U_m3_${RUN}`, `U_o3_${RUN}`]);
  assert.ok(calls[0].text.includes('14 日') && calls[0].text.includes('2026/12/17') && calls[0].text.includes('撤回'));
  assert.ok(calls[0].text.includes('匯出'));

  // 重複提出：不重複通知
  const again = await svc.erase.requestFamilyDeletion({ familyId: F, requesterMemberId: OWN, now: new Date(T0.getTime() + 1000), notify });
  assert.equal(again.alreadyScheduled, true);
  assert.equal(calls.length, 1);

  // 等待期內：排程不刪；新成員不能再加入；成員仍可匯出（LIFF /export 200）
  const rep13 = await svc.retention.runPrivacyRetention({ now: new Date(T0.getTime() + 13 * DAY), notify });
  assert.ok(!rep13.scheduledDeletions.includes(F));
  assert.equal(await prisma.family.count({ where: { id: F } }), 1);
  const join = await svc.family.joinFamily({ familyCode: (await prisma.family.findUnique({ where: { id: F } })).familyCode, lineUserId: `U_late_${RUN}`, displayName: 'x', consent: { policyVersion: '1.0', ageConfirmed: true, channel: 'line_postback' } });
  assert.deepEqual(join, { error: 'not_found' });
  tokens['tok-m3'] = `U_m3_${RUN}`;
  assert.equal((await call('m3', 'GET', '/export?month=2026-11')).status, 200);
  assert.equal((await call('m3', 'GET', '/privacy/status')).json.deletion.scheduled, true);

  // 撤回：非建立者不行；建立者撤回 → 通知全員、標記清除
  await assert.rejects(svc.erase.cancelFamilyDeletion({ familyId: F, requesterMemberId: MEM, notify }), (e: any) => e.code === 'not_owner');
  await svc.erase.cancelFamilyDeletion({ familyId: F, requesterMemberId: OWN, notify });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].text.includes('已撤回刪除'));
  assert.equal((await prisma.family.findUnique({ where: { id: F } })).deleteScheduledAt, null);
  await assert.rejects(svc.erase.cancelFamilyDeletion({ familyId: F, requesterMemberId: OWN, notify }), (e: any) => e.code === 'not_scheduled');

  // 撤回後就算過了原本的到期日也不刪
  const rep15 = await svc.retention.runPrivacyRetention({ now: new Date(T0.getTime() + 15 * DAY), notify });
  assert.ok(!rep15.scheduledDeletions.includes(F));
  assert.equal(await prisma.family.count({ where: { id: F } }), 1);

  // 再提出一次 → 到期前一刻不刪、到期才刪
  const T1 = new Date(T0.getTime() + 15 * DAY);
  await svc.erase.requestFamilyDeletion({ familyId: F, requesterMemberId: OWN, now: T1, notify });
  const before = await svc.retention.runPrivacyRetention({ now: new Date(T1.getTime() + 14 * DAY - 1000), notify });
  assert.ok(!before.scheduledDeletions.includes(F));
  assert.equal(await prisma.family.count({ where: { id: F } }), 1);
  const due = await svc.retention.runPrivacyRetention({ now: new Date(T1.getTime() + 14 * DAY + 1000), notify });
  assert.ok(due.scheduledDeletions.includes(F));
  for (const [tbl, w] of [
    ['family', { id: F }],
    ['familyMember', { familyId: F }],
    ['transaction', { familyId: F }],
    ['account', { familyId: F }],
    ['category', { familyId: F }],
    ['privacyConsent', { familyId: F }],
  ] as const) {
    assert.equal(await (prisma as any)[tbl].count({ where: w }), 0, `${tbl} 要全部刪除`);
  }
  // 稽核紀錄留著（只有內部編號），清單有這個家庭
  const acts = (await prisma.auditLog.findMany({ where: { familyId: F } })).map((a: any) => a.action);
  for (const a of ['FAMILY_ERASE_SCHEDULE', 'FAMILY_ERASE_CANCEL', 'FAMILY_ERASE']) assert.ok(acts.includes(a), a);
  assert.equal(await prisma.erasureRecord.count({ where: { kind: 'FAMILY', targetId: F } }), 1);
});

test('LIFF：非建立者提出刪除家庭 403、沒二次確認 400、建立者提出後走預設推播通知全員、可撤回', { skip: SKIP }, async () => {
  const OWN = `m_o4_${RUN}`;
  const MEM = `m_m4_${RUN}`;
  const f = await mkFamily('liffdel', {
    members: [
      { id: OWN, line: `U_o4_${RUN}`, name: '建立者', role: 'OWNER' },
      { id: MEM, line: `U_m4_${RUN}`, name: '成員', role: 'MEMBER' },
    ],
  });
  tokens['tok-o4'] = `U_o4_${RUN}`;
  tokens['tok-m4'] = `U_m4_${RUN}`;
  assert.equal((await call('m4', 'POST', '/privacy/family-delete', { confirm: true })).status, 403);
  assert.equal((await call('o4', 'POST', '/privacy/family-delete', {})).status, 400);
  const before = sent.length;
  const r = await call('o4', 'POST', '/privacy/family-delete', { confirm: true });
  assert.equal(r.status, 200);
  const due = new Date(r.json.dueAt).getTime();
  assert.ok(Math.abs(due - (Date.now() + 14 * 24 * 3600 * 1000)) < 60_000);
  const pushed = sent.slice(before).filter((s) => s.kind === 'multicast');
  assert.equal(pushed.length, 1);
  assert.deepEqual([...pushed[0].to!].sort(), [`U_m4_${RUN}`, `U_o4_${RUN}`]);
  assert.equal((await call('m4', 'GET', '/me')).json.deleteScheduledAt !== null, true);
  assert.equal((await call('m4', 'POST', '/privacy/family-delete/cancel', {})).status, 403);
  assert.equal((await call('o4', 'POST', '/privacy/family-delete/cancel', {})).status, 200);
  assert.equal((await prisma.family.findUnique({ where: { id: f.id } })).deleteScheduledAt, null);
  // 成員自己離開 → 預覽與刪除走 LIFF
  assert.equal((await call('m4', 'POST', '/privacy/erase-me', {})).status, 400, '沒二次確認不執行');
  const gone = await call('m4', 'POST', '/privacy/erase-me', { confirm: true });
  assert.equal(gone.status, 200);
  assert.equal(await prisma.familyMember.count({ where: { id: MEM } }), 0);
  assert.equal((await call('o4', 'POST', '/privacy/erase-me', { confirm: true })).json.familyErased, true, '最後一人離開＝整個家庭刪除');
});

// ===== 6. 不活躍家庭 =====

test('不活躍：乾跑只回報不刪不推；真跑才通知與刪除；重跑冪等；通知失敗不影響期限；有人使用就清掉通知', { skip: SKIP }, async () => {
  const NOW = new Date();
  const MONTH = 30 * 24 * 3600 * 1000;
  const DAY = 24 * 3600 * 1000;
  const mk = (label: string, o: Parameters<typeof mkFamily>[1]) => mkFamily(label, o);
  const A = await mk('inA', { lastActiveAt: new Date(NOW.getTime() - 25 * MONTH) }); // 超過 24 個月、還沒通知 → 通知
  const B = await mk('inB', { lastActiveAt: new Date(NOW.getTime() - 30 * MONTH), inactiveNoticeAt: new Date(NOW.getTime() - 31 * DAY) }); // 通知滿 31 日 → 刪除
  const C = await mk('inC', { lastActiveAt: new Date(NOW.getTime() - 30 * MONTH), inactiveNoticeAt: new Date(NOW.getTime() - 10 * DAY) }); // 窗口內 → 不動
  const D = await mk('inD', { lastActiveAt: new Date(NOW.getTime() - 20 * MONTH) }); // 沒超過 24 個月 → 不動
  const E = await mk('inE', { deleteScheduledAt: new Date(NOW.getTime() - 3600_000) }); // 刪除排程到期 → 刪除
  const F = await mk('inF', { lastActiveAt: new Date(NOW.getTime() - 5 * DAY), inactiveNoticeAt: new Date(NOW.getTime() - 40 * DAY) }); // 通知後有人用過 → 不刪
  const G = await mk('inG', { lastActiveAt: new Date(NOW.getTime() - 26 * MONTH) }); // 通知會失敗（封鎖等）
  const all = [A, B, C, D, E, F, G];
  const exists = async (x: { id: string }) => (await prisma.family.count({ where: { id: x.id } })) === 1;
  const txCount = async (x: { id: string }) => prisma.transaction.count({ where: { familyId: x.id } });

  // 還有一筆 4 年前的稽核紀錄，乾跑不能刪
  const oldAudit = await prisma.auditLog.create({ data: { familyId: `fam_dry_${RUN}`, channel: 'SYSTEM', action: 'EDIT', targetType: 'TRANSACTION', createdAt: new Date(NOW.getTime() - 4 * 365 * DAY) } });
  const snapshot = async () => ({
    fams: await Promise.all(all.map(exists)),
    tx: await Promise.all(all.map(txCount)),
    members: await prisma.familyMember.count({ where: { familyId: { in: all.map((x) => x.id) } } }),
    consents: await prisma.privacyConsent.count({ where: { familyId: { in: all.map((x) => x.id) } } }),
    noticeA: (await prisma.family.findUnique({ where: { id: A.id } })).inactiveNoticeAt,
    oldAudit: await prisma.auditLog.count({ where: { id: oldAudit.id } }),
    erasure: await prisma.erasureRecord.count({ where: { familyId: { in: all.map((x) => x.id) } } }),
  });

  const calls: { to: string[]; text: string }[] = [];
  const notify = async (to: string[], text: string) => {
    if (to.includes(G.members[0].line)) throw new Error('blocked');
    calls.push({ to, text });
  };

  // --- 乾跑 ---
  const s0 = await snapshot();
  const dry = await svc.retention.runPrivacyRetention({ now: NOW, dryRun: true, notify });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.inactiveNotices.includes(A.id) && dry.inactiveNotices.includes(G.id));
  assert.ok(dry.inactiveDeletions.includes(B.id));
  assert.ok(dry.scheduledDeletions.includes(E.id));
  for (const x of [C, D, F]) assert.ok(![...dry.inactiveNotices, ...dry.inactiveDeletions, ...dry.scheduledDeletions].includes(x.id), `${x.id} 不該被列入`);
  assert.ok(dry.auditExpired >= 1 && dry.auditDeleted === 0);
  assert.deepEqual(await snapshot(), s0, '乾跑：家庭、成員、交易、同意紀錄、稽核、通知標記都不能有任何變動');
  assert.equal(calls.length, 0, '乾跑不推播');
  assert.equal(sent.filter((s) => s.kind === 'multicast' && s.to?.includes(A.members[0].line)).length, 0);

  // --- 真跑 ---
  const run1 = await svc.retention.runPrivacyRetention({ now: NOW, notify });
  assert.equal(run1.dryRun, false);
  assert.equal(run1.errors, 0);
  assert.equal(await exists(B), false);
  assert.equal(await exists(E), false);
  assert.equal(await txCount(B), 0);
  assert.equal(await prisma.privacyConsent.count({ where: { familyId: { in: [B.id, E.id] } } }), 0);
  for (const x of [A, C, D, F, G]) assert.equal(await exists(x), true);
  assert.equal(await txCount(C), 1);
  assert.equal(await txCount(F), 1, '通知後有人使用過的不刪');
  const aNow = await prisma.family.findUnique({ where: { id: A.id } });
  assert.ok(aNow.inactiveNoticeAt, 'A 已認領通知');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].to, [A.members[0].line]);
  assert.ok(calls[0].text.includes('24 個月') && calls[0].text.includes('30 日') && calls[0].text.includes(`${A.id.slice(4, 7)}`.length ? 'inA' : ''));
  // 通知失敗不影響期限：標記照寫、記錄失敗數
  const gNow = await prisma.family.findUnique({ where: { id: G.id } });
  assert.ok(gNow.inactiveNoticeAt, '推播失敗，30 日仍從 inactiveNoticeAt 起算');
  assert.ok(run1.noticePushFailed >= 1);
  assert.ok(run1.auditDeleted >= 1);
  assert.equal(await prisma.auditLog.count({ where: { id: oldAudit.id } }), 0, '真跑才刪 3 年前稽核');

  // --- 冪等：馬上重跑，不重複通知、不重複刪、沒有錯 ---
  const run2 = await svc.retention.runPrivacyRetention({ now: NOW, notify });
  assert.equal(run2.errors, 0);
  assert.ok(!run2.inactiveNotices.includes(A.id));
  assert.equal(calls.length, 1, '同一個家庭不會被通知第二次');
  assert.ok(!run2.inactiveDeletions.includes(B.id) && !run2.scheduledDeletions.includes(E.id));

  // --- 通知後 30 日內有人使用 → 清掉通知標記；30 日後沒人使用 → 刪除 ---
  svc.activity.resetTouchThrottleForTest();
  await svc.activity.touchFamilyActive(A.id, NOW);
  const aUsed = await prisma.family.findUnique({ where: { id: A.id } });
  assert.equal(aUsed.inactiveNoticeAt, null);
  assert.ok(Math.abs(aUsed.lastActiveAt.getTime() - NOW.getTime()) < 1000);
  const later = new Date(NOW.getTime() + 40 * DAY);
  const run3 = await svc.retention.runPrivacyRetention({ now: later, notify });
  assert.ok(!run3.inactiveDeletions.includes(A.id), '有使用過就不刪');
  assert.equal(await exists(A), true);
  // G 沒人使用，通知滿 30 日 → 刪除
  assert.ok(run3.inactiveDeletions.includes(G.id));
  assert.equal(await exists(G), false);
  // C 通知滿 30 日（原本 10 日前）→ 現在也到期
  assert.ok(run3.inactiveDeletions.includes(C.id));
});

// ===== 7. AuditLog 3 年 =====

test('AuditLog：一般路徑仍擋改刪；排程只刪 3 年前；就算設了例外變數也刪不掉沒期滿的', { skip: SKIP }, async () => {
  const fam = `fam_audit_ret_${RUN}`;
  const DAY = 24 * 3600 * 1000;
  const mkAudit = (ageDays: number) => prisma.auditLog.create({ data: { familyId: fam, channel: 'SYSTEM', action: 'EDIT', targetType: 'TRANSACTION', createdAt: new Date(Date.now() - ageDays * DAY) } });
  const old = await mkAudit(4 * 365);
  const nearly = await mkAudit(3 * 365 - 30);
  const fresh = await mkAudit(1);

  // 一般路徑：改、刪都擋
  await assert.rejects(prisma.auditLog.update({ where: { id: old.id }, data: { action: 'X' } }), /append-only/);
  await assert.rejects(prisma.auditLog.delete({ where: { id: old.id } }), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE id = '${old.id}'`), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe(`TRUNCATE "AuditLog"`), /append-only/);

  // 就算在交易內設了例外變數，沒期滿的列（或過期列的 UPDATE）仍被 trigger 擋
  await assert.rejects(
    prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('ledger.audit_purge', 'on', true)`;
      await tx.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE id = '${fresh.id}'`);
    }),
    /append-only/,
  );
  await assert.rejects(
    prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('ledger.audit_purge', 'on', true)`;
      await tx.$executeRawUnsafe(`UPDATE "AuditLog" SET action = 'X' WHERE id = '${old.id}'`);
    }),
    /append-only/,
    '例外只放行 DELETE，不放行 UPDATE',
  );
  assert.equal(await prisma.auditLog.count({ where: { familyId: fam } }), 3);

  // 乾跑：回報有幾筆到期，但不刪
  const { purgeExpiredAudit } = await import('../src/services/audit-retention');
  const dry = await purgeExpiredAudit({ dryRun: true });
  assert.ok(dry.expired >= 1 && dry.deleted === 0);
  assert.equal(await prisma.auditLog.count({ where: { familyId: fam } }), 3);

  // 真的跑：只刪 3 年前的
  const real = await purgeExpiredAudit();
  assert.ok(real.deleted >= 1);
  assert.equal(await prisma.auditLog.count({ where: { id: old.id } }), 0);
  assert.equal(await prisma.auditLog.count({ where: { id: nearly.id } }), 1, '還沒滿 3 年的不刪');
  assert.equal(await prisma.auditLog.count({ where: { id: fresh.id } }), 1);

  // 重跑冪等
  assert.equal((await purgeExpiredAudit()).expired, 0);
});

// ===== 8. 影像開關 =====

test('影像開關關閉：圖片與 PDF 不去 LINE 抓檔、不送 Gemini，並回「目前暫停影像辨識，請手動輸入」；打開才送', { skip: SKIP }, async () => {
  const U = `U_img_${RUN}`;
  await mkFamily('img', { members: [{ id: `m_img_${RUN}`, line: U, name: '拍照的人', role: 'OWNER' }] });
  const gw = await import('../src/ai/gemini-gateway');
  let geminiCalls = 0;
  const restore = gw.setGeminiTransportForTest({
    async generate() {
      geminiCalls++;
      return JSON.stringify({ isReceipt: false, items: [], isBill: false, isSingleReceipt: false, transactions: [] });
    },
  });
  try {
    delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
    blobMode = 'fail';
    blobCalls = 0;
    await hp.image({ type: 'message', replyToken: rt(), timestamp: Date.now(), source: { type: 'user', userId: U }, message: { type: 'image', id: 'img1' } });
    assert.ok(replyText().includes('目前暫停影像辨識，請手動輸入'));
    await hp.file({ type: 'message', replyToken: rt(), timestamp: Date.now(), source: { type: 'user', userId: U }, message: { type: 'file', id: 'f1', fileName: 'bill.pdf', fileSize: 10 } });
    assert.ok(replyText().includes('目前暫停影像辨識，請手動輸入'));
    assert.equal(blobCalls, 0, '關閉時連 LINE 的檔案都不抓');
    assert.equal(geminiCalls, 0, '關閉時影像一個位元組都不會送出');

    process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
    blobMode = 'image';
    await hp.image({ type: 'message', replyToken: rt(), timestamp: Date.now(), source: { type: 'user', userId: U }, message: { type: 'image', id: 'img2' } });
    assert.equal(blobCalls, 1);
    assert.equal(geminiCalls, 1, '開關打開才送出');
    assert.ok(!replyText().includes('暫停影像辨識'));
  } finally {
    delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
    restore();
  }
});
