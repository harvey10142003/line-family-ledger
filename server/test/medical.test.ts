// 家庭醫療（12-20）不需資料庫的測試：
// 1. 可見範圍規則（非就診人、非上傳者看不到＝DETAIL 以外；全家可見也不能改）。
// 2. 金額與日期在原文找不到就「待確認」，不採用 AI 編的數字。
// 3. 就診人比對、日期（民國年）、檔頭檢查、年度彙總、理賠清單。
// 4. 沒標付費層（影像辨識開關）時，醫療單據不會送出 Gemini（閘道直接擋、傳輸層沒被呼叫）。
// 5. 原檔加密：金鑰不對、搬到別列都解不開。
// 6. 告知版本單一來源、介面無 emoji、聊天觸發詞。
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { medicalLevelFor, medicalWritableBy, AccessScope } from '../src/lib/access';
import {
  MEDICAL_NOTICE_VERSION,
  MEDICAL_NOTICE_URL,
  MEDICAL_UPLOAD_DECLARATION,
  medicalConsentPromptText,
  medicalExpenseNote,
  medicalNoticeSha256,
  patientConsentRequestText,
  patientDeclinedNoticeText,
  annualSummary,
  claimChecklist,
  dateGrounded,
  groundedAmount,
  matchPatient,
  medicalHintFromText,
  normalizeMedical,
  parseMedicalDate,
  sniffMime,
} from '../src/lib/medical';
import { MEDICAL_NOTICE_VERSION as WEB_NOTICE_VERSION } from '../../web/lib/medical-notice';
import { decryptBytes, encryptBytes, resetFieldKeyCacheForTest } from '../src/lib/field-crypto';

const ROOT = join(__dirname, '..', '..');

before(() => {
  process.env.LEDGER_FIELD_KEY = randomBytes(32).toString('hex');
  process.env.LEDGER_FIELD_KEY_VERSION = '1';
  resetFieldKeyCacheForTest();
});

// ---------- 可見範圍 ----------
const doc = (o: Partial<{ uploaderMemberId: string; patientMemberId: string | null; visibility: 'PRIVATE' | 'FAMILY' }> = {}) => ({
  uploaderMemberId: 'up',
  patientMemberId: 'pt',
  visibility: 'PRIVATE' as const,
  ...o,
});

test('可見範圍：預設只有上傳者與就診人；第三人看不到（404）', () => {
  assert.equal(medicalLevelFor('up', doc()), 'DETAIL');
  assert.equal(medicalLevelFor('pt', doc()), 'DETAIL');
  assert.equal(medicalLevelFor('other', doc()), 'NONE');
  const scope = new AccessScope('fam', 'other', [], []);
  assert.throws(() => scope.assertMedicalReadable(doc()), (e: any) => e.status === 404 && e.code === 'not_found');
});

test('可見範圍：就診人未確認（null）時只有上傳者看得到；全家可見後別人能讀但不能改（403）', () => {
  assert.equal(medicalLevelFor('pt', doc({ patientMemberId: null })), 'NONE');
  assert.equal(medicalLevelFor('other', doc({ visibility: 'FAMILY' })), 'DETAIL');
  assert.equal(medicalWritableBy('other', doc({ visibility: 'FAMILY' })), false);
  const scope = new AccessScope('fam', 'other', [], []);
  scope.assertMedicalReadable(doc({ visibility: 'FAMILY' }));
  assert.throws(() => scope.assertMedicalWritable(doc({ visibility: 'FAMILY' })), (e: any) => e.status === 403);
  assert.equal(medicalWritableBy('pt', doc()), true);
  assert.equal(medicalWritableBy('up', doc()), true);
});

// ---------- 原文核對 ----------
const RAW_RECEIPT = {
  isMedical: true,
  docType: 'OUTPATIENT_RECEIPT',
  patientNameText: '王○明',
  visitDateText: '115/12/20',
  facilityName: '宇果診所',
  department: '家醫科',
  doctorName: '林醫師',
  diagnosisText: '上呼吸道感染',
  medications: ['阿莫西林'],
  totalAmountText: '1,250',
  selfPayAmountText: '150',
  coverage: 'NHI',
  nextVisitDateText: '115/12/27',
  rawText: '宇果診所 家醫科 就診日期 115/12/20 掛號費 150 醫療費用總額 1,250 部分負擔 150 下次回診 115/12/27',
};
const NOW = new Date('2026-12-21T02:00:00Z');

test('金額與日期都在原文找得到 → 採用，不待確認', () => {
  const n = normalizeMedical(RAW_RECEIPT, NOW)!;
  assert.equal(n.visitDate, '2026-12-20');
  assert.equal(n.totalAmount, 1250);
  assert.equal(n.selfPayAmount, 150);
  assert.equal(n.nextVisitDate, '2026-12-27');
  assert.deepEqual(n.unverified, []);
});

test('金額在原文找不到 → 留空並標待確認（AI 編的數字不入庫）', () => {
  const n = normalizeMedical({ ...RAW_RECEIPT, selfPayAmountText: '999', totalAmountText: '8,888' }, NOW)!;
  assert.equal(n.totalAmount, null);
  assert.equal(n.selfPayAmount, null);
  assert.ok(n.unverified.includes('totalAmount') && n.unverified.includes('selfPayAmount'));
  assert.equal(groundedAmount('999', RAW_RECEIPT.rawText), null);
  assert.equal(groundedAmount('1,250', RAW_RECEIPT.rawText), 1250);
});

test('日期在原文找不到、或換不出來、或在未來 → 待確認', () => {
  assert.ok(normalizeMedical({ ...RAW_RECEIPT, visitDateText: '115/12/05' }, NOW)!.unverified.includes('visitDate'));
  assert.ok(normalizeMedical({ ...RAW_RECEIPT, visitDateText: '12/20' }, NOW)!.unverified.includes('visitDate'));
  const future = normalizeMedical({ ...RAW_RECEIPT, visitDateText: '116/12/20', rawText: RAW_RECEIPT.rawText.replace('115/12/20', '116/12/20') }, NOW)!;
  assert.equal(future.visitDate, null);
  assert.ok(future.unverified.includes('visitDate'));
});

test('自付金額大於總額不合理 → 待確認；收據類沒給金額也要待確認', () => {
  const n = normalizeMedical({ ...RAW_RECEIPT, selfPayAmountText: '1,250', totalAmountText: '150', rawText: RAW_RECEIPT.rawText }, NOW)!;
  assert.equal(n.selfPayAmount, null);
  const none = normalizeMedical({ ...RAW_RECEIPT, totalAmountText: '', selfPayAmountText: '' }, NOW)!;
  assert.ok(none.unverified.includes('totalAmount') && none.unverified.includes('selfPayAmount'));
  const cert = normalizeMedical({ ...RAW_RECEIPT, docType: 'DIAGNOSIS_CERT', totalAmountText: '', selfPayAmountText: '' }, NOW)!;
  assert.ok(!cert.unverified.includes('totalAmount'));
});

test('民國年與日期核對', () => {
  assert.equal(parseMedicalDate('115年12月20日'), '2026-12-20');
  assert.equal(parseMedicalDate('2026-12-20'), '2026-12-20');
  assert.equal(parseMedicalDate('２０２６／１２／２０'), '2026-12-20');
  assert.equal(parseMedicalDate('2026-02-30'), null);
  assert.equal(dateGrounded('115/12/20', '就診 115 / 12 / 20 掛號'), true);
  assert.equal(dateGrounded('115/12/21', '就診 115/12/20'), false);
});

test('就診人比對：完全一致、遮罩吻合、唯一才算；同名多人或沒有回 null', () => {
  const ms = [
    { id: 'a', displayName: 'Shark', legalName: '王小明' },
    { id: 'b', displayName: 'Apple', legalName: '陳美玲' },
    { id: 'c', displayName: '王大明', legalName: null },
  ];
  assert.equal(matchPatient('陳美玲', ms)?.id, 'b');
  assert.equal(matchPatient('王○明', ms), null, '王小明與王大明都吻合 → 不猜');
  assert.equal(matchPatient('陳*玲', ms)?.id, 'b');
  assert.equal(matchPatient('路人甲', ms), null);
  assert.equal(matchPatient('', ms), null);
});

test('檔頭檢查：只收 JPEG／PNG／WebP／PDF，不信宣稱的類型', () => {
  assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(sniffMime(Buffer.from('%PDF-1.7 ...')), 'application/pdf');
  assert.equal(sniffMime(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(sniffMime(Buffer.from('GIF89a')), null);
});

test('聊天觸發詞：「醫療」「看病」開頭', () => {
  assert.deepEqual(medicalHintFromText('醫療 小明 感冒'), { rest: '小明 感冒' });
  assert.deepEqual(medicalHintFromText('看病'), { rest: '' });
  assert.equal(medicalHintFromText('午餐 120'), null);
  assert.equal(medicalHintFromText('我要看病'), null);
});

// ---------- 年度彙總與理賠 ----------
test('年度彙總：只算收據、自付金額；沒確認的不猜、另列數量', () => {
  const s = annualSummary(
    [
      { id: '1', patientMemberId: 'a', docType: 'OUTPATIENT_RECEIPT', visitDate: '2026-03-01', facility: 'X診所', totalAmount: 500, selfPayAmount: 150, unverified: [] },
      { id: '2', patientMemberId: 'a', docType: 'INPATIENT_RECEIPT', visitDate: '2026-06-01', facility: 'Y醫院', totalAmount: 90000, selfPayAmount: 20000, unverified: [] },
      { id: '3', patientMemberId: 'b', docType: 'OUTPATIENT_RECEIPT', visitDate: '2026-07-01', facility: 'X診所', totalAmount: null, selfPayAmount: null, unverified: ['selfPayAmount'] },
      { id: '4', patientMemberId: 'a', docType: 'DIAGNOSIS_CERT', visitDate: '2026-06-01', facility: 'Y醫院', totalAmount: null, selfPayAmount: null, unverified: [] },
      { id: '5', patientMemberId: 'a', docType: 'OUTPATIENT_RECEIPT', visitDate: '2025-12-31', facility: 'X診所', totalAmount: 1, selfPayAmount: 1, unverified: [] },
    ],
    2026,
  );
  assert.equal(s.selfPayTotal, 20150);
  assert.equal(s.receiptCount, 3);
  assert.equal(s.missingAmountCount, 1);
  assert.equal(s.unverifiedCount, 1);
  assert.ok(s.disclaimer.includes('僅供報稅列舉扣除醫藥費參考'));
});

test('理賠清單：同人同日同院所歸一次就診，列出缺診斷證明或缺收據', () => {
  const v = claimChecklist([
    { id: '1', patientMemberId: 'a', docType: 'INPATIENT_RECEIPT', visitDate: '2026-06-01', facility: 'Y醫院' },
    { id: '2', patientMemberId: 'a', docType: 'DIAGNOSIS_CERT', visitDate: '2026-06-01', facility: 'Y 醫院' },
    { id: '3', patientMemberId: 'a', docType: 'OUTPATIENT_RECEIPT', visitDate: '2026-07-01', facility: 'X診所' },
    { id: '4', patientMemberId: 'b', docType: 'DIAGNOSIS_CERT', visitDate: '2026-08-01', facility: 'Z' },
    { id: '5', patientMemberId: 'b', docType: 'INSURANCE_CLAIM', visitDate: '2026-08-01', facility: 'Z' },
    { id: '6', patientMemberId: 'a', docType: 'PRESCRIPTION', visitDate: '2026-07-01', facility: 'X診所' },
  ]);
  const by = (d: string) => v.find((x) => x.visitDate === d)!;
  assert.equal(by('2026-06-01').state, 'complete');
  assert.deepEqual(by('2026-07-01').missing, ['診斷證明書']);
  assert.equal(by('2026-07-01').state, 'missing');
  assert.equal(by('2026-08-01').state, 'claimed');
  assert.equal(v.length, 3, '處方箋不進理賠清單');
});

// ---------- 閘道：沒標付費層不送 ----------
test('未標付費層（GEMINI_IMAGE_RECOGNITION_ENABLED 沒開）：醫療單據不會送出 Gemini', async () => {
  process.env.LINE_CHANNEL_SECRET ??= 'x';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'x';
  process.env.LINE_LIFF_ID ??= '1234567890-test';
  process.env.GEMINI_API_KEY ??= 'x';
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
  const gw = await import('../src/ai/gemini-gateway');
  const gem = await import('../src/ai/gemini');
  let calls = 0;
  const restore = gw.setGeminiTransportForTest({
    async generate() {
      calls++;
      return '{}';
    },
  });
  try {
    await assert.rejects(() => gem.parseMedicalDocument([{ data: Buffer.from('x'), mimeType: 'image/jpeg' }]), (e) => e instanceof gw.GeminiImageDisabledError);
    await assert.rejects(() => gem.classifyDocumentKind(Buffer.from('x'), 'image/jpeg'), (e) => e instanceof gw.GeminiImageDisabledError);
    assert.equal(calls, 0, '傳輸層不能被呼叫');
    // 開了之後才會送，且 binaryReason 是 medical_document
    process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
    restore();
    const seen: unknown[] = [];
    const restore2 = gw.setGeminiTransportForTest({
      async generate(_m, _c, parts) {
        seen.push(parts.length);
        return JSON.stringify({ kind: 'MEDICAL' });
      },
    });
    assert.equal(await gem.classifyDocumentKind(Buffer.from('x'), 'image/jpeg'), 'MEDICAL');
    assert.equal(seen.length, 1);
    restore2();
  } finally {
    delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
    restore();
  }
});

test('棘輪：醫療兩個送出點都用 binaryReason medical_document，且不繞過閘道', () => {
  const code = readFileSync(join(ROOT, 'server', 'src', 'ai', 'gemini.ts'), 'utf8');
  assert.equal((code.match(/binaryReason: 'medical_document'/g) ?? []).length, 2);
  assert.match(code, /purpose: 'medical-classify'/);
  assert.match(code, /purpose: 'medical-extract'/);
});

// ---------- 加密 ----------
test('原檔加密：來回一致、搬到別列解不開、被竄改解不開、密文不含明文', () => {
  const plain = Buffer.from('%PDF-1.7 病歷內容：糖尿病');
  const blob = encryptBytes(plain, { purpose: 'medical.file', recordId: 'f1' });
  assert.ok(!blob.includes(Buffer.from('糖尿病')));
  assert.deepEqual(decryptBytes(blob, { purpose: 'medical.file', recordId: 'f1' }), plain);
  assert.throws(() => decryptBytes(blob, { purpose: 'medical.file', recordId: 'f2' }));
  assert.throws(() => decryptBytes(blob, { purpose: 'medical.diagnosis', recordId: 'f1' }));
  const bad = Buffer.from(blob);
  bad[bad.length - 1] ^= 1;
  assert.throws(() => decryptBytes(bad, { purpose: 'medical.file', recordId: 'f1' }));
});

// ---------- 文案與介面 ----------
test('告知版本：後端與 web 同一個版本；LIFF 與政策頁不放 emoji', () => {
  assert.equal(MEDICAL_NOTICE_VERSION, WEB_NOTICE_VERSION);
  const emoji = /[\p{Extended_Pictographic}️]/u;
  for (const f of ['web/lib/medical-notice.ts', 'web/components/MedicalNotice.tsx', 'web/components/MedicalSection.tsx']) {
    assert.ok(!emoji.test(readFileSync(join(ROOT, f), 'utf8')), `${f} 不能有 emoji`);
  }
  const notice = readFileSync(join(ROOT, 'web/lib/medical-notices.json'), 'utf8');
  for (const must of ['第 6 條', '特種個人資料', 'AES-256-GCM', 'Google LLC', '中華民國境外', '美國', '短期保存', 'Cloudflare', '30 日', '全家可見', '存取紀錄', '停止使用醫療功能', '替家人上傳', '未成年子女', '自動刪除', '醫療支出']) assert.ok(notice.includes(must), `告知缺「${must}」`);
  for (const bad of ['最', '第一', '頂級', '高雄', '在地', '全台']) assert.ok(!notice.includes(bad), `告知含禁用字 ${bad}`);
});

test('告知歷版：後端與 web 的 JSON 逐位元組相同；1.1 為現行、1.0 保留；雜湊穩定；歷史版本頁存在', () => {
  const web = readFileSync(join(ROOT, 'web/lib/medical-notices.json'), 'utf8');
  const srv = readFileSync(join(ROOT, 'server/src/lib/medical-notices.json'), 'utf8');
  assert.equal(web, srv, '兩份告知歷版必須相同（改一份要同步另一份）');
  const versions = (JSON.parse(web) as { version: string }[]).map((n) => n.version);
  assert.deepEqual(versions, ['1.1', '1.0']);
  assert.equal(MEDICAL_NOTICE_VERSION, '1.1');
  assert.match(medicalNoticeSha256('1.1') ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(medicalNoticeSha256('1.1'), medicalNoticeSha256('1.0'));
  assert.equal(medicalNoticeSha256('9.9'), null);
  const page = readFileSync(join(ROOT, 'web/app/privacy/medical/[version]/page.tsx'), 'utf8');
  assert.ok(page.includes('MEDICAL_NOTICE_HISTORY') && page.includes('generateStaticParams'));
});

test('LINE 同意摘要（C）、就診人推播（D）、聲明（E）、記帳備註：內容、禁用字、無 emoji', () => {
  const c = medicalConsentPromptText();
  for (const must of ['宇果國際行銷', 'Google Gemini', '境外', '含美國', '不用於訓練', '備註不寫院所', '30 日', MEDICAL_NOTICE_URL, '不影響記帳功能']) assert.ok(c.includes(must), `C 缺「${must}」`);
  const d = patientConsentRequestText('小明');
  assert.ok(d.startsWith('小明 上傳了一份醫療單據'));
  assert.ok(d.includes('不同意也沒關係') && d.includes('我們會通知 小明') && d.includes('不會送 AI') && d.includes(c));
  const dn = patientDeclinedNoticeText('小華');
  assert.ok(dn.includes('不同意') && dn.includes('刪除'));
  assert.equal(MEDICAL_UPLOAD_DECLARATION, '這份單據是我本人的，或是我未成年子女的，或已取得該家人同意上傳。');
  const emoji = /[\p{Extended_Pictographic}️]/u;
  for (const t of [c, d, dn]) {
    assert.ok(!emoji.test(t));
    for (const bad of ['最', '第一', '頂級', '高雄', '在地', '全台']) assert.ok(!t.includes(bad), `禁用字 ${bad}`);
  }
  assert.equal(medicalExpenseNote({ facility: '某診所', showFacility: false }), '醫療支出');
  assert.equal(medicalExpenseNote({ facility: '某診所', showFacility: true }), '醫療支出 某診所');
  assert.equal(medicalExpenseNote({ facility: null, showFacility: true }), '醫療支出');
});

test('/privacy 頁有醫療一節（#medical），政策 v1.0 本身不動', () => {
  const page = readFileSync(join(ROOT, 'web/app/privacy/page.tsx'), 'utf8');
  assert.match(page, /MedicalNotice/);
  assert.match(readFileSync(join(ROOT, 'web/components/MedicalNotice.tsx'), 'utf8'), /id="medical"/);
});
