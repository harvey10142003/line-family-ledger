// 公開的隱私權政策（現行版）：https://money.ugomk.com/privacy，不需登入、不載入 LIFF（LINE 後台與歡迎訊息都能直接開）。
import type { Metadata } from 'next';
import PolicyView from '@/components/PolicyView';
import { latestPolicy } from '@/lib/privacy-policy';
import MedicalNotice from '@/components/MedicalNotice';

export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: '隱私權政策｜宇果家庭記帳',
  description: '宇果家庭記帳如何蒐集、處理、利用及保護您的個人資料。',
};

export default function PrivacyPage() {
  return (
    <>
      <PolicyView doc={latestPolicy()} isLatest />
      <div className="mx-auto max-w-2xl px-4 pb-10">
        <div className="border-t border-gray-200 pt-6">
          <MedicalNotice />
        </div>
      </div>
    </>
  );
}
