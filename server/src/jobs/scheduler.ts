import cron from 'node-cron';
import { logger } from '../logger';
import { sendMonthlySummaries, sendWeeklyBudgetDigests, sendCreditCardDueReminders, sendRecordNudges } from './reminders';
import { postDueRecurring } from '../services/recurring';
import { runMonthlySnapshots } from '../services/net-worth';
import { notifyExpiredTransfers } from './transfer-confirm';
import { notifyExpiredSettingRequests } from './setting-request-expire';
import { syncFxRates } from '../services/fx';
import { sendMedicalFollowUpReminders } from './medical-reminder';
import { runPrivacyRetention, retentionDryRunFromEnv } from './privacy-retention';

const TZ = 'Asia/Taipei';

// 啟動 in-process 排程。若改用外部排程器（Zeabur cron job 打 /jobs/*），
// 設環境變數 DISABLE_INPROCESS_CRON=true 關閉，避免重複推播。
export function startSchedulers(): void {
  if (process.env.DISABLE_INPROCESS_CRON === 'true') {
    logger.info('in-process cron disabled (DISABLE_INPROCESS_CRON=true)');
    return;
  }

  // 每月 1 號 09:00（台北）推上個月月結報告
  cron.schedule(
    '0 9 1 * *',
    () => {
      sendMonthlySummaries().catch((err) => logger.error({ err }, 'monthly summary job failed'));
    },
    { timezone: TZ },
  );

  // 每週一 09:00（台北）推本月預算週報
  cron.schedule(
    '0 9 * * 1',
    () => {
      sendWeeklyBudgetDigests().catch((err) => logger.error({ err }, 'weekly budget job failed'));
    },
    { timezone: TZ },
  );

  // 每天 10:00（台北）信用卡繳費前 3 天提醒
  cron.schedule(
    '0 10 * * *',
    () => {
      sendCreditCardDueReminders(3).catch((err) => logger.error({ err }, 'credit card due job failed'));
    },
    { timezone: TZ },
  );

  // 每天 08:00（台北）產生到期的固定收支
  cron.schedule(
    '0 8 * * *',
    () => {
      postDueRecurring().catch((err) => logger.error({ err }, 'recurring post job failed'));
    },
    { timezone: TZ },
  );

  // 每天 21:00（台北）今天還沒記帳的家庭輕推
  cron.schedule(
    '0 21 * * *',
    () => {
      sendRecordNudges().catch((err) => logger.error({ err }, 'record nudge job failed'));
    },
    { timezone: TZ },
  );

  // 每月 1 號 08:30（台北）存上個月的淨資產快照（P1-7；在 09:00 月報之前）
  cron.schedule(
    '30 8 1 * *',
    () => {
      runMonthlySnapshots().catch((err) => logger.error({ err }, 'net worth snapshot job failed'));
    },
    { timezone: TZ },
  );

  // 每小時第 5 分：文字轉帳待對方確認超過 24 小時 → 只算建立者那一端，並通知建立者（D18）
  cron.schedule(
    '5 * * * *',
    () => {
      notifyExpiredTransfers().catch((err) => logger.error({ err }, 'transfer expire job failed'));
    },
    { timezone: TZ },
  );

  // 每小時第 35 分：對話改設定待對方確認超過 24 小時 → 作廢並通知發起人（D18）
  cron.schedule(
    '35 * * * *',
    () => {
      notifyExpiredSettingRequests().catch((err) => logger.error({ err }, 'setting request expire job failed'));
    },
    { timezone: TZ },
  );

  // 每天 03:20（台北）個資保存期限：到期的家庭刪除、不活躍家庭通知與刪除、已刪除編號清單與 3 年期滿稽核清除（個資法落地 E）。
  // 冪等；PRIVACY_RETENTION_DRY_RUN=true 時只乾跑（寫 log、不刪不推）。
  cron.schedule(
    '20 3 * * *',
    () => {
      runPrivacyRetention({ dryRun: retentionDryRunFromEnv() }).catch((err) => logger.error({ err }, 'privacy retention job failed'));
    },
    { timezone: TZ },
  );

  // 每天 09:00（台北）回診提醒：明天回診的，推給就診人本人（家庭設定可關）
  cron.schedule(
    '0 9 * * *',
    () => {
      sendMedicalFollowUpReminders().catch((err) => logger.error({ err }, 'medical reminder job failed'));
    },
    { timezone: TZ },
  );

  // 每天 16:30（台北）＋開機各抓一次關務署當期報關匯率（每旬一份、下一旬在當旬內先公布；一次只發一個請求）。
  // 抓不到只寫 log（/health 的 fx 欄位看得到），記帳退回 DB 舊資料／env／固定值，不推 LINE；來源拒絕存取就冷卻 12 小時。
  cron.schedule(
    '30 16 * * *',
    () => {
      syncFxRates().catch((err) => logger.error({ err }, 'fx sync job failed'));
    },
    { timezone: TZ },
  );
  setTimeout(() => {
    syncFxRates().catch((err) => logger.error({ err }, 'fx boot sync failed'));
  }, 15_000).unref();

  logger.info('reminder schedulers started (Asia/Taipei): recurring 08:00, monthly 1st 09:00, weekly Mon 09:00, card due 10:00, nudge 21:00, net worth 1st 08:30, transfer confirm expiry hourly, privacy retention 03:20, medical follow-up 09:00, fx daily 16:30 + boot');
}
