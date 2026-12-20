import type { PostbackEvent } from '@line/bot-sdk';
import { lineClient } from '../client';
import { createFamily, joinFamily, findMemberByLineId } from '../../services/family';
import { buildInviteUrl } from './follow';
import { confirmPendingBill, cancelPendingBill } from './message-file';
import { confirmPendingAccount, cancelPendingAccount, confirmPendingCreditCard } from './pending-account';
import { handleQuickFix } from './quick-fix';
import { handleLedgerPostback } from './text-ledger';
import { handleSettingsPostback } from './chat-settings';
import { logger } from '../../logger';
import { CONSENT_DECLINED_TEXT } from '../../lib/privacy';
import { ConsentError, recordReconsent, validateConsentInput, type ConsentInput } from '../../services/privacy-consent';
import { touchFamilyActive } from '../../services/family-activity';
import { ensureMemberConsent, sendConsentPrompt } from './privacy';
import { handleMedicalPostback } from './medical';

// 暫存使用者狀態：等待輸入家庭名稱 / 家庭碼
// MVP 用 in-memory，正式部署需換 Redis
// consent：使用者已按「我同意，已滿 18 歲」的內容；沒有它就不會進入這兩個狀態（個資法落地 C-2）
type PendingState = { type: 'awaiting_family_name' | 'awaiting_family_code'; consent: ConsentInput };
const pending = new Map<string, PendingState>();

export function getPending(userId: string): PendingState | undefined {
  return pending.get(userId);
}

export function clearPending(userId: string): void {
  pending.delete(userId);
}

export async function handlePostback(event: PostbackEvent): Promise<void> {
  const userId = event.source.userId;
  if (!userId) return;

  const params = new URLSearchParams(event.postback.data);
  const action = params.get('action');

  // 隱私權政策同意（先於一切；沒有同意不會建立任何家庭或成員資料）
  if (action === 'consent' || action === 'consent_decline') {
    await handleConsentPostback(userId, event.replyToken, action, params);
    return;
  }

  // 既有成員還沒同意現行版本 → 只回確認卡（建立／加入家庭走自己的同意流程，不在此攔）
  if (action && action !== 'create_family' && action !== 'join_family') {
    const gm = await findMemberByLineId(userId);
    if (gm && !(await ensureMemberConsent(gm, event.replyToken))) return;
  }

  // 文字記帳的候選選擇（lp_*）與轉帳確認卡（tr_*：撤銷、改帳戶、改金額、對方確認／拒絕）
  if (action && (await handleLedgerPostback(userId, event.replyToken, action, params))) return;

  if (action && (await handleMedicalPostback(userId, event.replyToken, action, params))) return;

  if (action && (await handleSettingsPostback(userId, event.replyToken, action, params))) return;

  switch (action) {
    // 建立／加入家庭：先出同意確認卡（按鈕不預設），按了「我同意」才會問家庭名稱／家庭碼
    case 'create_family':
      pending.delete(userId);
      await sendConsentPrompt(event.replyToken, 'create_family');
      return;

    case 'join_family':
      pending.delete(userId);
      await sendConsentPrompt(event.replyToken, 'join_family');
      return;

    case 'confirm_bill':
      await confirmPendingBill(userId, event.replyToken);
      return;

    case 'cancel_bill':
      await cancelPendingBill(userId, event.replyToken);
      return;

    case 'confirm_add_account':
      await confirmPendingAccount(userId, event.replyToken);
      return;

    case 'cancel_add_account':
      await cancelPendingAccount(userId, event.replyToken);
      return;

    case 'add_credit_card':
      await confirmPendingCreditCard(userId, event.replyToken);
      return;

    case 'fix_cat':
    case 'set_cat':
    case 'toggle_shared':
    case 'del_tx':
      await handleQuickFix(userId, event.replyToken, action, params);
      return;

    default:
      logger.debug({ action }, 'unknown postback action');
  }
}

async function handleConsentPostback(userId: string, replyToken: string, action: string, params: URLSearchParams): Promise<void> {
  if (action === 'consent_decline') {
    pending.delete(userId);
    await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text: CONSENT_DECLINED_TEXT }] });
    return;
  }
  const next = params.get('next');
  if (next !== 'create_family' && next !== 'join_family' && next !== 'reconsent') return;
  // 後端驗證版本等於現行版，不同就拒絕並請重新確認（落地清單 C-3）
  let consent: ConsentInput;
  try {
    consent = validateConsentInput({ policyVersion: params.get('v'), ageConfirmed: true, channel: 'line_postback' });
  } catch (err) {
    if (!(err instanceof ConsentError)) throw err;
    await sendConsentPrompt(replyToken, next, { versionMismatch: true });
    return;
  }

  if (next === 'reconsent') {
    const member = await findMemberByLineId(userId);
    if (!member) return;
    await recordReconsent(member, consent);
    await touchFamilyActive(member.familyId);
    await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text: `已記錄您同意隱私權政策（v${consent.policyVersion}），可以繼續使用了。` }] });
    return;
  }
  if (next === 'create_family') {
    pending.set(userId, { type: 'awaiting_family_name', consent });
    await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text: '請輸入家庭名稱（例如：施家、我們的家）' }] });
    return;
  }
  pending.set(userId, { type: 'awaiting_family_code', consent });
  await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text: '請輸入 6 碼家庭碼' }] });
}

// 由 message-text 呼叫：處理「等待家庭名稱 / 家庭碼」狀態
export async function handlePendingInput(params: {
  userId: string;
  replyToken: string;
  text: string;
}): Promise<boolean> {
  const state = pending.get(params.userId);
  if (!state) return false;

  if (state.type === 'awaiting_family_name') {
    const familyName = params.text.trim().slice(0, 20);
    if (!familyName) {
      await lineClient.replyMessage({
        replyToken: params.replyToken,
        messages: [{ type: 'text', text: '家庭名稱不能空白，請再輸入一次' }],
      });
      return true;
    }

    const profile = await lineClient.getProfile(params.userId);
    let family: Awaited<ReturnType<typeof createFamily>>['family'];
    try {
      ({ family } = await createFamily({
        ownerLineId: params.userId,
        ownerDisplayName: profile.displayName,
        ownerAvatarUrl: profile.pictureUrl,
        familyName,
        consent: state.consent,
      }));
    } catch (err) {
      if (!(err instanceof ConsentError)) throw err;
      pending.delete(params.userId); // 政策版本在等待期間改了：重新確認
      await sendConsentPrompt(params.replyToken, 'create_family', { versionMismatch: true });
      return true;
    }
    pending.delete(params.userId);

    const inviteUrl = buildInviteUrl(family.familyCode);
    await lineClient.replyMessage({
      replyToken: params.replyToken,
      messages: [
        {
          type: 'text',
          text: `家庭「${family.name}」建立成功！🎉\n\n家庭碼：${family.familyCode}\n邀請連結：${inviteUrl}\n\n把上面連結傳給家人，他們點開就能加入。\n\n之後直接打字記帳即可，例如：午餐 120`,
        },
      ],
    });
    return true;
  }

  if (state.type === 'awaiting_family_code') {
    const code = params.text.trim().toUpperCase();
    const profile = await lineClient.getProfile(params.userId);
    let result: Awaited<ReturnType<typeof joinFamily>>;
    try {
      result = await joinFamily({
        familyCode: code,
        lineUserId: params.userId,
        displayName: profile.displayName,
        avatarUrl: profile.pictureUrl,
        consent: state.consent,
      });
    } catch (err) {
      if (!(err instanceof ConsentError)) throw err;
      pending.delete(params.userId);
      await sendConsentPrompt(params.replyToken, 'join_family', { versionMismatch: true });
      return true;
    }

    if ('error' in result) {
      const msg =
        result.error === 'not_found'
          ? `找不到家庭碼「${code}」，請確認後再輸入一次`
          : '你已經是這個家庭的成員了';
      await lineClient.replyMessage({
        replyToken: params.replyToken,
        messages: [{ type: 'text', text: msg }],
      });
      return true;
    }

    pending.delete(params.userId);
    await lineClient.replyMessage({
      replyToken: params.replyToken,
      messages: [
        {
          type: 'text',
          text: `成功加入「${result.family.name}」！🎉\n\n之後直接打字記帳即可，例如：午餐 120`,
        },
      ],
    });
    return true;
  }

  return false;
}
