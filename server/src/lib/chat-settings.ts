// 對話改設定的純函式（規格 docs/specs/chat-settings-2026-11-27.md）。
// AI 只給意圖與欄位原文；這裡負責：規則閘門、原文必須出現在原句、名稱檢查、類型對照、期初餘額複核、帳戶比對。
// 沒有任何資料庫或 LINE 呼叫，方便單元測試。
import type { AccountType } from '@prisma/client';
import { baseNormalize, normalizeName } from './account-match';
import { currencyCode, extractAmounts } from './amount-text';

// ---------- 規則閘門（先不花 AI）----------
const SETTING_NOUN = /帳戶|戶頭|帳號/;
const ADD_VERB = /新增|新建|建立|開一個|開個|加一個|增加|創一個|多一個|設一個/;
const STOP_VERB = /停用|刪除|刪掉|關閉|移除|封存|不要用/;
const RENAME_STRONG = /改名|更名|重新命名|改叫|換名字|名稱改/;
const RENAME_WEAK = /改成|改為|換成/;
const START_VERB = /啟用|重新啟用|恢復|重新開啟|復用/;
const CATEGORY_NOUN = /分類|類別/;

/** 句子像不像「改設定」指令。只是便宜的初篩，真正的意圖由 AI 與後續檢查判斷。 */
export function looksLikeSettingsCommand(sentence: string): boolean {
  const s = sentence ?? '';
  if (s.length > 80) return false; // 太長多半是記帳備註或貼上來的文字
  if (RENAME_STRONG.test(s)) return true;
  if (SETTING_NOUN.test(s) && (ADD_VERB.test(s) || RENAME_WEAK.test(s) || STOP_VERB.test(s) || START_VERB.test(s))) return true;
  if (CATEGORY_NOUN.test(s) && (ADD_VERB.test(s) || RENAME_WEAK.test(s))) return true;
  return false;
}

/** 取消字眼：草稿進行中，使用者打這些就終止 */
export function isCancelWord(t: string): boolean {
  return /^(取消|不要了?|算了|不用了?|cancel)[。.!！\s]*$/i.test((t ?? '').trim());
}

// ---------- 原文必須在原句裡 ----------
/** AI 回的欄位原文必須真的出現在使用者原句（正規化後）；對不上就當沒說。 */
export function groundedText(field: string, sentence: string): string {
  const f = (field ?? '').trim();
  if (!f) return '';
  return baseNormalize(sentence).includes(baseNormalize(f)) ? f : '';
}

// ---------- 名稱 ----------
export type NameCheck = { ok: true; name: string } | { ok: false; reason: 'empty' | 'too_long' | 'looks_like_number' | 'symbols_only' };
export const MAX_ACCOUNT_NAME = 20;

export function cleanAccountName(raw: string): string {
  const s = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(帳戶|戶頭|帳號)$/.test(s)) return ''; // 只回了「帳戶」＝沒給名稱
  // 使用者常把「帳戶」「戶頭」一起打進名稱：「玉山銀行帳戶」→「玉山銀行」；剩不到 2 個字就保留（「假帳戶」）
  const stripped = s.replace(/(的)?(帳戶|戶頭|帳號)$/, '').trim();
  return [...stripped].length >= 2 ? stripped : s;
}

export function checkAccountName(raw: string): NameCheck {
  const name = cleanAccountName(raw);
  if (!name) return { ok: false, reason: 'empty' };
  if (/\d{8,}/.test(name.replace(/[\s-]/g, ''))) return { ok: false, reason: 'looks_like_number' };
  if (!/[\p{L}\p{N}]/u.test(name)) return { ok: false, reason: 'symbols_only' };
  if ([...name].length > MAX_ACCOUNT_NAME) return { ok: false, reason: 'too_long' };
  return { ok: true, name };
}

export interface ExistingAccount {
  id: string;
  name: string;
  aliases: string[];
  isArchived: boolean;
  ownerMemberId: string | null;
  writable: boolean;
}

/** 名稱跟既有帳戶（含停用）或其別名等價？excludeId＝改名時排除自己。 */
export function findNameConflict(name: string, accounts: ExistingAccount[], excludeId?: string): ExistingAccount | null {
  const n = normalizeName(name);
  const base = baseNormalize(name);
  for (const a of accounts) {
    if (a.id === excludeId) continue;
    if (baseNormalize(a.name) === base || normalizeName(a.name) === n) return a;
    if (a.aliases.some((x) => normalizeName(x) === n)) return a;
  }
  return null;
}

// ---------- 類型 ----------
export const TYPE_OPTIONS: { type: AccountType; label: string }[] = [
  { type: 'CASH', label: '現金' },
  { type: 'BANK', label: '銀行' },
  { type: 'EPAYMENT', label: '電子支付' },
  { type: 'TIME_DEPOSIT', label: '定存' },
  { type: 'SECURITIES', label: '證券' },
  { type: 'OTHER', label: '其他' },
];

export const typeLabel = (t: AccountType): string =>
  ({ CASH: '現金', BANK: '銀行', CREDIT_CARD: '信用卡', EPAYMENT: '電子支付', OTHER: '其他', TIME_DEPOSIT: '定存', SECURITIES: '證券', INVESTMENT: '基金／保單', CRYPTO: '虛擬資產' } as Record<string, string>)[t] ?? '其他';

export type TypeGuess = { status: 'type'; type: AccountType } | { status: 'credit_card' } | { status: 'unknown' };

/** 類型原文（或帳戶名稱）→ 類型。對不到＝unknown（要問）。「信用卡」不是帳戶類型。 */
export function guessAccountType(typeText: string, name = ''): TypeGuess {
  for (const src of [typeText, name]) {
    const s = baseNormalize(src);
    if (!s) continue;
    if (/信用卡|刷卡/.test(s)) return { status: 'credit_card' };
    if (/現金|零用金|錢包現金/.test(s)) return { status: 'type', type: 'CASH' };
    if (/定存|定期存款/.test(s)) return { status: 'type', type: 'TIME_DEPOSIT' };
    if (/證券|股票|券商/.test(s)) return { status: 'type', type: 'SECURITIES' };
    if (/基金|保單|保險/.test(s)) return { status: 'type', type: 'INVESTMENT' };
    if (/虛擬|加密|比特幣|bitcoin|btc|usdt/.test(s)) return { status: 'type', type: 'CRYPTO' };
    if (/電子支付|電子錢包|電支|linepay|街口|悠遊|一卡通|paypal|applepay|行動支付/.test(s)) return { status: 'type', type: 'EPAYMENT' };
    if (/銀行|郵局|活存|活期|儲蓄|薪轉|網銀|bank/.test(s)) return { status: 'type', type: 'BANK' };
  }
  return { status: 'unknown' };
}

/** Quick Reply 點選的類型值（只認列舉內的字串） */
export function parseTypeValue(v: string | null): AccountType | null {
  return TYPE_OPTIONS.find((o) => o.type === v)?.type ?? null;
}

// ---------- 期初餘額 ----------
export type OpeningCheck = { status: 'none' } | { status: 'ok'; amount: number } | { status: 'unclear' };

/** AI 說有期初餘額（原文）→ 程式從原文再抓一次，必須恰好一個非負數；抓不到或多個就 unclear（要問）。 */
export function checkOpeningBalance(openingText: string): OpeningCheck {
  const t = (openingText ?? '').trim();
  if (!t) return { status: 'none' };
  const nums = extractAmounts(t);
  if (nums.length !== 1 || !(nums[0] >= 0) || nums[0] > 1e10) return { status: 'unclear' };
  return { status: 'ok', amount: nums[0] };
}

// ---------- 幣別 ----------
/** 有講外幣 → 回幣別代碼；台幣或沒講 → null */
export function foreignCurrencyOf(currencyText: string): string | null {
  const c = currencyCode(currencyText);
  return c && c !== 'TWD' ? c : null;
}

// ---------- P1：分類、歸屬 ----------
export type CategoryRef = { id: string; name: string; type: 'EXPENSE' | 'INCOME' };

/** 用文字找分類或已停用帳戶（只有 id 與 name 的清單）：名稱正規化後相同＝唯一；否則包含關係（至少 2 字）找候選。 */
export function matchByName<T extends { id: string; name: string }>(text: string, cats: T[]): { status: 'unique'; pick: T } | { status: 'ambiguous'; options: T[] } | { status: 'none' } {
  const full = baseNormalize(text);
  const stripped = full.replace(/(的)?(分類|類別|帳戶|戶頭)$/, '');
  const t = stripped.length >= 2 ? stripped : full; // 「舊戶頭」去掉尾巴只剩 1 字就保留原樣
  if (!t) return { status: 'none' };
  const exact = cats.filter((c) => baseNormalize(c.name) === t);
  if (exact.length === 1) return { status: 'unique', pick: exact[0] };
  if (t.length < 2) return { status: 'none' };
  const part = cats.filter((c) => {
    const n = baseNormalize(c.name);
    return n.includes(t) || t.includes(n);
  });
  if (part.length === 1) return { status: 'unique', pick: part[0] };
  if (part.length > 1) return { status: 'ambiguous', options: part };
  return { status: 'none' };
}

/** 分類類型原文 → 類型；沒說或對不到＝null（要問，不猜） */
export function guessCategoryType(text: string): 'EXPENSE' | 'INCOME' | null {
  const s = baseNormalize(text);
  if (/收入|進帳|薪水|薪資|賺/.test(s)) return 'INCOME';
  if (/支出|花費|開銷|花/.test(s)) return 'EXPENSE';
  return null;
}

export type OwnerChoice = { kind: 'shared' } | { kind: 'self' } | { kind: 'member'; id: string };

/** 歸屬原文／答覆 → 選擇。對不到＝null（要問，不預設）。members 是家庭成員（含說話者）。 */
export function parseOwnerText(text: string, speakerId: string, members: { id: string; displayName: string }[]): OwnerChoice | null {
  const s = baseNormalize(text);
  if (!s) return null;
  const sorted = [...members].sort((a, b) => b.displayName.length - a.displayName.length);
  for (const m of sorted) {
    const dn = baseNormalize(m.displayName);
    if (dn && s.includes(dn)) return m.id === speakerId ? { kind: 'self' } : { kind: 'member', id: m.id };
  }
  if (/共同|全家|家人|大家|公用|共用/.test(s)) return { kind: 'shared' };
  if (/個人|私人|自己|我的|^我$/.test(s)) return { kind: 'self' };
  return null;
}
