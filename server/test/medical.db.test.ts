// 家庭醫療（12-20）端到端：真的 /api/liff/medical/* 路由＋LINE 處理器＋真的 PostgreSQL，Gemini 傳輸層換成假的。
//
//   LEDGER_TEST_DATABASE_URL=postgresql://ledger@127.0.0.1:55433/ledger_test npm --workspace server test
// 沒設就整支跳過。只接受 127.0.0.1／localhost。
//
// 涵蓋：未同意不能上傳、不能被別人登記成就診人；非就診人非上傳者 404（詳情、原檔、修改、刪除、列表）；全家可見只能讀；
// 沒標付費層不送 Gemini；金額在原文找不到 → 待確認、不入帳；確認後才入帳；同一份文件不重複入帳；改金額同步、刪除連動；
// 原檔與診斷在資料庫是密文；稽核；成員離開；回診提醒；保存年限；聊天室「醫療」指定。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DB_URL = process.env.LEDGER_TEST_DATABASE_URL ?? '';
const SKIP = !DB_URL ? 'LEDGER_TEST_DATABASE_URL 未設（需要本機拋棄式 PostgreSQL）' : false;
if (DB_URL && !/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(DB_URL)) throw new Error('LEDGER_TEST_DATABASE_URL 只能指向 127.0.0.1／localhost 的測試庫');

const CHANNEL = '1234567890';
const RUN = randomBytes(4).toString('hex');
const FAM = `fam_med_${RUN}`;
const U = { a: `U_a_${RUN}`, b: `U_b_${RUN}`, c: `U_c_${RUN}`, d: `U_d_${RUN}` };
const M = { a: `m_a_${RUN}`, b: `m_b_${RUN}`, c: `m_c_${RUN}`, d: `m_d_${RUN}` };
const NOTICE_VERSION = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'web', 'lib', 'medical-notices.json'), 'utf8')) as { version: string }[])[0].version;
const SECRET_DIAG = `ZQX糖尿病${RUN}`;

let prisma: any;
let med: typeof import('../src/services/medical');
let erase: typeof import('../src/services/privacy-erase');
let reminder: typeof import('../src/jobs/medical-reminder');
let retention: typeof import('../src/jobs/privacy-retention');
let base = '';
let server: any;
let calls = 0;
let extract: Record<string, unknown> = {};
let classifyKind = 'MEDICAL';
const sent: { kind: string; messages: any[]; to?: string }[] = [];
const replyText = () => [...sent].reverse().find((s) => s.kind === 'reply')!.messages.map((m: any) => m.text ?? '').join('\n');
let blobCalls = 0;
const JPEG = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`${tag}-${RUN}-${randomBytes(6).toString('hex')}`)]);

const RECEIPT = {
  isMedical: true,
  docType: 'OUTPATIENT_RECEIPT',
  patientNameText: '',
  visitDateText: '115/12/20',
  facilityName: '宇果診所',
  department: '家醫科',
  doctorName: '林醫師',
  diagnosisText: SECRET_DIAG,
  medications: ['阿莫西林'],
  totalAmountText: '1,250',
  selfPayAmountText: '150',
  coverage: 'NHI',
  nextVisitDateText: '',
  rawText: '宇果診所 家醫科 就診日期 115/12/20 醫療費用總額 1,250 部分負擔 150',
  confidence: 0.9,
};

async function call(who: keyof typeof U, method: string, path: string, body?: unknown, opts: { raw?: Buffer } = {}) {
  const r = await fetch(`${base}/api/liff${path}`, {
    method,
    headers: { authorization: `Bearer tok-${who}`, ...(opts.raw ? { 'content-type': 'image/jpeg' } : body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: opts.raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* csv、檔案 */
  }
  return { status: r.status, json, text };
}

const upload = (who: keyof typeof U, patient?: string, bytes = JPEG('doc')) => call(who, 'POST', `/medical/documents?declared=1${patient ? `&patientMemberId=${patient}` : ''}`, undefined, { raw: bytes });
// 備註不再含院所名：改數「該院所的文件已連動記帳」的筆數
const mkTxCount = (facility: string) => prisma.medicalDocument.count({ where: { familyId: FAM, facility, linkedTransactionId: { not: null } } });

before(async () => {
  if (SKIP) return;
  process.env.DATABASE_URL = DB_URL;
  process.env.LINE_LOGIN_CHANNEL_ID = CHANNEL;
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= `${CHANNEL}-test`;
  process.env.GEMINI_API_KEY ??= 'test-gemini';
  process.env.PRIVACY_CONSENT_GATE = 'off';
  process.env.LEDGER_FIELD_KEY = randomBytes(32).toString('hex');
  process.env.LEDGER_FIELD_KEY_VERSION = '1';
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;

  ({ prisma } = await import('../src/prisma'));
  med = await import('../src/services/medical');
  erase = await import('../src/services/privacy-erase');
  reminder = await import('../src/jobs/medical-reminder');
  retention = await import('../src/jobs/privacy-retention');
  const audit = await import('../src/services/audit');
  await audit.ensureAuditAppendOnly();
  const consent = await import('../src/services/privacy-consent');
  await consent.ensurePrivacyConsentAppendOnly();
  await (await import('../src/services/medical-consent-log')).ensureMedicalConsentLogAppendOnly();

  const gw = await import('../src/ai/gemini-gateway');
  gw.setGeminiTransportForTest({
    async generate(_m, cfg: any) {
      calls++;
      if (cfg?.responseSchema?.properties?.kind) return JSON.stringify({ kind: classifyKind });
      return JSON.stringify(extract);
    },
  });

  const { lineClient, lineBlobClient } = await import('../src/line/client');
  (lineClient as any).replyMessage = async (req: any) => (sent.push({ kind: 'reply', messages: req.messages }), {});
  (lineClient as any).pushMessage = async (req: any) => (sent.push({ kind: 'push', messages: req.messages, to: req.to }), {});
  (lineClient as any).multicast = async (req: any) => (sent.push({ kind: 'multicast', messages: req.messages }), {});
  const { Readable } = await import('node:stream');
  (lineBlobClient as any).getMessageContent = async () => (blobCalls++, Readable.from([JPEG('line')]));

  await prisma.family.create({ data: { id: FAM, name: '醫療測試家', familyCode: `M${RUN.slice(0, 5).toUpperCase()}`, ownerLineId: U.a } });
  for (const k of ['a', 'b', 'c', 'd'] as const) await prisma.familyMember.create({ data: { id: M[k], familyId: FAM, lineUserId: U[k], displayName: `成員${k}${RUN}`, role: k === 'a' ? 'OWNER' : 'MEMBER' } });
  await prisma.category.create({ data: { familyId: FAM, name: '醫療', type: 'EXPENSE', sortOrder: 6 } });
  await prisma.category.create({ data: { familyId: FAM, name: '其他支出', type: 'EXPENSE', sortOrder: 99 } });

  const { buildLiffRouter } = await import('../src/routes/liff');
  const { createLiffAuth } = await import('../src/lib/liff-auth');
  const fakeFetch = (async (_u: any, init?: any) => {
    const tok = new URLSearchParams(String(init?.body ?? '')).get('id_token') ?? '';
    const who = /^tok-(\w)$/.exec(tok)?.[1] as keyof typeof U | undefined;
    const json = who ? { sub: U[who], aud: CHANNEL, exp: Math.floor(Date.now() / 1000) + 3600 } : { error: 'invalid_request' };
    return new Response(JSON.stringify(json), { status: who ? 200 : 400, headers: { 'content-type': 'application/json' } });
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
  await erase.eraseFamily(FAM, { kind: 'FAMILY' }).catch(() => undefined);
  await prisma.$disconnect();
});

const consentVersion = () => ({ version: NOTICE_VERSION });

test('沒同意醫療功能：不能上傳（403 consent_required），資料庫沒有任何文件', { skip: SKIP }, async () => {
  const r = await upload('a');
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'consent_required');
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), 0);
  assert.equal((await call('a', 'POST', '/medical/consent', { version: '0.1' })).status, 400, '舊版本號不能同意');
  for (const k of ['a', 'b', 'd'] as const) assert.equal((await call(k, 'POST', '/medical/consent', consentVersion())).status, 200);
  assert.equal((await call('a', 'GET', '/medical/status')).json.consent.granted, true);
});

let docAB = ''; // a 上傳、b 是就診人

test('可見範圍：預設只有上傳者與就診人；第三人（有同意）詳情、原檔、修改、刪除都是 404，列表看不到', { skip: SKIP }, async () => {
  const up = await upload('a', M.b);
  assert.equal(up.status, 201);
  docAB = up.json.id;
  const doc = await prisma.medicalDocument.findUnique({ where: { id: docAB }, include: { files: true } });
  assert.equal(doc.patientMemberId, M.b);
  assert.equal(doc.visibility, 'PRIVATE');
  const fileId = doc.files[0].id;
  for (const who of ['a', 'b'] as const) {
    assert.equal((await call(who, 'GET', `/medical/documents/${docAB}`)).status, 200);
    assert.equal((await call(who, 'GET', `/medical/documents/${docAB}/files/${fileId}`)).status, 200);
    assert.ok((await call(who, 'GET', '/medical/documents')).json.documents.some((d: any) => d.id === docAB));
  }
  // d、c 是同一家庭的人，但不是就診人也不是上傳者
  for (const who of ['d', 'c'] as const) {
    assert.equal((await call(who, 'GET', `/medical/documents/${docAB}`)).status, 404);
    assert.equal((await call(who, 'GET', `/medical/documents/${docAB}/files/${fileId}`)).status, 404);
    assert.equal((await call(who, 'PATCH', `/medical/documents/${docAB}`, { facility: '亂改' })).status, 404);
    assert.equal((await call(who, 'DELETE', `/medical/documents/${docAB}`)).status, 404);
    assert.equal((await call(who, 'POST', `/medical/documents/${docAB}/analyze`, {})).status, 404);
    assert.ok(!(await call(who, 'GET', '/medical/documents')).json.documents.some((d: any) => d.id === docAB));
    assert.ok(!(await call(who, 'GET', '/medical/claims')).text.includes(docAB));
  }
  assert.ok((await prisma.medicalDocument.findUnique({ where: { id: docAB } })).facility !== '亂改');
});

test('全家可見：別人可以讀、不能改（403），不能刪；改回私人又看不到', { skip: SKIP }, async () => {
  assert.equal((await call('a', 'PATCH', `/medical/documents/${docAB}`, { visibility: 'FAMILY' })).status, 200);
  assert.equal((await call('d', 'GET', `/medical/documents/${docAB}`)).status, 200);
  assert.equal((await call('d', 'PATCH', `/medical/documents/${docAB}`, { facility: '亂改' })).status, 403);
  assert.equal((await call('d', 'DELETE', `/medical/documents/${docAB}`)).status, 403);
  assert.equal((await call('b', 'PATCH', `/medical/documents/${docAB}`, { visibility: 'PRIVATE' })).status, 200, '就診人也能改回私人');
  assert.equal((await call('d', 'GET', `/medical/documents/${docAB}`)).status, 404);
  const perm = await prisma.auditLog.count({ where: { familyId: FAM, action: 'PERMISSION_CHANGE', targetType: 'MEDICAL_DOCUMENT', targetId: docAB } });
  assert.equal(perm, 2);
});

let docAC = '';

test('沒同意的人不能被別人登記成就診人：先留空、記下請求；本人按同意才登記，之前他本人也看不到', { skip: SKIP }, async () => {
  const up = await upload('a', M.c);
  assert.equal(up.status, 201);
  docAC = up.json.id;
  let d = await prisma.medicalDocument.findUnique({ where: { id: docAC } });
  assert.equal(d.patientMemberId, null);
  assert.equal(d.requestedPatientMemberId, M.c);
  assert.ok(sent.some((s) => s.kind === 'push' && s.to === U.c), '有推播詢問本人');
  assert.equal((await call('c', 'GET', `/medical/documents/${docAC}`)).status, 404, '同意前本人也看不到');
  // 用 LIFF 修改也一樣：改成沒同意的人只會記下請求
  const patch = await call('a', 'PATCH', `/medical/documents/${docAC}`, { patientMemberId: M.c });
  assert.equal(patch.status, 200);
  assert.equal((await prisma.medicalDocument.findUnique({ where: { id: docAC } })).patientMemberId, null);
  // c 自己要上傳也不行
  assert.equal((await upload('c')).status, 403);
  // 本人在 LINE 按同意
  const { handlePostback } = await import('../src/line/handlers/postback');
  await handlePostback({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: U.c }, postback: { data: `action=med_req&d=${docAC}&a=yes` } } as any);
  d = await prisma.medicalDocument.findUnique({ where: { id: docAC } });
  assert.equal(d.patientMemberId, M.c);
  assert.equal(await prisma.medicalConsent.count({ where: { memberId: M.c, withdrawnAt: null } }), 1);
  assert.equal((await call('c', 'GET', `/medical/documents/${docAC}`)).status, 200);
});

test('同一份檔案重複上傳不會建第二份', { skip: SKIP }, async () => {
  const bytes = JPEG('dup');
  const first = await upload('a', M.a, bytes);
  const second = await upload('a', M.a, bytes);
  assert.equal(second.json.duplicateOf, first.json.id);
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM, files: { some: { sha256: { not: '' } } }, id: first.json.id } }), 1);
});

test('未標付費層：不送 Gemini，文件標「待手動整理」，傳輸層零呼叫', { skip: SKIP }, async () => {
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
  const up = await upload('a', M.a);
  const before = calls;
  const r = await call('a', 'POST', `/medical/documents/${up.json.id}/analyze`, {});
  assert.equal(r.status, 200);
  assert.equal(r.json.aiSkipped, true);
  assert.equal(r.json.status, 'PENDING_MANUAL');
  assert.equal(calls, before);
  assert.equal((await prisma.medicalDocument.findUnique({ where: { id: up.json.id } })).aiSent, false);
  assert.equal((await call('a', 'GET', '/medical/status')).json.ai.available, false);
});

let docBook = '';
let bookedTx = '';

test('標了付費層：金額與日期在原文找得到 → 自動記一筆醫療支出（備註固定醫療支出），同一份文件重複辨識不重複入帳', { skip: SKIP }, async () => {
  process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
  extract = { ...RECEIPT };
  const up = await upload('a', M.a);
  docBook = up.json.id;
  const r = await call('a', 'POST', `/medical/documents/${docBook}/analyze`, {});
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'READY');
  assert.ok(r.json.booked);
  bookedTx = r.json.booked.transactionId;
  const tx = await prisma.transaction.findUnique({ where: { id: bookedTx }, include: { category: true } });
  assert.equal(Number(tx.amount), 150);
  assert.equal(tx.category.name, '醫療');
  assert.equal(tx.memberId, M.a);
  assert.equal(tx.note, '醫療支出', '預設備註固定「醫療支出」，不寫院所');
  assert.ok(!(tx.note ?? '').includes('宇果診所'));
  assert.ok(!(tx.note ?? '').includes('糖尿病') && !(tx.note ?? '').includes('阿莫西林'));
  assert.equal(new Date(tx.paidAt).toISOString().slice(0, 10) === '2026-12-20' || new Date(tx.paidAt).toISOString().startsWith('2026-12-20'), true);
  const doc = await prisma.medicalDocument.findUnique({ where: { id: docBook } });
  assert.equal(doc.linkedTransactionId, bookedTx);
  // 再辨識一次、再改欄位都不會多一筆
  const medTx0 = await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } });
  await call('a', 'POST', `/medical/documents/${docBook}/analyze`, {});
  await call('a', 'PATCH', `/medical/documents/${docBook}`, { facility: '宇果診所' });
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0, '再辨識、再改欄位都不多一筆');
  // 兩個請求同時搶：只有一個拿到記帳權
  const raceDoc = (await upload('a', M.a)).json.id;
  await prisma.medicalDocument.update({ where: { id: raceDoc }, data: { docType: 'OUTPATIENT_RECEIPT', selfPayAmount: 77, visitDate: new Date('2026-12-19T04:00:00Z'), unverified: [], facility: '競爭診所' } });
  const [x, y] = await Promise.all([med.maybeBookExpense(raceDoc), med.maybeBookExpense(raceDoc)]);
  assert.equal([x, y].filter(Boolean).length, 1);
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0 + 1);
});

test('診斷與藥品在資料庫是密文；原檔是密文；詳情解得開', { skip: SKIP }, async () => {
  const doc = await prisma.medicalDocument.findUnique({ where: { id: docBook }, include: { files: true } });
  assert.ok(doc.diagnosisEnc.startsWith('lfe:v1:'));
  assert.ok(!doc.diagnosisEnc.includes('糖尿病') && !String(doc.medicationsEnc).includes('阿莫西林'));
  assert.ok(!Buffer.from(doc.files[0].data).includes(Buffer.from('doc-')), '原檔位元組不能是明文');
  // 整個資料庫掃不到診斷明文
  const cols: { table_name: string; column_name: string }[] = await prisma.$queryRawUnsafe(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('text','character varying','jsonb')`);
  for (const c of cols) {
    const r: { n: number }[] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${c.table_name}" WHERE "${c.column_name}"::text LIKE $1`, `%${SECRET_DIAG}%`);
    assert.equal(r[0].n, 0, `${c.table_name}.${c.column_name} 不該有診斷明文`);
  }
  const detail = await call('a', 'GET', `/medical/documents/${docBook}`);
  assert.equal(detail.json.diagnosis, SECRET_DIAG);
  assert.deepEqual(detail.json.medications, ['阿莫西林']);
  const file = await call('a', 'GET', `/medical/documents/${docBook}/files/${detail.json.files[0].id}`);
  assert.equal(file.status, 200);
});

test('改自付金額 → 同步更新那筆支出；不能把已連動的金額清空（409）', { skip: SKIP }, async () => {
  const r = await call('a', 'PATCH', `/medical/documents/${docBook}`, { selfPayAmount: 200 });
  assert.equal(r.status, 200);
  assert.equal(Number((await prisma.transaction.findUnique({ where: { id: bookedTx } })).amount), 200);
  assert.equal((await call('a', 'PATCH', `/medical/documents/${docBook}`, { selfPayAmount: null })).status, 409);
});

let docUnv = '';

test('金額在原文找不到 → 待確認、先不入帳；使用者確認後才入帳一次', { skip: SKIP }, async () => {
  extract = { ...RECEIPT, selfPayAmountText: '999', totalAmountText: '8,888', facilityName: '待確認診所' };
  const up = await upload('a', M.a);
  docUnv = up.json.id;
  const r = await call('a', 'POST', `/medical/documents/${docUnv}/analyze`, {});
  assert.equal(r.json.status, 'NEEDS_REVIEW');
  assert.equal(r.json.booked, null);
  const d = await prisma.medicalDocument.findUnique({ where: { id: docUnv } });
  assert.equal(d.selfPayAmount, null);
  assert.equal(d.totalAmount, null);
  assert.ok(d.unverified.includes('selfPayAmount') && d.unverified.includes('totalAmount'));
  assert.equal(await mkTxCount('待確認診所'), 0);
  const ok = await call('a', 'PATCH', `/medical/documents/${docUnv}`, { selfPayAmount: 150, totalAmount: 1250 });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.booked);
  assert.equal(await mkTxCount('待確認診所'), 1);
  await call('a', 'PATCH', `/medical/documents/${docUnv}`, { selfPayAmount: 160 });
  assert.equal(await mkTxCount('待確認診所'), 1);
});

test('日期待確認也不入帳；非收據類（診斷證明）不入帳', { skip: SKIP }, async () => {
  extract = { ...RECEIPT, visitDateText: '12/20', facilityName: '日期診所' };
  const a = (await upload('a', M.a)).json.id;
  const r = await call('a', 'POST', `/medical/documents/${a}/analyze`, {});
  assert.equal(r.json.booked, null);
  assert.equal(await mkTxCount('日期診所'), 0);
  extract = { ...RECEIPT, docType: 'DIAGNOSIS_CERT', facilityName: '證明診所' };
  const b = (await upload('a', M.a)).json.id;
  assert.equal((await call('a', 'POST', `/medical/documents/${b}/analyze`, {})).json.booked, null);
  assert.equal(await mkTxCount('證明診所'), 0);
});

test('刪除連動：選「連支出一起刪」支出消失；只刪醫療紀錄則支出保留；原檔連帶刪除', { skip: SKIP }, async () => {
  const keep = await prisma.medicalDocument.findUnique({ where: { id: docUnv } });
  const r1 = await call('a', 'DELETE', `/medical/documents/${docUnv}`);
  assert.equal(r1.json.deletedTransaction, false);
  assert.ok(await prisma.transaction.findUnique({ where: { id: keep.linkedTransactionId } }), '支出保留');
  assert.equal(await prisma.medicalFile.count({ where: { documentId: docUnv } }), 0);
  const r2 = await call('a', 'DELETE', `/medical/documents/${docBook}?deleteTransaction=1`);
  assert.equal(r2.json.deletedTransaction, true);
  assert.equal(await prisma.transaction.findUnique({ where: { id: bookedTx } }), null);
  assert.equal(await prisma.medicalDocument.findUnique({ where: { id: docBook } }), null);
  assert.ok(await prisma.auditLog.count({ where: { familyId: FAM, action: 'DELETE', targetType: 'MEDICAL_DOCUMENT', targetId: docBook } }));
});

test('稽核：詳情、原檔、列表、匯出都有紀錄；匯出 CSV 不含診斷與藥品', { skip: SKIP }, async () => {
  const csv = await call('a', 'GET', '/medical/export?year=2026');
  assert.equal(csv.status, 200);
  assert.ok(!csv.text.includes(SECRET_DIAG) && !csv.text.includes('阿莫西林'));
  assert.ok(csv.text.includes('就診日期'));
  const count = (action: string, targetType: string) => prisma.auditLog.count({ where: { familyId: FAM, action, targetType } });
  assert.ok((await count('VIEW_MEDICAL', 'MEDICAL_DOCUMENT')) > 0);
  assert.ok((await count('VIEW_MEDICAL', 'MEDICAL_FILE')) > 0);
  assert.ok((await count('VIEW_MEDICAL', 'MEDICAL_LIST')) > 0);
  assert.equal(await count('EXPORT_MEDICAL', 'EXPORT'), 1);
  // 稽核明細不含原文
  const rows = await prisma.auditLog.findMany({ where: { familyId: FAM, targetType: { in: ['MEDICAL_DOCUMENT', 'MEDICAL_FILE', 'MEDICAL_LIST'] } } });
  assert.ok(!JSON.stringify(rows).includes(SECRET_DIAG));
});

test('年度彙總與理賠清單（走路由）：只看自己看得到的', { skip: SKIP }, async () => {
  const s = await call('a', 'GET', '/medical/summary?year=2026');
  assert.equal(s.status, 200);
  assert.ok(s.json.disclaimer.includes('僅供報稅列舉扣除醫藥費參考'));
  assert.equal((await call('a', 'GET', '/medical/claims')).status, 200);
});

test('金鑰不可用：上傳 fail-closed（503），不存明文', { skip: SKIP }, async () => {
  const saved = process.env.LEDGER_FIELD_KEY;
  delete process.env.LEDGER_FIELD_KEY;
  const { resetFieldKeyCacheForTest } = await import('../src/lib/field-crypto');
  resetFieldKeyCacheForTest();
  const before = await prisma.medicalDocument.count({ where: { familyId: FAM } });
  const r = await upload('a', M.a);
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'field_key_unavailable');
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), before);
  process.env.LEDGER_FIELD_KEY = saved;
  resetFieldKeyCacheForTest();
});

test('檔案檢查：非圖片／PDF 內容 400；超過上限 413', { skip: SKIP }, async () => {
  const bad = await call('a', 'POST', `/medical/documents?declared=1&patientMemberId=${M.a}`, undefined, { raw: Buffer.from('<html>not an image</html>') });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'file_type');
  const big = await call('a', 'POST', `/medical/documents?declared=1&patientMemberId=${M.a}`, undefined, { raw: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(9 * 1024 * 1024)]) });
  assert.equal(big.status, 413);
});

test('LINE：沒指定、影像辨識沒開 → 舊流程（不取檔）；先打「醫療」再傳圖 → 加密存檔並標待手動整理', { skip: SKIP }, async () => {
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
  const { handleImageMessage } = await import('../src/line/handlers/message-image');
  const { handleTextMessage } = await import('../src/line/handlers/message-text');
  const img = (u: string) => handleImageMessage({ type: 'message', replyToken: 'rt', timestamp: Date.now(), source: { type: 'user', userId: u }, message: { type: 'image', id: `mid_${RUN}` } } as any);
  const b0 = blobCalls;
  await img(U.a);
  assert.equal(blobCalls, b0, '舊流程：開關沒開時連圖都不去 LINE 抓');
  assert.ok(replyText().includes('暫停影像辨識'));

  const docsBefore = await prisma.medicalDocument.count({ where: { familyId: FAM } });
  await handleTextMessage({ type: 'message', replyToken: 'rt', source: { type: 'user', userId: U.a }, message: { type: 'text', id: 't', text: `醫療 成員b${RUN}` } } as any);
  assert.ok(replyText().includes('醫療單據'));
  await img(U.a);
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), docsBefore + 1);
  const last = await prisma.medicalDocument.findFirst({ where: { familyId: FAM, source: 'LINE' }, orderBy: { createdAt: 'desc' } });
  assert.equal(last.status, 'PENDING_MANUAL');
  assert.equal(last.patientMemberId, M.b, '說明文字裡的成員名字當就診人');
  assert.ok(replyText().includes('待手動整理'));
});

test('LINE：Gemini 判斷為醫療單據 → 走醫療並自動記帳，回覆帶「這筆也已存到醫療」；判斷為收據 → 舊流程；沒同意的人 → 只出同意卡不存檔', { skip: SKIP }, async () => {
  process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
  extract = { ...RECEIPT, facilityName: '聊天診所' };
  const { handleImageMessage } = await import('../src/line/handlers/message-image');
  const mk = (u: string, id: string) => ({ type: 'message', replyToken: 'rt', timestamp: Date.now(), source: { type: 'user', userId: u }, message: { type: 'image', id } }) as any;
  classifyKind = 'MEDICAL';
  await handleImageMessage(mk(U.a, `m1_${RUN}`));
  assert.ok(replyText().includes('這筆也已存到醫療'), replyText());
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' }, note: '醫療支出', source: 'PHOTO' } }) >= 1, true);
  const created = await prisma.medicalDocument.findFirst({ where: { familyId: FAM, facility: '聊天診所' } });
  assert.equal(created.source, 'LINE');
  assert.equal(created.uploaderMemberId, M.a);

  // 沒同意醫療功能的人（d 先撤回）：只出同意卡，不存檔、不辨識
  await call('d', 'POST', '/medical/consent/withdraw', { eraseData: false });
  const docs = await prisma.medicalDocument.count({ where: { familyId: FAM } });
  const c0 = calls;
  await handleImageMessage(mk(U.d, `m2_${RUN}`));
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), docs);
  assert.ok(replyText().includes('需要您另外同意'));
  assert.ok(calls - c0 <= 1, '最多只有判斷種類那一次');

  classifyKind = 'RECEIPT';
  const txBefore = await prisma.medicalDocument.count({ where: { familyId: FAM } });
  await handleImageMessage(mk(U.a, `m3_${RUN}`)); // 走舊收據流程（extract 不是收據結構，辨識失敗也沒關係，重點是沒建醫療文件）
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), txBefore);
  classifyKind = 'MEDICAL';
});

test('M1 就診人還沒同意：不送 AI、不記帳；本人在 LINE 同意後才整理並記帳一次，同意證據進 ConsentLog', { skip: SKIP }, async () => {
  process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
  extract = { ...RECEIPT, facilityName: '待同意診所' };
  const eId = `m_e_${RUN}`;
  await prisma.familyMember.create({ data: { id: eId, familyId: FAM, lineUserId: `U_e_${RUN}`, displayName: `成員e${RUN}` } });
  const medTx0 = await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } });
  const c0 = calls;
  const up = await upload('a', eId);
  assert.equal(up.status, 201);
  const an = await call('a', 'POST', `/medical/documents/${up.json.id}/analyze`, {});
  assert.equal(an.json.aiSkipped, true, '就診人未同意不送 AI');
  assert.equal(an.json.waitingPatientConsent, true);
  assert.equal(calls, c0, 'Gemini 傳輸層零呼叫（S5）');
  assert.equal(an.json.booked, null);
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0, '同意前不記帳');
  // 同意前補欄位也不會記帳
  await call('a', 'PATCH', `/medical/documents/${up.json.id}`, { docType: 'OUTPATIENT_RECEIPT', selfPayAmount: 150, visitDate: '2026-12-20' });
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0, '改欄位也不記（requestedPatientMemberId 還在）');
  const { handlePostback } = await import('../src/line/handlers/postback');
  await handlePostback({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: `U_e_${RUN}` }, postback: { data: `action=med_req&d=${up.json.id}&a=yes` } } as any);
  assert.equal(calls, c0 + 1, '本人同意後才送一次 AI');
  const doc = await prisma.medicalDocument.findUnique({ where: { id: up.json.id } });
  assert.equal(doc.patientMemberId, eId);
  assert.ok(doc.linkedTransactionId, '同意後記帳');
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0 + 1);
  const logs = await prisma.medicalConsentLog.findMany({ where: { memberId: eId }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(logs.map((l: any) => l.action).sort(), ['grant', 'patient_accept']);
  const { medicalNoticeSha256 } = await import('../src/lib/medical');
  for (const l of logs) {
    assert.equal(l.channel, 'line_postback');
    assert.equal(l.noticeVersion, NOTICE_VERSION);
    assert.equal(l.noticeSha256, medicalNoticeSha256(NOTICE_VERSION));
    assert.equal(l.userAgent, null, 'LINE 路徑不記 User-Agent');
  }
  assert.equal(logs.find((l: any) => l.action === 'patient_accept').documentId, up.json.id);
});

test('M1 記帳備註：預設只寫「醫療支出」；全家可見、就診人個人帳戶、家庭設定開啟才附院所名；改回私人就拿掉', { skip: SKIP }, async () => {
  extract = { ...RECEIPT, facilityName: '備註診所' };
  const up = await upload('a', M.a);
  const an = await call('a', 'POST', `/medical/documents/${up.json.id}/analyze`, {});
  const txId = an.json.booked.transactionId;
  const note = async () => (await prisma.transaction.findUnique({ where: { id: txId } })).note;
  assert.equal(await note(), '醫療支出');
  await call('a', 'PATCH', `/medical/documents/${up.json.id}`, { visibility: 'FAMILY' });
  assert.equal(await note(), '醫療支出 備註診所', '全家可見才附院所名');
  await call('a', 'PATCH', `/medical/documents/${up.json.id}`, { visibility: 'PRIVATE' });
  assert.equal(await note(), '醫療支出', '改回私人就拿掉');
  // 家庭設定開啟（只有建立者能改；預設關）
  assert.equal((await call('a', 'GET', '/medical/status')).json.settings.showFacilityInNote, false);
  assert.equal((await call('b', 'PUT', '/medical/settings', { showFacilityInNote: true })).status, 403);
  assert.equal((await call('a', 'PUT', '/medical/settings', { showFacilityInNote: true })).status, 200);
  await call('a', 'PATCH', `/medical/documents/${up.json.id}`, { doctor: '王醫師' });
  assert.equal(await note(), '醫療支出 備註診所');
  await call('a', 'PUT', '/medical/settings', { showFacilityInNote: false });
  await call('a', 'PATCH', `/medical/documents/${up.json.id}`, { doctor: '林醫師' });
  assert.equal(await note(), '醫療支出');
  // 就診人自己的個人帳戶：附院所名（那是他自己的帳）
  const acc = await prisma.account.create({ data: { familyId: FAM, name: `個人${RUN}`, ownerMemberId: M.a } });
  const docRow = await prisma.medicalDocument.findUnique({ where: { id: up.json.id } });
  assert.equal(await med.expenseNoteFor(docRow, acc.id), '醫療支出 備註診所');
  assert.equal(await med.expenseNoteFor({ ...docRow, patientMemberId: M.b }, acc.id), '醫療支出', '個人帳戶的主人不是就診人 → 不附');
});

test('M3／M4 上傳聲明：沒勾（declared=1）不收；有勾寫進 ConsentLog（LIFF 記 User-Agent、不記 IP）；LINE 第一次用「醫療」要按鈕確認', { skip: SKIP }, async () => {
  const docs0 = await prisma.medicalDocument.count({ where: { familyId: FAM } });
  const no = await call('a', 'POST', `/medical/documents?patientMemberId=${M.a}`, undefined, { raw: JPEG('nodecl') });
  assert.equal(no.status, 400);
  assert.equal(no.json.code, 'declaration_required');
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: FAM } }), docs0);
  const ok = await upload('a', M.a);
  const log = await prisma.medicalConsentLog.findFirst({ where: { memberId: M.a, action: 'upload_declaration', documentId: ok.json.id } });
  assert.ok(log);
  assert.equal(log.channel, 'liff');
  assert.ok(log.userAgent && log.userAgent.length > 0);
  assert.equal(log.checkboxVersion, 'ud1');
  assert.ok(!Object.keys(log).some((k) => /ip/i.test(k) && k !== 'noticeVersion'), '沒有 IP 欄位');

  // LINE：已同意醫療但沒聲明過的成員，打「醫療」→ 先出聲明確認
  const gId = `m_g_${RUN}`;
  await prisma.familyMember.create({ data: { id: gId, familyId: FAM, lineUserId: `U_g_${RUN}`, displayName: `成員g${RUN}` } });
  await med.grantMedicalConsent({ id: gId, familyId: FAM }, NOTICE_VERSION, 'LINE');
  const { handleTextMessage } = await import('../src/line/handlers/message-text');
  await handleTextMessage({ type: 'message', replyToken: 'rt', source: { type: 'user', userId: `U_g_${RUN}` }, message: { type: 'text', id: 't', text: '醫療' } } as any);
  assert.ok(replyText().includes('上傳前請確認：這份單據是我本人的'), replyText());
  const { handlePostback } = await import('../src/line/handlers/postback');
  await handlePostback({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: `U_g_${RUN}` }, postback: { data: 'action=med_decl&m=&r=' } } as any);
  const l2 = await prisma.medicalConsentLog.findFirst({ where: { memberId: gId, action: 'upload_declaration' } });
  assert.equal(l2.channel, 'line_postback');
  assert.equal(l2.userAgent, null);
  // 第二次打「醫療」不再問
  await handleTextMessage({ type: 'message', replyToken: 'rt', source: { type: 'user', userId: `U_g_${RUN}` }, message: { type: 'text', id: 't', text: '醫療' } } as any);
  assert.ok(replyText().includes('請把醫療單據的照片或 PDF 傳給我'));
});

test('M4 MedicalConsentLog 只增不改：UPDATE、DELETE、TRUNCATE 都被資料庫擋；再次同意是新增一列不是覆蓋', { skip: SKIP }, async () => {
  const before = await prisma.medicalConsentLog.count({ where: { memberId: M.b } });
  await med.grantMedicalConsent({ id: M.b, familyId: FAM }, NOTICE_VERSION, 'LIFF', { userAgent: 'UA-test' });
  assert.equal(await prisma.medicalConsentLog.count({ where: { memberId: M.b } }), before + 1, '每次同意各留一列');
  const row = await prisma.medicalConsentLog.findFirst({ where: { memberId: M.b }, orderBy: { createdAt: 'desc' } });
  assert.equal(row.userAgent, 'UA-test');
  await assert.rejects(() => prisma.medicalConsentLog.update({ where: { id: row.id }, data: { noticeVersion: '9.9' } }), /append-only/);
  await assert.rejects(() => prisma.medicalConsentLog.delete({ where: { id: row.id } }), /append-only/);
  await assert.rejects(() => prisma.medicalConsentLog.deleteMany({ where: { memberId: M.b } }), /append-only/);
  await assert.rejects(() => prisma.$executeRawUnsafe('TRUNCATE "MedicalConsentLog"'), /append-only/);
  assert.equal(await prisma.medicalConsentLog.count({ where: { id: row.id } }), 1);
  // 沒有任何程式碼路徑會改或刪（只有自助刪除與刪除家庭的交易會設放行旗標）
  const src = readFileSync(join(__dirname, '..', 'src', 'services', 'medical.ts'), 'utf8') + readFileSync(join(__dirname, '..', 'src', 'services', 'medical-consent-log.ts'), 'utf8');
  assert.ok(!/medicalConsentLog\.(update|updateMany|upsert|delete|deleteMany)/.test(src));
});

test('S3 停止使用：不能上傳、不送 AI；已存的單據仍能查看、匯出、刪除', { skip: SKIP }, async () => {
  extract = { ...RECEIPT, facilityName: '停用診所' };
  await call('d', 'POST', '/medical/consent', consentVersion()); // d 先前在 LINE 測試撤回過，先重新同意
  const mine = (await upload('d', M.d)).json?.id;
  assert.ok(mine);
  await call('d', 'POST', '/medical/consent/withdraw', { eraseData: false });
  const st = (await call('d', 'GET', '/medical/status')).json;
  assert.equal(st.consent.granted, false);
  assert.ok(st.consent.version, '有同意過的紀錄（前端據此顯示停止使用畫面）');
  assert.equal((await upload('d', M.d)).status, 403);
  assert.equal((await call('d', 'GET', '/medical/documents')).status, 200);
  assert.equal((await call('d', 'GET', '/medical/export')).status, 200);
  if (mine) {
    const c0 = calls;
    const an = await call('d', 'POST', `/medical/documents/${mine}/analyze`, {});
    assert.equal(an.json.aiSkipped, true, '停止使用後不再送 AI');
    assert.equal(calls, c0);
    assert.equal((await call('d', 'DELETE', `/medical/documents/${mine}`)).status, 200);
  }
  const w = await prisma.medicalConsentLog.findFirst({ where: { memberId: M.d, action: 'withdraw' } });
  assert.ok(w);
});

test('S4 就診人不同意：通知上傳者（不含醫療內容）、單據標「就診人不同意登記」、不送 AI、不記帳、第三人看不到', { skip: SKIP }, async () => {
  process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
  extract = { ...RECEIPT, facilityName: '拒絕診所' };
  const fId = `m_f_${RUN}`;
  await prisma.familyMember.create({ data: { id: fId, familyId: FAM, lineUserId: `U_f_${RUN}`, displayName: `成員f${RUN}` } });
  const medTx0 = await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } });
  const c0 = calls;
  const up = await upload('a', fId);
  const { handlePostback } = await import('../src/line/handlers/postback');
  sent.length = 0;
  await handlePostback({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: `U_f_${RUN}` }, postback: { data: `action=med_req&d=${up.json.id}&a=no` } } as any);
  const doc = await prisma.medicalDocument.findUnique({ where: { id: up.json.id } });
  assert.equal(doc.patientDeclined, true);
  assert.equal(doc.requestedPatientMemberId, null);
  assert.equal(doc.patientMemberId, null);
  const push = sent.find((s) => s.kind === 'push' && s.to === U.a);
  assert.ok(push, '通知上傳者');
  const text = push!.messages.map((m: any) => m.text).join('\n');
  assert.ok(text.includes('不同意') && text.includes('刪除'));
  assert.ok(!text.includes('拒絕診所') && !text.includes('糖尿病'), '通知不含醫療內容');
  assert.ok(replyText().includes('通知上傳者'));
  const an = await call('a', 'POST', `/medical/documents/${up.json.id}/analyze`, {});
  assert.equal(an.json.aiSkipped, true);
  assert.equal(calls, c0);
  assert.equal(await prisma.transaction.count({ where: { familyId: FAM, category: { name: '醫療' } } }), medTx0);
  const view = (await call('a', 'GET', `/medical/documents/${up.json.id}`)).json;
  assert.equal(view.patientDeclined, true);
  assert.equal((await call('b', 'GET', `/medical/documents/${up.json.id}`)).status, 404);
  assert.ok(await prisma.medicalConsentLog.findFirst({ where: { memberId: fId, action: 'patient_decline', documentId: up.json.id } }));
  assert.equal((await call('a', 'DELETE', `/medical/documents/${up.json.id}`)).status, 200, '上傳者可刪除');
});

test('回診提醒：前一天推給就診人一次；家庭設定關掉就不推；改回診日會重新提醒', { skip: SKIP }, async () => {
  const tomorrow = new Date(Date.now() + 24 * 3600_000 + 8 * 3600_000).toISOString().slice(0, 10);
  const d = (await upload('a', M.a)).json.id;
  await prisma.medicalDocument.update({ where: { id: d }, data: { nextVisitDate: new Date(`${tomorrow}T12:00:00+08:00`), facility: '回診院', department: '眼科' } });
  const pushes: { to: string; text: string }[] = [];
  const push = async (to: string, text: string) => void pushes.push({ to, text });
  const r1 = await reminder.sendMedicalFollowUpReminders({ push });
  assert.equal(r1.pushed, 1);
  assert.equal(pushes[0].to, U.a);
  assert.ok(pushes[0].text.includes('回診院') && !pushes[0].text.includes('糖尿病'));
  const r2 = await reminder.sendMedicalFollowUpReminders({ push });
  assert.equal(r2.pushed, 0, '冪等：不重複推');
  // 關掉提醒
  await prisma.medicalDocument.update({ where: { id: d }, data: { nextVisitRemindedAt: null } });
  assert.equal((await call('a', 'PUT', '/medical/settings', { reminderEnabled: false })).status, 200);
  assert.equal((await call('b', 'PUT', '/medical/settings', { reminderEnabled: true })).status, 403, '只有建立者能改');
  const r3 = await reminder.sendMedicalFollowUpReminders({ push });
  assert.equal(r3.pushed, 0);
  await call('a', 'PUT', '/medical/settings', { reminderEnabled: true });
  // 改回診日會重新提醒（reset）
  await call('a', 'PATCH', `/medical/documents/${d}`, { nextVisitDate: tomorrow });
  assert.equal((await reminder.sendMedicalFollowUpReminders({ push })).pushed, 1);
});

test('保存年限：家庭設定幾年就刪超過的；乾跑不刪；沒設不動', { skip: SKIP }, async () => {
  const old = (await upload('a', M.a)).json.id;
  await prisma.medicalDocument.update({ where: { id: old }, data: { visitDate: new Date('2010-01-01T04:00:00Z') } });
  const dry0 = await retention.runPrivacyRetention({ dryRun: true });
  assert.equal(dry0.medicalDeleted, 0);
  assert.ok(await prisma.medicalDocument.findUnique({ where: { id: old } }), '沒設年限不刪');
  await call('a', 'PUT', '/medical/settings', { retentionYears: 5 });
  const dry = await retention.runPrivacyRetention({ dryRun: true });
  assert.ok(dry.medicalExpired >= 1 && dry.medicalDeleted === 0);
  assert.ok(await prisma.medicalDocument.findUnique({ where: { id: old } }), '乾跑不刪');
  const real = await retention.runPrivacyRetention({ dryRun: false });
  assert.ok(real.medicalDeleted >= 1);
  assert.equal(await prisma.medicalDocument.findUnique({ where: { id: old } }), null);
  await call('a', 'PUT', '/medical/settings', { retentionYears: null });
});

test('成員離開：他是就診人的單據整份刪（含原檔）；他上傳、就診人是別人的改由就診人保管；同意紀錄刪除', { skip: SKIP }, async () => {
  const bAsPatient = (await upload('a', M.b)).json.id; // b 是就診人（b 有同意）
  const bUploaded = (await upload('b', M.a)).json.id; // b 上傳、a 是就診人
  const bBoth = (await upload('b', M.b)).json.id;
  const r = await erase.eraseMember(M.b);
  assert.equal(r.familyErased, false);
  assert.equal(await prisma.medicalDocument.findUnique({ where: { id: bAsPatient } }), null);
  assert.equal(await prisma.medicalDocument.findUnique({ where: { id: bBoth } }), null);
  assert.equal(await prisma.medicalFile.count({ where: { documentId: { in: [bAsPatient, bBoth] } } }), 0);
  const kept = await prisma.medicalDocument.findUnique({ where: { id: bUploaded } });
  assert.equal(kept.uploaderMemberId, M.a);
  assert.equal(kept.patientMemberId, M.a);
  assert.equal(await prisma.medicalConsent.count({ where: { memberId: M.b } }), 0);
  assert.ok(await prisma.auditLog.count({ where: { familyId: FAM, action: 'MEMBER_ERASE' } }));
});

test('撤回並刪除（LIFF）：就診人是我的單據刪除，之後不能上傳', { skip: SKIP }, async () => {
  const mine = (await upload('a', M.a)).json.id;
  const r = await call('a', 'POST', '/medical/consent/withdraw', { eraseData: true });
  assert.equal(r.status, 200);
  assert.equal(await prisma.medicalDocument.findUnique({ where: { id: mine } }), null);
  assert.equal((await upload('a')).status, 403);
  assert.ok(await prisma.auditLog.count({ where: { familyId: FAM, action: 'MEDICAL_ERASE' } }));
});

test('刪除整個家庭：醫療文件、原檔、同意、設定全部清掉', { skip: SKIP }, async () => {
  const fam = `fam_med2_${RUN}`;
  await prisma.family.create({ data: { id: fam, name: '另一家', familyCode: `N${RUN.slice(0, 5).toUpperCase()}`, ownerLineId: `Uo_${RUN}` } });
  await prisma.familyMember.create({ data: { id: `mo_${RUN}`, familyId: fam, lineUserId: `Uo_${RUN}`, displayName: 'o', role: 'OWNER' } });
  await prisma.medicalConsent.create({ data: { familyId: fam, memberId: `mo_${RUN}`, noticeVersion: '1.0' } });
  await prisma.medicalFamilySetting.create({ data: { familyId: fam, retentionYears: 5 } });
  await prisma.medicalDocument.create({ data: { id: `d_${RUN}`, familyId: fam, uploaderMemberId: `mo_${RUN}`, source: 'LIFF', files: { create: { id: `f_${RUN}`, mimeType: 'image/jpeg', byteSize: 3, sha256: 'x', data: Buffer.from('abc') } } } });
  const r = await erase.eraseFamily(fam, { kind: 'FAMILY' });
  assert.equal(r.deleted, true);
  assert.equal(await prisma.medicalDocument.count({ where: { familyId: fam } }), 0);
  assert.equal(await prisma.medicalFile.count({ where: { documentId: `d_${RUN}` } }), 0);
  assert.equal(await prisma.medicalConsent.count({ where: { familyId: fam } }), 0);
  assert.equal(await prisma.medicalFamilySetting.count({ where: { familyId: fam } }), 0);
});
