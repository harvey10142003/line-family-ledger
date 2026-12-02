// 個資法落地（工程落地清單 A～E，2026-12-03）：版本常數、保存期限、給家人看的告知文字。
//
// PRIVACY_POLICY_VERSION 是單一來源：同意紀錄、歡迎訊息、同意按鈕、LIFF 加入都讀它。
// 政策頁（web/lib/privacy-policy.ts）要有同一個版本；privacy-copy.test.ts 會比對兩邊，改版漏改一邊就紅。
// 這支沒有任何 import（純常數＋純函式），測試與前端都能放心讀。

export const PRIVACY_POLICY_VERSION = '1.0';
/** 這個版本（含）以後的同意仍然有效；重大變更時把它調到新版，既有成員下次互動就要重新確認。 */
export const PRIVACY_MIN_VALID_VERSION = '1.0';
export const PRIVACY_URL = 'https://money.ugomk.com/privacy';

// ---- 保存期限（政策第四點、第八點）----
export const INACTIVE_FAMILY_MONTHS = 24; // 全體成員連續 24 個月沒使用
export const INACTIVE_NOTICE_DAYS = 30; // 通知後 30 日仍無人使用即刪除
export const FAMILY_DELETE_WAIT_DAYS = 14; // 刪除整個家庭的等待期
export const AUDIT_RETENTION_YEARS = 3; // 存取與操作紀錄
export const ERASURE_LIST_DAYS = 30; // 已刪除內部編號清單＝備份保存期
export const ACTIVE_TOUCH_THROTTLE_MS = 60 * 60 * 1000; // lastActiveAt 一小時內只寫一次

export const LEFT_MEMBER_NAME = '已離開的成員';
export const leftMemberLineId = (familyId: string): string => `left:${familyId}`;

/** 版本號比大小（"1.0" < "1.10" < "2.0"）。 */
export function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** 既有同意是否仍有效（版本不低於 PRIVACY_MIN_VALID_VERSION）。 */
export function isConsentVersionValid(version: string | null | undefined): boolean {
  return !!version && compareVersion(version, PRIVACY_MIN_VALID_VERSION) >= 0;
}

/**
 * 同意閘門（既有成員重新確認）。預設開；只有測試與還沒要上線的環境設 PRIVACY_CONSENT_GATE=off 才關。
 * 沒同意前 LIFF 只放行「查看、匯出、刪除」，LINE 對話只回確認卡。
 */
export function consentGateOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PRIVACY_CONSENT_GATE !== 'off';
}

/**
 * 收據影像／PDF 送 Gemini 的總開關（預設關閉）。
 * 只有環境變數 GEMINI_IMAGE_RECOGNITION_ENABLED=true 才開；Shark 確認 Gemini 金鑰所屬專案是付費層之後才開。
 * 每次呼叫時才讀，不在載入時定死（測試與換設定都不用重開機）。
 */
export function isImageRecognitionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GEMINI_IMAGE_RECOGNITION_ENABLED === 'true';
}

/** 開關關閉時，回給家人的提示（圖片與 PDF 共用，不能默默失敗）。 */
export const IMAGE_RECOGNITION_PAUSED_TEXT = '目前暫停影像辨識，請手動輸入。\n可以直接打字記帳（例如：午餐 120），或到記帳簿手動新增。';

// ---- 日期工具（純函式，排程與測試共用）----
export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

export function addMonths(d: Date, months: number): Date {
  const out = new Date(d.getTime());
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}

export function addYears(d: Date, years: number): Date {
  const out = new Date(d.getTime());
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

/** 台北日期 YYYY/MM/DD（給通知文字用）。 */
export function ymdSlash(d: Date): string {
  const t = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}/${p(t.getUTCMonth() + 1)}/${p(t.getUTCDate())}`;
}

// ---- 給家人看的 LINE 訊息（消費者看的，可有 emoji；這裡不放）----

/** 加好友歡迎訊息的告知文字（落地清單 B：不得刪減事項）。 */
export function onboardingNoticeText(): string {
  return [
    '歡迎使用宇果家庭記帳。',
    '開始使用前，請先閱讀隱私權政策：本服務會保存您的 LINE 名稱與您和家人記錄的收支、帳戶、信用卡與負債資料；收據照片與帳單檔案會送交 AI 服務（可能在境外處理）辨識。您可以隨時在記帳簿查看、匯出或刪除自己的資料。',
    `隱私權政策：${PRIVACY_URL}`,
    '建立或加入家庭時，我們會請您確認已閱讀並同意，並確認您已年滿 18 歲。',
    '',
    '請選擇要建立新家庭，還是加入現有家庭？',
  ].join('\n');
}

/** 同意按鈕上方的文字（落地清單 C-1：附政策連結，按鈕不預設）。 */
export function consentPromptText(): string {
  return [`我已閱讀並同意隱私權政策（v${PRIVACY_POLICY_VERSION}），並確認已年滿 18 歲`, `隱私權政策：${PRIVACY_URL}`, '', '同意後才能繼續；不同意也沒關係，之後想用再回來即可。'].join('\n');
}

export function reconsentPromptText(liffUrl: string): string {
  return [
    `隱私權政策已更新到 v${PRIVACY_POLICY_VERSION}，請確認後再繼續使用。`,
    `隱私權政策：${PRIVACY_URL}`,
    '在您確認之前，仍可到記帳簿查看、匯出或刪除自己的資料：',
    liffUrl,
    '',
    `我已閱讀並同意隱私權政策（v${PRIVACY_POLICY_VERSION}），並確認已年滿 18 歲`,
  ].join('\n');
}

export const CONSENT_DECLINED_TEXT = '好的，沒有建立或加入任何家庭，也沒有保存您的資料。想用的時候隨時傳訊息給我就可以。';
export const CONSENT_VERSION_MISMATCH_TEXT = '隱私權政策版本已更新，請重新閱讀並確認一次。';

export function familyDeletionScheduledText(p: { familyName: string; dueAt: Date; liffUrl: string }): string {
  return [
    `家庭「${p.familyName}」的建立者提出刪除整個家庭。`,
    `等待期 ${FAMILY_DELETE_WAIT_DAYS} 日，${ymdSlash(p.dueAt)} 到期後會刪除這個家庭的全部成員、交易、帳戶、信用卡、轉帳、負債、預算、目標與快照。`,
    '等待期內建立者可以撤回；您可以先到記帳簿匯出自己看得到的資料：',
    p.liffUrl,
    `隱私權政策：${PRIVACY_URL}`,
  ].join('\n');
}

export function familyDeletionCancelledText(familyName: string): string {
  return `家庭「${familyName}」的建立者已撤回刪除，家庭資料照常保留。`;
}

export function inactiveNoticeText(p: { familyName: string; deleteAt: Date; liffUrl: string }): string {
  return [
    `家庭「${p.familyName}」已超過 ${INACTIVE_FAMILY_MONTHS} 個月沒有任何成員使用宇果家庭記帳。`,
    `依隱私權政策，若 ${INACTIVE_NOTICE_DAYS} 日內（${ymdSlash(p.deleteAt)} 前）仍沒有人使用，會刪除這個家庭的全部資料。`,
    `想保留的話，請在這之前傳訊記帳，或開啟記帳簿：${p.liffUrl}`,
    `隱私權政策：${PRIVACY_URL}`,
  ].join('\n');
}
