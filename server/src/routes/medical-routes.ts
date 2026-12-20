// /api/liff/medical/*（12-20）。由 liff.buildLiffRouter 在 requireMember 之後呼叫，所以每支都已經有 AccessScope。
// 看不到的文件一律 404；沒同意醫療功能不能上傳、不能被登記；原檔經驗權代理讀取（no-store、不給公開網址）。
import express, { type Response, type Router } from 'express';
import type { Family, FamilyMember } from '@prisma/client';
import type { AccessScope } from '../lib/access';
import { prisma } from '../prisma';
import { logger } from '../logger';
import { MEDICAL_ALLOWED_MIME, MEDICAL_DOC_TYPES, MEDICAL_MAX_FILE_BYTES, MEDICAL_NOTICE_VERSION, MEDICAL_TYPE_LABEL } from '../lib/medical';
import {
  MedicalError,
  addPage,
  analyzeDocument,
  createDocument,
  deleteDocument,
  eraseMyMedical,
  exportCsv,
  getClaimChecklist,
  getDocument,
  getFileBytes,
  getMedicalConsent,
  getMedicalSettings,
  getYearSummary,
  grantMedicalConsent,
  listDocuments,
  medicalAiAvailable,
  updateDocument,
  updateMedicalSettings,
  consentedMemberIds,
  withdrawMedicalConsent,
} from '../services/medical';
import { fieldKeyStatus } from '../lib/field-crypto';
import { CSV_CONTENT_TYPE } from '../lib/csv';

type LiffCtx = { member: FamilyMember & { family: Family }; scope: AccessScope };

const rawFile = express.raw({ type: [...MEDICAL_ALLOWED_MIME, 'application/octet-stream'], limit: MEDICAL_MAX_FILE_BYTES + 1024 });

// 延遲載入：LINE 用戶端要 LINE_CHANNEL_SECRET 等環境變數，路由結構測試不設
async function askPatientConsent(uploader: { displayName: string }, patientMemberId: string, docId: string): Promise<void> {
  const m = await import('../line/handlers/medical');
  await m.askPatientConsent(uploader, patientMemberId, docId);
}

export function registerMedicalRoutes(r: Router, ctx: (res: Response) => LiffCtx, fail: (res: Response, err: unknown) => unknown): void {
  const medFail = (res: Response, err: unknown) => {
    if (err instanceof MedicalError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err instanceof Error && err.name === 'GeminiImageDisabledError') return res.status(503).json({ error: 'image recognition paused', code: 'ai_paused' });
    return fail(res, err);
  };
  const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

  r.get('/medical/status', async (_req, res) => {
    noStore(res);
    const { member } = ctx(res);
    const [consent, settings, ids, members] = await Promise.all([
      getMedicalConsent(member.id),
      getMedicalSettings(member.familyId),
      consentedMemberIds(member.familyId),
      prisma.familyMember.findMany({ where: { familyId: member.familyId, isPlaceholder: false }, select: { id: true, displayName: true }, orderBy: { joinedAt: 'asc' } }),
    ]);
    return res.json({
      noticeVersion: MEDICAL_NOTICE_VERSION,
      consent,
      settings,
      isOwner: member.role === 'OWNER',
      ai: { available: medicalAiAvailable() },
      keyReady: fieldKeyStatus().ok,
      types: MEDICAL_DOC_TYPES.map((k) => ({ key: k, label: MEDICAL_TYPE_LABEL[k] })),
      members: members.map((m) => ({ id: m.id, name: m.displayName, consented: ids.has(m.id), isMe: m.id === member.id })),
    });
  });

  r.post('/medical/consent', async (req, res) => {
    const { member } = ctx(res);
    try {
      await grantMedicalConsent(member, (req.body ?? {}).version, 'LIFF', { userAgent: req.get('user-agent') });
      return res.json({ ok: true, consent: await getMedicalConsent(member.id) });
    } catch (err) {
      return medFail(res, err);
    }
  });

  // 撤回同意；eraseData=true 時一併刪除我的醫療資料（我是就診人的、我上傳的；就診人是別人的改由對方保管）
  r.post('/medical/consent/withdraw', async (req, res) => {
    const { member } = ctx(res);
    try {
      if ((req.body ?? {}).eraseData === true) return res.json({ ok: true, ...(await eraseMyMedical(member, { userAgent: req.get('user-agent') })) });
      await withdrawMedicalConsent(member, 'LIFF', { userAgent: req.get('user-agent') });
      return res.json({ ok: true });
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.put('/medical/settings', async (req, res) => {
    const { member, scope } = ctx(res);
    try {
      return res.json(await updateMedicalSettings(scope, member.role, req.body ?? {}));
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.get('/medical/documents', async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    const q = req.query;
    const year = typeof q.year === 'string' && /^\d{4}$/.test(q.year) ? Number(q.year) : undefined;
    return res.json({
      documents: await listDocuments(scope, {
        patient: typeof q.patient === 'string' ? q.patient : undefined,
        type: typeof q.type === 'string' ? q.type : undefined,
        year,
        facility: typeof q.facility === 'string' ? q.facility : undefined,
      }),
    });
  });

  // 上傳第一頁（body＝檔案原始位元組，Content-Type 為圖片或 PDF）。?patientMemberId=
  r.post('/medical/documents', rawFile, async (req, res) => {
    noStore(res);
    const { member, scope } = ctx(res);
    try {
      const body = req.body as Buffer;
      const pid = typeof req.query.patientMemberId === 'string' && req.query.patientMemberId ? req.query.patientMemberId : null;
      // 替家人上傳聲明（法務 M3）：沒勾（declared=1）不收；聲明寫進同意證據
      if (req.query.declared !== '1') throw new MedicalError('declaration_required', 400, 'upload declaration required');
      const created = await createDocument({ scope, uploader: member, files: [{ data: Buffer.isBuffer(body) ? body : Buffer.alloc(0) }], source: 'LIFF', patientMemberId: pid, declaration: { channel: 'liff', userAgent: req.get('user-agent') } });
      if (created.patientConsentRequestedFor) await askPatientConsent(member, created.patientConsentRequestedFor, created.id);
      return res.status(created.duplicateOf ? 200 : 201).json(created);
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.post('/medical/documents/:id/pages', rawFile, async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    try {
      const body = req.body as Buffer;
      await addPage(scope, req.params.id, { data: Buffer.isBuffer(body) ? body : Buffer.alloc(0) });
      return res.status(201).json({ ok: true });
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.post('/medical/documents/:id/analyze', async (req, res) => {
    noStore(res);
    const { member, scope } = ctx(res);
    try {
      const r2 = await analyzeDocument({ docId: req.params.id, actorMemberId: member.id, scope });
      if (r2.patientConsentRequestedFor) await askPatientConsent(member, r2.patientConsentRequestedFor, req.params.id);
      return res.json({ aiSkipped: r2.aiSkipped, waitingPatientConsent: !!r2.waitingPatientConsent, status: r2.status, booked: r2.booked, document: await getDocument(scope, req.params.id) });
    } catch (err) {
      logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical analyze route failed');
      return medFail(res, err);
    }
  });

  // 固定路徑要放在 :id 之前
  r.get('/medical/summary', async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    const year = typeof req.query.year === 'string' && /^\d{4}$/.test(req.query.year) ? Number(req.query.year) : new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
    return res.json(await getYearSummary(scope, year, typeof req.query.patient === 'string' ? req.query.patient : undefined));
  });

  r.get('/medical/claims', async (_req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    return res.json({ visits: await getClaimChecklist(scope) });
  });

  r.get('/medical/export', async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    const year = typeof req.query.year === 'string' && /^\d{4}$/.test(req.query.year) ? Number(req.query.year) : undefined;
    try {
      const csv = await exportCsv(scope, year); // 稽核寫不進就丟錯，不匯出
      res.setHeader('Content-Type', CSV_CONTENT_TYPE);
      res.setHeader('Content-Disposition', `attachment; filename="medical-${year ?? 'all'}.csv"`);
      return res.send(csv);
    } catch (err) {
      logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical export failed');
      return res.status(503).json({ error: 'export unavailable' });
    }
  });

  r.get('/medical/documents/:id', async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    try {
      return res.json(await getDocument(scope, req.params.id));
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.patch('/medical/documents/:id', async (req, res) => {
    noStore(res);
    const { member, scope } = ctx(res);
    try {
      const out = await updateDocument(scope, req.params.id, req.body ?? {});
      if (out.patientConsentRequestedFor) await askPatientConsent(member, out.patientConsentRequestedFor, req.params.id);
      return res.json(out);
    } catch (err) {
      return medFail(res, err);
    }
  });

  // ?deleteTransaction=1：連同自動記的那筆支出一起刪；預設保留支出
  r.delete('/medical/documents/:id', async (req, res) => {
    noStore(res);
    const { scope } = ctx(res);
    try {
      return res.json({ ok: true, ...(await deleteDocument(scope, req.params.id, { deleteTransaction: req.query.deleteTransaction === '1' })) });
    } catch (err) {
      return medFail(res, err);
    }
  });

  r.get('/medical/documents/:id/files/:fileId', async (req, res) => {
    const { scope } = ctx(res);
    try {
      const f = await getFileBytes(scope, req.params.id, req.params.fileId);
      res.setHeader('Content-Type', f.mimeType);
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'inline');
      return res.send(f.bytes);
    } catch (err) {
      return medFail(res, err);
    }
  });
}
