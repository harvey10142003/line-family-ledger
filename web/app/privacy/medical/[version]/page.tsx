// 醫療功能補充告知歷次版本：/privacy/medical/v1.0、/privacy/medical/v1.1。舊版保留不可覆寫（內容在 web/lib/medical-notices.json，只增不刪）。
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import MedicalNotice from '@/components/MedicalNotice';
import { MEDICAL_NOTICE_HISTORY, getMedicalNotice } from '@/lib/medical-notice';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return MEDICAL_NOTICE_HISTORY.map((n) => ({ version: `v${n.version}` }));
}

export async function generateMetadata({ params }: { params: Promise<{ version: string }> }): Promise<Metadata> {
  const { version } = await params;
  return { title: `醫療功能補充告知 ${version}｜宇果家庭記帳`, robots: { index: false } };
}

export default async function MedicalNoticeVersionPage({ params }: { params: Promise<{ version: string }> }) {
  const { version } = await params;
  const v = version.replace(/^v/, '');
  if (!getMedicalNotice(v)) notFound();
  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <MedicalNotice version={v} />
    </div>
  );
}
