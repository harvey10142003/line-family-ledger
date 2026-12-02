// 歷次版本：/privacy/v1.0。舊版保留不可覆寫（內容由 web/lib/privacy-policy.ts 的版本物件產生）。
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import PolicyView from '@/components/PolicyView';
import { POLICY_VERSIONS, getPolicy } from '@/lib/privacy-policy';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return POLICY_VERSIONS.map((p) => ({ version: `v${p.version}` }));
}

export async function generateMetadata({ params }: { params: Promise<{ version: string }> }): Promise<Metadata> {
  const { version } = await params;
  return { title: `隱私權政策 ${version}｜宇果家庭記帳`, robots: { index: false } };
}

export default async function PrivacyVersionPage({ params }: { params: Promise<{ version: string }> }) {
  const { version } = await params;
  const v = version.replace(/^v/, '');
  const doc = getPolicy(v);
  if (!doc) notFound();
  return <PolicyView doc={doc} isLatest={v === POLICY_VERSIONS[0].version} />;
}
