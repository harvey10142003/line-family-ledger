import './globals.css';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: '家庭管理系統',
  description: 'LINE 家庭管理系統 — 財務記帳與醫療單據整理',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-Hant">
      <body className="bg-gray-50 text-gray-900">{children}</body>
    </html>
  );
}
