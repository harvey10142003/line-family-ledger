// LINE 聊天室的醫療單據流程（12-20）。給家人看的訊息，可以有 emoji。
//
// 入口：
// 1. 文字「醫療」或「看病」開頭 → 設 10 分鐘的指定（下一張圖片或 PDF 直接當醫療單據；說明文字裡有成員名字就當就診人）。
// 2. 圖片／PDF：先由 Gemini 判斷是消費收據還是醫療單據（醫療走這裡，消費照舊）；判斷不出來用 Quick Reply 問一次。
//    省成本與保護隱私：全家沒有任何人同意過醫療功能、或影像辨識（付費層）沒開時，不做判斷，直接走舊流程。
// 3. 沒同意醫療功能的成員傳醫療單據：先出同意卡（不存檔、不辨識），按同意後才處理（重新向 LINE 取原檔）。
// 狀態不放記憶體（除了 10 分鐘的指定）：判斷不出來的按鈕、同意按鈕都帶 LINE messageId，按下去再取檔。
import { lineClient, lineBlobClient } from '../client';
import { prisma } from '../../prisma';
import { logger } from '../../logger';
import { loadAccessScope } from '../../services/access';
import { GeminiImageDisabledError } from '../../ai/gemini-gateway';
import { classifyDocumentKind } from '../../ai/gemini';
import {
  MedicalError,
  analyzeDocument,
  answerPatientRequest,
  consentedMemberIds,
  createDocument,
  grantMedicalConsent,
  hasMedicalConsent,
  medicalAiAvailable,
} from '../../services/medical';
import { appendMedicalConsentLog, hasUploadDeclaration } from '../../services/medical-consent-log';
import {
  MEDICAL_NOTICE_VERSION,
  MEDICAL_PAUSED_TEXT,
  MEDICAL_TYPE_LABEL,
  COVERAGE_LABEL,
  fieldLabel,
  medicalConsentPromptText,
  medicalHintFromText,
  patientConsentRequestText,
  patientDeclinedNoticeText,
  uploadDeclarationPromptText,
  sniffMime,
  type MedicalNorm,
  type UnverifiedField,
} from '../../lib/medical';
import { config } from '../../config';
import { buildQuickFixReply } from './quick-fix';

type Member = { id: string; familyId: string; lineUserId: string; displayName: string; family: { name: string } };
type Reply = Parameters<typeof lineClient.replyMessage>[0]['messages'];

const HINT_MS = 10 * 60 * 1000;
const hints = new Map<string, { until: number; rest: string }>();

export function setMedicalHint(userId: string, rest: string, now = Date.now()): void {
  hints.set(userId, { until: now + HINT_MS, rest });
  if (hints.size > 1000) for (const [k, v] of hints) if (v.until < now) hints.delete(k);
}

function takeHint(userId: string, now = Date.now()): { rest: string } | null {
  const h = hints.get(userId);
  if (!h) return null;
  hints.delete(userId);
  return h.until >= now ? { rest: h.rest } : null;
}

export function hasMedicalHint(userId: string, now = Date.now()): boolean {
  const h = hints.get(userId);
  return !!h && h.until >= now;
}

const ntd = (n: number) => `$${n.toLocaleString('en-US')}`;
const liffUrl = () => `https://liff.line.me/${config.line.liffId}`;

const reply = (replyToken: string, messages: Reply) => lineClient.replyMessage({ replyToken, messages });
const textMsg = (text: string, quickReply?: any) => ({ type: 'text' as const, text, ...(quickReply ? { quickReply } : {}) });
const qr = (items: { label: string; data: string; displayText?: string }[]) => ({
  items: items.map((i) => ({ type: 'action' as const, action: { type: 'postback' as const, label: i.label.slice(0, 20), data: i.data, displayText: i.displayText ?? i.label } })),
});

async function fetchBuffer(messageId: string): Promise<Buffer> {
  const stream = await lineBlobClient.getMessageContent(messageId);
  const chunks: Buffer[] = [];
  for await (const c of stream as unknown as NodeJS.ReadableStream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as unknown as Uint8Array));
  return Buffer.concat(chunks);
}

// ---------- 文字入口 ----------
export async function handleMedicalText(member: Member, replyToken: string, text: string): Promise<boolean> {
  const h = medicalHintFromText(text);
  if (!h) return false;
  if (!(await hasMedicalConsent(member.id))) {
    setMedicalHint(member.lineUserId, h.rest);
    await reply(replyToken, [textMsg(medicalConsentPromptText(), consentButtons(''))]);
    return true;
  }
  setMedicalHint(member.lineUserId, h.rest);
  if (!(await hasUploadDeclaration(member.id))) {
    await reply(replyToken, [textMsg(uploadDeclarationPromptText(), declarationButtons('', h.rest))]);
    return true;
  }
  await reply(replyToken, [textMsg('好，請把醫療單據的照片或 PDF 傳給我（10 分鐘內）。\n我會加密存檔、整理成就醫紀錄；有金額的收據也會同時記進記帳。')]);
  return true;
}

function consentButtons(messageId: string) {
  return qr([
    { label: '我同意使用醫療功能', data: `action=med_consent&v=${MEDICAL_NOTICE_VERSION}&m=${messageId}`, displayText: '我同意使用醫療功能' },
    { label: '不同意', data: 'action=med_consent_decline', displayText: '不同意' },
  ]);
}

/** 替家人上傳聲明（第一次用「醫療」指令時按鈕確認；m＝要接著處理的 LINE 訊息 id，r＝指定文字）。 */
function declarationButtons(messageId: string, rest: string) {
  return qr([
    { label: '我確認，繼續', data: `action=med_decl&m=${messageId}&r=${encodeURIComponent(rest.slice(0, 60))}`, displayText: '我確認，繼續' },
    { label: '取消', data: 'action=med_decl_no', displayText: '取消' },
  ]);
}

// ---------- 圖片／PDF 入口 ----------
/** 回 true＝已當成醫療單據處理完（呼叫端不要再走收據流程）。 */
export async function tryHandleMedicalMedia(params: { member: Member; replyToken: string; messageId: string; timestamp?: number }): Promise<boolean> {
  const { member, replyToken, messageId } = params;
  const hint = takeHint(member.lineUserId);
  let forced = !!hint;

  if (!forced) {
    // 影像辨識（付費層）沒開、或全家都沒人同意醫療功能：不做判斷、不多送一次 AI，維持舊流程
    if (!medicalAiAvailable()) return false;
    if ((await consentedMemberIds(member.familyId)).size === 0) return false;
  }

  let buffer: Buffer;
  try {
    buffer = await fetchBuffer(messageId);
  } catch (err) {
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical media fetch failed');
    return false;
  }
  const mime = sniffMime(buffer);
  if (!mime) return false;

  if (!forced) {
    try {
      const kind = await classifyDocumentKind(buffer, mime);
      if (kind === 'RECEIPT' || kind === 'OTHER') return false;
      if (kind === 'UNSURE') {
        await reply(replyToken, [
          textMsg('這張是消費收據，還是醫療單據？', qr([
            { label: '醫療單據', data: `action=med_kind&k=medical&m=${messageId}` },
            { label: '一般收據', data: `action=med_kind&k=receipt&m=${messageId}` },
          ])),
        ]);
        return true;
      }
      forced = true; // MEDICAL
    } catch (err) {
      if (err instanceof GeminiImageDisabledError) return false;
      throw err;
    }
  }

  await processMedical({ member, replyToken, messageId, buffer, hintRest: hint?.rest ?? '' });
  return true;
}

async function processMedical(p: { member: Member; replyToken: string; messageId: string; buffer: Buffer; hintRest: string }): Promise<void> {
  const { member, replyToken } = p;
  if (!(await hasMedicalConsent(member.id))) {
    // 沒同意：不存檔、不辨識，先出同意卡（按同意後用 messageId 重新取檔）
    await reply(replyToken, [textMsg(medicalConsentPromptText(), consentButtons(p.messageId))]);
    return;
  }
  if (!(await hasUploadDeclaration(member.id))) {
    // 第一次上傳：先確認「替家人上傳」聲明（不存檔、不辨識），按確認後用 messageId 重新取檔
    await reply(replyToken, [textMsg(uploadDeclarationPromptText(), declarationButtons(p.messageId, p.hintRest))]);
    return;
  }
  const scope = await loadAccessScope(member.familyId, member.id);
  // 說明文字裡有成員名字 → 當就診人（例：「醫療 小明 感冒」）
  let patientMemberId: string | null = null;
  if (p.hintRest) {
    const ms = await prisma.familyMember.findMany({ where: { familyId: member.familyId, isPlaceholder: false }, select: { id: true, displayName: true } });
    const hits = ms.filter((m) => m.displayName.length >= 2 && p.hintRest.includes(m.displayName));
    if (hits.length === 1) patientMemberId = hits[0].id;
    else if (/我|自己|本人/.test(p.hintRest)) patientMemberId = member.id;
  }
  let created;
  try {
    created = await createDocument({ scope, uploader: member, files: [{ data: p.buffer }], source: 'LINE', patientMemberId });
  } catch (err) {
    if (err instanceof MedicalError) {
      const t = err.code === 'field_key_unavailable' ? '醫療功能暫時無法使用（加密金鑰未就緒），單據沒有存檔，請稍後再試。' : err.code === 'file_type' ? '這個檔案格式不支援，請傳照片（JPG／PNG）或 PDF。' : err.code === 'file_too_large' ? '檔案太大（上限 8 MB），請縮小後再傳。' : '這份單據無法存檔，請稍後再試。';
      await reply(replyToken, [textMsg(t)]);
      return;
    }
    throw err;
  }
  if (created.duplicateOf) {
    await reply(replyToken, [textMsg(`這份單據之前已經存過了（不重複記）。\n到記帳簿「醫療」頁可以查看：${liffUrl()}`)]);
    return;
  }
  const docId = created.id;
  // 指定的就診人還沒同意：先推播詢問本人（推播不含醫療內容），這份單據在本人同意前不送 AI、不記帳
  const askedEarly = created.patientConsentRequestedFor;
  if (askedEarly) await askPatientConsent(member, askedEarly, docId);
  let result;
  try {
    result = await analyzeDocument({ docId, actorMemberId: member.id, scope });
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) {
      await reply(replyToken, [textMsg(MEDICAL_PAUSED_TEXT)]);
      return;
    }
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical analyze failed');
    await reply(replyToken, [textMsg('單據已加密存檔，但整理失敗了，標示為「待手動整理」。請到記帳簿的「醫療」頁自己補欄位。')]);
    return;
  }
  if (result.waitingPatientConsent) {
    await reply(replyToken, [textMsg('單據已加密存檔。就診人還沒同意使用醫療功能，我已經問過本人了；在他同意前，這份單據只有你看得到，也不會送 AI 辨識或記進記帳。')]);
    return;
  }
  if (result.aiSkipped) {
    await reply(replyToken, [textMsg(MEDICAL_PAUSED_TEXT)]);
    return;
  }
  if (!result.norm) {
    await reply(replyToken, [textMsg('單據已加密存檔，但我看不出是醫療單據的內容，標示為「待手動整理」。請到記帳簿的「醫療」頁自己補欄位。')]);
    return;
  }

  // 本人沒同意卻被指定為就診人：推播詢問本人（推播內容不含任何醫療內容）
  const askFor = result.patientConsentRequestedFor;
  if (askFor && askFor !== askedEarly) await askPatientConsent(member, askFor, docId);

  const lines = await summaryLines(member, result.norm, result.booked, docId);
  const messages: Reply = [];
  let quick: any;
  if (result.booked) quick = buildQuickFixReply(result.booked.transactionId, true);
  else if (result.patientNeedsPick && !askFor && !askedEarly) {
    const ids = [...(await consentedMemberIds(member.familyId))];
    const ms = await prisma.familyMember.findMany({ where: { id: { in: ids }, isPlaceholder: false }, select: { id: true, displayName: true } });
    if (ms.length) quick = qr(ms.slice(0, 12).map((m) => ({ label: m.displayName, data: `action=med_patient&d=${docId}&p=${m.id}`, displayText: `就診人是 ${m.displayName}` })));
  }
  messages.push(textMsg(lines.join('\n'), quick));
  await reply(replyToken, messages);
}

async function summaryLines(member: Member, norm: MedicalNorm, booked: { transactionId: string; amount: number } | null, docId: string): Promise<string[]> {
  const lines: string[] = [];
  if (booked) {
    const tx = await prisma.transaction.findUnique({ where: { id: booked.transactionId }, include: { account: true } });
    lines.push('記好了 ✅ 醫療支出');
    lines.push(`💰 ${ntd(booked.amount)}（${MEDICAL_TYPE_LABEL[norm.docType]}）`);
    if (norm.visitDate) lines.push(`📅 ${norm.visitDate}`);
    lines.push(`👤 記錄者：${member.displayName}${tx?.account ? `　💳 ${tx.account.name}` : ''}`);
    lines.push('🩺 這筆也已存到醫療（診斷、藥品與院所只放在醫療紀錄，記帳那筆備註只寫「醫療支出」）');
  } else {
    lines.push('已整理成醫療紀錄 🩺（單據已加密存檔）');
    lines.push(`類型：${MEDICAL_TYPE_LABEL[norm.docType]}`);
    if (norm.visitDate) lines.push(`📅 ${norm.visitDate}`);
    if (norm.facility) lines.push(`🏥 ${norm.facility}${norm.department ? `　${norm.department}` : ''}`);
    if (norm.selfPayAmount !== null) lines.push(`💰 自付 ${ntd(norm.selfPayAmount)}（${COVERAGE_LABEL[norm.coverage]}）`);
  }
  if (norm.nextVisitDate) lines.push(`🔔 下次回診 ${norm.nextVisitDate}（前一天早上 9 點提醒就診人）`);
  const need = norm.unverified.filter((u): u is UnverifiedField => u !== 'patient');
  if (need.length) lines.push(`⚠️ 這些欄位在單據上找不到或對不上，標為待確認：${need.map(fieldLabel).join('、')}。${isReceiptLike(norm) ? '確認前不會記進記帳。' : ''}`);
  lines.push(`到記帳簿「醫療」頁查看、修改：${liffUrl()}`);
  void docId;
  return lines;
}

const isReceiptLike = (n: MedicalNorm) => n.docType === 'OUTPATIENT_RECEIPT' || n.docType === 'INPATIENT_RECEIPT';

export async function askPatientConsent(uploader: { displayName: string }, patientMemberId: string, docId: string): Promise<void> {
  const patient = await prisma.familyMember.findUnique({ where: { id: patientMemberId } });
  if (!patient || patient.isPlaceholder) return;
  try {
    await lineClient.pushMessage({
      to: patient.lineUserId,
      messages: [
        textMsg(
          patientConsentRequestText(uploader.displayName),
          qr([
            { label: '同意並登記為就診人', data: `action=med_req&d=${docId}&a=yes`, displayText: '我同意' },
            { label: '不同意', data: `action=med_req&d=${docId}&a=no`, displayText: '不同意' },
          ]),
        ),
      ],
    });
  } catch (err) {
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical patient consent push failed');
  }
}

/** 就診人不同意：通知上傳者（不含醫療內容），並建議刪除該份單據。 */
async function notifyUploaderDeclined(docId: string, patientName: string): Promise<void> {
  try {
    const doc = await prisma.medicalDocument.findUnique({ where: { id: docId }, select: { uploaderMemberId: true } });
    const up = doc ? await prisma.familyMember.findUnique({ where: { id: doc.uploaderMemberId } }) : null;
    if (!up || up.isPlaceholder) return;
    await lineClient.pushMessage({ to: up.lineUserId, messages: [textMsg(`${patientDeclinedNoticeText(patientName)}\n${liffUrl()}`)] });
  } catch (err) {
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'medical decline notice push failed');
  }
}

// ---------- postback ----------
export async function handleMedicalPostback(userId: string, replyToken: string, action: string, params: URLSearchParams): Promise<boolean> {
  if (!action.startsWith('med_')) return false;
  const member = await prisma.familyMember.findFirst({ where: { lineUserId: userId }, include: { family: true }, orderBy: { joinedAt: 'desc' } });
  if (!member) return false;

  if (action === 'med_consent_decline') {
    await reply(replyToken, [textMsg('好的，沒有啟用醫療功能，也沒有保存任何單據。想用的時候再打「醫療」就可以。')]);
    return true;
  }
  if (action === 'med_decl_no') {
    await reply(replyToken, [textMsg('好的，沒有上傳。確認之後再打「醫療」就可以。')]);
    return true;
  }
  if (action === 'med_decl') {
    await appendMedicalConsentLog(prisma, member, { action: 'upload_declaration', channel: 'line_postback', noticeVersion: MEDICAL_NOTICE_VERSION });
    const m = params.get('m');
    if (m) {
      try {
        const buffer = await fetchBuffer(m);
        await processMedical({ member, replyToken, messageId: m, buffer, hintRest: params.get('r') ?? '' });
      } catch {
        await reply(replyToken, [textMsg('已確認。剛才那張單據 LINE 已經取不到了，請再傳一次。')]);
      }
      return true;
    }
    setMedicalHint(userId, params.get('r') ?? '');
    await reply(replyToken, [textMsg('好，請把醫療單據的照片或 PDF 傳給我（10 分鐘內）。\n我會加密存檔、整理成就醫紀錄；有金額的收據也會同時記進記帳。')]);
    return true;
  }
  if (action === 'med_consent') {
    if (params.get('v') !== MEDICAL_NOTICE_VERSION) {
      await reply(replyToken, [textMsg('醫療功能的告知內容已更新，請重新打「醫療」再確認一次。')]);
      return true;
    }
    await grantMedicalConsent(member, MEDICAL_NOTICE_VERSION, 'LINE');
    const m = params.get('m');
    if (m) {
      try {
        const buffer = await fetchBuffer(m);
        await processMedical({ member, replyToken, messageId: m, buffer, hintRest: '' });
        return true;
      } catch {
        await reply(replyToken, [textMsg('已啟用醫療功能。剛才那張單據 LINE 已經取不到了，請再傳一次。')]);
        return true;
      }
    }
    setMedicalHint(userId, '');
    await reply(replyToken, [textMsg('已啟用醫療功能。請把單據的照片或 PDF 傳給我。')]);
    return true;
  }
  if (action === 'med_kind') {
    const m = params.get('m');
    if (!m) return true;
    if (params.get('k') === 'medical') {
      try {
        const buffer = await fetchBuffer(m);
        await processMedical({ member, replyToken, messageId: m, buffer, hintRest: '' });
      } catch {
        await reply(replyToken, [textMsg('這張圖 LINE 已經取不到了，請再傳一次。')]);
      }
    } else {
      // 一般收據：走舊流程。重新取檔並交給收據記帳
      try {
        const { recordReceiptFromRawFromMessage } = await import('./message-image');
        await recordReceiptFromRawFromMessage(member, replyToken, m);
      } catch {
        await reply(replyToken, [textMsg('這張圖 LINE 已經取不到了，請再傳一次。')]);
      }
    }
    return true;
  }
  if (action === 'med_patient') {
    const docId = params.get('d');
    const pid = params.get('p');
    if (!docId || !pid) return true;
    const scope = await loadAccessScope(member.familyId, member.id);
    try {
      const { updateDocument } = await import('../../services/medical');
      const r = await updateDocument(scope, docId, { patientMemberId: pid });
      await reply(replyToken, [textMsg(`就診人已登記為 ${r.doc.patientName ?? '（未登記）'}。${r.booked ? `\n已同時記一筆醫療支出 ${ntd(r.booked.amount)}。` : ''}`)]);
    } catch {
      await reply(replyToken, [textMsg('找不到這份單據，或你沒有修改的權限。')]);
    }
    return true;
  }
  if (action === 'med_req') {
    const docId = params.get('d');
    if (!docId) return true;
    const r = await answerPatientRequest(member, docId, params.get('a') === 'yes');
    await reply(replyToken, [textMsg(r === 'ok' ? '已同意並登記為就診人。這份單據只有您和上傳者看得到，您可以到記帳簿「醫療」頁調整。' : r === 'declined' ? '好的，不會登記在您名下，我們會通知上傳者。' : '這個請求已經失效了。')]);
    if (r === 'declined') await notifyUploaderDeclined(docId, member.displayName);
    return true;
  }
  return false;
}
