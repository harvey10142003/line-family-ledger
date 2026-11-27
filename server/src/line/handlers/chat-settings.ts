// LINE 對話改設定（規格 docs/specs/chat-settings-2026-11-27.md）。
// P0：新增帳戶、改帳戶名稱。P1：停用／啟用帳戶、新增分類與分類改名、歸屬先問、D18 待對方確認、外幣先不開。
//
// 流程：規則閘門（lib/chat-settings.ts）→ 遮罩 → parseSettingsText（只回意圖與欄位原文）→ 程式複核欄位（原文必須在原句）
// → 缺欄位一次問一件（按鈕優先）→ 摘要＋確認鈕 → 本人按確認才寫入（寫入前再檢查一次）→ 結果＋復原鈕。
// 動到別人的個人帳戶（D18）：不直接寫，建一筆「待對方確認」（SettingChangeRequest），推確認卡給對方本人，
// 對方按同意才套用、拒絕或 24 小時沒回就作廢。對方看不到的帳戶一律回「找不到」，不洩漏存在。
// 草稿與復原資訊放記憶體（同文字記帳暫存做法）：草稿 10 分鐘、復原 30 分鐘，重啟會清掉；待對方確認的放資料庫。
import { randomBytes } from 'node:crypto';
import { AccountType } from '@prisma/client';
import type { CategoryType } from '@prisma/client';
import { lineClient } from '../client';
import { prisma } from '../../prisma';
import { logger } from '../../logger';
import { parseSettingsText, type SettingsParseRaw } from '../../ai/gemini';
import { maskSensitive } from '../../lib/mask';
import { AccessError, type AccessScope } from '../../lib/access';
import { matchInstrument, nextAliases, type MatchCandidate, type MemberRef } from '../../lib/account-match';
import { extractAmounts, currencyInText } from '../../lib/amount-text';
import {
  checkAccountName,
  checkOpeningBalance,
  findNameConflict,
  foreignCurrencyOf,
  groundedText,
  guessAccountType,
  guessCategoryType,
  isCancelWord,
  looksLikeSettingsCommand,
  matchByName,
  parseOwnerText,
  parseTypeValue,
  TYPE_OPTIONS,
  typeLabel,
  type ExistingAccount,
  type OwnerChoice,
} from '../../lib/chat-settings';
import { loadAccessScope } from '../../services/access';
import { createAccount, getAccountsWithBalances } from '../../services/account';
import { recordAudit } from '../../services/audit';
import { CategoryError, cleanCategoryName, createCategory, findCategoryByName, PROTECTED_CATEGORY_NAMES, renameCategory } from '../../services/categories';
import { claimRequest, createSettingRequest, markCancelled, type RequestOp, type RequestPayload } from '../../services/setting-request';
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

type Awaiting = 'name' | 'type' | 'owner' | 'opening' | 'target' | 'new_name' | 'balance_ack' | 'cat_name' | 'cat_type' | 'cat_target' | 'cat_new_name' | 'confirm';
// forMemberId：要動的是這位成員的個人帳戶（不是說話者）→ 走 D18 待對方確認
type AddDraft = { op: 'ADD'; name?: string; type?: AccountType; opening: number; owner?: OwnerChoice; forMemberId?: string };
type RenameDraft = { op: 'RENAME'; targetId?: string; newName?: string; forMemberId?: string };
type ToggleDraft = { op: 'STOP' | 'START'; targetId?: string; balanceAck?: boolean; forMemberId?: string };
type CatAddDraft = { op: 'CAT_ADD'; name?: string; type?: CategoryType };
type CatRenameDraft = { op: 'CAT_RENAME'; targetId?: string; newName?: string };
type DraftData = AddDraft | RenameDraft | ToggleDraft | CatAddDraft | CatRenameDraft;
type Draft = { id: string; familyId: string; memberId: string; at: number; awaiting: Awaiting; data: DraftData };
const drafts = new Map<string, Draft>(); // key: lineUserId

type UndoBase = { id: string; familyId: string; memberId: string; at: number };
type UndoInfo =
  | (UndoBase & { op: 'ADD'; accountId: string })
  | (UndoBase & { op: 'RENAME'; accountId: string; oldName: string; newName: string })
  | (UndoBase & { op: 'STOP' | 'START'; accountId: string })
  | (UndoBase & { op: 'CAT_ADD'; categoryId: string })
  | (UndoBase & { op: 'CAT_RENAME'; categoryId: string; oldName: string; newName: string });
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
const ntd = (n: number) => `${n.toLocaleString('en-US')} 元`;

const OTHER_SETTING_TEXT =
  '這項設定還不能用對話改，請到記帳簿的設定頁處理。\n目前可以用說的：\n  新增玉山銀行帳戶／把台新改名叫台新薪轉\n  停用某某帳戶／啟用某某帳戶\n  新增分類 寵物醫療／把交通分類改名成通勤';
const OTHER_OWNER_TEXT = '這個帳戶你沒有權限動它，我沒有動任何東西。';
const FOREIGN_TEXT = '外幣帳戶目前還不支援（餘額只能用台幣記），這次沒有新增任何東西。之後開放了再跟你說。';
const NOT_FOUND_TEXT = '找不到這個帳戶，沒有動任何東西。';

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

function categoryReason(err: unknown): string {
  if (err instanceof CategoryError) {
    switch (err.code) {
      case 'TOO_LONG':
        return '分類名稱太長了，請在 12 個字以內。';
      case 'LOOKS_LIKE_NUMBER':
        return '分類名稱不能是一長串數字。';
      case 'PROTECTED':
        return '「其他支出」「其他收入」是系統找不到分類時退回用的，不能改名。';
      default:
        return '分類名稱不能是空的，至少要有文字或數字。';
    }
  }
  return '分類名稱不能用。';
}

async function loadExisting(familyId: string, scope: AccessScope): Promise<ExistingAccount[]> {
  const rows = await prisma.account.findMany({ where: { familyId }, select: { id: true, name: true, aliases: true, isArchived: true, ownerMemberId: true } });
  return rows.map((r) => ({ ...r, writable: scope.canWriteAccount(r.id) }));
}

const memberName = (members: MemberRef[], id: string | undefined) => members.find((m) => m.id === id)?.displayName ?? '對方';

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
  const mk = (data: DraftData, awaiting: Awaiting): Draft => ({ id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime(), awaiting, data });
  switch (raw.intent) {
    case 'ADD_ACCOUNT':
      return fillAdd(member, replyToken, mk({ op: 'ADD', opening: 0 }, 'name'), raw, sentence, members, scope);
    case 'RENAME_ACCOUNT':
      return fillRename(member, replyToken, mk({ op: 'RENAME' }, 'target'), raw, sentence, members, cands, scope);
    case 'DEACTIVATE_ACCOUNT':
      return fillToggle(member, replyToken, mk({ op: 'STOP' }, 'target'), raw, sentence, members, cands, scope);
    case 'ACTIVATE_ACCOUNT':
      return fillToggle(member, replyToken, mk({ op: 'START' }, 'target'), raw, sentence, members, cands, scope);
    case 'ADD_CATEGORY':
      return fillCatAdd(member, replyToken, mk({ op: 'CAT_ADD' }, 'cat_name'), raw, sentence);
    case 'RENAME_CATEGORY':
      return fillCatRename(member, replyToken, mk({ op: 'CAT_RENAME' }, 'cat_target'), raw, sentence);
    default:
      return false;
  }
}

/** 草稿進行中，依 op 回到「下一個缺的欄位」 */
async function advance(member: Member, replyToken: string, d: Draft, scope: AccessScope, cands?: MatchCandidate[]): Promise<boolean> {
  switch (d.data.op) {
    case 'ADD':
      return advanceAdd(member, replyToken, d, scope);
    case 'RENAME':
      return advanceRename(member, replyToken, d, scope, cands);
    case 'STOP':
    case 'START':
      return advanceToggle(member, replyToken, d, scope, cands);
    case 'CAT_ADD':
      return advanceCatAdd(member, replyToken, d);
    case 'CAT_RENAME':
      return advanceCatRename(member, replyToken, d);
  }
}

// =============== 新增帳戶 ===============

async function fillAdd(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string, members: MemberRef[], scope: AccessScope): Promise<boolean> {
  const data = d.data as AddDraft;
  // 外幣先不開：AI 說的、或原句程式自己看得出外幣字樣，都直接回「目前不支援」，不建草稿
  if (foreignCurrencyOf(groundedText(raw.currencyText, sentence)) || currencyInText(sentence)) {
    await reply(replyToken, [text(FOREIGN_TEXT)]);
    return true;
  }
  // 歸屬：只有原句真的說了才採用；沒說就問，不預設
  const ownerText = groundedText(raw.ownerText, sentence);
  if (ownerText) {
    const o = parseOwnerText(ownerText, member.id, members);
    if (o) data.owner = o;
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
  if (opening.status === 'unclear') {
    d.awaiting = 'opening';
    await reply(replyToken, [text('期初餘額我沒看清楚，請直接打一個數字，例如 50000。', items(qr('先不設期初', `action=cs_skipopen&d=${d.id}`), cancelBtn(d)))]);
    return true;
  }
  return advanceAdd(member, replyToken, d, scope);
}

async function askOwner(replyToken: string, d: Draft, member: Member, name: string): Promise<boolean> {
  d.awaiting = 'owner';
  d.at = clock().getTime();
  const members = await loadMembers(member.familyId);
  const others = members.filter((m) => m.id !== member.id).slice(0, 3);
  await reply(replyToken, [
    text(
      `「${name}」是誰的帳戶？`,
      items(
        qr('共同', `action=cs_own&d=${d.id}&o=shared`, '共同'),
        qr('我個人', `action=cs_own&d=${d.id}&o=self`, '我個人'),
        ...others.map((m) => qr(`${m.displayName}的`, `action=cs_own&d=${d.id}&o=m:${m.id}`, `${m.displayName}的`)),
        cancelBtn(d),
      ),
    ),
  ]);
  return true;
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
      ? `已經有一個停用中的帳戶叫「${conflict.name}」。要用它的話說「啟用${conflict.name}帳戶」；要新增請換一個名稱。`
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
  if (!data.owner) return askOwner(replyToken, d, member, data.name);
  data.forMemberId = data.owner.kind === 'member' ? data.owner.id : undefined;
  return showSummary(member, replyToken, d);
}

// =============== 找目標帳戶（改名、停用、啟用共用）===============

type TargetData = RenameDraft | ToggleDraft;

/** 用文字找「還在用的」目標帳戶。找到＝寫進草稿、回 'ok'；其他情況已回覆使用者、回 'replied'。 */
async function resolveTarget(member: Member, replyToken: string, d: Draft, rawName: string, members: MemberRef[], cands: MatchCandidate[]): Promise<'ok' | 'replied'> {
  const data = d.data as TargetData;
  const res = matchInstrument(rawName, cands, { speakerId: member.id, members, kinds: ['ACCOUNT'] });
  if (res.status === 'unique') {
    data.targetId = res.pick.id;
    return 'ok';
  }
  d.awaiting = 'target';
  d.at = clock().getTime();
  const writable = cands.filter((c) => c.kind === 'ACCOUNT' && c.writable);
  if (res.status === 'ambiguous') {
    await reply(replyToken, [text(`你說的「${rawName}」是哪一個？`, items(...res.options.map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d)))]);
    return 'replied';
  }
  await reply(replyToken, [
    text(`找不到「${rawName}」這個帳戶。要選哪一個？`, items(...writable.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d))),
  ]);
  return 'replied';
}

/** 啟用用：在「已停用且看得到」的帳戶裡找 */
async function resolveArchivedTarget(member: Member, replyToken: string, d: Draft, rawName: string, scope: AccessScope): Promise<'ok' | 'replied'> {
  const data = d.data as ToggleDraft;
  const archived = (await prisma.account.findMany({ where: { familyId: member.familyId, isArchived: true }, select: { id: true, name: true } })).filter((a) => scope.accountLevel(a.id) !== 'NONE');
  d.awaiting = 'target';
  d.at = clock().getTime();
  if (archived.length === 0) {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text('目前沒有停用中的帳戶可以啟用。')]);
    return 'replied';
  }
  const res = rawName ? matchByName(rawName, archived) : { status: 'none' as const };
  if (res.status === 'unique') {
    data.targetId = res.pick.id;
    return 'ok';
  }
  const opts = res.status === 'ambiguous' ? res.options : archived;
  await reply(replyToken, [
    text(res.status === 'ambiguous' ? `你說的「${rawName}」是哪一個？` : rawName ? `找不到停用中的「${rawName}」。要啟用哪一個？` : '要啟用哪一個帳戶？', items(...opts.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d))),
  ]);
  return 'replied';
}

/** 目標確定後，判斷是不是別人的個人帳戶（→ D18）。看不到的帳戶當作找不到。 */
async function settleOwnerOfTarget(member: Member, replyToken: string, d: Draft, scope: AccessScope): Promise<'ok' | 'replied'> {
  const data = d.data as TargetData;
  const acc = await prisma.account.findFirst({ where: { id: data.targetId!, familyId: member.familyId }, select: { ownerMemberId: true } });
  if (!acc || scope.accountLevel(data.targetId!) === 'NONE') {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text(NOT_FOUND_TEXT)]);
    return 'replied';
  }
  data.forMemberId = acc.ownerMemberId && acc.ownerMemberId !== member.id ? acc.ownerMemberId : undefined;
  return 'ok';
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

async function advanceRename(member: Member, replyToken: string, d: Draft, scope: AccessScope, cands?: MatchCandidate[]): Promise<boolean> {
  const data = d.data as RenameDraft;
  d.at = clock().getTime();
  if (!data.targetId) {
    d.awaiting = 'target';
    const list = (cands ?? (await loadMatchCandidates(member.familyId, scope))).filter((c) => c.kind === 'ACCOUNT' && c.writable);
    await reply(replyToken, [text('要改哪一個帳戶的名稱？', items(...list.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d)))]);
    return true;
  }
  if ((await settleOwnerOfTarget(member, replyToken, d, scope)) === 'replied') return true;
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
  return showSummary(member, replyToken, d);
}

// =============== 停用／啟用帳戶 ===============

async function fillToggle(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string, members: MemberRef[], cands: MatchCandidate[], scope: AccessScope): Promise<boolean> {
  const data = d.data as ToggleDraft;
  drafts.set(member.lineUserId, d);
  const target = groundedText(raw.targetText, sentence) || groundedText(raw.accountNameText, sentence);
  if (data.op === 'START') {
    const r = await resolveArchivedTarget(member, replyToken, d, target, scope);
    if (r === 'replied') return true;
  } else if (target) {
    const r = await resolveTarget(member, replyToken, d, target, members, cands);
    if (r === 'replied') return true;
  }
  return advanceToggle(member, replyToken, d, scope, cands);
}

type Db = Pick<typeof prisma, 'transfer' | 'liability'>;
/** 停用擋下的原因；null＝可以停用。只看資料，不看餘額（餘額是「多問一次」不是「不准」）。 */
async function stopBlocker(db: Db, familyId: string, acc: { id: string; isDefault: boolean }): Promise<string | null> {
  if (acc.isDefault) return '這是預設帳戶，記帳沒指定帳戶時會用它。請先到記帳簿把預設改成別的帳戶，再來停用。';
  const pending = await db.transfer.count({
    where: { familyId, undoneAt: null, confirmStatus: 'PENDING', OR: [{ fromAccountId: acc.id }, { toAccountId: acc.id }] },
  });
  if (pending > 0) return '有一筆轉帳還在等對方確認，等處理完再停用，才不會讓那筆轉帳卡住。';
  const autopay = await db.liability.count({ where: { familyId, payFromAccountId: acc.id, isArchived: false } });
  if (autopay > 0) return '有貸款設定從這個帳戶扣款，請先到記帳簿改掉扣款帳戶，再來停用。';
  return null;
}

async function balanceOf(member: Member, scope: AccessScope, accountId: string): Promise<number | null> {
  const all = await getAccountsWithBalances(member.familyId, true, scope);
  return all.find((a) => a.id === accountId)?.balance ?? null;
}

async function advanceToggle(member: Member, replyToken: string, d: Draft, scope: AccessScope, cands?: MatchCandidate[]): Promise<boolean> {
  const data = d.data as ToggleDraft;
  d.at = clock().getTime();
  if (!data.targetId) {
    d.awaiting = 'target';
    if (data.op === 'START') return (await resolveArchivedTarget(member, replyToken, d, '', scope)) === 'ok' ? advanceToggle(member, replyToken, d, scope) : true;
    const list = (cands ?? (await loadMatchCandidates(member.familyId, scope))).filter((c) => c.kind === 'ACCOUNT' && c.writable);
    await reply(replyToken, [text('要停用哪一個帳戶？', items(...list.slice(0, 4).map((o) => qr(o.name, `action=cs_pick&d=${d.id}&a=${o.id}`, o.name)), cancelBtn(d)))]);
    return true;
  }
  if ((await settleOwnerOfTarget(member, replyToken, d, scope)) === 'replied') return true;
  const acc = await prisma.account.findFirst({ where: { id: data.targetId, familyId: member.familyId } });
  if (!acc) {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text(NOT_FOUND_TEXT)]);
    return true;
  }
  if (data.op === 'STOP') {
    if (acc.isArchived) {
      drafts.delete(member.lineUserId);
      await reply(replyToken, [text(`「${acc.name}」已經是停用的了。`)]);
      return true;
    }
    const why = await stopBlocker(prisma, member.familyId, acc);
    if (why) {
      drafts.delete(member.lineUserId);
      await reply(replyToken, [text(`「${acc.name}」先不能停用：${why}`)]);
      return true;
    }
    // 餘額非 0 要多問一次（別人的帳戶不在這裡看餘額，由本人在確認卡上看）
    if (!data.forMemberId && !data.balanceAck) {
      const bal = await balanceOf(member, scope, acc.id);
      if (bal !== null && bal !== 0) {
        d.awaiting = 'balance_ack';
        await reply(replyToken, [
          text(`「${acc.name}」目前餘額 ${ntd(bal)}。停用後記帳時選不到它，餘額也不會再列在帳戶清單；資料都會保留，之後可以再啟用。\n還要停用嗎？`, items(qr('仍要停用', `action=cs_ack&d=${d.id}`, '仍要停用'), cancelBtn(d))),
        ]);
        return true;
      }
    }
  } else if (!acc.isArchived) {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text(`「${acc.name}」本來就在使用中，不用啟用。`)]);
    return true;
  }
  return showSummary(member, replyToken, d);
}

// =============== 新增分類 ===============

function tryCategoryName(raw: string): string | undefined {
  try {
    return cleanCategoryName(raw);
  } catch {
    return undefined;
  }
}

async function fillCatAdd(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string): Promise<boolean> {
  const data = d.data as CatAddDraft;
  data.name = tryCategoryName(groundedText(raw.categoryNameText, sentence));
  data.type = guessCategoryType(groundedText(raw.categoryTypeText, sentence)) ?? undefined;
  drafts.set(member.lineUserId, d);
  return advanceCatAdd(member, replyToken, d);
}

async function advanceCatAdd(member: Member, replyToken: string, d: Draft): Promise<boolean> {
  const data = d.data as CatAddDraft;
  d.at = clock().getTime();
  if (!data.name) {
    d.awaiting = 'cat_name';
    await reply(replyToken, [text('新分類要叫什麼名稱？例如「寵物醫療」。', items(cancelBtn(d)))]);
    return true;
  }
  const conflict = await findCategoryByName(member.familyId, data.name);
  if (conflict) {
    data.name = undefined;
    d.awaiting = 'cat_name';
    await reply(replyToken, [text(`已經有「${conflict.name}」這個${conflict.type === 'INCOME' ? '收入' : '支出'}分類了。要用別的名稱請直接打新名稱；不新增就按取消。`, items(cancelBtn(d)))]);
    return true;
  }
  if (!data.type) {
    d.awaiting = 'cat_type';
    await reply(replyToken, [text(`「${data.name}」是支出還是收入的分類？`, items(qr('支出', `action=cs_ctype&d=${d.id}&t=EXPENSE`, '支出'), qr('收入', `action=cs_ctype&d=${d.id}&t=INCOME`, '收入'), cancelBtn(d)))]);
    return true;
  }
  return showSummary(member, replyToken, d);
}

// =============== 分類改名 ===============

async function fillCatRename(member: Member, replyToken: string, d: Draft, raw: SettingsParseRaw, sentence: string): Promise<boolean> {
  const data = d.data as CatRenameDraft;
  data.newName = tryCategoryName(groundedText(raw.newNameText, sentence));
  drafts.set(member.lineUserId, d);
  const target = groundedText(raw.targetText, sentence);
  if (target) {
    const r = await resolveCategory(member, replyToken, d, target);
    if (r === 'replied') return true;
  }
  return advanceCatRename(member, replyToken, d);
}

async function resolveCategory(member: Member, replyToken: string, d: Draft, rawName: string): Promise<'ok' | 'replied'> {
  const data = d.data as CatRenameDraft;
  const cats = await prisma.category.findMany({ where: { familyId: member.familyId }, select: { id: true, name: true, type: true }, orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }] });
  const res = matchByName(rawName, cats);
  if (res.status === 'unique') {
    data.targetId = res.pick.id;
    return 'ok';
  }
  d.awaiting = 'cat_target';
  d.at = clock().getTime();
  const opts = res.status === 'ambiguous' ? res.options : cats;
  await reply(replyToken, [
    text(res.status === 'ambiguous' ? `你說的「${rawName}」是哪一個分類？` : `找不到「${rawName}」這個分類。要改哪一個？（也可以直接打分類名稱）`, items(...opts.slice(0, 4).map((o) => qr(o.name, `action=cs_cpick&d=${d.id}&c=${o.id}`, o.name)), cancelBtn(d))),
  ]);
  return 'replied';
}

async function advanceCatRename(member: Member, replyToken: string, d: Draft): Promise<boolean> {
  const data = d.data as CatRenameDraft;
  d.at = clock().getTime();
  if (!data.targetId) {
    d.awaiting = 'cat_target';
    const cats = await prisma.category.findMany({ where: { familyId: member.familyId }, select: { id: true, name: true }, orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }] });
    await reply(replyToken, [text('要改哪一個分類的名稱？（可以直接打分類名稱）', items(...cats.slice(0, 4).map((o) => qr(o.name, `action=cs_cpick&d=${d.id}&c=${o.id}`, o.name)), cancelBtn(d)))]);
    return true;
  }
  const cat = await prisma.category.findFirst({ where: { id: data.targetId, familyId: member.familyId } });
  if (!cat) {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text('找不到這個分類了，沒有動任何東西。')]);
    return true;
  }
  if (PROTECTED_CATEGORY_NAMES.includes(cat.name)) {
    drafts.delete(member.lineUserId);
    await reply(replyToken, [text(categoryReason(new CategoryError('PROTECTED', '')))]);
    return true;
  }
  if (!data.newName) {
    d.awaiting = 'cat_new_name';
    await reply(replyToken, [text(`「${cat.name}」要改成什麼名稱？`, items(cancelBtn(d)))]);
    return true;
  }
  const conflict = await findCategoryByName(member.familyId, data.newName, cat.id);
  if (conflict) {
    data.newName = undefined;
    d.awaiting = 'cat_new_name';
    await reply(replyToken, [text(`已經有「${conflict.name}」這個分類了。要用別的名稱請直接打新名稱；不改就按取消。（要把兩個分類合併請到記帳簿處理）`, items(cancelBtn(d)))]);
    return true;
  }
  return showSummary(member, replyToken, d);
}

// =============== 摘要與確認 ===============

async function showSummary(member: Member, replyToken: string, d: Draft): Promise<boolean> {
  d.awaiting = 'confirm';
  d.at = clock().getTime();
  const members = await loadMembers(member.familyId);
  const forName = (id?: string) => (id ? memberName(members, id) : '');
  const okLabel = (verb: string, forId?: string) => (forId ? `送給${forName(forId)}確認` : verb);
  const askNote = (forId?: string) => (forId ? `\n這是${forName(forId)}的個人帳戶，要${forName(forId)}本人同意才會生效（24 小時內沒回就作廢）。` : '');

  if (d.data.op === 'ADD') {
    const x = d.data;
    const o = x.owner!;
    const ownerLine = o.kind === 'shared' ? '共同（全家可見）' : o.kind === 'self' ? '我個人（其他成員只看得到總額）' : `${forName(o.id)} 個人`;
    const body = ['確認新增帳戶？', `名稱：${x.name}`, `類型：${typeLabel(x.type!)}`, `期初餘額：${ntd(x.opening)}${x.opening === 0 ? '（未設定）' : ''}`, `歸屬：${ownerLine}`].join('\n') + askNote(x.forMemberId);
    await reply(replyToken, [
      text(body, items(qr(okLabel('確認新增', x.forMemberId), `action=cs_ok&d=${d.id}`, '確認新增'), qr('改歸屬', `action=cs_ownask&d=${d.id}`), qr(x.opening ? '改期初餘額' : '補期初餘額', `action=cs_open&d=${d.id}`), cancelBtn(d))),
    ]);
    return true;
  }
  if (d.data.op === 'RENAME') {
    const x = d.data;
    const acc = await prisma.account.findFirst({ where: { id: x.targetId!, familyId: d.familyId }, select: { name: true } });
    await reply(replyToken, [
      text(['確認改名？', `原名稱：${acc?.name ?? ''}`, `新名稱：${x.newName}`, '舊名稱會留成別名，之後記帳說舊叫法還是對得上。'].join('\n') + askNote(x.forMemberId), items(qr(okLabel('確認改名', x.forMemberId), `action=cs_ok&d=${d.id}`, '確認改名'), cancelBtn(d))),
    ]);
    return true;
  }
  if (d.data.op === 'STOP' || d.data.op === 'START') {
    const x = d.data;
    const acc = await prisma.account.findFirst({ where: { id: x.targetId!, familyId: d.familyId }, select: { name: true } });
    const stop = x.op === 'STOP';
    const body = [stop ? '確認停用帳戶？' : '確認重新啟用帳戶？', `帳戶：${acc?.name ?? ''}`, stop ? '停用後記帳時選不到它；所有紀錄都保留，不會刪除。之後說「啟用 XX 帳戶」就能恢復。' : '啟用後記帳時又可以選它，原本的紀錄與餘額都在。'].join('\n') + askNote(x.forMemberId);
    await reply(replyToken, [text(body, items(qr(okLabel(stop ? '確認停用' : '確認啟用', x.forMemberId), `action=cs_ok&d=${d.id}`, stop ? '確認停用' : '確認啟用'), cancelBtn(d)))]);
    return true;
  }
  if (d.data.op === 'CAT_ADD') {
    const x = d.data;
    await reply(replyToken, [text(['確認新增分類？', `名稱：${x.name}`, `類型：${x.type === 'INCOME' ? '收入' : '支出'}`, '分類是全家共用的。'].join('\n'), items(qr('確認新增', `action=cs_ok&d=${d.id}`, '確認新增'), cancelBtn(d)))]);
    return true;
  }
  const x = d.data as CatRenameDraft;
  const cat = await prisma.category.findFirst({ where: { id: x.targetId!, familyId: d.familyId }, select: { name: true } });
  await reply(replyToken, [
    text(['確認分類改名？', `原名稱：${cat?.name ?? ''}`, `新名稱：${x.newName}`, '分類是全家共用的，過去的紀錄會一起顯示新名稱。'].join('\n'), items(qr('確認改名', `action=cs_ok&d=${d.id}`, '確認改名'), cancelBtn(d))),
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
    case 'owner': {
      const o = parseOwnerText(t, member.id, await loadMembers(member.familyId));
      if (!o) return false;
      (d.data as AddDraft).owner = o;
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
      const r =
        d.data.op === 'START'
          ? await resolveArchivedTarget(member, replyToken, d, maskSensitive(t).text, scope)
          : await resolveTarget(member, replyToken, d, maskSensitive(t).text, members, cands);
      if (r === 'replied') return true;
      return advance(member, replyToken, d, scope, cands);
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
    case 'balance_ack': {
      if (!/^(仍要|還是要|確認|確定|好|好的|是|對|沒錯|要)[。.!！\s]*$/.test(t)) return false;
      (d.data as ToggleDraft).balanceAck = true;
      return advanceToggle(member, replyToken, d, scope);
    }
    case 'cat_name': {
      if (extractAmounts(t).length > 0) return false;
      let name: string;
      try {
        name = cleanCategoryName(maskSensitive(t).text);
      } catch (err) {
        await reply(replyToken, [text(`${categoryReason(err)}請再給一個名稱。`, items(cancelBtn(d)))]);
        return true;
      }
      (d.data as CatAddDraft).name = name;
      return advanceCatAdd(member, replyToken, d);
    }
    case 'cat_type': {
      const ty = guessCategoryType(t);
      if (!ty) return false;
      (d.data as CatAddDraft).type = ty;
      return advanceCatAdd(member, replyToken, d);
    }
    case 'cat_target': {
      const r = await resolveCategory(member, replyToken, d, maskSensitive(t).text);
      if (r === 'replied') return true;
      return advanceCatRename(member, replyToken, d);
    }
    case 'cat_new_name': {
      if (extractAmounts(t).length > 0) return false;
      let name: string;
      try {
        name = cleanCategoryName(maskSensitive(t).text);
      } catch (err) {
        await reply(replyToken, [text(`${categoryReason(err)}請再給一個名稱。`, items(cancelBtn(d)))]);
        return true;
      }
      (d.data as CatRenameDraft).newName = name;
      return advanceCatRename(member, replyToken, d);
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
    if (action === 'cs_rq_ok' || action === 'cs_rq_no') return await onRequestAnswer(member, replyToken, params.get('r') ?? '', action === 'cs_rq_ok');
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
      case 'cs_skipopen':
        if (d.data.op !== 'ADD') return false;
        d.data.opening = 0;
        return await advanceAdd(member, replyToken, d, scope);
      case 'cs_own': {
        if (d.data.op !== 'ADD') return false;
        const o = params.get('o') ?? '';
        if (o === 'shared') d.data.owner = { kind: 'shared' };
        else if (o === 'self') d.data.owner = { kind: 'self' };
        else if (o.startsWith('m:')) {
          // 按鈕傳來的 id 不信任：必須是這個家庭的成員
          const id = o.slice(2);
          const m = await prisma.familyMember.findFirst({ where: { id, familyId: member.familyId }, select: { id: true } });
          if (!m) return false;
          d.data.owner = m.id === member.id ? { kind: 'self' } : { kind: 'member', id: m.id };
        } else return false;
        return await advanceAdd(member, replyToken, d, scope);
      }
      case 'cs_ownask':
        if (d.data.op !== 'ADD') return false;
        return await askOwner(replyToken, d, member, d.data.name ?? '這個帳戶');
      case 'cs_open':
        if (d.data.op !== 'ADD') return false;
        d.awaiting = 'opening';
        d.at = clock().getTime();
        await reply(replyToken, [text('期初餘額是多少？直接打數字，例如 50000。', items(qr('先不設期初', `action=cs_skipopen&d=${d.id}`), cancelBtn(d)))]);
        return true;
      case 'cs_ack':
        if (d.data.op !== 'STOP' || d.awaiting !== 'balance_ack') return false;
        d.data.balanceAck = true;
        return await advanceToggle(member, replyToken, d, scope);
      case 'cs_pick': {
        if (d.data.op !== 'RENAME' && d.data.op !== 'STOP' && d.data.op !== 'START') return false;
        const a = params.get('a') ?? '';
        const acc = await prisma.account.findFirst({ where: { id: a, familyId: member.familyId } });
        if (!acc || scope.accountLevel(acc.id) === 'NONE' || acc.isArchived !== (d.data.op === 'START')) {
          await reply(replyToken, [text('找不到這個帳戶了，請再說一次。')]);
          return true;
        }
        d.data.targetId = a;
        return await advance(member, replyToken, d, scope);
      }
      case 'cs_ctype': {
        if (d.data.op !== 'CAT_ADD') return false;
        const t = params.get('t');
        if (t !== 'EXPENSE' && t !== 'INCOME') return false;
        d.data.type = t;
        return await advanceCatAdd(member, replyToken, d);
      }
      case 'cs_cpick': {
        if (d.data.op !== 'CAT_RENAME') return false;
        const c = await prisma.category.findFirst({ where: { id: params.get('c') ?? '', familyId: member.familyId }, select: { id: true } });
        if (!c) {
          await reply(replyToken, [text('找不到這個分類了，請再說一次。')]);
          return true;
        }
        d.data.targetId = c.id;
        return await advanceCatRename(member, replyToken, d);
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

// =============== 實際套用帳戶變更（本人直接做、對方同意後做，共用同一套檢查）===============

type ApplyIn = {
  familyId: string;
  /** 帳戶主人本人的存取範圍（直接做＝說話者；對方同意後＝對方） */
  scope: AccessScope;
  /** 稽核的 actor（發起人） */
  actorId: string;
  approvedBy?: string; // D18：同意的人
  op: 'ADD' | 'RENAME' | 'STOP' | 'START';
  accountId?: string;
  name?: string;
  type?: AccountType;
  opening?: number;
  ownerMemberId?: string | null; // ADD：null＝共同；本人 id＝個人
};
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ApplyOut = { ok: true; message: string; undo?: DistOmit<UndoInfo, 'id' | 'familyId' | 'memberId' | 'at'>; accountId: string; ownerMemberId: string | null } | { ok: false; message: string };

async function applyAccountChange(a: ApplyIn): Promise<ApplyOut> {
  const via: Record<string, string> = { via: 'chat', ...(a.approvedBy ? { approvedBy: a.approvedBy } : {}) };
  const existing = await loadExisting(a.familyId, a.scope);
  if (a.op === 'ADD') {
    if (!a.name || !a.type) return { ok: false, message: '資料不完整，沒有新增。' };
    if (findNameConflict(a.name, existing)) return { ok: false, message: '這個名稱已經被占用了，沒有新增。請重新說一次並換個名稱。' };
    const own = a.scope.resolveOwnership(null, { ownerMemberId: a.ownerMemberId ?? null });
    const acc = await createAccount({ familyId: a.familyId, name: a.name, type: a.type, openingBalance: a.opening ?? 0, ...own });
    await recordAudit({ familyId: a.familyId, actorMemberId: a.actorId, channel: 'LINE', action: 'CREATE', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: own.ownerMemberId, detail: { ...via, fields: ['name', 'type', 'openingBalance', 'owner'], type: a.type } });
    return { ok: true, message: `已新增帳戶「${acc.name}」（${typeLabel(acc.type)}，${own.ownerMemberId ? '個人' : '共同'}）。`, undo: { op: 'ADD', accountId: acc.id }, accountId: acc.id, ownerMemberId: own.ownerMemberId };
  }
  const acc = await prisma.account.findFirst({ where: { id: a.accountId ?? '', familyId: a.familyId } });
  if (!acc) return { ok: false, message: '找不到這個帳戶了，沒有改動。' };
  a.scope.assertAccountWritable(acc.id);
  if (a.op === 'RENAME') {
    if (!a.name) return { ok: false, message: '資料不完整，沒有改名。' };
    if (findNameConflict(a.name, existing, acc.id)) return { ok: false, message: '這個新名稱已經被占用了，沒有改名。請重新說一次並換個名稱。' };
    const aliases = nextAliases(acc.aliases, acc.name, a.name) ?? acc.aliases;
    await prisma.account.update({ where: { id: acc.id }, data: { name: a.name, aliases } });
    await recordAudit({ familyId: a.familyId, actorMemberId: a.actorId, channel: 'LINE', action: 'EDIT', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: acc.ownerMemberId, detail: { ...via, fields: ['name'] } });
    return { ok: true, message: `已把「${acc.name}」改名為「${a.name}」。`, undo: { op: 'RENAME', accountId: acc.id, oldName: acc.name, newName: a.name }, accountId: acc.id, ownerMemberId: acc.ownerMemberId };
  }
  // 停用／啟用：檢查與寫入放同一個交易、鎖住帳戶那一列
  const stop = a.op === 'STOP';
  const res = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${acc.id} FOR UPDATE`;
    const cur = await tx.account.findUnique({ where: { id: acc.id } });
    if (!cur || cur.familyId !== a.familyId) return '找不到這個帳戶了，沒有改動。';
    if (stop) {
      if (cur.isArchived) return `「${cur.name}」已經是停用的了。`;
      const why = await stopBlocker(tx as unknown as Db, a.familyId, cur);
      if (why) return `「${cur.name}」先不能停用：${why}`;
    } else if (!cur.isArchived) return `「${cur.name}」本來就在使用中。`;
    await tx.account.update({ where: { id: acc.id }, data: { isArchived: stop } });
    return null;
  });
  if (res) return { ok: false, message: res };
  await recordAudit({ familyId: a.familyId, actorMemberId: a.actorId, channel: 'LINE', action: 'EDIT', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: acc.ownerMemberId, detail: { ...via, fields: ['isArchived'], archived: stop } });
  return {
    ok: true,
    message: stop ? `已停用帳戶「${acc.name}」。資料都保留，之後說「啟用${acc.name}帳戶」就能恢復。` : `已重新啟用帳戶「${acc.name}」。`,
    undo: { op: stop ? 'STOP' : 'START', accountId: acc.id },
    accountId: acc.id,
    ownerMemberId: acc.ownerMemberId,
  };
}

// =============== 寫入（確認後）===============

async function execute(member: Member, replyToken: string, d: Draft): Promise<boolean> {
  drafts.delete(member.lineUserId); // 先刪草稿：連點兩次確認只會生效一次
  const scope = await loadAccessScope(member.familyId, member.id);
  try {
    // ---- 分類 ----
    if (d.data.op === 'CAT_ADD') {
      const x = d.data;
      if (!x.name || !x.type) throw new Error('draft incomplete');
      const cat = await createCategory({ familyId: member.familyId, name: x.name, type: x.type });
      await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'CREATE', targetType: 'CATEGORY', targetId: cat.id, detail: { via: 'chat', fields: ['name', 'type'], type: cat.type } });
      const u: UndoInfo = { id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime(), op: 'CAT_ADD', categoryId: cat.id };
      putUndo(u);
      await reply(replyToken, [text(`已新增${cat.type === 'INCOME' ? '收入' : '支出'}分類「${cat.name}」。`, items(qr('復原', `action=cs_undo&u=${u.id}`, '復原剛剛的新增')))]);
      return true;
    }
    if (d.data.op === 'CAT_RENAME') {
      const x = d.data;
      if (!x.targetId || !x.newName) throw new Error('draft incomplete');
      const before = await prisma.category.findFirst({ where: { id: x.targetId, familyId: member.familyId } });
      const cat = await renameCategory({ familyId: member.familyId, categoryId: x.targetId, name: x.newName });
      await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'EDIT', targetType: 'CATEGORY', targetId: cat.id, detail: { via: 'chat', fields: ['name'] } });
      const u: UndoInfo = { id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime(), op: 'CAT_RENAME', categoryId: cat.id, oldName: before?.name ?? '', newName: cat.name };
      putUndo(u);
      await reply(replyToken, [text(`已把分類「${before?.name ?? ''}」改名為「${cat.name}」。`, items(qr('復原', `action=cs_undo&u=${u.id}`, '復原剛剛的改名')))]);
      return true;
    }
    // ---- 帳戶：別人的個人帳戶 → D18 待對方確認 ----
    const forId = d.data.forMemberId;
    if (forId) return await submitRequest(member, replyToken, d, forId, scope);
    // ---- 帳戶：共同或自己的 → 直接做 ----
    let input: ApplyIn;
    if (d.data.op === 'ADD') {
      const x = d.data;
      input = { familyId: member.familyId, scope, actorId: member.id, op: 'ADD', name: x.name, type: x.type, opening: x.opening, ownerMemberId: x.owner?.kind === 'self' ? member.id : null };
    } else {
      const x = d.data;
      input = { familyId: member.familyId, scope, actorId: member.id, op: x.op, accountId: x.targetId, name: x.op === 'RENAME' ? (x as unknown as RenameDraft).newName : undefined };
    }
    const r = await applyAccountChange(input);
    if (!r.ok) {
      await reply(replyToken, [text(r.message)]);
      return true;
    }
    const u = r.undo ? ({ ...r.undo, id: newId(), familyId: member.familyId, memberId: member.id, at: clock().getTime() } as UndoInfo) : null;
    if (u) putUndo(u);
    await reply(replyToken, [text(r.message, u ? items(qr('復原', `action=cs_undo&u=${u.id}`, '復原剛剛的變更')) : undefined)]);
    return true;
  } catch (err) {
    if (err instanceof AccessError) {
      await reply(replyToken, [text(OTHER_OWNER_TEXT)]);
      return true;
    }
    if (err instanceof CategoryError) {
      await reply(replyToken, [text(err.code === 'DUPLICATE' ? '剛剛這個名稱已經被占用了，沒有改動。請重新說一次並換個名稱。' : err.code === 'NOT_FOUND' ? '找不到這個分類了，沒有改動。' : `${categoryReason(err)}沒有改動。`)]);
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

// =============== D18：送出待對方確認 ===============

const requestCard = (body: string, rid: string) => ({
  type: 'template',
  altText: '有一項設定變更要你確認',
  template: {
    type: 'buttons',
    text: body.slice(0, 160),
    actions: [
      { type: 'postback', label: '同意', data: `action=cs_rq_ok&r=${rid}`, displayText: '同意' },
      { type: 'postback', label: '拒絕', data: `action=cs_rq_no&r=${rid}`, displayText: '拒絕' },
    ],
  },
});

async function push(to: string, messages: any[]) {
  try {
    await lineClient.pushMessage({ to, messages });
  } catch (err) {
    logger.error({ err }, 'settings push failed');
  }
}

async function describeRequest(op: string, accountName: string, payload: RequestPayload, requester: string): Promise<string> {
  switch (op) {
    case 'ADD_ACCOUNT':
      return `${requester} 想在你名下新增個人帳戶「${payload.name ?? ''}」（${typeLabel((payload.type ?? 'OTHER') as AccountType)}）。`;
    case 'RENAME_ACCOUNT':
      return `${requester} 想把你的帳戶「${accountName}」改名為「${payload.name ?? ''}」。`;
    case 'DEACTIVATE_ACCOUNT':
      return `${requester} 想停用你的帳戶「${accountName}」（資料保留、可再啟用）。`;
    default:
      return `${requester} 想重新啟用你的帳戶「${accountName}」。`;
  }
}

async function submitRequest(member: Member, replyToken: string, d: Draft, targetId: string, scope: AccessScope): Promise<boolean> {
  const target = await prisma.familyMember.findFirst({ where: { id: targetId, familyId: member.familyId } });
  if (!target || target.id === member.id) {
    await reply(replyToken, [text('找不到這位成員，沒有送出。')]);
    return true;
  }
  let op: RequestOp;
  let accountId: string | null = null;
  let payload: RequestPayload = {};
  let accountName = '';
  const existing = await loadExisting(member.familyId, scope);
  if (d.data.op === 'ADD') {
    const x = d.data;
    if (!x.name || !x.type) throw new Error('draft incomplete');
    if (findNameConflict(x.name, existing)) {
      await reply(replyToken, [text('剛剛這個名稱已經被占用了，沒有送出。請重新說一次並換個名稱。')]);
      return true;
    }
    op = 'ADD_ACCOUNT';
    payload = { name: x.name, type: x.type, opening: x.opening };
  } else if (d.data.op === 'RENAME' || d.data.op === 'STOP' || d.data.op === 'START') {
    const x = d.data;
    const acc = await prisma.account.findFirst({ where: { id: x.targetId ?? '', familyId: member.familyId } });
    // 看不到的帳戶當作找不到；而且這個帳戶現在必須真的是 target 的個人帳戶
    if (!acc || scope.accountLevel(acc.id) === 'NONE' || acc.ownerMemberId !== target.id) {
      await reply(replyToken, [text(NOT_FOUND_TEXT)]);
      return true;
    }
    accountId = acc.id;
    accountName = acc.name;
    if (x.op === 'RENAME') {
      if (!x.newName || findNameConflict(x.newName, existing, acc.id)) {
        await reply(replyToken, [text('這個新名稱已經被占用了，沒有送出。請重新說一次並換個名稱。')]);
        return true;
      }
      op = 'RENAME_ACCOUNT';
      payload = { name: x.newName };
    } else if (x.op === 'STOP') {
      const why = acc.isArchived ? '已經是停用的了。' : await stopBlocker(prisma, member.familyId, acc);
      if (why) {
        await reply(replyToken, [text(`「${acc.name}」先不能停用：${why}`)]);
        return true;
      }
      op = 'DEACTIVATE_ACCOUNT';
    } else {
      if (!acc.isArchived) {
        await reply(replyToken, [text(`「${acc.name}」本來就在使用中。`)]);
        return true;
      }
      op = 'ACTIVATE_ACCOUNT';
    }
  } else {
    throw new Error('not an account op');
  }
  const req = await createSettingRequest({ familyId: member.familyId, requesterMemberId: member.id, targetMemberId: target.id, op, accountId, payload, now: clock() });
  if (req === 'TOO_MANY') {
    await reply(replyToken, [text(`你已經有好幾件事在等${target.displayName}確認了，請等他處理完再送新的。`)]);
    return true;
  }
  await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'CREATE', targetType: 'SETTING_REQUEST', targetId: req.id, subjectMemberId: target.id, detail: { via: 'chat', op } });
  await push(target.lineUserId, [requestCard(await describeRequest(op, accountName, payload, member.displayName), req.id)]);
  await reply(replyToken, [text(`已請${target.displayName}確認，他同意後才會生效；24 小時內沒回就作廢。結果我會再通知你。`)]);
  return true;
}

/** 對方按同意／拒絕 */
async function onRequestAnswer(member: Member, replyToken: string, rid: string, yes: boolean): Promise<boolean> {
  const now = clock();
  const req = await claimRequest(rid, member.familyId, member.id, yes ? 'CONFIRMED' : 'REJECTED', now);
  if (!req) {
    await reply(replyToken, [text('這張確認卡已經失效了（逾時、已處理過，或不是給你的）。')]);
    return true;
  }
  const requester = await prisma.familyMember.findFirst({ where: { id: req.requesterMemberId, familyId: member.familyId } });
  const payload = (req.payload ?? {}) as RequestPayload;
  const accName = req.accountId ? (await prisma.account.findFirst({ where: { id: req.accountId, familyId: member.familyId }, select: { name: true } }))?.name ?? '' : '';
  const label = (await describeRequest(req.op, accName, payload, requester?.displayName ?? '家人')).replace(/^.+? 想/, '').replace(/你名下|你的/g, '').replace(/。$/, '');
  if (!yes) {
    await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'REJECT', targetType: 'SETTING_REQUEST', targetId: req.id, subjectMemberId: member.id, detail: { via: 'chat', op: req.op } });
    await reply(replyToken, [text('好的，已拒絕，沒有改動任何東西。')]);
    if (requester) await push(requester.lineUserId, [text(`${member.displayName} 拒絕了你的設定變更（想${label}），沒有改動任何東西。`)]);
    return true;
  }
  let result: ApplyOut;
  try {
    const scope = await loadAccessScope(member.familyId, member.id); // 用「對方本人」的範圍檢查與寫入
    const opMap = { ADD_ACCOUNT: 'ADD', RENAME_ACCOUNT: 'RENAME', DEACTIVATE_ACCOUNT: 'STOP', ACTIVATE_ACCOUNT: 'START' } as const;
    const op = opMap[req.op as keyof typeof opMap];
    if (!op) throw new Error('unknown op');
    const type = payload.type && (Object.values(AccountType) as string[]).includes(payload.type) ? (payload.type as AccountType) : undefined;
    const opening = typeof payload.opening === 'number' && Number.isFinite(payload.opening) && payload.opening >= 0 ? payload.opening : 0;
    result = await applyAccountChange({ familyId: member.familyId, scope, actorId: req.requesterMemberId, approvedBy: member.id, op, accountId: req.accountId ?? undefined, name: payload.name, type, opening, ownerMemberId: member.id });
  } catch (err) {
    logger.error({ err }, 'settings request apply failed');
    result = { ok: false, message: err instanceof AccessError ? '這個帳戶現在不是你的個人帳戶，沒有改動。' : '套用時出了問題，沒有改動任何東西。' };
  }
  if (!result.ok) {
    await markCancelled(req.id, now);
    await reply(replyToken, [text(`沒有套用：${result.message}`)]);
    if (requester) await push(requester.lineUserId, [text(`${member.displayName} 同意了，但沒能套用（想${label}）：${result.message}`)]);
    return true;
  }
  await recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'CONFIRM', targetType: 'SETTING_REQUEST', targetId: req.id, subjectMemberId: member.id, detail: { via: 'chat', op: req.op } });
  await reply(replyToken, [text(`已同意。${result.message}`)]);
  if (requester) await push(requester.lineUserId, [text(`${member.displayName} 同意了，已完成：${result.message}`)]);
  return true;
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
  if (u.op === 'CAT_ADD' || u.op === 'CAT_RENAME') return undoCategory(member, replyToken, u);
  const scope = await loadAccessScope(member.familyId, member.id);
  const acc = await prisma.account.findFirst({ where: { id: u.accountId, familyId: member.familyId } });
  if (!acc || !scope.canWriteAccount(acc.id)) {
    await reply(replyToken, [text('找不到這個帳戶，或你沒有權限動它，沒有復原。')]);
    return true;
  }
  const audit = (undid: string, fields?: string[]) =>
    recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'UNDO', targetType: 'ACCOUNT', targetId: acc.id, subjectMemberId: acc.ownerMemberId, detail: { via: 'chat', undid, ...(fields ? { fields } : {}) } });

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
    await audit('ADD');
    await reply(replyToken, [text(`已復原：帳戶「${acc.name}」已停用（沒有硬刪）。之後要用同名帳戶請說「啟用${acc.name}帳戶」。`)]);
    return true;
  }
  if (u.op === 'STOP' || u.op === 'START') {
    const wantArchived = u.op === 'START'; // 復原停用＝啟用；復原啟用＝再停用
    const msg = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${acc.id} FOR UPDATE`;
      const cur = await tx.account.findUnique({ where: { id: acc.id } });
      if (!cur || cur.isArchived === wantArchived) return '這個帳戶的狀態之後又被改過，沒有復原。';
      if (wantArchived) {
        const why = await stopBlocker(tx as unknown as Db, member.familyId, cur);
        if (why) return `沒有復原：${why}`;
      }
      await tx.account.update({ where: { id: acc.id }, data: { isArchived: wantArchived } });
      return null;
    });
    if (msg) {
      await reply(replyToken, [text(msg)]);
      return true;
    }
    await audit(u.op, ['isArchived']);
    await reply(replyToken, [text(wantArchived ? `已復原：帳戶「${acc.name}」又停用了。` : `已復原：帳戶「${acc.name}」恢復使用。`)]);
    return true;
  }
  if (u.op !== 'RENAME') return true;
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
  await audit('RENAME', ['name']);
  await reply(replyToken, [text(`已復原：名稱改回「${u.oldName}」。`)]);
  return true;
}

async function undoCategory(member: Member, replyToken: string, u: Extract<UndoInfo, { op: 'CAT_ADD' | 'CAT_RENAME' }>): Promise<boolean> {
  const cat = await prisma.category.findFirst({ where: { id: u.categoryId, familyId: member.familyId } });
  if (!cat) {
    await reply(replyToken, [text('找不到這個分類，沒有復原。')]);
    return true;
  }
  const audit = (undid: string) => recordAudit({ familyId: member.familyId, actorMemberId: member.id, channel: 'LINE', action: 'UNDO', targetType: 'CATEGORY', targetId: cat.id, detail: { via: 'chat', undid } });
  if (u.op === 'CAT_ADD') {
    // 分類沒有「停用」欄位：只有剛建好、還沒被任何紀錄用到才能撤掉（數量檢查與刪除同一個交易）
    const removed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Category" WHERE id = ${cat.id} FOR UPDATE`;
      const used =
        (await tx.transaction.count({ where: { categoryId: cat.id } })) +
        (await tx.budget.count({ where: { categoryId: cat.id } })) +
        (await tx.receiptItem.count({ where: { categoryId: cat.id } })) +
        (await tx.recurringRule.count({ where: { categoryId: cat.id } }));
      if (used > 0) return false;
      await tx.category.delete({ where: { id: cat.id } });
      return true;
    });
    if (!removed) {
      await reply(replyToken, [text(`分類「${cat.name}」已經有紀錄、預算或固定收支在用，不能直接復原（避免弄丟資料）。`)]);
      return true;
    }
    await audit('CAT_ADD');
    await reply(replyToken, [text(`已復原：分類「${cat.name}」已移除（它還沒被任何紀錄使用）。`)]);
    return true;
  }
  if (cat.name !== u.newName) {
    await reply(replyToken, [text('這個分類之後又被改過名稱，沒有復原。')]);
    return true;
  }
  try {
    await renameCategory({ familyId: member.familyId, categoryId: cat.id, name: u.oldName });
  } catch (err) {
    await reply(replyToken, [text(err instanceof CategoryError && err.code === 'DUPLICATE' ? `舊名稱「${u.oldName}」已經被別的分類用了，沒有復原。` : '沒有復原。')]);
    return true;
  }
  await audit('CAT_RENAME');
  await reply(replyToken, [text(`已復原：分類名稱改回「${u.oldName}」。`)]);
  return true;
}
