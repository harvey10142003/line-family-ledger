// 家庭醫療管理（12-20）：同意、上傳（原檔加密存放）、辨識整理、可見範圍、編輯、刪除、年度彙總、理賠清單、匯出、自動記帳。
//
// 權限：全部走 lib/access.ts 的 AccessScope（medicalLevel／assertMedicalReadable／assertMedicalWritable），看不到＝404。
// 原檔：AES-256-GCM 加密後放在 MedicalFile.data（purpose medical.file，綁檔案 id），沒有公開網址；讀取一律經驗權代理。
// 金鑰沒設（LEDGER_FIELD_KEY）＝整個醫療上傳 fail-closed（503），不退回明文。
// 送 Gemini：只走 ai/gemini.ts → gateway（binaryReason medical_document）；付費層旗標（GEMINI_IMAGE_RECOGNITION_ENABLED）沒開就
// 不送，文件標「待手動整理」。log 只記長度與類型，不記任何內容。
// 記帳：自付金額與就診日期都已確認，才自動記一筆「醫療」支出（recordTransaction 單一出口）；醫療紀錄是來源，
// 同一份文件最多一筆（expenseClaimed 條件更新搶權）；備註預設固定「醫療支出」（不寫院所），全家可見、記在就診人個人帳戶
// 或家庭設定開啟時才附院所名。就診人還沒同意（requestedPatientMemberId）不記帳、不送 AI，同意後才處理。
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { logger } from '../logger';
import { AccessError, type AccessScope } from '../lib/access';
import { decryptBytes, decryptField, encryptBytes, encryptField, fieldKeyStatus } from '../lib/field-crypto';
import { isImageRecognitionEnabled } from '../lib/privacy';
import { taipeiNoon, ymdTaipei } from '../lib/time-tw';
import {
  MEDICAL_ALLOWED_MIME,
  MEDICAL_MAX_FILE_BYTES,
  MEDICAL_MAX_PAGES,
  MEDICAL_NOTICE_VERSION,
  MEDICAL_TYPE_LABEL,
  medicalExpenseNote,
  annualSummary,
  claimChecklist,
  isMedicalDocType,
  isReceiptType,
  matchPatient,
  normalizeMedical,
  sniffMime,
  type MedicalDocTypeKey,
  type MedicalNorm,
  type UnverifiedField,
} from '../lib/medical';
import { writeAudit, recordAudit } from './audit';
import { appendMedicalConsentLog, type MedicalConsentChannel } from './medical-consent-log';
import { recordTransaction } from './transaction';
import { loadAccessScope } from './access';
import { resolveAccountId } from './account';
import { csvCell, csvNumberCell, csvRow } from '../lib/csv';

export type MedicalErrorCode =
  | 'consent_required'
  | 'patient_consent_required'
  | 'field_key_unavailable'
  | 'file_type'
  | 'file_too_large'
  | 'too_many_pages'
  | 'empty'
  | 'bad_field'
  | 'not_found'
  | 'amount_locked'
  | 'declaration_required';

export class MedicalError extends Error {
  constructor(public code: MedicalErrorCode, public status: 400 | 403 | 404 | 409 | 413 | 503, message?: string) {
    super(message ?? code);
  }
}

type Db = Prisma.TransactionClient | typeof prisma;

const num = (d: Prisma.Decimal | null | undefined): number | null => (d == null ? null : Number(d));

// ===== 同意 =====
export async function getMedicalConsent(memberId: string): Promise<{ granted: boolean; version: string | null; consentedAt: string | null }> {
  const c = await prisma.medicalConsent.findUnique({ where: { memberId } });
  const granted = !!c && !c.withdrawnAt && c.noticeVersion === MEDICAL_NOTICE_VERSION;
  return { granted, version: c?.noticeVersion ?? null, consentedAt: c && !c.withdrawnAt ? c.consentedAt.toISOString() : null };
}

export async function hasMedicalConsent(memberId: string): Promise<boolean> {
  return (await getMedicalConsent(memberId)).granted;
}

export interface ConsentEvidence {
  /** LIFF 路徑記 User-Agent（不記 IP） */
  userAgent?: string | null;
}

const logChannel = (c: 'LIFF' | 'LINE'): MedicalConsentChannel => (c === 'LIFF' ? 'liff' : 'line_postback');

/** 同意：MedicalConsent 只是現在狀態；證據寫進 MedicalConsentLog（append-only，含管道、版本、全文雜湊、勾選版本）。 */
export async function grantMedicalConsent(member: { id: string; familyId: string; lineUserId?: string }, version: unknown, channel: 'LIFF' | 'LINE', ev: ConsentEvidence = {}): Promise<void> {
  if (version !== MEDICAL_NOTICE_VERSION) throw new MedicalError('bad_field', 400, 'notice version mismatch');
  await prisma.$transaction(async (tx) => {
    await tx.medicalConsent.upsert({
      where: { memberId: member.id },
      create: { familyId: member.familyId, memberId: member.id, noticeVersion: MEDICAL_NOTICE_VERSION },
      update: { noticeVersion: MEDICAL_NOTICE_VERSION, consentedAt: new Date(), withdrawnAt: null },
    });
    await appendMedicalConsentLog(tx, member, { action: 'grant', channel: logChannel(channel), noticeVersion: MEDICAL_NOTICE_VERSION, userAgent: ev.userAgent });
    await writeAudit({ familyId: member.familyId, actorMemberId: member.id, channel, action: 'MEDICAL_CONSENT', targetType: 'PRIVACY', targetId: member.id, subjectMemberId: member.id, detail: { noticeVersion: MEDICAL_NOTICE_VERSION } }, tx);
  });
}

/** 停止使用醫療功能：之後不能上傳、辨識、提醒，也不能被登記成就診人；已存的單據保留，仍可查看、匯出、刪除（要刪請用 eraseMyMedical）。 */
export async function withdrawMedicalConsent(member: { id: string; familyId: string; lineUserId?: string }, channel: 'LIFF' | 'LINE', ev: ConsentEvidence = {}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.medicalConsent.updateMany({ where: { memberId: member.id, withdrawnAt: null }, data: { withdrawnAt: new Date() } });
    await appendMedicalConsentLog(tx, member, { action: 'withdraw', channel: logChannel(channel), noticeVersion: MEDICAL_NOTICE_VERSION, userAgent: ev.userAgent });
    await writeAudit({ familyId: member.familyId, actorMemberId: member.id, channel, action: 'MEDICAL_CONSENT_WITHDRAW', targetType: 'PRIVACY', targetId: member.id, subjectMemberId: member.id }, tx);
  });
}

/** 同家庭裡已同意醫療功能的成員 id。 */
export async function consentedMemberIds(familyId: string): Promise<Set<string>> {
  const rows = await prisma.medicalConsent.findMany({ where: { familyId, withdrawnAt: null, noticeVersion: MEDICAL_NOTICE_VERSION }, select: { memberId: true } });
  return new Set(rows.map((r) => r.memberId));
}

export function medicalAiAvailable(): boolean {
  return isImageRecognitionEnabled();
}

function ensureKey(): void {
  if (!fieldKeyStatus().ok) throw new MedicalError('field_key_unavailable', 503, 'field encryption key unavailable');
}

// ===== 家庭設定 =====
export async function getMedicalSettings(familyId: string): Promise<{ reminderEnabled: boolean; retentionYears: number | null; showFacilityInNote: boolean }> {
  const s = await prisma.medicalFamilySetting.findUnique({ where: { familyId } });
  return { reminderEnabled: s?.reminderEnabled ?? true, retentionYears: s?.retentionYears ?? null, showFacilityInNote: s?.showFacilityInNote ?? false };
}

export async function updateMedicalSettings(scope: AccessScope, role: string, body: { reminderEnabled?: unknown; retentionYears?: unknown; showFacilityInNote?: unknown }) {
  if (role !== 'OWNER') throw new AccessError(403, 'not_owner', 'only the family owner can change medical settings');
  const data: { reminderEnabled?: boolean; retentionYears?: number | null; showFacilityInNote?: boolean } = {};
  if (body.showFacilityInNote !== undefined) {
    if (typeof body.showFacilityInNote !== 'boolean') throw new MedicalError('bad_field', 400);
    data.showFacilityInNote = body.showFacilityInNote;
  }
  if (body.reminderEnabled !== undefined) {
    if (typeof body.reminderEnabled !== 'boolean') throw new MedicalError('bad_field', 400);
    data.reminderEnabled = body.reminderEnabled;
  }
  if (body.retentionYears !== undefined) {
    if (body.retentionYears === null) data.retentionYears = null;
    else if (typeof body.retentionYears === 'number' && Number.isInteger(body.retentionYears) && body.retentionYears >= 1 && body.retentionYears <= 30) data.retentionYears = body.retentionYears;
    else throw new MedicalError('bad_field', 400);
  }
  await prisma.medicalFamilySetting.upsert({ where: { familyId: scope.familyId }, create: { familyId: scope.familyId, ...data }, update: data });
  return getMedicalSettings(scope.familyId);
}

// ===== 成員與可見 =====
function visibleWhere(scope: AccessScope): Prisma.MedicalDocumentWhereInput {
  return { familyId: scope.familyId, OR: [{ uploaderMemberId: scope.memberId }, { patientMemberId: scope.memberId }, { visibility: 'FAMILY' }] };
}

type DocRow = Prisma.MedicalDocumentGetPayload<{ include: { files: { select: { id: true; mimeType: true; byteSize: true; sortOrder: true } } } }>;

async function loadReadable(scope: AccessScope, id: string): Promise<DocRow> {
  const doc = await prisma.medicalDocument.findFirst({
    where: { id, familyId: scope.familyId },
    include: { files: { select: { id: true, mimeType: true, byteSize: true, sortOrder: true }, orderBy: { sortOrder: 'asc' } } },
  });
  if (!doc) throw new AccessError(404, 'not_found', 'medical document not found');
  scope.assertMedicalReadable(doc);
  return doc;
}

async function loadWritable(scope: AccessScope, id: string): Promise<DocRow> {
  const doc = await loadReadable(scope, id);
  scope.assertMedicalWritable(doc);
  return doc;
}

async function memberNames(familyId: string): Promise<Map<string, string>> {
  const ms = await prisma.familyMember.findMany({ where: { familyId }, select: { id: true, displayName: true } });
  return new Map(ms.map((m) => [m.id, m.displayName]));
}

export interface MedicalDocView {
  id: string;
  docType: MedicalDocTypeKey;
  docTypeLabel: string;
  status: string;
  visibility: string;
  patientMemberId: string | null;
  patientName: string | null;
  requestedPatientMemberId: string | null;
  patientDeclined: boolean;
  uploaderMemberId: string;
  uploaderName: string | null;
  canEdit: boolean;
  visitDate: string | null;
  facility: string | null;
  department: string | null;
  doctor: string | null;
  totalAmount: number | null;
  selfPayAmount: number | null;
  coverage: string;
  nextVisitDate: string | null;
  unverified: string[];
  linkedTransactionId: string | null;
  pageCount: number;
  createdAt: string;
  // 詳情才有（解密）
  diagnosis?: string | null;
  medications?: string[];
  files?: { id: string; mimeType: string; byteSize: number }[];
}

const ymdOf = (d: Date | null): string | null => (d ? ymdTaipei(d) : null);

function toView(doc: DocRow, scope: AccessScope, names: Map<string, string>): MedicalDocView {
  return {
    id: doc.id,
    docType: doc.docType,
    docTypeLabel: MEDICAL_TYPE_LABEL[doc.docType],
    status: doc.status,
    visibility: doc.visibility,
    patientMemberId: doc.patientMemberId,
    patientName: doc.patientMemberId ? names.get(doc.patientMemberId) ?? '已離開的成員' : null,
    requestedPatientMemberId: doc.requestedPatientMemberId,
    patientDeclined: doc.patientDeclined,
    uploaderMemberId: doc.uploaderMemberId,
    uploaderName: names.get(doc.uploaderMemberId) ?? '已離開的成員',
    canEdit: scope.canWriteMedical(doc),
    visitDate: ymdOf(doc.visitDate),
    facility: doc.facility,
    department: doc.department,
    doctor: doc.doctor,
    totalAmount: num(doc.totalAmount),
    selfPayAmount: num(doc.selfPayAmount),
    coverage: doc.coverage,
    nextVisitDate: ymdOf(doc.nextVisitDate),
    unverified: doc.unverified,
    linkedTransactionId: doc.linkedTransactionId,
    pageCount: doc.files.length,
    createdAt: doc.createdAt.toISOString(),
  };
}

// 讀取稽核節流：同一個人同一種畫面 10 分鐘只記一次（LIFF 切頁會一直重抓）；單筆詳情與原檔每次都記
const listViewed = new Map<string, number>();
function listAuditDue(memberId: string, kind: string, now = Date.now()): boolean {
  const k = `${memberId}|${kind}`;
  const prev = listViewed.get(k);
  if (prev !== undefined && now - prev < 10 * 60 * 1000) return false;
  listViewed.set(k, now);
  if (listViewed.size > 2000) listViewed.clear();
  return true;
}

// ===== 列表與詳情 =====
export interface MedicalListFilter {
  patient?: string;
  type?: string;
  year?: number;
  facility?: string;
}

export async function listDocuments(scope: AccessScope, filter: MedicalListFilter = {}): Promise<MedicalDocView[]> {
  const and: Prisma.MedicalDocumentWhereInput[] = [visibleWhere(scope)];
  if (filter.patient) and.push({ patientMemberId: filter.patient });
  if (filter.type && isMedicalDocType(filter.type)) and.push({ docType: filter.type });
  if (filter.year && Number.isInteger(filter.year)) and.push({ visitDate: { gte: new Date(`${filter.year}-01-01T00:00:00+08:00`), lt: new Date(`${filter.year + 1}-01-01T00:00:00+08:00`) } });
  if (filter.facility) and.push({ facility: filter.facility });
  const docs = await prisma.medicalDocument.findMany({
    where: { AND: and },
    include: { files: { select: { id: true, mimeType: true, byteSize: true, sortOrder: true } } },
    orderBy: [{ visitDate: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
    take: 500,
  });
  const names = await memberNames(scope.familyId);
  const out = docs.filter((d) => scope.medicalLevel(d) === 'DETAIL').map((d) => toView(d, scope, names));
  if (listAuditDue(scope.memberId, 'list')) {
    await recordAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'VIEW_MEDICAL', targetType: 'MEDICAL_LIST', subjectMemberId: scope.memberId, detail: { count: out.length } });
  }
  return out;
}

export async function getDocument(scope: AccessScope, id: string, channel: 'LIFF' | 'LINE' = 'LIFF'): Promise<MedicalDocView> {
  const doc = await loadReadable(scope, id);
  const names = await memberNames(scope.familyId);
  const view = toView(doc, scope, names);
  view.files = doc.files.map((f) => ({ id: f.id, mimeType: f.mimeType, byteSize: f.byteSize }));
  try {
    view.diagnosis = doc.diagnosisEnc ? decryptField(doc.diagnosisEnc, { purpose: 'medical.diagnosis', recordId: doc.id }) : null;
    view.medications = doc.medicationsEnc ? (JSON.parse(decryptField(doc.medicationsEnc, { purpose: 'medical.medications', recordId: doc.id })) as string[]) : [];
  } catch {
    view.diagnosis = null;
    view.medications = [];
  }
  await writeAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel, action: 'VIEW_MEDICAL', targetType: 'MEDICAL_DOCUMENT', targetId: id, subjectMemberId: doc.patientMemberId ?? doc.uploaderMemberId });
  return view;
}

export async function getFileBytes(scope: AccessScope, docId: string, fileId: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const doc = await loadReadable(scope, docId);
  const f = await prisma.medicalFile.findFirst({ where: { id: fileId, documentId: docId } });
  if (!f) throw new AccessError(404, 'not_found', 'file not found');
  ensureKey();
  const bytes = decryptBytes(Buffer.from(f.data), { purpose: 'medical.file', recordId: f.id });
  await writeAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'VIEW_MEDICAL', targetType: 'MEDICAL_FILE', targetId: fileId, subjectMemberId: doc.patientMemberId ?? doc.uploaderMemberId, detail: { documentId: docId } });
  return { bytes, mimeType: f.mimeType };
}

// ===== 上傳 =====
export interface UploadFile {
  data: Buffer;
  mimeType?: string;
}

function checkFile(f: UploadFile): { data: Buffer; mimeType: (typeof MEDICAL_ALLOWED_MIME)[number] } {
  if (!f.data || f.data.length === 0) throw new MedicalError('empty', 400);
  if (f.data.length > MEDICAL_MAX_FILE_BYTES) throw new MedicalError('file_too_large', 413);
  const sniffed = sniffMime(f.data);
  if (!sniffed) throw new MedicalError('file_type', 400, 'only jpeg/png/webp/pdf are accepted');
  return { data: f.data, mimeType: sniffed }; // 以檔頭為準，不信宣稱的 Content-Type
}

export interface CreateResult {
  id: string;
  duplicateOf?: string;
  /** 指定的就診人還沒同意醫療功能：呼叫端要推播詢問本人 */
  patientConsentRequestedFor?: string;
}

export async function createDocument(params: {
  scope: AccessScope;
  uploader: { id: string; familyId: string };
  files: UploadFile[];
  source: 'LINE' | 'LIFF';
  patientMemberId?: string | null;
  docType?: MedicalDocTypeKey;
  /** 替家人上傳聲明（LIFF 上傳畫面必勾；寫進 MedicalConsentLog）。LINE 路徑在按鈕確認時另外記，這裡不傳。 */
  declaration?: { channel: MedicalConsentChannel; userAgent?: string | null };
}): Promise<CreateResult> {
  const { scope, uploader } = params;
  if (!(await hasMedicalConsent(uploader.id))) throw new MedicalError('consent_required', 403);
  ensureKey();
  if (params.files.length === 0) throw new MedicalError('empty', 400);
  if (params.files.length > MEDICAL_MAX_PAGES) throw new MedicalError('too_many_pages', 400);
  const checked = params.files.map(checkFile);

  // 就診人：本人直接設；別人要先看對方同意了沒（沒同意 → 先留空、記下請求，由呼叫端推播詢問本人）
  let patientMemberId: string | null = null;
  let requested: string | null = null;
  if (params.patientMemberId) {
    const target = await prisma.familyMember.findFirst({ where: { id: params.patientMemberId, familyId: uploader.familyId, isPlaceholder: false } });
    if (!target) throw new MedicalError('bad_field', 400, 'patient not in family');
    if (target.id === uploader.id || (await hasMedicalConsent(target.id))) patientMemberId = target.id;
    else requested = target.id;
  }

  // 同一份檔案重複上傳（同一個人看得到的範圍內）：不再建第二份，回既有的
  const hashes = checked.map((f) => createHash('sha256').update(f.data).digest('hex'));
  const dup = await prisma.medicalFile.findFirst({ where: { sha256: { in: hashes }, document: visibleWhere(scope) }, select: { documentId: true } });
  if (dup) return { id: dup.documentId, duplicateOf: dup.documentId };

  const docId = randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.medicalDocument.create({
      data: {
        id: docId,
        familyId: uploader.familyId,
        uploaderMemberId: uploader.id,
        patientMemberId,
        requestedPatientMemberId: requested,
        source: params.source,
        docType: params.docType ?? 'OTHER',
        status: 'PENDING_MANUAL',
        unverified: ['visitDate'],
      },
    });
    let order = 0;
    for (let i = 0; i < checked.length; i++) {
      const fid = randomUUID();
      await tx.medicalFile.create({
        data: { id: fid, documentId: docId, sortOrder: order++, mimeType: checked[i].mimeType, byteSize: checked[i].data.length, sha256: hashes[i], data: encryptBytes(checked[i].data, { purpose: 'medical.file', recordId: fid }) },
      });
    }
    if (params.declaration) await appendMedicalConsentLog(tx, uploader, { action: 'upload_declaration', channel: params.declaration.channel, noticeVersion: MEDICAL_NOTICE_VERSION, documentId: docId, userAgent: params.declaration.userAgent });
    await writeAudit({ familyId: uploader.familyId, actorMemberId: uploader.id, channel: params.source === 'LINE' ? 'LINE' : 'LIFF', action: 'CREATE', targetType: 'MEDICAL_DOCUMENT', targetId: docId, subjectMemberId: patientMemberId ?? uploader.id, detail: { pages: checked.length } }, tx);
  });
  return { id: docId, ...(requested ? { patientConsentRequestedFor: requested } : {}) };
}

/** 多頁文件補一頁（LIFF 一頁一個請求）。 */
export async function addPage(scope: AccessScope, docId: string, file: UploadFile): Promise<void> {
  const doc = await loadWritable(scope, docId);
  ensureKey();
  const f = checkFile(file);
  const count = await prisma.medicalFile.count({ where: { documentId: docId } });
  if (count >= MEDICAL_MAX_PAGES) throw new MedicalError('too_many_pages', 400);
  const fid = randomUUID();
  await prisma.medicalFile.create({
    data: { id: fid, documentId: docId, sortOrder: count, mimeType: f.mimeType, byteSize: f.data.length, sha256: createHash('sha256').update(f.data).digest('hex'), data: encryptBytes(f.data, { purpose: 'medical.file', recordId: fid }) },
  });
  await recordAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'EDIT', targetType: 'MEDICAL_DOCUMENT', targetId: doc.id, subjectMemberId: doc.patientMemberId ?? doc.uploaderMemberId, detail: { fields: ['page'] } });
}

// ===== 辨識整理 =====
export interface AnalyzeResult {
  aiSkipped: boolean;
  status: string;
  norm: MedicalNorm | null;
  booked: { transactionId: string; amount: number } | null;
  /** 辨識出的姓名對得到的成員還沒同意醫療功能：呼叫端要推播詢問本人 */
  patientConsentRequestedFor?: string;
  patientNeedsPick: boolean;
  /** 指定的就診人還沒同意：單據只加密存檔，不送 AI、不記帳，等本人同意後才整理 */
  waitingPatientConsent?: boolean;
}

async function realMembersWithNames(familyId: string) {
  const ms = await prisma.familyMember.findMany({ where: { familyId, isPlaceholder: false }, select: { id: true, displayName: true, legalNameEnc: true } });
  return ms.map((m) => {
    let legalName: string | null = null;
    if (m.legalNameEnc) {
      try {
        legalName = decryptField(m.legalNameEnc, { purpose: 'member.legalName', recordId: m.id });
      } catch {
        legalName = null; // 金鑰不可用就只比對顯示名稱
      }
    }
    return { id: m.id, displayName: m.displayName, legalName };
  });
}

export async function analyzeDocument(params: { docId: string; actorMemberId: string; scope: AccessScope }): Promise<AnalyzeResult> {
  const { scope } = params;
  const doc = await loadWritable(scope, params.docId);
  // 就診人是還沒同意的成年家人（或已拒絕）：不送 AI（那是他的醫療資料），只加密存檔，等本人同意
  if (doc.requestedPatientMemberId || doc.patientDeclined) {
    await prisma.medicalDocument.update({ where: { id: doc.id }, data: { status: 'PENDING_MANUAL' } });
    return { aiSkipped: true, status: 'PENDING_MANUAL', norm: null, booked: null, patientNeedsPick: false, waitingPatientConsent: !!doc.requestedPatientMemberId };
  }
  // 上傳者已停止使用醫療功能：不再送 AI（已存的單據仍可手動整理）
  if (!(await hasMedicalConsent(doc.uploaderMemberId))) {
    await prisma.medicalDocument.update({ where: { id: doc.id }, data: { status: 'PENDING_MANUAL' } });
    return { aiSkipped: true, status: 'PENDING_MANUAL', norm: null, booked: null, patientNeedsPick: !doc.patientMemberId };
  }
  if (!medicalAiAvailable()) {
    await prisma.medicalDocument.update({ where: { id: doc.id }, data: { status: 'PENDING_MANUAL' } });
    return { aiSkipped: true, status: 'PENDING_MANUAL', norm: null, booked: null, patientNeedsPick: !doc.patientMemberId };
  }
  ensureKey();
  const rows = await prisma.medicalFile.findMany({ where: { documentId: doc.id }, orderBy: { sortOrder: 'asc' } });
  const files = rows.map((r) => ({ data: decryptBytes(Buffer.from(r.data), { purpose: 'medical.file', recordId: r.id }), mimeType: r.mimeType }));
  const { parseMedicalDocument } = await import('../ai/gemini'); // 延遲載入：載入 Gemini 閘道才需要 GEMINI_API_KEY（路由結構測試不設環境變數）
  const raw = await parseMedicalDocument(files); // GeminiImageDisabledError 往上丟（呼叫端回暫停訊息）
  const norm = normalizeMedical(raw);
  if (!norm || !norm.isMedical) {
    await prisma.medicalDocument.update({ where: { id: doc.id }, data: { status: 'PENDING_MANUAL', aiSent: true } });
    return { aiSkipped: false, status: 'PENDING_MANUAL', norm: null, booked: null, patientNeedsPick: !doc.patientMemberId };
  }

  const unverified = new Set<UnverifiedField>(norm.unverified);
  // 就診人：上傳時已指定就照指定；沒有才用辨識出的姓名比對（原文要對得上成員）
  let patientMemberId = doc.patientMemberId;
  let requested = doc.requestedPatientMemberId;
  let consentFor: string | undefined;
  if (!patientMemberId && !requested) {
    const members = await realMembersWithNames(doc.familyId);
    const hit = matchPatient(norm.patientNameText, members);
    if (hit) {
      if (hit.id === doc.uploaderMemberId || (await hasMedicalConsent(hit.id))) patientMemberId = hit.id;
      else {
        requested = hit.id;
        consentFor = hit.id;
      }
    }
  }
  if (!patientMemberId) unverified.add('patient');

  const unv = [...unverified];
  const data: Prisma.MedicalDocumentUncheckedUpdateInput = {
    docType: norm.docType,
    patientMemberId,
    requestedPatientMemberId: requested,
    visitDate: norm.visitDate ? taipeiNoon(norm.visitDate) ?? null : null,
    facility: norm.facility,
    department: norm.department,
    doctor: norm.doctor,
    diagnosisEnc: norm.diagnosis ? encryptField(norm.diagnosis, { purpose: 'medical.diagnosis', recordId: doc.id }) : null,
    medicationsEnc: norm.medications.length ? encryptField(JSON.stringify(norm.medications), { purpose: 'medical.medications', recordId: doc.id }) : null,
    totalAmount: norm.totalAmount,
    selfPayAmount: norm.selfPayAmount,
    coverage: norm.coverage,
    nextVisitDate: norm.nextVisitDate ? taipeiNoon(norm.nextVisitDate) ?? null : null,
    nextVisitRemindedAt: null,
    unverified: unv,
    status: unv.length ? 'NEEDS_REVIEW' : 'READY',
    aiSent: true,
  };
  await prisma.medicalDocument.update({ where: { id: doc.id }, data });
  const booked = await maybeBookExpense(doc.id);
  return { aiSkipped: false, status: unv.length ? 'NEEDS_REVIEW' : 'READY', norm, booked, ...(consentFor ? { patientConsentRequestedFor: consentFor } : {}), patientNeedsPick: !patientMemberId };
}

// ===== 自動記帳 =====
/** 記帳備註：預設「醫療支出」；全家可見、記在就診人自己的個人帳戶、或家庭設定開啟時才附院所名。 */
export async function expenseNoteFor(doc: { familyId: string; facility: string | null; visibility: string; patientMemberId: string | null }, accountId: string | null): Promise<string> {
  const setting = await prisma.medicalFamilySetting.findUnique({ where: { familyId: doc.familyId }, select: { showFacilityInNote: true } });
  let personalOfPatient = false;
  if (accountId && doc.patientMemberId) {
    const acc = await prisma.account.findUnique({ where: { id: accountId }, select: { ownerMemberId: true } });
    personalOfPatient = !!acc?.ownerMemberId && acc.ownerMemberId === doc.patientMemberId;
  }
  return medicalExpenseNote({ facility: doc.facility, showFacility: !!setting?.showFacilityInNote || doc.visibility === 'FAMILY' || personalOfPatient });
}

/** 條件：是收據類、自付金額 > 0 且已確認、就診日期已確認、還沒記過。回記了哪一筆；不符合條件回 null。 */
export async function maybeBookExpense(docId: string): Promise<{ transactionId: string; amount: number } | null> {
  const doc = await prisma.medicalDocument.findUnique({ where: { id: docId } });
  if (!doc || doc.linkedTransactionId || doc.expenseClaimed) return null;
  if (doc.requestedPatientMemberId || doc.patientDeclined) return null; // 就診人還沒同意（或不同意）：不記帳，同意後才記
  const amount = num(doc.selfPayAmount);
  if (!isReceiptType(doc.docType) || amount === null || amount <= 0 || !doc.visitDate) return null;
  if (doc.unverified.includes('selfPayAmount') || doc.unverified.includes('visitDate')) return null;

  // 搶記帳權：條件更新只有一個請求拿得到（同一份文件不會因為重複辨識、重複編輯而入帳兩次）
  const claim = await prisma.medicalDocument.updateMany({ where: { id: docId, expenseClaimed: false, linkedTransactionId: null }, data: { expenseClaimed: true } });
  if (claim.count !== 1) return null;
  try {
    const scope = await loadAccessScope(doc.familyId, doc.uploaderMemberId);
    const accountId = await resolveAccountId(doc.familyId, null, scope);
    const note = await expenseNoteFor(doc, accountId);
    const tx = await recordTransaction({
      familyId: doc.familyId,
      memberId: doc.uploaderMemberId,
      parsed: { amount, type: 'EXPENSE', categoryName: '醫療', note },
      source: doc.source === 'LINE' ? 'PHOTO' : 'MANUAL', // 不新增列舉值（回退安全）；來源以 MedicalDocument.linkedTransactionId 為準
      paidAt: doc.visitDate,
      accountId,
    });
    await prisma.medicalDocument.update({ where: { id: docId }, data: { linkedTransactionId: tx.id } });
    await recordAudit({ familyId: doc.familyId, actorMemberId: doc.uploaderMemberId, channel: 'SYSTEM', action: 'CREATE', targetType: 'TRANSACTION', targetId: tx.id, subjectMemberId: doc.patientMemberId ?? doc.uploaderMemberId, detail: { from: 'medical', documentId: docId } });
    return { transactionId: tx.id, amount };
  } catch (err) {
    await prisma.medicalDocument.updateMany({ where: { id: docId, linkedTransactionId: null }, data: { expenseClaimed: false } });
    logger.error({ error: err instanceof Error ? err.name : typeof err, docId }, 'medical expense booking failed');
    return null;
  }
}

async function syncLinkedTransaction(doc: { id: string; familyId: string; linkedTransactionId: string | null; selfPayAmount: Prisma.Decimal | null; visitDate: Date | null; facility: string | null; visibility: string; patientMemberId: string | null }): Promise<void> {
  if (!doc.linkedTransactionId) return;
  const t = await prisma.transaction.findFirst({ where: { id: doc.linkedTransactionId, familyId: doc.familyId }, select: { accountId: true } });
  if (!t) return;
  const amount = num(doc.selfPayAmount);
  // 備註跟著可見範圍、就診人與設定同步（改成全家可見才附院所名；改回私人就拿掉）
  const note = await expenseNoteFor(doc, t.accountId);
  await prisma.transaction.updateMany({
    where: { id: doc.linkedTransactionId, familyId: doc.familyId },
    data: { note, ...(amount !== null && amount > 0 ? { amount } : {}), ...(doc.visitDate ? { paidAt: doc.visitDate } : {}) },
  });
}

// ===== 編輯 =====
const clean = (v: unknown, max: number): string | null => {
  if (v === null || v === '') return null;
  if (typeof v !== 'string') throw new MedicalError('bad_field', 400);
  return v.trim().slice(0, max) || null;
};

function amountField(v: unknown): number | null {
  if (v === null || v === '') return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10_000_000) throw new MedicalError('bad_field', 400);
  return Math.round(v * 100) / 100;
}

function dateField(v: unknown): Date | null {
  if (v === null || v === '') return null;
  const d = taipeiNoon(v);
  if (!d) throw new MedicalError('bad_field', 400);
  return d;
}

export async function updateDocument(scope: AccessScope, id: string, body: Record<string, unknown>): Promise<{ doc: MedicalDocView; booked: { transactionId: string; amount: number } | null; patientConsentRequestedFor?: string }> {
  const doc = await loadWritable(scope, id);
  const data: Prisma.MedicalDocumentUncheckedUpdateInput = {};
  const unverified = new Set<string>(doc.unverified);
  const fields: string[] = [];
  let consentFor: string | undefined;

  if ('docType' in body) {
    if (!isMedicalDocType(body.docType)) throw new MedicalError('bad_field', 400);
    data.docType = body.docType;
    fields.push('docType');
  }
  if ('facility' in body) { data.facility = clean(body.facility, 80); fields.push('facility'); }
  if ('department' in body) { data.department = clean(body.department, 40); fields.push('department'); }
  if ('doctor' in body) { data.doctor = clean(body.doctor, 40); fields.push('doctor'); }
  if ('visitDate' in body) {
    data.visitDate = dateField(body.visitDate);
    if (data.visitDate) unverified.delete('visitDate'); else unverified.add('visitDate');
    fields.push('visitDate');
  }
  if ('nextVisitDate' in body) {
    data.nextVisitDate = dateField(body.nextVisitDate);
    data.nextVisitRemindedAt = null;
    unverified.delete('nextVisitDate');
    fields.push('nextVisitDate');
  }
  if ('totalAmount' in body) {
    data.totalAmount = amountField(body.totalAmount);
    if (data.totalAmount !== null) unverified.delete('totalAmount');
    fields.push('totalAmount');
  }
  if ('selfPayAmount' in body) {
    const a = amountField(body.selfPayAmount);
    if (a === null && doc.linkedTransactionId) throw new MedicalError('amount_locked', 409, 'amount is linked to a ledger transaction; delete the transaction or set a new amount');
    data.selfPayAmount = a;
    if (a !== null) unverified.delete('selfPayAmount'); else unverified.add('selfPayAmount');
    fields.push('selfPayAmount');
  }
  if ('coverage' in body) {
    if (!['NHI', 'SELF_PAY', 'MIXED', 'UNKNOWN'].includes(String(body.coverage))) throw new MedicalError('bad_field', 400);
    data.coverage = body.coverage as 'NHI' | 'SELF_PAY' | 'MIXED' | 'UNKNOWN';
    fields.push('coverage');
  }
  if ('diagnosis' in body) {
    const t = clean(body.diagnosis, 600);
    data.diagnosisEnc = t ? encryptField(t, { purpose: 'medical.diagnosis', recordId: doc.id }) : null;
    fields.push('diagnosis');
  }
  if ('medications' in body) {
    if (!Array.isArray(body.medications)) throw new MedicalError('bad_field', 400);
    const m = body.medications.map((x) => clean(x, 80)).filter((x): x is string => !!x).slice(0, 60);
    data.medicationsEnc = m.length ? encryptField(JSON.stringify(m), { purpose: 'medical.medications', recordId: doc.id }) : null;
    fields.push('medications');
  }
  let permChanged = false;
  if ('visibility' in body) {
    if (body.visibility !== 'PRIVATE' && body.visibility !== 'FAMILY') throw new MedicalError('bad_field', 400);
    permChanged = body.visibility !== doc.visibility;
    data.visibility = body.visibility;
  }
  if ('patientMemberId' in body) {
    const pid = body.patientMemberId;
    if (pid === null || pid === '') {
      data.patientMemberId = null;
      data.requestedPatientMemberId = null;
      data.patientDeclined = false;
      unverified.add('patient');
    } else if (typeof pid === 'string') {
      const target = await prisma.familyMember.findFirst({ where: { id: pid, familyId: scope.familyId, isPlaceholder: false } });
      if (!target) throw new MedicalError('bad_field', 400);
      if (target.id === scope.memberId || (await hasMedicalConsent(target.id))) {
        data.patientMemberId = target.id;
        data.requestedPatientMemberId = null;
        data.patientDeclined = false;
        unverified.delete('patient');
      } else {
        // 對方還沒同意：不登記，先問本人
        data.requestedPatientMemberId = target.id;
        data.patientDeclined = false;
        consentFor = target.id;
      }
    } else throw new MedicalError('bad_field', 400);
    permChanged = true;
    fields.push('patient');
  }

  data.unverified = [...unverified];
  // 狀態：有待確認 → NEEDS_REVIEW；都確認 → READY（原本是待手動整理但使用者補了欄位也算整理過）
  data.status = unverified.size ? 'NEEDS_REVIEW' : 'READY';

  const updated = await prisma.medicalDocument.update({ where: { id }, data, include: { files: { select: { id: true, mimeType: true, byteSize: true, sortOrder: true } } } });
  await writeAudit({
    familyId: scope.familyId,
    actorMemberId: scope.memberId,
    channel: 'LIFF',
    action: permChanged ? 'PERMISSION_CHANGE' : 'EDIT',
    targetType: 'MEDICAL_DOCUMENT',
    targetId: id,
    subjectMemberId: updated.patientMemberId ?? updated.uploaderMemberId,
    detail: { fields, ...(permChanged ? { visibilityAfter: updated.visibility } : {}) },
  });
  await syncLinkedTransaction(updated);
  const booked = updated.linkedTransactionId ? null : await maybeBookExpense(id);
  const fresh = await loadReadable(scope, id);
  return { doc: toView(fresh, scope, await memberNames(scope.familyId)), booked, ...(consentFor ? { patientConsentRequestedFor: consentFor } : {}) };
}

/**
 * 被指定為就診人的本人回覆（LINE 按鈕）。
 * 同意：先寫醫療同意與證據，再登記為就診人；之前因為沒同意而沒送 AI、沒記帳的，現在補整理與記帳。
 * 不同意：不登記，單據標「就診人不同意登記」（只有上傳者看得到），呼叫端要通知上傳者（不含醫療內容）。
 */
export async function answerPatientRequest(member: { id: string; familyId: string; lineUserId?: string }, docId: string, accept: boolean): Promise<'ok' | 'declined' | 'gone'> {
  const doc = await prisma.medicalDocument.findFirst({ where: { id: docId, familyId: member.familyId, requestedPatientMemberId: member.id } });
  if (!doc) return 'gone';
  if (!accept) {
    await prisma.$transaction(async (tx) => {
      await tx.medicalDocument.update({ where: { id: docId }, data: { requestedPatientMemberId: null, patientDeclined: true } });
      await appendMedicalConsentLog(tx, member, { action: 'patient_decline', channel: 'line_postback', noticeVersion: MEDICAL_NOTICE_VERSION, documentId: docId });
      await writeAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'EDIT', targetType: 'MEDICAL_DOCUMENT', targetId: docId, subjectMemberId: member.id, detail: { fields: ['patientDeclined'] } }, tx);
    });
    return 'declined';
  }
  await grantMedicalConsent(member, MEDICAL_NOTICE_VERSION, 'LINE');
  const unv = doc.unverified.filter((x) => x !== 'patient');
  await prisma.$transaction(async (tx) => {
    await tx.medicalDocument.update({ where: { id: docId }, data: { patientMemberId: member.id, requestedPatientMemberId: null, patientDeclined: false, unverified: unv, status: unv.length ? 'NEEDS_REVIEW' : 'READY' } });
    await appendMedicalConsentLog(tx, member, { action: 'patient_accept', channel: 'line_postback', noticeVersion: MEDICAL_NOTICE_VERSION, documentId: docId });
  });
  // 本人同意了：補整理（還沒送過 AI 才送）與記帳。失敗不影響同意本身，單據留在待手動整理
  try {
    if (!doc.aiSent && medicalAiAvailable()) {
      const scope = await loadAccessScope(doc.familyId, doc.uploaderMemberId);
      await analyzeDocument({ docId, actorMemberId: doc.uploaderMemberId, scope });
    } else {
      await maybeBookExpense(docId);
    }
  } catch (err) {
    logger.error({ error: err instanceof Error ? err.name : typeof err, docId }, 'medical post-consent analyze failed');
  }
  return 'ok';
}

// ===== 刪除 =====
export async function deleteDocument(scope: AccessScope, id: string, opts: { deleteTransaction?: boolean } = {}): Promise<{ deletedTransaction: boolean }> {
  const doc = await loadWritable(scope, id);
  let deletedTx = false;
  await prisma.$transaction(async (tx) => {
    if (opts.deleteTransaction && doc.linkedTransactionId) {
      const t = await tx.transaction.findFirst({ where: { id: doc.linkedTransactionId, familyId: scope.familyId }, select: { accountId: true, creditCardId: true } });
      if (t && scope.canWriteTx(t)) {
        await tx.transaction.deleteMany({ where: { id: doc.linkedTransactionId, familyId: scope.familyId } });
        deletedTx = true;
      }
    }
    await tx.medicalDocument.delete({ where: { id } }); // 檔案連帶刪除
    await writeAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'DELETE', targetType: 'MEDICAL_DOCUMENT', targetId: id, subjectMemberId: doc.patientMemberId ?? doc.uploaderMemberId, detail: { pages: doc.files.length, transactionDeleted: deletedTx } }, tx);
  });
  return { deletedTransaction: deletedTx };
}

// ===== 彙總、理賠、匯出 =====
export async function getYearSummary(scope: AccessScope, year: number, patient?: string) {
  const docs = await prisma.medicalDocument.findMany({ where: { AND: [visibleWhere(scope), ...(patient ? [{ patientMemberId: patient }] : [])] }, select: { id: true, uploaderMemberId: true, patientMemberId: true, visibility: true, docType: true, visitDate: true, facility: true, totalAmount: true, selfPayAmount: true, unverified: true } });
  const sum = annualSummary(
    docs.filter((d) => scope.medicalLevel(d) === 'DETAIL').map((d) => ({ id: d.id, patientMemberId: d.patientMemberId, docType: d.docType, visitDate: ymdOf(d.visitDate), facility: d.facility, totalAmount: num(d.totalAmount), selfPayAmount: num(d.selfPayAmount), unverified: d.unverified })),
    year,
  );
  const names = await memberNames(scope.familyId);
  if (listAuditDue(scope.memberId, `summary${year}`)) await recordAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'VIEW_MEDICAL', targetType: 'MEDICAL_LIST', subjectMemberId: scope.memberId, detail: { kind: 'summary', year } });
  return { ...sum, byPatient: sum.byPatient.map((p) => ({ ...p, patientName: p.patientMemberId ? names.get(p.patientMemberId) ?? '已離開的成員' : '就診人未確認' })) };
}

export async function getClaimChecklist(scope: AccessScope) {
  const docs = await prisma.medicalDocument.findMany({ where: visibleWhere(scope), select: { id: true, uploaderMemberId: true, patientMemberId: true, visibility: true, docType: true, visitDate: true, facility: true } });
  const visits = claimChecklist(docs.filter((d) => scope.medicalLevel(d) === 'DETAIL').map((d) => ({ id: d.id, patientMemberId: d.patientMemberId, docType: d.docType, visitDate: ymdOf(d.visitDate), facility: d.facility })));
  const names = await memberNames(scope.familyId);
  if (listAuditDue(scope.memberId, 'claims')) await recordAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'VIEW_MEDICAL', targetType: 'MEDICAL_LIST', subjectMemberId: scope.memberId, detail: { kind: 'claims' } });
  return visits.map((v) => ({ ...v, patientName: v.patientMemberId ? names.get(v.patientMemberId) ?? '已離開的成員' : '就診人未確認' }));
}

/** 匯出（CSV）：只含看得到的文件、不含診斷與藥品。每次都寫稽核，寫不進就不匯出。 */
export async function exportCsv(scope: AccessScope, year?: number): Promise<string> {
  const list = await prisma.medicalDocument.findMany({
    where: { AND: [visibleWhere(scope), ...(year ? [{ visitDate: { gte: new Date(`${year}-01-01T00:00:00+08:00`), lt: new Date(`${year + 1}-01-01T00:00:00+08:00`) } }] : [])] },
    orderBy: { visitDate: 'asc' },
  });
  const visible = list.filter((d) => scope.medicalLevel(d) === 'DETAIL');
  const names = await memberNames(scope.familyId);
  await writeAudit({ familyId: scope.familyId, actorMemberId: scope.memberId, channel: 'LIFF', action: 'EXPORT_MEDICAL', targetType: 'EXPORT', subjectMemberId: scope.memberId, detail: { count: visible.length, ...(year ? { year } : {}) } });
  const header = ['就診日期', '就診人', '類型', '院所', '科別', '總金額', '自付金額', '健保或自費', '待確認欄位'];
  const lines = visible.map((d) =>
    [
      csvCell(ymdOf(d.visitDate) ?? ''),
      csvCell(d.patientMemberId ? names.get(d.patientMemberId) ?? '已離開的成員' : ''),
      csvCell(MEDICAL_TYPE_LABEL[d.docType]),
      csvCell(d.facility ?? ''),
      csvCell(d.department ?? ''),
      csvNumberCell(num(d.totalAmount)),
      csvNumberCell(num(d.selfPayAmount)),
      csvCell(d.coverage),
      csvCell(d.unverified.join('|')),
    ].join(','),
  );
  return '\uFEFF' + [csvRow(header), ...lines].join('\r\n');
}

// ===== 自助刪除、保存期限 =====
/**
 * 清掉某位成員的醫療資料（離開家庭、撤回後刪除都走這裡，在呼叫端的交易內）：
 * - 我上傳、就診人是另一位成員的：改由就診人保管（那是他的醫療資料），我的上傳身分移交給他。
 * - 我是就診人的、其餘我上傳的：整份刪除（檔案連帶）。
 * - 別人指定我為就診人但我還沒回覆的：清掉請求。
 * 同意紀錄由呼叫端決定要不要一起刪。
 */
export async function eraseMemberMedical(tx: Prisma.TransactionClient, familyId: string, memberId: string): Promise<{ deleted: number; handedOver: number }> {
  const handedOver = await tx.$executeRaw`UPDATE "MedicalDocument" SET "uploaderMemberId" = "patientMemberId" WHERE "familyId" = ${familyId} AND "uploaderMemberId" = ${memberId} AND "patientMemberId" IS NOT NULL AND "patientMemberId" <> ${memberId}`;
  await tx.medicalDocument.updateMany({ where: { familyId, requestedPatientMemberId: memberId }, data: { requestedPatientMemberId: null } });
  const gone = { familyId, OR: [{ patientMemberId: memberId }, { uploaderMemberId: memberId }] };
  // 共同帳裡自動記的那筆支出保留（金額、日期、分類），但備註（院所名）清掉：那是這個人的醫療資訊
  const linked = (await tx.medicalDocument.findMany({ where: { ...gone, linkedTransactionId: { not: null } }, select: { linkedTransactionId: true } })).map((d) => d.linkedTransactionId as string);
  if (linked.length) await tx.transaction.updateMany({ where: { id: { in: linked }, familyId }, data: { note: null } });
  const del = await tx.medicalDocument.deleteMany({ where: gone });
  return { deleted: del.count, handedOver: Number(handedOver) };
}

/** 成員自己按「撤回並刪除我的醫療資料」。 */
export async function eraseMyMedical(member: { id: string; familyId: string; lineUserId?: string }, ev: ConsentEvidence = {}): Promise<{ deleted: number; handedOver: number }> {
  return prisma.$transaction(async (tx) => {
    const r = await eraseMemberMedical(tx, member.familyId, member.id);
    await tx.medicalConsent.updateMany({ where: { memberId: member.id, withdrawnAt: null }, data: { withdrawnAt: new Date() } });
    await appendMedicalConsentLog(tx, member, { action: 'withdraw_erase', channel: 'liff', noticeVersion: MEDICAL_NOTICE_VERSION, userAgent: ev.userAgent });
    await writeAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LIFF', action: 'MEDICAL_ERASE', targetType: 'PRIVACY', targetId: member.id, subjectMemberId: member.id, detail: { deleted: r.deleted, handedOver: r.handedOver } }, tx);
    return r;
  });
}

/** 保存期限：家庭設定了 retentionYears，就把就診日期（沒有就用上傳日）超過年限的文件整份刪掉。 */
export async function purgeExpiredMedical(opts: { now?: Date; dryRun?: boolean } = {}): Promise<{ expired: number; deleted: number }> {
  const now = opts.now ?? new Date();
  const settings = await prisma.medicalFamilySetting.findMany({ where: { retentionYears: { not: null } } });
  let expired = 0;
  let deleted = 0;
  for (const s of settings) {
    const cutoff = new Date(now.getTime());
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - (s.retentionYears as number));
    const where: Prisma.MedicalDocumentWhereInput = { familyId: s.familyId, OR: [{ visitDate: { lt: cutoff } }, { visitDate: null, createdAt: { lt: cutoff } }] };
    const n = await prisma.medicalDocument.count({ where });
    expired += n;
    if (n === 0 || opts.dryRun) continue;
    await prisma.$transaction(async (tx) => {
      const r = await tx.medicalDocument.deleteMany({ where });
      deleted += r.count;
      await writeAudit({ familyId: s.familyId, actorMemberId: null, channel: 'SYSTEM', action: 'MEDICAL_ERASE', targetType: 'MEDICAL_LIST', detail: { deleted: r.count, retentionYears: s.retentionYears as number } }, tx);
    });
  }
  return { expired, deleted };
}
