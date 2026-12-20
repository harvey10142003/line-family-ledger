// 家庭醫療管理的純函式（12-20，規格 docs/specs/family-medical-2026-12-20.md）。不碰資料庫、不碰 Gemini，測試直接餵固定 JSON。
//
// 原則同記帳：Gemini 只回「原文欄位」，金額與日期由程式判斷，而且要在原文（rawText）裡找得到才寫入，
// 找不到就留空並標「待確認」（unverified），不讓 AI 編的數字進醫療紀錄與年度彙總。
import { amountInSentence, extractAmounts } from './amount-text';
import { ymdTaipei } from './time-tw';
import { createHash } from 'node:crypto';
import noticesJson from './medical-notices.json';

// 告知歷版（新版在最前面，只增不刪）；與 web/lib/medical-notices.json 逐位元組相同（medical.test.ts 比對）。
const NOTICES = noticesJson as { version: string; updatedAt: string; sections: unknown }[];
export const MEDICAL_NOTICE_VERSION = NOTICES[0].version;
/** 同意當下的告知全文雜湊（證據用）：該版本物件的 JSON sha256。查無版本回 null。 */
export function medicalNoticeSha256(version: string): string | null {
  const n = NOTICES.find((x) => x.version === version);
  return n ? createHash('sha256').update(JSON.stringify(n)).digest('hex') : null;
}
/** 勾選文字版本（記進 MedicalConsentLog.checkboxVersion；web 的 MEDICAL_CHECKBOX_VERSION 同值）。 */
export const MEDICAL_CHECKBOX_VERSION = 'b1';
/** 替家人上傳聲明的文字版本（web 同文字；LINE 按鈕確認用同一版）。 */
export const MEDICAL_DECLARATION_VERSION = 'ud1';
export const MEDICAL_UPLOAD_DECLARATION = '這份單據是我本人的，或是我未成年子女的，或已取得該家人同意上傳。';
export const MEDICAL_NOTICE_URL = 'https://money.ugomk.com/privacy#medical';

/** 單檔上限（加密前）、每份文件頁數上限、LIFF 一次最多幾份：避免資料庫被塞爆，也避免 Gemini 請求過大。 */
export const MEDICAL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MEDICAL_MAX_PAGES = 6;
export const MEDICAL_ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

export type MedicalDocTypeKey =
  | 'OUTPATIENT_RECEIPT'
  | 'INPATIENT_RECEIPT'
  | 'DIAGNOSIS_CERT'
  | 'PRESCRIPTION'
  | 'LAB_REPORT'
  | 'VACCINE'
  | 'REFERRAL'
  | 'INSURANCE_CLAIM'
  | 'OTHER';

export const MEDICAL_DOC_TYPES: readonly MedicalDocTypeKey[] = [
  'OUTPATIENT_RECEIPT',
  'INPATIENT_RECEIPT',
  'DIAGNOSIS_CERT',
  'PRESCRIPTION',
  'LAB_REPORT',
  'VACCINE',
  'REFERRAL',
  'INSURANCE_CLAIM',
  'OTHER',
] as const;

export const MEDICAL_TYPE_LABEL: Record<MedicalDocTypeKey, string> = {
  OUTPATIENT_RECEIPT: '門診收據',
  INPATIENT_RECEIPT: '住院收據',
  DIAGNOSIS_CERT: '診斷證明書',
  PRESCRIPTION: '處方箋或藥袋',
  LAB_REPORT: '檢驗或檢查報告',
  VACCINE: '疫苗紀錄',
  REFERRAL: '轉診單',
  INSURANCE_CLAIM: '保險理賠文件',
  OTHER: '其他',
};

export const COVERAGE_LABEL: Record<'NHI' | 'SELF_PAY' | 'MIXED' | 'UNKNOWN', string> = { NHI: '健保', SELF_PAY: '自費', MIXED: '健保加自費', UNKNOWN: '未標示' };

export function isMedicalDocType(v: unknown): v is MedicalDocTypeKey {
  return typeof v === 'string' && (MEDICAL_DOC_TYPES as readonly string[]).includes(v);
}

export const isReceiptType = (t: MedicalDocTypeKey): boolean => t === 'OUTPATIENT_RECEIPT' || t === 'INPATIENT_RECEIPT';

export function isAllowedMime(m: unknown): m is (typeof MEDICAL_ALLOWED_MIME)[number] {
  return typeof m === 'string' && (MEDICAL_ALLOWED_MIME as readonly string[]).includes(m);
}

/** 副檔名／檔頭簡單檢查：宣稱是圖片或 PDF，內容也要對得上（擋掉亂傳的檔）。 */
export function sniffMime(buf: Buffer): (typeof MEDICAL_ALLOWED_MIME)[number] | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  return null;
}

// ---------- 文字正規化 ----------
function toHalf(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[／]/g, '/').replace(/[－—–]/g, '-');
}
const squash = (s: string) => toHalf(s).replace(/\s+/g, '');

const str = (v: unknown, max = 120): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ---------- 日期 ----------
/** 原文日期（西元或民國）→ 台北日期 YYYY-MM-DD；換不出來回 null。不處理沒寫年份的。 */
export function parseMedicalDate(raw: string): string | null {
  const s = toHalf(raw).replace(/民國/g, '').replace(/\s+/g, '');
  const m = /(\d{2,4})[年/.\-](\d{1,2})[月/.\-](\d{1,2})/.exec(s);
  if (!m) return null;
  let y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (m[1].length <= 3) y += 1911; // 民國年（2～3 碼）
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 日期原文片段有沒有出現在整份辨識文字裡（去空白、全形轉半形後比對）。 */
export function dateGrounded(fragment: string, rawText: string): boolean {
  const f = squash(fragment);
  return f.length >= 6 && squash(rawText).includes(f);
}

const DAY = 24 * 60 * 60 * 1000;
const ymdToMs = (ymd: string) => new Date(`${ymd}T12:00:00+08:00`).getTime();

// ---------- 金額 ----------
const MAX_AMOUNT = 10_000_000;

/** 金額原文 → 數字；數字必須也出現在整份辨識文字中。回 null＝不能用。 */
export function groundedAmount(fragment: string, rawText: string): number | null {
  const frag = extractAmounts(fragment);
  if (frag.length === 0) return null;
  const inText = extractAmounts(rawText);
  const hit = frag.find((n) => n > 0 && n <= MAX_AMOUNT && amountInSentence(n, inText));
  return hit === undefined ? null : hit;
}

// ---------- Gemini 回來的原始形狀 ----------
export interface RawMedical {
  isMedical?: unknown;
  docType?: unknown;
  patientNameText?: unknown;
  visitDateText?: unknown;
  facilityName?: unknown;
  department?: unknown;
  doctorName?: unknown;
  diagnosisText?: unknown;
  medications?: unknown;
  totalAmountText?: unknown;
  selfPayAmountText?: unknown;
  coverage?: unknown;
  nextVisitDateText?: unknown;
  rawText?: unknown;
  confidence?: unknown;
}

export type UnverifiedField = 'visitDate' | 'totalAmount' | 'selfPayAmount' | 'nextVisitDate' | 'patient';

export interface MedicalNorm {
  isMedical: boolean;
  docType: MedicalDocTypeKey;
  patientNameText: string;
  visitDate: string | null;
  facility: string | null;
  department: string | null;
  doctor: string | null;
  diagnosis: string | null;
  medications: string[];
  totalAmount: number | null;
  selfPayAmount: number | null;
  coverage: 'NHI' | 'SELF_PAY' | 'MIXED' | 'UNKNOWN';
  nextVisitDate: string | null;
  unverified: UnverifiedField[];
}

export function normalizeMedical(raw: RawMedical | null, now: Date = new Date()): MedicalNorm | null {
  if (!raw || typeof raw !== 'object') return null;
  const rawText = typeof raw.rawText === 'string' ? raw.rawText : '';
  const docType: MedicalDocTypeKey = isMedicalDocType(raw.docType) ? raw.docType : 'OTHER';
  const unverified: UnverifiedField[] = [];
  const today = ymdTaipei(now);
  const todayMs = ymdToMs(today);

  // 就診日期
  let visitDate: string | null = null;
  const vFrag = str(raw.visitDateText, 60);
  if (vFrag) {
    const ymd = parseMedicalDate(vFrag);
    if (ymd && dateGrounded(vFrag, rawText) && ymdToMs(ymd) <= todayMs + DAY && ymdToMs(ymd) >= todayMs - 20 * 365 * DAY) visitDate = ymd;
  }
  if (!visitDate) unverified.push('visitDate');

  // 金額
  let totalAmount: number | null = null;
  const tFrag = str(raw.totalAmountText, 60);
  if (tFrag) totalAmount = groundedAmount(tFrag, rawText);
  if (totalAmount === null && (isReceiptType(docType) || tFrag)) unverified.push('totalAmount');

  let selfPayAmount: number | null = null;
  const sFrag = str(raw.selfPayAmountText, 60);
  if (sFrag) selfPayAmount = groundedAmount(sFrag, rawText);
  if (selfPayAmount !== null && totalAmount !== null && selfPayAmount > totalAmount) selfPayAmount = null; // 自付不可能比總額多
  if (selfPayAmount === null && (isReceiptType(docType) || sFrag)) unverified.push('selfPayAmount');

  // 下次回診日
  let nextVisitDate: string | null = null;
  const nFrag = str(raw.nextVisitDateText, 60);
  if (nFrag) {
    const ymd = parseMedicalDate(nFrag);
    if (ymd && dateGrounded(nFrag, rawText) && ymdToMs(ymd) >= todayMs - 365 * DAY && ymdToMs(ymd) <= todayMs + 2 * 365 * DAY && (!visitDate || ymd >= visitDate)) nextVisitDate = ymd;
    else unverified.push('nextVisitDate');
  }

  const meds = Array.isArray(raw.medications) ? raw.medications.map((x) => str(x, 80)).filter(Boolean).slice(0, 60) : [];
  const cov = raw.coverage === 'NHI' || raw.coverage === 'SELF_PAY' || raw.coverage === 'MIXED' ? raw.coverage : 'UNKNOWN';

  return {
    isMedical: raw.isMedical === true,
    docType,
    patientNameText: str(raw.patientNameText, 40),
    visitDate,
    facility: str(raw.facilityName, 80) || null,
    department: str(raw.department, 40) || null,
    doctor: str(raw.doctorName, 40) || null,
    diagnosis: str(raw.diagnosisText, 600) || null,
    medications: meds,
    totalAmount,
    selfPayAmount,
    coverage: cov,
    nextVisitDate,
    unverified,
  };
}

// ---------- 就診人比對 ----------
export interface PatientCandidate {
  id: string;
  displayName: string;
  legalName?: string | null;
}

const normName = (s: string) => squash(s).replace(/[()（）【】\[\]「」"'.,，、·・]/g, '').toLowerCase();

/** 辨識出的姓名原文 → 家庭成員。完全一致或遮罩（王○明、王*明）吻合，且只有一位才算；多位或沒有回 null（要問）。 */
export function matchPatient(nameText: string, members: PatientCandidate[]): PatientCandidate | null {
  const n = normName(nameText);
  if (n.length < 2) return null;
  const wild = /[*○〇Ｏ◎●]/.test(n);
  const hits = new Set<string>();
  for (const m of members) {
    for (const cand of [m.legalName, m.displayName]) {
      if (!cand) continue;
      const c = normName(cand);
      if (c.length < 2) continue;
      if (c === n) hits.add(m.id);
      else if (wild && c.length === n.length) {
        const re = new RegExp(`^${[...n].map((ch) => (/[*○〇Ｏ◎●]/.test(ch) ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`);
        if (re.test(c)) hits.add(m.id);
      }
    }
  }
  if (hits.size !== 1) return null;
  const id = [...hits][0];
  return members.find((m) => m.id === id) ?? null;
}

// ---------- 年度彙總（報稅列舉扣除醫藥費參考）----------
export interface SummaryDoc {
  id: string;
  patientMemberId: string | null;
  docType: MedicalDocTypeKey;
  visitDate: string | null; // 台北 YYYY-MM-DD
  facility: string | null;
  totalAmount: number | null;
  selfPayAmount: number | null;
  unverified: readonly string[];
}

export interface AnnualSummary {
  year: number;
  /** 自付金額合計（只算門診、住院收據；自付欄位空白時不猜，列入 missingAmountCount） */
  selfPayTotal: number;
  receiptCount: number;
  missingAmountCount: number;
  unverifiedCount: number;
  byPatient: { patientMemberId: string | null; selfPay: number; count: number }[];
  byFacility: { facility: string; selfPay: number; count: number }[];
  disclaimer: string;
}

export const SUMMARY_DISCLAIMER = '僅供報稅列舉扣除醫藥費參考，不是稅務意見。實際可扣除金額依國稅局規定與單據正本認定，保險理賠或其他補助領回的部分要另外扣除。';

const r2 = (n: number) => Math.round(n * 100) / 100;

export function annualSummary(docs: SummaryDoc[], year: number): AnnualSummary {
  const receipts = docs.filter((d) => isReceiptType(d.docType) && d.visitDate?.startsWith(`${year}-`));
  const byP = new Map<string | null, { selfPay: number; count: number }>();
  const byF = new Map<string, { selfPay: number; count: number }>();
  let selfPayTotal = 0;
  let missing = 0;
  let unverified = 0;
  for (const d of receipts) {
    if (d.unverified.length) unverified++;
    if (d.selfPayAmount === null) {
      missing++;
      continue;
    }
    selfPayTotal += d.selfPayAmount;
    const p = byP.get(d.patientMemberId) ?? { selfPay: 0, count: 0 };
    p.selfPay += d.selfPayAmount;
    p.count++;
    byP.set(d.patientMemberId, p);
    const f = byF.get(d.facility ?? '未標示院所') ?? { selfPay: 0, count: 0 };
    f.selfPay += d.selfPayAmount;
    f.count++;
    byF.set(d.facility ?? '未標示院所', f);
  }
  return {
    year,
    selfPayTotal: r2(selfPayTotal),
    receiptCount: receipts.length,
    missingAmountCount: missing,
    unverifiedCount: unverified,
    byPatient: [...byP.entries()].map(([patientMemberId, v]) => ({ patientMemberId, selfPay: r2(v.selfPay), count: v.count })).sort((a, b) => b.selfPay - a.selfPay),
    byFacility: [...byF.entries()].map(([facility, v]) => ({ facility, selfPay: r2(v.selfPay), count: v.count })).sort((a, b) => b.selfPay - a.selfPay),
    disclaimer: SUMMARY_DISCLAIMER,
  };
}

// ---------- 保險理賠清單 ----------
export interface ClaimDoc {
  id: string;
  patientMemberId: string | null;
  docType: MedicalDocTypeKey;
  visitDate: string | null;
  facility: string | null;
}

export interface ClaimVisit {
  patientMemberId: string | null;
  visitDate: string | null;
  facility: string | null;
  hasReceipt: boolean;
  hasCert: boolean;
  hasClaimDoc: boolean;
  missing: ('收據' | '診斷證明書')[];
  state: 'complete' | 'missing' | 'claimed';
  docIds: string[];
}

const normFacility = (f: string | null) => (f ? normName(f) : '');

/**
 * 把同一位就診人、同一天（同院所）的收據、診斷證明、理賠文件歸成一次就診，列出缺什麼。
 * 只有「有收據或診斷證明或理賠文件」的就診才會出現；缺收據或缺診斷證明書＝missing；兩樣都有＝complete；已附理賠文件＝claimed。
 * 沒有就診日期的文件無法歸組，各自成一組（缺項照算）。
 */
export function claimChecklist(docs: ClaimDoc[]): ClaimVisit[] {
  const relevant = docs.filter((d) => isReceiptType(d.docType) || d.docType === 'DIAGNOSIS_CERT' || d.docType === 'INSURANCE_CLAIM');
  const groups: { key: string; patient: string | null; date: string | null; facility: string; items: ClaimDoc[] }[] = [];
  for (const d of relevant) {
    const f = normFacility(d.facility);
    let g = d.visitDate
      ? groups.find((x) => x.patient === d.patientMemberId && x.date === d.visitDate && (x.facility === f || x.facility === '' || f === ''))
      : undefined;
    if (!g) {
      g = { key: `${groups.length}`, patient: d.patientMemberId, date: d.visitDate, facility: f, items: [] };
      groups.push(g);
    }
    if (!g.facility && f) g.facility = f;
    g.items.push(d);
  }
  return groups
    .map((g): ClaimVisit => {
      const hasReceipt = g.items.some((d) => isReceiptType(d.docType));
      const hasCert = g.items.some((d) => d.docType === 'DIAGNOSIS_CERT');
      const hasClaimDoc = g.items.some((d) => d.docType === 'INSURANCE_CLAIM');
      const missing: ClaimVisit['missing'] = [];
      if (!hasReceipt) missing.push('收據');
      if (!hasCert) missing.push('診斷證明書');
      const facility = g.items.find((d) => d.facility)?.facility ?? null;
      return {
        patientMemberId: g.patient,
        visitDate: g.date,
        facility,
        hasReceipt,
        hasCert,
        hasClaimDoc,
        missing,
        state: hasClaimDoc ? 'claimed' : missing.length === 0 ? 'complete' : 'missing',
        docIds: g.items.map((d) => d.id),
      };
    })
    .sort((a, b) => (b.visitDate ?? '').localeCompare(a.visitDate ?? ''));
}

// ---------- 聊天觸發詞 ----------
/** 「醫療」或「看病」開頭的說明文字：回剩下的說明（可空）；不是這種開頭回 null。 */
export function medicalHintFromText(text: string): { rest: string } | null {
  const m = /^\s*(醫療|看病)[\s:：,，]*/.exec(text);
  if (!m) return null;
  return { rest: text.slice(m[0].length).trim().slice(0, 100) };
}

// ---------- 給成員看的文字 ----------
export function medicalConsentPromptText(): string {
  return [
    '使用醫療功能前，需要您另外同意（醫療資料屬於個資法第 6 條特種個資）。',
    '提供者：宇果國際行銷',
    '目的：整理您與家人的就醫單據、年度醫藥費、理賠文件與回診提醒。',
    '資料：單據原檔、就診日、院所、科別、醫師、診斷、藥品、金額、回診日。',
    '處理方式：單據加密保存；同意後會送 Google Gemini 辨識（可能在境外，含美國；Google 會為防濫用短期保存，不用於訓練）。',
    '誰看得到：預設只有就診人與上傳者。自付收據會自動記一筆「醫療支出」，備註不寫院所；金額會依帳戶讓家人看到。',
    '保存：到您刪除、離開家庭或家庭刪除為止；備份至多再留 30 日。',
    '權利：可隨時查閱、修改、匯出、刪除，或停止使用並刪除。',
    '不同意：不影響記帳功能。',
    `完整說明：${MEDICAL_NOTICE_URL}`,
  ].join('\n');
}

/** 被指定為就診人的本人收到的推播（第一段說明來由與不同意的後果，接著是同意摘要）。 */
export function patientConsentRequestText(uploaderName: string): string {
  return [
    `${uploaderName} 上傳了一份醫療單據，並指定您是就診人。`,
    '這份單據要先經您本人同意，才會登記在您名下；在這之前只有上傳者看得到，也不會記成支出，也不會送 AI 辨識。',
    `您不同意也沒關係，不會登記在您名下，我們會通知 ${uploaderName}。`,
    '',
    medicalConsentPromptText(),
  ].join('\n');
}

/** 就診人不同意時，通知上傳者的訊息（不含任何醫療內容）。 */
export function patientDeclinedNoticeText(patientName: string): string {
  return `${patientName} 表示不同意登記為您上傳的那份醫療單據的就診人。這份單據已標示「就診人不同意登記」，只有您看得到，建議到記帳簿「醫療」頁刪除。`;
}

/** LINE「醫療」指令第一次使用時的聲明確認。 */
export function uploadDeclarationPromptText(): string {
  return `上傳前請確認：${MEDICAL_UPLOAD_DECLARATION}`;
}

/** 自動記帳的備註：預設固定「醫療支出」，不洩漏院所；全家可見、記在就診人自己的個人帳戶、或家庭設定開啟時才附院所名。 */
export function medicalExpenseNote(p: { facility: string | null; showFacility: boolean }): string {
  return p.showFacility && p.facility ? `醫療支出 ${p.facility}`.slice(0, 80) : '醫療支出';
}

export const MEDICAL_PAUSED_TEXT = '目前暫停影像辨識，單據已先加密存檔，標示為「待手動整理」。\n請到記帳簿的「醫療」頁，自己填就診日期、院所與金額即可。';

export function fieldLabel(f: UnverifiedField): string {
  return { visitDate: '就診日期', totalAmount: '總金額', selfPayAmount: '自付金額', nextVisitDate: '下次回診日', patient: '就診人' }[f];
}
