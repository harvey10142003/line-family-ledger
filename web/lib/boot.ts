// 記帳簿開機（11-15）：某些手機 initLiff／getProfile／第一次 API 一直不回 → 畫面永遠停在「載入中」。
// 每一步各自加逾時（預設 15 秒），逾時丟 BootTimeoutError，畫面顯示卡在哪一步＋「重新載入」。
// 不動 lib/liff.ts 的 reloginOnce（60 秒內只自動重登一次的防無限跳轉）。純函式，server 測試直接 import。

export type BootStep = 'init' | 'profile' | 'me';

export const BOOT_TIMEOUT_MS = 15_000;

export const BOOT_STEP_LABEL: Record<BootStep, string> = {
  init: '連線 LINE（初始化登入）',
  profile: '讀取 LINE 個人資料',
  me: '讀取家庭資料',
};

export class BootTimeoutError extends Error {
  constructor(public step: BootStep, public ms: number) {
    super(`${BOOT_STEP_LABEL[step]}超過 ${Math.round(ms / 1000)} 秒沒有回應`);
    this.name = 'BootTimeoutError';
  }
}

/** promise 在 ms 內沒完成就丟 BootTimeoutError（原 promise 不取消，晚到的結果忽略） */
export function withTimeout<T>(p: Promise<T>, step: BootStep, ms: number = BOOT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BootTimeoutError(step, ms)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 逾時畫面的文字 */
export function bootTimeoutMessage(err: BootTimeoutError): { title: string; detail: string } {
  return {
    title: '記帳簿載入太久了',
    detail: `卡在「${BOOT_STEP_LABEL[err.step]}」這一步（超過 ${Math.round(err.ms / 1000)} 秒）。請確認網路後按「重新載入」；一直卡住可以關閉後從 LINE 重新開啟。`,
  };
}
