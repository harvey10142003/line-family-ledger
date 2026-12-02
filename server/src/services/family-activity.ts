// 家庭「使用」紀錄（個資法落地 E-1）：任一成員在聊天室傳訊（文字、照片、檔案、按鈕）或開啟記帳簿網頁，
// 就更新 Family.lastActiveAt，並清掉不活躍通知標記（30 日內有人使用＝保留）。
// 節流：同一個家庭一小時最多寫一次（多台機器各自節流也沒關係，只是多寫一兩次）。
import { prisma } from '../prisma';
import { logger } from '../logger';
import { ACTIVE_TOUCH_THROTTLE_MS } from '../lib/privacy';

const lastTouch = new Map<string, number>();

export async function touchFamilyActive(familyId: string, now: Date = new Date()): Promise<void> {
  const t = now.getTime();
  const prev = lastTouch.get(familyId);
  if (prev !== undefined && t - prev < ACTIVE_TOUCH_THROTTLE_MS) return;
  lastTouch.set(familyId, t);
  if (lastTouch.size > 5000) lastTouch.clear();
  try {
    await prisma.family.updateMany({ where: { id: familyId }, data: { lastActiveAt: now, inactiveNoticeAt: null } });
  } catch (err) {
    lastTouch.delete(familyId);
    logger.error({ error: err instanceof Error ? err.name : typeof err }, 'touchFamilyActive failed'); // 記不到活動不能擋住使用者
  }
}

/** 只給測試用：清掉節流記憶。 */
export function resetTouchThrottleForTest(): void {
  lastTouch.clear();
}
