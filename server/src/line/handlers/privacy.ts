// LINE 聊天室的隱私權告知與同意（個資法落地 B、C）。給家人看的訊息可以有 emoji；這裡不放。
import { lineClient } from '../client';
import { config } from '../../config';
import {
  CONSENT_VERSION_MISMATCH_TEXT,
  PRIVACY_POLICY_VERSION,
  consentGateOn,
  consentPromptText,
  reconsentPromptText,
} from '../../lib/privacy';
import { getConsentStatus } from '../../services/privacy-consent';
import { touchFamilyActive } from '../../services/family-activity';

export type ConsentNext = 'create_family' | 'join_family' | 'reconsent';

/** 兩顆按鈕都不預設選取：要使用者自己按「同意」才往下走。 */
function consentQuickReply(next: ConsentNext) {
  return {
    items: [
      {
        type: 'action' as const,
        action: {
          type: 'postback' as const,
          label: '我同意，已滿 18 歲',
          data: `action=consent&next=${next}&v=${PRIVACY_POLICY_VERSION}`,
          displayText: `我已閱讀並同意隱私權政策（v${PRIVACY_POLICY_VERSION}），並確認已年滿 18 歲`,
        },
      },
      {
        type: 'action' as const,
        action: { type: 'postback' as const, label: '不同意', data: 'action=consent_decline', displayText: '不同意' },
      },
    ],
  };
}

export async function sendConsentPrompt(replyToken: string, next: ConsentNext, opts: { versionMismatch?: boolean } = {}): Promise<void> {
  const text = opts.versionMismatch ? `${CONSENT_VERSION_MISMATCH_TEXT}\n\n${consentPromptText()}` : consentPromptText();
  await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text, quickReply: consentQuickReply(next) }] });
}

export async function sendReconsentPrompt(replyToken: string): Promise<void> {
  const liffUrl = `https://liff.line.me/${config.line.liffId}`;
  await lineClient.replyMessage({ replyToken, messages: [{ type: 'text', text: reconsentPromptText(liffUrl), quickReply: consentQuickReply('reconsent') }] });
}

/**
 * 既有成員進來的入口檢查：
 * - 還沒同意現行版本的隱私權政策（政策上線前就加入、或政策重大改版）→ 只回確認卡，不處理記帳。
 * - 通過 → 記一筆「這個家庭有人在用」（lastActiveAt，節流）。
 * 回 true＝可以繼續處理這則訊息。
 */
export async function ensureMemberConsent(member: { familyId: string; lineUserId: string }, replyToken: string): Promise<boolean> {
  if (consentGateOn() && !(await getConsentStatus(member.lineUserId)).valid) {
    await sendReconsentPrompt(replyToken);
    return false;
  }
  await touchFamilyActive(member.familyId);
  return true;
}
