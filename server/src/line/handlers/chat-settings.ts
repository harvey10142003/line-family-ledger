// LINE 對話改設定（規格 docs/specs/chat-settings-2026-11-27.md，P0＝新增帳戶、改帳戶名稱）。
//
// 流程：規則閘門（lib/chat-settings.ts）→ 遮罩 → parseSettingsText（只回意圖與欄位原文）→ 程式複核欄位
// → 缺欄位一次問一件（按鈕優先）→ 摘要＋確認鈕 → 本人按確認才寫入（寫入前再檢查一次）→ 結果＋復原鈕。
// 動到別人的個人帳戶一律不做（P0），請本人自己說；之後的 D18 待對方確認見規格第 6 節。
// 草稿與復原資訊放記憶體（同文字記帳暫存做法）：草稿 10 分鐘、復原 30 分鐘，重啟會清掉。
import { randomBytes } from 'node:crypto';
import type { AccountType } from '@prisma/client';
import { lineClient } from '../client';
import { prisma } from '../../prisma';
import { logger } from '../../logger';
import { parseSettingsText, type SettingsParseRaw } from '../../ai/gemini';
import { maskSensitive } from '../../lib/mask';
import { AccessError, type AccessScope } from '../../lib/access';
import { matchInstrument, nextAliases, ownerHint, type MatchCandidate, type MemberRef } from '../../lib/account-match';
import { extractAmounts } from '../../lib/amount-text';
import {
  checkAccountName,
  checkOpeningBalance,
  findNameConflict,
  foreignCurrencyOf,
  groundedText,
  guessAccountType,
  isCancelWord,
  looksLikeSettingsCommand,
  parseTypeValue,
  TYPE_OPTIONS,
  typeLabel,
  type ExistingAccount,
} from '../../lib/chat-settings';
import { loadAccessScope } from '../../services/access';
import { createAccount } from '../../services/account';
import { recordAudit } from '../../services/audit';
import { loadMatchCandidates, loadMembers } from '../../services/text-ledger';

type Member = { id: string; familyId: string; displayName: string; lineUserId: string };

// ---- 測試可換掉 Gemini 與現在時間 ----
type Parser = (masked: string, hints: { accountNames?: string[]; memberNames?: string[] }) => Promise<SettingsParseRaw | null>;
let parser: Parser = parseSettingsText;
let clock: () => Date = () => new Date();
export function __setSettingsTestHooks(h: { parser?: Parser; clock?: () => Date }) {
  if (h.parser) parser = h.parser;
  if (h.clock) clock = h.clock;
}

// ---- 暫存 ----
const DRAFT_TTL_MS = 10 * 60 * 1000;
const UNDO_TTL_MS = 30 * 60 * 1000;

type Awaiting = 'name' | 'type' | 'currency' | 'opening' | 'target' | 'new_name' | 'confirm';
type AddDraft = { op: 'ADD'; name?: string; type?: AccountType; opening: number; personal: boolean };
type RenameDraft = { op: 'RENAME'; targetId?: string; newName?: string };
type Draft = { id: string; familyId: string; memberId: string; at: number; awaiting: Awaiting; data: AddDraft | RenameDraft };
const drafts = new Map<string, Draft>(); // key: lineUserId

type UndoInfo =
  | { id: string; familyId: string; memberId: string; at: number; op: 'ADD'; accountId: string }
  | { id: string; familyId: string; memberId: string; at: number; op: 'RENAME'; accountId: string; oldName: string; newName: string };
const undos = new Map<string, UndoInfo>(); // key: undo id

const newId = () => randomBytes(4).toString('hex');

// 寫入新的復原資訊時順手清掉過期的（只在讀時才刪的話，沒人按復原的項目會一直留著）
function putUndo(u: UndoInfo): void {
  const t = clock().getTime();
  for (const [k, v] of undos) if (t - v.at > UNDO_TTL_MS) undos.delete(k);
  undos.set(u.id, u);
}

function getDraft(userId: string): Draft | undefined {
  const d = drafts.get(userId);
  if (d && clock().getTime() - d.at > DRAFT_TTL_MS) {
    drafts.delete(userId);
    return undefined;
  }
  return d;
}

// ---- LINE 訊息小工具 ----
async function reply(replyToken: string, messages: any[]) {
  await lineClient.replyMessage({ replyToken, messages: messages.slice(0, 5) });
}
const text = (t: string, quickReply?: any) => ({ type: 'text', text: t, ...(quickReply ? { quickReply } : {}) });
const qr = (label: string, data: string, displayText?: string) => ({
  type: 'action' as const,
  action: { type: 'postback' as const, label: label.slice(0, 20), data, displayText: (displayText ?? label).slice(0, 300) },
});
const items = (...x: any[]) => ({ items: x.slice(0, 13) });
const cancelBtn = (d: Draft) => qr('取消', `action=cs_cancel&d=${d.id}`, '取消');

const OTHER_SETTING_TEXT = '這項設定還不能用對話改，請到記帳簿的設定頁處理。\n目前可以用說的：\n  新增玉山銀行帳戶\n  把台新改名叫台新薪轉';
const OTHER_OWNER_TEXT = '個人帳戶只能由本人設定，請那位成員自己跟我說，我沒有動任何東西。';

function nameReason(reason: string): string {
  switch (reason) {
    case 'too_long':
      return '名稱太長了，請在 20 個字以內。';
    case 'looks_like_number':
      return '名稱看起來像一串帳號，為了安全不能用數字長串當名稱。';
    case 'symbols_only':
      return '名稱至少要有文字或數字。';
    default:
      return '名稱不能是空的。';
  }
}

async function loadExisting(familyId: string, scope: AccessScope): Promise<ExistingAccount[]> {
  const rows = await prisma.account.findMany({ where: { familyId }, select: { id: true, name: true, aliases: true, isArchived: true, ownerMemberId: true } });
  return rows.map((r) => ({ ...r, writable: scope.canWriteAccount(r.id) }));
}

// =============== 入口：文字 ===============

/** 由 message-text 呼叫。回 true＝這句被吃掉了（已回覆）；false＝不是設定，繼續走記帳。 */
export async function handleSettingsText(member: Member, replyToken: string, sentence: string): Promise<boolean> {
  const userId = member.lineUserId;
  const d = getDraft(userId);
  if (d) {
    if (isCancelWord(sentence)) {
      drafts.delete(userId);
      await reply(replyToken, [text('好的，已取消，沒有改任何設定。')]);
      return true;
    }
    // 新的設定指令優先於舊草稿的答覆
    if (!looksLikeSettingsCommand(sentence)) {
      const consumed = await answerDraft(member, replyToken, d, sentence);
      if (consumed) return true;
    }
    drafts.delete(userId); // 不像答覆：草稿作廢，這句另外處理
  }
  if (!looksLikeSettingsCommand(sentence)) return false;
  return startFromText(member, replyToken, sentence);
}

async function startFromText(member: Member, replyToken: string, sentence: string): Promise<boolean> {
  const masked = maskSensitive(sentence).text;
  const scope = await loadAccessScope(member.familyId, member.id);
  const [members, cands] = await Promise.all([loadMembers(member.familyId), loadMatchCandidates(member.familyId, scope)]);
  let raw: SettingsParseRaw | null = null;
  try {
    raw = await parser(masked, { accountNames: cands.filter((c) => c.kind === 'ACCOUNT' && c.writable).map((c) => c.name), memberNames: members.map((m) => m.displayName) });
  } catch (err) {
    logger.error({ err }, 'settings parser threw');
  }
  if (!raw) {
    await reply(replyToken, [text('我現在沒辦法判讀這句，請稍後再說一次，或到記帳簿的設定頁處理。')]);
    return true;
  }
  if (raw.intent === 'NOT_SETTING') return false; // 例如「午餐 120 現金帳戶」→ 放行給記帳
  if (raw.intent === 'OTHER_SETTING') {
    await reply(replyToken, [text(OTHER_SETTING_TEXT)]);
    return true;
  }
  const d: Draft = {
    id: newId(),
    familyId: member.familyId,
    memberId: member.id,
    at: clock().getTime(),
    awaiting: 'name',
    data: raw.intent === 'ADD_ACCOUNT' ? { op: 'ADD', opening: 0, personal: false } : { op: 'RENAME' },
  };
  if (raw.intent === 'ADD_ACCOUNT') return fillAdd(member, replyToken, d, raw, sentence, members, scope);
  return fillRename(member, replyToken, d, raw, sentence, members, cands, scope);
}

// =============== 新增帳戶 ===============

async function fillAdd(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string, members: MemberRef[], scope: AccessScope): Promise<boolean> {
  const data = d.data as AddDraft;
  // 歸屬：預設共同；「我的／個人」→ 本人；說成別人的 → P0 不做
  const ownerText = groundedText(raw.ownerText, sentence);
  if (ownerText) {
    const h = ownerHint(ownerText, member.id, members);
    if (h.ownerId && h.ownerId !== member.id) {
      await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
      return true;
    }
    if (h.ownerId === member.id || /個人|私人|自己/.test(ownerText)) data.personal = true;
  }
  const typeText = groundedText(raw.typeText, sentence);
  const nameChk = checkAccountName(groundedText(raw.accountNameText, sentence));
  if (nameChk.ok) data.name = nameChk.name;
  const guess = guessAccountType(typeText, data.name ?? '');
  if (guess.status === 'credit_card') {
    await reply(replyToken, [text('信用卡不是一般帳戶，額度與繳費日要另外設定。請到記帳簿的「信用卡」新增，我先不動。')]);
    return true;
  }
  if (guess.status === 'type') data.type = guess.type;
  const opening = checkOpeningBalance(groundedText(raw.openingBalanceText, sentence));
  if (opening.status === 'ok') data.opening = opening.amount;
  drafts.set(member.lineUserId, d);
  if (foreignCurrencyOf(groundedText(raw.currencyText, sentence))) {
    d.awaiting = 'currency';
    await reply(replyToken, [text('外幣帳戶目前還不支援，餘額只能用台幣記。要先建成台幣帳戶嗎？', items(qr('建成台幣帳戶', `action=cs_twd&d=${d.id}`), cancelBtn(d)))]);
    return true;
  }
  if (opening.status === 'unclear') {
    d.awaiting = 'opening';
    await reply(replyToken, [text('期初餘額我沒看清楚，請直接打一個數字，例如 50000。', items(qr('先不設期初', `action=cs_skipopen&d=${d.id}`), cancelBtn(d)))]);
    return true;
  }
  return advanceAdd(member, replyToken, d, scope);
}

async function advanceAdd(member: Member, replyToken: string, d: Draft, scope: AccessScope): Promise<boolean> {
  const data = d.data as AddDraft;
  d.at = clock().getTime();
  if (!data.name) {
    d.awaiting = 'name';
    await reply(replyToken, [text('要叫什麼名稱？例如「玉山銀行」。', items(cancelBtn(d)))]);
    return true;
  }
  const conflict = findNameConflict(data.name, await loadExisting(member.familyId, scope));
  if (conflict) {
    data.name = undefined;
    d.awaiting = 'name';
    const msg = conflict.isArchived
      ? `已經有一個停用中的帳戶叫「${conflict.name}」，請換一個名稱（啟用舊帳戶請到記帳簿）。`
      : conflict.writable || conflict.ownerMemberId === null
        ? `已經有帳戶叫「${conflict.name}」了，請換一個名稱，或取消。`
        : '這個名稱已經被占用了，請換一個名稱，或取消。'; // 別人的個人帳戶不洩漏名稱
    await reply(replyToken, [text(msg, items(cancelBtn(d)))]);
    return true;
  }
  if (!data.type) {
    d.awaiting = 'type';
    await reply(replyToken, [
      text(`「${data.name}」是哪一種帳戶？`, items(...TYPE_OPTIONS.map((o) => qr(o.label, `action=cs_type&d=${d.id}&t=${o.type}`, o.label)), cancelBtn(d))),
    ]);
    return true;
  }
  return showSummary(replyToken, d);
}

// =============== 改帳戶名稱 ===============

async function fillRename(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string, members: MemberRef[], cands: MatchCandidate[], scope: AccessScope): Promise<boolean> {
  const data = d.data as RenameDraft;
  drafts.set(member.lineUserId, d);
  const newChk = checkAccountName(groundedText(raw.newNameText, sentence));
  if (newChk.ok) data.newName = newChk.name;
  const target = groundedText(raw.targetText, sentence);
  if (target) {
    const r = await resolveTarget(member, replyToken, d, target, members, cands);
    if (r === 'replied') return true;
  }
  return advanceRename(member, replyToken, d, scope, cands);
}

/** 用文字找目標帳戶。找到＝寫進草稿、回 'ok'；其他情況已回覆使用者、回 'replied'。 */
async function resolveTarget(member: Member, replyToken: string, d: Draft, rawName: string, members: MemberRef[], cands: MatchCandidate[]): Promise<'ok' | 'replied'> {
  const data = d.data as RenameDraft;
  const res = matchInstrument(rawName, cands, { speakerId: member.id, members, kinds: ['ACCOUNT'] });
  if (res.status === 'unique') {
    if (!res.pick.writable) {
      drafts.delete(member.lineUserId);
      await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
      return 'replied';
    }
    data.targetId = res.pick.id;
    return 'ok';
  }
  d.awaiting = 'target';
  d.at = clock().getTime();
  const writable = cands.filter((c) => c.kind === 'ACCOUNT' && c.writable);
  if (res.status === 'ambiguous') {
    const opts = res.options.filter((o) => o.writable);
    if (opts.length === 0) {
      drafts.delete(member.lineUserId);
      await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
      return 'replied';
    }
    await reply(replyToken, [text(`你說的「${rawName}」是哪一個？`, items(...opts.map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d)))]);
    return 'replied';
  }
  await reply(replyToken, [
    text(`找不到「${rawName}」這個帳戶。要改哪一個？`, items(...writable.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d))),
  ]);
  return 'replied';
}

async function advanceRename(member: Member, replyToken: string, d: Draft, scope: AccessScope, cands?: MatchCandidate[]): Promise<boolean> {
  const data = d.data as RenameDraft;
  d.at = clock().getTime();
  if (!data.targetId) {
    d.awaiting = 'target';
    const list = (cands ?? (await loadMatchCandidates(member.familyId, scope))).filter((c) => c.kind === 'ACCOUNT' && c.writable);
    await reply(replyToken, [text('要改哪一個帳戶的名稱？', items(...list.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d)))]);
    return true;
  }
  if (!data.newName) {
    d.awaiting = 'new_name';
    const acc = await prisma.account.findFirst({ where: { id: data.targetId, familyId: member.familyId } });
    await reply(replyToken, [text(`「${acc?.name ?? '這個帳戶'}」要改成什麼名稱？`, items(cancelBtn(d)))]);
    return true;
  }
  const existing = await loadExisting(member.familyId, scope);
  const conflict = findNameConflict(data.newName, existing, data.targetId);
  if (conflict) {
    data.newName = undefined;
    d.awaiting = 'new_name';
    await reply(replyToken, [text(conflict.isArchived ? `已經有一個停用中的帳戶叫「${conflict.name}」，請換一個名稱。` : '這個名稱已經有帳戶在用了，請換一個，或取消。', items(cancelBtn(d)))]);
    return true;
  }
  return showSummary(replyToken, d);
}

// =============== 摘要與確認 ===============

async function showSummary(replyToken: string, d: Draft): Promise<boolean> {
  d.awaiting = 'confirm';
  d.at = clock().getTime();
  const ntd = (n: number) => `${n.toLocaleString('en-US')} 元`;
  if (d.data.op === 'ADD') {
    const x = d.data;
    const body = ['確認新增帳戶？', `名稱：${x.name}`, `類型：${typeLabel(x.type!)}`, `期初餘額：${ntd(x.opening)}${x.opening === 0 ? '（未設定）' : ''}`, `歸屬：${x.personal ? '我個人（其他成員只看得到總額）' : '共同（全家可見）'}`].join('\n');
    await reply(replyToken, [
      text(body, items(qr('確認新增', `action=cs_ok&d=${d.id}`, '確認新增'), qr(x.personal ? '改成共同' : '改成我個人', `action=cs_owner&d=${d.id}&p=${x.personal ? 0 : 1}`), qr(x.opening ? '改期初餘額' : '補期初餘額', `action=cs_open&d=${d.id}`), cancelBtn(d))),
    ]);
    return true;
  }
  const x = d.data;
  const acc = await prisma.account.findFirst({ where: { id: x.targetId!, familyId: d.familyId }, select: { name: true } });
  await reply(replyToken, [
    text(['確認改名？', `原名稱：${acc?.name ?? ''}`, `新名稱：${x.newName}`, '舊名稱會留成別名，之後記帳說舊叫法還是對得上。'].join('\n'), items(qr('確認改名', `action=cs_ok&d=${d.id}`, '確認改名'), cancelBtn(d))),
  ]);
  return true;
}

// =============== 草稿中的文字答覆 ===============

async function answerDraft(member: Member, replyToken: string, d: Draft, sentence: string): Promise<boolean> {
  const scope = await loadAccessScope(member.familyId, member.id);
  const t = sentence.trim();
  switch (d.awaiting) {
    case 'name': {
      if (extractAmounts(t).length > 0) return false; // 像是在記帳，不當名稱
      const chk = checkAccountName(maskSensitive(t).text);
      if (!chk.ok) {
        await reply(replyToken, [text(`${nameReason(chk.reason)}請再給一個名稱。`, items(cancelBtn(d)))]);
        return true;
      }
      (d.data as AddDraft).name = chk.name;
      if (!(d.data as AddDraft).type) {
        const g = guessAccountType('', chk.name); // 名稱本身就看得出類型（零用金、XX銀行）就不再問
        if (g.status === 'type') (d.data as AddDraft).type = g.type;
      }
      return advanceAdd(member, replyToken, d, scope);
    }
    case 'type': {
      const g = guessAccountType(t);
      if (g.status === 'credit_card') {
        drafts.delete(member.lineUserId);
        await reply(replyToken, [text('信用卡請到記帳簿的「信用卡」新增，我先不動。')]);
        return true;
      }
      if (g.status !== 'type') return false;
      (d.data as AddDraft).type = g.type;
      return advanceAdd(member, replyToken, d, scope);
    }
    case 'opening': {
      const nums = extractAmounts(t);
      if (nums.length !== 1 || !(nums[0] >= 0)) return false;
      (d.data as AddDraft).opening = nums[0];
      return advanceAdd(member, replyToken, d, scope);
    }
    case 'target': {
      const [members, cands] = await Promise.all([loadMembers(member.familyId), loadMatchCandidates(member.familyId, scope)]);
      const r = await resolveTarget(member, replyToken, d, maskSensitive(t).text, members, cands);
      if (r === 'replied') return true;
      return advanceRename(member, replyToken, d, scope, cands);
    }
    case 'new_name': {
      if (extractAmounts(t).length > 0) return false;
      const chk = checkAccountName(maskSensitive(t).text);
      if (!chk.ok) {
        await reply(replyToken, [text(`${nameReason(chk.reason)}請再給一個名稱。`, items(cancelBtn(d)))]);
        return true;
      }
      (d.data as RenameDraft).newName = chk.name;
      return advanceRename(member, replyToken, d, scope);
    }
    case 'confirm': {
      if (/^(確認|確定|好|好的|ok|okay|是|對|沒錯)[。.!！\s]*$/i.test(t)) return execute(member, replyToken, d);
      return false;
    }
    default:
      return false;
  }
}

// =============== 入口：按鈕 ===============

export async function handleSettingsPostback(userId: string, replyToken: string, action: string, params: URLSearchParams): Promise<boolean> {
  if (!action.startsWith('cs_')) return false;
  const member = await prisma.familyMember.findFirst({ where: { lineUserId: userId }, orderBy: { joinedAt: 'desc' } });
  if (!member) {
    await reply(replyToken, [text('請先建立或加入家庭。')]);
    return true;
  }
  try {
    if (action === 'cs_undo') return await onUndo(member, replyToken, params.get('u') ?? '');
    const d = getDraft(userId);
    // 草稿 id 必須吻合：舊卡、別人的卡、已用過的卡都不生效
    if (!d || d.id !== params.get('d') || d.memberId !== member.id || d.familyId !== member.familyId) {
      await reply(replyToken, [text('這張卡已經失效了（逾時或已處理過），請再說一次。')]);
      return true;
    }
    const scope = await loadAccessScope(member.familyId, member.id);
    switch (action) {
      case 'cs_cancel':
        drafts.delete(userId);
        await reply(replyToken, [text('好的，已取消，沒有改任何設定。')]);
        return true;
      case 'cs_ok':
        if (d.awaiting !== 'confirm') {
          await reply(replyToken, [text('還有資料沒補齊，請先回答上一個問題。')]);
          return true;
        }
        return await execute(member, replyToken, d);
      case 'cs_type': {
        const t = parseTypeValue(params.get('t'));
        if (!t || d.data.op !== 'ADD') return false;
        d.data.type = t;
        return await advanceAdd(member, replyToken, d, scope);
      }
      case 'cs_twd':
        if (d.data.op !== 'ADD') return false;
        return await advanceAdd(member, replyToken, d, scope);
      case 'cs_skipopen':
        if (d.data.op !== 'ADD') return false;
        d.data.opening = 0;
        return await advanceAdd(member, replyToken, d, scope);
      case 'cs_owner':
        if (d.data.op !== 'ADD') return false;
        d.data.personal = params.get('p') === '1';
        return await showSummary(replyToken, d);
      case 'cs_open':
        if (d.data.op !== 'ADD') return false;
        d.awaiting = 'opening';
        d.at = clock().getTime();
        await reply(replyToken, [text('期初餘額是多少？直接打數字，例如 50000。', items(qr('先不設期初', `action=cs_skipopen&d=${d.id}`), cancelBtn(d)))]);
        return true;
      case 'cs_pick': {
        if (d.data.op !== 'RENAME') return false;
        const a = params.get('a') ?? '';
        if (!scope.canWriteAccount(a)) {
          drafts.delete(userId);
          await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
          return true;
        }
        const acc = await prisma.account.findFirst({ where: { id: a, familyId: member.familyId, isArchived: false } });
        if (!acc) {
          await reply(replyToken, [text('找不到這個帳戶了，請再說一次。')]);
          return true;
        }
        d.data.targetId = a;
        return await advanceRename(member, replyToken, d, scope);
      }
      default:
        return false;
    }
  } catch (err) {
    logger.error({ err }, 'settings postback failed');
    await reply(replyToken, [text('處理設定時出了問題，沒有改動任何東西，請稍後再試或到記帳簿設定。')]).catch(() => undefined);
    return true;
  }
}

// =============== 寫入 ===============

async function execute(member: Member, replyToken: string, d: Draft): Promise<boolean> {
  drafts.delete(member.lineUserId); // 先刪草稿：連點兩次確認只會生效一次
  const scope = await loadAccessScope(member.familyId, member.id);
  const existing = await loadExisting(member.familyId, scope);
  try {
    if (d.data.op === 'ADD') {
      const x = d.data;
      if (!x.name || !x.type) throw new Error('draft incomplete');
      if (findNameConflict(x.name, existing)) {
        await reply(replyToken, [text('剛剛這個名稱已經被占用了，沒有新增。請重新說一次並換個名稱。')]);
        return true;
      }
      const own = scope.resolveOwnership(null, { ownerMemberId: x.personal ? member.id : null });
      const acc = await createAccount({ familyId: member.familyId, name: x.name, type: x.type, openingBalance: x.opening, ...own });
      await recordAudit({
        familyId: member.familyId,
        actorMemberId: member.id,
        channel: 'LINE',
        action: 'CREATE',
        targetType: 'ACCOUNT',
        targetId: acc.id,
        subjectMemberId: own.ownerMemberId,
        detail: { via: 'chat', fields: ['name', 'type', 'openingBalance', 'owner'], type: x.type },
      });
      const u: UndoInfo = { id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime(), op: 'ADD', accountId: acc.id };
      putUndo(u);
      await reply(replyToken, [text(`已新增帳戶「${acc.name}」（${typeLabel(acc.type)}，${x.personal ? '我個人' : '共同'}）。`, items(qr('復原', `action=cs_undo&u=${u.id}`, '復原剛剛的新增')))]);
      return true;
    }
    const x = d.data;
    if (!x.targetId || !x.newName) throw new Error('draft incomplete');
    const acc = await prisma.account.findFirst({ where: { id: x.targetId, familyId: member.familyId } });
    if (!acc) {
      await reply(replyToken, [text('找不到這個帳戶了，沒有改名。')]);
      return true;
    }
    scope.assertAccountWritable(acc.id);
    if (findNameConflict(x.newName, existing, acc.id)) {
      await reply(replyToken, [text('剛剛這個新名稱已經被占用了，沒有改名。請重新說一次並換個名稱。')]);
      return true;
    }
    const aliases = nextAliases(acc.aliases, acc.name, x.newName) ?? acc.aliases;
    await prisma.account.update({ where: { id: acc.id }, data: { name: x.newName, aliases } });
    await recordAudit({
      familyId: member.familyId,
      actorMemberId: member.id,
      channel: 'LINE',
      action: 'EDIT',
      targetType: 'ACCOUNT',
      targetId: acc.id,
      subjectMemberId: acc.ownerMemberId,
      detail: { via: 'chat', fields: ['name'] },
    });
    const u: UndoInfo = { id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime(), op: 'RENAME', accountId: acc.id, oldName: acc.name, newName: x.newName };
    putUndo(u);
    await reply(replyToken, [text(`已把「${acc.name}」改名為「${x.newName}」。`, items(qr('復原', `action=cs_undo&u=${u.id}`, '復原剛剛的改名')))]);
    return true;
  } catch (err) {
    if (err instanceof AccessError) {
      await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
      return true;
    }
    if ((err as { code?: string })?.code === 'P2002') {
      await reply(replyToken, [text('這個名稱已經被占用了，沒有改動。請換個名稱再說一次。')]);
      return true;
    }
    logger.error({ err }, 'settings execute failed');
    await reply(replyToken, [text('寫入時出了問題，沒有改動任何東西，請稍後再試或到記帳簿設定。')]);
    return true;
  }
}

// =============== 復原 ===============

async function onUndo(member: Member, replyToken: string, undoId: string): Promise<boolean> {
  const u = undos.get(undoId);
  if (!u || u.memberId !== member.id || u.familyId !== member.familyId || clock().getTime() - u.at > UNDO_TTL_MS) {
    if (u && clock().getTime() - u.at > UNDO_TTL_MS) undos.delete(undoId);
    await reply(replyToken, [text('這項已經不能用按鈕復原了（超過 30 分鐘或已處理過）。要改請直接再說一次，或到記帳簿設定。')]);
    return true;
  }
  undos.delete(undoId); // 只能復原一次
  const scope = await loadAccessScope(member.familyId, member.id);
  const acc = await prisma.account.findFirst({ where: { id: u.accountId, familyId: member.familyId } });
  if (!acc || !scope.canWriteAccount(acc.id)) {
    await reply(replyToken, [text('找不到這個帳戶，或你沒有權限動它，沒有復原。')]);
    return true;
  }
  if (u.op === 'ADD') {
    // 數交易與停用放同一個交易、鎖住帳戶那一列：數完到停用之間不會有人把紀錄記進來
    const archived = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${acc.id} FOR UPDATE`;
      const [txs, trs] = await Promise.all([
        tx.transaction.count({ where: { accountId: acc.id } }),
        tx.transfer.count({ where: { OR: [{ fromAccountId: acc.id }, { toAccountId: acc.id }] } }),
      ]);
      if (txs + trs > 0) return false;
      await tx.account.update({ where: { id: acc.id }, data: { isArchived: true } });
      return true;
    });
    if (!archived) {
      await reply(replyToken, [text(`「${acc.name}」已經有記帳或轉帳紀錄，不能直接復原（避免弄丟資料）。要停用請到記帳簿。`)]);
      return true;
    }
    await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'UNDO', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: acc.ownerMemberId, detail: { via: 'chat', undid: 'ADD' } });
    await reply(replyToken, [text(`已復原：帳戶「${acc.name}」已停用（沒有硬刪）。之後要用同名帳戶請到記帳簿啟用。`)]);
    return true;
  }
  if (acc.name !== u.newName) {
    await reply(replyToken, [text('這個帳戶之後又被改過名稱，沒有復原。')]);
    return true;
  }
  const existing = await loadExisting(member.familyId, scope);
  if (findNameConflict(u.oldName, existing, acc.id)) {
    await reply(replyToken, [text(`舊名稱「${u.oldName}」已經被別的帳戶用了，沒有復原。`)]);
    return true;
  }
  await prisma.account.update({ where: { id: acc.id }, data: { name: u.oldName } });
  await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'UNDO', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: acc.ownerMemberId, detail: { via: 'chat', undid: 'RENAME', fields: ['name'] } });
  await reply(replyToken, [text(`已復原：名稱改回「${u.oldName}」。`)]);
  return true;
}
