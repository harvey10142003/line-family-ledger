import type { FollowEvent } from '@line/bot-sdk';
import { lineClient } from '../client';
import { findMemberByLineId } from '../../services/family';
import { config } from '../../config';
import { onboardingNoticeText } from '../../lib/privacy';
import { ensureMemberConsent } from './privacy';

// 抽出來給 message-text 等地方共用：用戶傳「開始」「選單」也能叫出
export async function sendOnboardingMenu(replyToken: string): Promise<void> {
  await lineClient.replyMessage({
    replyToken,
    messages: [
      {
        type: 'text',
        // 個資法落地 B：告知事項與政策連結（文字在 lib/privacy.ts，與政策版本同一個來源）
        text: onboardingNoticeText(),
        quickReply: {
          items: [
            {
              type: 'action',
              action: {
                type: 'postback',
                label: '建立新家庭',
                data: 'action=create_family',
                displayText: '建立新家庭',
              },
            },
            {
              type: 'action',
              action: {
                type: 'postback',
                label: '加入現有家庭',
                data: 'action=join_family',
                displayText: '加入現有家庭',
              },
            },
          ],
        },
      },
    ],
  });
}

export async function handleFollow(event: FollowEvent): Promise<void> {
  const userId = event.source.userId;
  if (!userId) return;

  // 加好友時只為了回覆訊息才用到 userId；在使用者同意之前不寫入任何家庭或成員資料
  const existing = await findMemberByLineId(userId);
  if (existing) {
    if (!(await ensureMemberConsent(existing, event.replyToken))) return;
    await lineClient.replyMessage({
      replyToken: event.replyToken,
      messages: [
        {
          type: 'text',
          text: `歡迎回來！你目前在「${existing.family.name}」家庭，家庭碼：${existing.family.familyCode}\n\n直接打字記帳即可，例如：午餐 120`,
        },
      ],
    });
    return;
  }

  await sendOnboardingMenu(event.replyToken);
}

// 產生 LINE 邀請連結（line.me URL scheme 開啟此 LINE@ 並帶入家庭碼）
export function buildInviteUrl(familyCode: string): string {
  return `https://liff.line.me/${config.line.liffId}?code=${familyCode}`;
}
