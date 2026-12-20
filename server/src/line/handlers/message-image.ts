import type { MessageEvent, ImageEventMessage } from '@line/bot-sdk';
import { lineClient, lineBlobClient } from '../client';
import { findMemberByLineId } from '../../services/family';
import { prisma } from '../../prisma';
import { parseReceiptDocument } from '../../ai/gemini';
import { getBudgetAlert } from '../../services/budget';
import { loadAccessScope } from '../../services/access';
import { recordReceipt } from '../../services/receipt';
import { normalizeReceipt, type DocType, type RawReceipt } from '../../lib/receipt';
import { buildDuplicateReply, buildReceiptReply } from '../receipt-reply';
import { buildQuickFixReply } from './quick-fix';
import { logger } from '../../logger';
import { GeminiImageDisabledError } from '../../ai/gemini-gateway';
import { IMAGE_RECOGNITION_PAUSED_TEXT, isImageRecognitionEnabled } from '../../lib/privacy';
import { ensureMemberConsent } from './privacy';
import { tryHandleMedicalMedia } from './medical';

// LINE blob client 回傳 Readable stream，收集成 Buffer
export async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

type Member = NonNullable<Awaited<ReturnType<typeof findMemberByLineId>>>;

/**
 * 收據／發票（圖片或單張 PDF）→ 一筆交易＋完整明細。圖片與 PDF 共用（message-file 遇到單張發票也走這裡）。
 * 回覆：一筆摘要＋明細清單；已記過 → 說誰在何時記的、不重記。
 */
export async function recordReceiptFromRaw(params: {
  member: Member;
  raw: RawReceipt | null;
  sentAt: Date;
  replyToken: string;
  source: 'PHOTO' | 'MANUAL';
  imageUrl: string;
  sourceMessageId: string;
  docType?: DocType;
}): Promise<void> {
  const { member } = params;
  const categories = await prisma.category.findMany({ where: { familyId: member.familyId, type: 'EXPENSE' }, select: { name: true } });
  const norm = normalizeReceipt(params.raw, { expenseNames: categories.map((c) => c.name), sentAt: params.sentAt, docType: params.docType });
  if (!norm) {
    await lineClient.replyMessage({
      replyToken: params.replyToken,
      messages: [{ type: 'text', text: '我在這張圖看不出消費金額 🤔\n請拍清楚收據／發票，或直接打字記帳（例如：午餐 120）。' }],
    });
    return;
  }

  const scope = await loadAccessScope(member.familyId, member.id);
  const result = await recordReceipt({
    familyId: member.familyId,
    memberId: member.id,
    scope,
    norm,
    raw: params.raw as RawReceipt,
    source: params.source,
    imageUrl: params.imageUrl,
    sourceMessageId: params.sourceMessageId,
  });

  if (result.status === 'duplicate') {
    await lineClient.replyMessage({ replyToken: params.replyToken, messages: [{ type: 'text', text: buildDuplicateReply(result.duplicate, norm) }] });
    return;
  }

  const alert = await getBudgetAlert(member.familyId, scope);
  const text = buildReceiptReply({
    norm,
    memberName: member.displayName,
    paymentLabel: result.payment.label,
    paymentMatched: result.payment.matched,
    categoryTotals: result.categoryTotals,
    budgetAlert: alert,
  });
  await lineClient.replyMessage({
    replyToken: params.replyToken,
    messages: [{ type: 'text', text, quickReply: buildQuickFixReply(result.transactionId, true) }],
  });
}

export async function handleImageMessage(
  event: MessageEvent & { message: ImageEventMessage },
): Promise<void> {
  const userId = event.source.userId;
  if (!userId) return;

  const member = await findMemberByLineId(userId);
  if (!member) {
    await lineClient.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: 'text', text: '你還沒有家庭，請先建立或加入一個家庭。' }],
    });
    return;
  }

  if (!(await ensureMemberConsent(member, event.replyToken))) return;

  // 醫療單據（12-20）：指定醫療、或 Gemini 判斷為醫療單據時走醫療流程；消費收據照舊
  if (await tryHandleMedicalMedia({ member, replyToken: event.replyToken, messageId: event.message.id, timestamp: event.timestamp })) return;

  // 影像辨識總開關（預設關閉，Shark 確認 Gemini 為付費層才開）：關閉時連圖都不去 LINE 抓，更不會送出，並明確告知家人
  if (!isImageRecognitionEnabled()) {
    await lineClient.replyMessage({ replyToken: event.replyToken, messages: [{ type: 'text', text: IMAGE_RECOGNITION_PAUSED_TEXT }] });
    return;
  }

  await receiptFromMessage(member, event.replyToken, event.message.id, event.timestamp, userId);
}

/** 一般收據：取圖 → Gemini 辨識 → 一張記一筆。（醫療流程判斷為「一般收據」時也從這裡進來） */
export async function receiptFromMessage(member: Member, replyToken: string, messageId: string, timestamp: number | undefined, userId: string): Promise<void> {
  // 拉圖片 → Gemini 辨識完整結構 → 一張記成一筆
  const categories = await prisma.category.findMany({
    where: { familyId: member.familyId },
    select: { name: true, type: true },
    orderBy: { sortOrder: 'asc' },
  });

  let raw: RawReceipt | null;
  try {
    const stream = await lineBlobClient.getMessageContent(messageId);
    const buffer = await streamToBuffer(stream as unknown as NodeJS.ReadableStream);
    raw = await parseReceiptDocument(buffer, 'image/jpeg', categories);
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) {
      // 開關在中途被關掉（閘道擋下）：同樣明確告知，不能當成辨識失敗
      await lineClient.replyMessage({ replyToken: replyToken, messages: [{ type: 'text', text: IMAGE_RECOGNITION_PAUSED_TEXT }] });
      return;
    }
    logger.error({ err, userId }, 'receipt OCR failed');
    raw = null;
  }
  if (raw === null) {
    await lineClient.replyMessage({
      replyToken: replyToken,
      messages: [{ type: 'text', text: '收據辨識失敗了 😢 請再拍清楚一點，或直接打字記帳（例如：午餐 120）。' }],
    });
    return;
  }

  try {
    await recordReceiptFromRaw({
      member,
      raw,
      sentAt: new Date(timestamp || Date.now()), // 日期合理性以訊息送出時間為「今天」
      replyToken: replyToken,
      source: 'PHOTO',
      imageUrl: `line:${messageId}`,
      sourceMessageId: messageId,
    });
  } catch (err) {
    logger.error({ error: err instanceof Error ? err.name : typeof err, userId }, 'receipt record failed');
    await lineClient.replyMessage({
      replyToken: replyToken,
      messages: [{ type: 'text', text: '收據記帳失敗了 😢 請稍後再試，或直接打字記帳（例如：午餐 120）。' }],
    });
  }
}

/** 給醫療流程「這張是一般收據」的按鈕用。 */
export async function recordReceiptFromRawFromMessage(member: Member, replyToken: string, messageId: string): Promise<void> {
  await receiptFromMessage(member, replyToken, messageId, Date.now(), member.lineUserId);
}
