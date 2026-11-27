// 預設分類（建立家庭時自動套用）
export const DEFAULT_CATEGORIES = [
  // 支出
  { name: '餐飲', icon: '🍱', type: 'EXPENSE', sortOrder: 1 },
  { name: '交通', icon: '🚗', type: 'EXPENSE', sortOrder: 2 },
  { name: '購物', icon: '🛒', type: 'EXPENSE', sortOrder: 3 },
  { name: '生活', icon: '🏠', type: 'EXPENSE', sortOrder: 4 },
  { name: '娛樂', icon: '🎮', type: 'EXPENSE', sortOrder: 5 },
  { name: '醫療', icon: '💊', type: 'EXPENSE', sortOrder: 6 },
  { name: '教育', icon: '📚', type: 'EXPENSE', sortOrder: 7 },
  { name: '寵物', icon: '🐾', type: 'EXPENSE', sortOrder: 8 },
  { name: '其他支出', icon: '📌', type: 'EXPENSE', sortOrder: 99 },
  // 收入
  { name: '薪資', icon: '💰', type: 'INCOME', sortOrder: 1 },
  { name: '獎金', icon: '🎁', type: 'INCOME', sortOrder: 2 },
  { name: '投資', icon: '📈', type: 'INCOME', sortOrder: 3 },
  { name: '其他收入', icon: '📌', type: 'INCOME', sortOrder: 99 },
] as const;

// ---- 分類新增與改名（對話改設定 P1、LIFF 共用）----
import { prisma } from '../prisma';
import type { CategoryType } from '@prisma/client';
import { baseNormalize } from '../lib/account-match';

export class CategoryError extends Error {
  constructor(
    public code: 'EMPTY' | 'TOO_LONG' | 'LOOKS_LIKE_NUMBER' | 'DUPLICATE' | 'NOT_FOUND' | 'PROTECTED' | 'BAD_TYPE',
    message: string,
  ) {
    super(message);
  }
}

export const MAX_CATEGORY_NAME = 12;
// 程式裡有「找不到分類就退回」的固定名稱，不能改名（否則收據、文字記帳的退回會斷）
export const PROTECTED_CATEGORY_NAMES = ['其他支出', '其他收入'];

/** 去控制字元、合併空白；「餐飲分類」「餐飲類別」→「餐飲」（剩不到 2 字就保留）。回傳檢查過的名稱或丟 CategoryError。 */
export function cleanCategoryName(raw: string): string {
  const s = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const stripped = s.replace(/(的)?(分類|類別)$/, '').trim();
  const name = [...stripped].length >= 2 ? stripped : s;
  if (!name || /^(分類|類別)$/.test(name)) throw new CategoryError('EMPTY', '分類名稱不能是空的');
  if (!/[\p{L}\p{N}]/u.test(name)) throw new CategoryError('EMPTY', '分類名稱至少要有文字或數字');
  if (/\d{8,}/.test(name.replace(/[\s-]/g, ''))) throw new CategoryError('LOOKS_LIKE_NUMBER', '分類名稱不能是長串數字');
  if ([...name].length > MAX_CATEGORY_NAME) throw new CategoryError('TOO_LONG', `分類名稱請在 ${MAX_CATEGORY_NAME} 個字以內`);
  return name;
}

/** 同家庭內名稱（全半形、大小寫、台臺正規化後）相同的分類 */
export async function findCategoryByName(familyId: string, name: string, excludeId?: string) {
  const rows = await prisma.category.findMany({ where: { familyId }, select: { id: true, name: true, type: true } });
  const base = baseNormalize(name);
  return rows.find((r) => r.id !== excludeId && baseNormalize(r.name) === base) ?? null;
}

export async function createCategory(params: { familyId: string; name: string; type: CategoryType; icon?: string | null }) {
  if (params.type !== 'EXPENSE' && params.type !== 'INCOME') throw new CategoryError('BAD_TYPE', '分類類型只能是支出或收入');
  const name = cleanCategoryName(params.name);
  if (await findCategoryByName(params.familyId, name)) throw new CategoryError('DUPLICATE', '已經有同名的分類');
  // 排序放在「其他」（99）前面
  const max = await prisma.category.aggregate({ where: { familyId: params.familyId, type: params.type, sortOrder: { lt: 99 } }, _max: { sortOrder: true } });
  try {
    return await prisma.category.create({
      data: { familyId: params.familyId, name, type: params.type, icon: params.icon ?? null, sortOrder: Math.min(98, (max._max.sortOrder ?? 0) + 1) },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') throw new CategoryError('DUPLICATE', '已經有同名的分類');
    throw err;
  }
}

/** 改名：只能改自己家庭的；「其他支出／其他收入」不能改；同名（含正規化後相同）丟 DUPLICATE */
export async function renameCategory(params: { familyId: string; categoryId: string; name: string }) {
  const cat = await prisma.category.findFirst({ where: { id: params.categoryId, familyId: params.familyId } });
  if (!cat) throw new CategoryError('NOT_FOUND', '找不到這個分類');
  if (PROTECTED_CATEGORY_NAMES.includes(cat.name)) throw new CategoryError('PROTECTED', '「其他支出」「其他收入」是系統退回用的，不能改名');
  const name = cleanCategoryName(params.name);
  if (await findCategoryByName(params.familyId, name, cat.id)) throw new CategoryError('DUPLICATE', '已經有同名的分類');
  try {
    return await prisma.category.update({ where: { id: cat.id }, data: { name } });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') throw new CategoryError('DUPLICATE', '已經有同名的分類');
    throw err;
  }
}
