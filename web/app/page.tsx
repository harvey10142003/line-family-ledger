'use client';

import { useEffect, useState, useCallback } from 'react';
import type React from 'react';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import { initLiff, getProfile } from '@/lib/liff';
import { apiGet, apiDownload, apiGetResult, apiSendResult } from '@/lib/api';
import { withTimeout, BootTimeoutError, bootTimeoutMessage } from '@/lib/boot';
import { inviteCodeFromSearch, joinErrorText } from '@/lib/invite';
import AccountsSection from '@/components/AccountsSection';
import CreditCardsSection from '@/components/CreditCardsSection';
import TransactionsSection from '@/components/TransactionsSection';
import RecurringSection from '@/components/RecurringSection';
import BudgetSection from '@/components/BudgetSection';
import TrendChart from '@/components/TrendChart';
import GoalsSection from '@/components/GoalsSection';
import TransfersSection, { type TransferKind, type TransferPreset } from '@/components/TransfersSection';
import LiabilitiesSection from '@/components/LiabilitiesSection';
import NetWorthSection from '@/components/NetWorthSection';
import { Icon } from '@/components/Icon';
import PrivacyDataSection from '@/components/PrivacyDataSection';
import MedicalSection, { MedicalHomeCard } from '@/components/MedicalSection';
import { POLICY_VERSION } from '@/lib/privacy-policy';

type MeResp =
  | { joined: false; policyVersion?: string }
  | {
      joined: true;
      family: { id: string; name: string; code: string };
      member: { id: string; role: string; displayName: string };
      policyVersion?: string;
      /** false＝還沒確認現行版隱私權政策：只能查看、匯出、刪除（後端也會擋寫入） */
      consentValid?: boolean;
      deleteScheduledAt?: string | null;
    };

type Summary = {
  month: string;
  totalExpense: number;
  totalIncome: number;
  byCategory: { name: string; icon: string | null; type: 'EXPENSE' | 'INCOME'; amount: number }[];
  byMember: { memberId: string; name: string; amount: number }[];
};
type Settlement = {
  memberCount: number;
  totalExpense: number;
  perPersonShare: number;
  transfers: { fromName: string; toName: string; amount: number }[];
};

type InviteResp = { family: { name: string; memberCount: number }; status: 'can_join' | 'already_joined' | 'already_in_family'; currentFamilyName?: string };

type Tab = 'overview' | 'hub' | 'tx' | 'accounts' | 'medical' | 'more';

const PIE_COLORS = ['#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16', '#f97316', '#14b8a6', '#a855f7', '#64748b'];
// 分頁圖示一律用 components/Icon（介面不放 emoji）
const TABS: { key: Tab; label: string; icon: React.ReactNode }[] = [
  { key: 'overview', label: '總覽', icon: <Icon name="overview" /> },
  { key: 'hub', label: '全貌', icon: <Icon name="hub" /> },
  { key: 'tx', label: '明細', icon: <Icon name="list" /> },
  { key: 'accounts', label: '帳戶', icon: <Icon name="card" /> },
  { key: 'medical', label: '醫療', icon: <Icon name="medical" /> },
  { key: 'more', label: '更多', icon: <Icon name="more" /> },
];

const currentMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const shiftMonth = (m: string, delta: number) => { const [y, mm] = m.split('-').map(Number); const d = new Date(y, mm - 1 + delta, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const ntd = (n: number) => `$${n.toLocaleString('en-US')}`;

export default function Home() {
  const [loading, setLoading] = useState(true);
  const [me, setMe] = useState<MeResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  // 開機逾時（某些手機 initLiff／getProfile／第一次 API 一直不回）：顯示卡在哪一步＋重新載入
  const [bootTimeout, setBootTimeout] = useState<BootTimeoutError | null>(null);
  // 邀請連結 ?code=（或 liff.state 裡的 code）
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [invite, setInvite] = useState<InviteResp | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  // 加入家庭前要自己勾選（不預設）：已閱讀並同意隱私權政策、已年滿 18 歲
  const [consentChecked, setConsentChecked] = useState(false);
  const [profileInfo, setProfileInfo] = useState<{ displayName: string; pictureUrl?: string } | null>(null);

  const [tab, setTab] = useState<Tab>('overview');
  const [month, setMonth] = useState(currentMonth());
  const [summary, setSummary] = useState<Summary | null>(null);
  const [settlement, setSettlement] = useState<Settlement | null>(null);
  const [dataLoading, setDataLoading] = useState(false);
  // 帳戶分頁：轉帳／還款後讓帳戶、負債、轉帳列表一起重抓；負債頁按「記一筆還款」帶進轉帳表單
  const [rev, setRev] = useState(0);
  const [preset, setPreset] = useState<TransferPreset | null>(null);
  const bump = useCallback(() => setRev((r) => r + 1), []);
  const payLiability = useCallback((kind: TransferKind, liabilityId: string) => {
    setPreset({ kind, liabilityId, nonce: Date.now() });
    if (typeof window !== 'undefined') setTimeout(() => document.getElementById('transfers')?.scrollIntoView({ behavior: 'smooth' }), 50);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        // liff.init 之前與之後各讀一次（LIFF 會把 ?code= 包進 liff.state，初始化後才導回）
        const code0 = inviteCodeFromSearch(window.location.search);
        await withTimeout(initLiff(), 'init');
        const code = code0 ?? inviteCodeFromSearch(window.location.search);
        setInviteCode(code);
        const profile = await withTimeout(getProfile(), 'profile');
        if (!profile) return;
        setUserId(profile.userId);
        setProfileInfo({ displayName: profile.displayName, pictureUrl: profile.pictureUrl });
        setMe(await withTimeout(apiGet<MeResp>('/api/liff/me', profile.userId), 'me'));
        if (code) {
          const inv = await withTimeout(apiGetResult<InviteResp & { code?: string }>(`/api/liff/invite?code=${encodeURIComponent(code)}`), 'me');
          if (inv.ok) setInvite(inv.data);
          else setInviteError(joinErrorText(inv.data?.code));
        }
      } catch (e: any) {
        if (e instanceof BootTimeoutError) setBootTimeout(e);
        else setError(e?.message ?? String(e));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const loadMonth = useCallback(async (uid: string, mon: string) => {
    setDataLoading(true);
    try {
      const [s, st] = await Promise.all([
        apiGet<Summary>(`/api/liff/summary?month=${mon}`, uid),
        apiGet<Settlement>(`/api/liff/settlement?month=${mon}`, uid),
      ]);
      setSummary(s);
      setSettlement(st);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    if (userId && me && (me as any).joined) loadMonth(userId, month);
  }, [userId, me, month, loadMonth]);

  const doExport = async () => {
    if (!userId) return;
    try { await apiDownload(`/api/liff/export?month=${month}`, userId, `ledger-${month}.csv`); } catch (e: any) { setError(e?.message ?? String(e)); }
  };

  const joinInvite = async () => {
    if (!inviteCode || !consentChecked) return;
    setJoining(true);
    setInviteError(null);
    try {
      const r = await apiSendResult<any>('POST', '/api/liff/join', {
        code: inviteCode,
        displayName: profileInfo?.displayName,
        pictureUrl: profileInfo?.pictureUrl,
        consent: { policyVersion: POLICY_VERSION, ageConfirmed: consentChecked },
      });
      if (r.ok) {
        setMe(r.data as MeResp);
        setInvite(null);
      } else setInviteError(joinErrorText(r.data?.code, r.data?.familyName));
    } catch (e: any) {
      setInviteError(e?.message ?? String(e));
    } finally {
      setJoining(false);
    }
  };

  if (bootTimeout) {
    const m = bootTimeoutMessage(bootTimeout);
    return (
      <main className="mx-auto max-w-md space-y-3 p-6">
        <h1 className="text-lg font-bold">{m.title}</h1>
        <p className="text-sm text-gray-600">{m.detail}</p>
        <button onClick={() => window.location.reload()} className="w-full rounded-lg bg-indigo-500 px-4 py-3 text-sm font-medium text-white">重新載入</button>
      </main>
    );
  }
  if (loading) return <main className="p-6 text-gray-500">載入中…</main>;
  if (error) return <main className="p-6 text-red-600">錯誤：{error}</main>;
  if (!me) return <main className="p-6">未登入</main>;
  if (!me.joined)
    return (
      <main className="mx-auto max-w-md space-y-3 p-6">
        {invite && invite.status === 'can_join' ? (
          <section className="space-y-3 rounded-lg bg-white p-5 shadow-sm">
            <h1 className="text-lg font-bold">加入「{invite.family.name}」家庭？</h1>
            <p className="text-sm text-gray-600">家人邀請你一起記帳（目前 {invite.family.memberCount} 人）。加入後可以看到全家共同的帳，個人帳戶仍依各自的設定。</p>
            <label className="flex items-start gap-2 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
              <input type="checkbox" checked={consentChecked} onChange={(e) => setConsentChecked(e.target.checked)} className="mt-1" />
              <span>
                我已閱讀並同意<a href="/privacy" target="_blank" rel="noreferrer" className="text-indigo-600 underline">隱私權政策</a>（v{POLICY_VERSION}），並確認已年滿 18 歲
              </span>
            </label>
            <button onClick={joinInvite} disabled={joining || !consentChecked} className="w-full rounded-lg bg-indigo-500 px-4 py-3 text-sm font-medium text-white disabled:opacity-50">{joining ? '加入中…' : '確認加入'}</button>
            {inviteError && <p className="text-sm text-red-600">{inviteError}</p>}
          </section>
        ) : (
          <>
            <h1 className="text-xl font-bold">尚未加入任何家庭</h1>
            {inviteError && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-600">{inviteError}</p>}
            <p className="text-gray-600">請回 LINE 對話框，建立或加入一個家庭。</p>
            <p className="text-xs text-gray-400">建立或加入家庭時，會請您確認已閱讀<a href="/privacy" className="underline">隱私權政策</a>，並確認已年滿 18 歲。</p>
          </>
        )}
      </main>
    );

  const expenseCats = summary?.byCategory.filter((c) => c.type === 'EXPENSE') ?? [];
  const totalExpense = summary?.totalExpense ?? 0;
  const showMonthBar = tab === 'overview' || tab === 'tx' || tab === 'hub';

  return (
    <div className="min-h-screen bg-gray-50 pb-20 md:pb-6">
      {/* Header */}
      <header className="border-b border-gray-100 bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3">
          <div>
            <p className="text-[11px] leading-none text-gray-400">家庭管理系統</p>
            <h1 className="text-lg font-bold">{me.family.name}</h1>
          </div>
          <span className="text-xs text-gray-400">家庭碼 {me.family.code}</span>
        </div>
        {/* 桌面頂部分頁 */}
        <nav className="mx-auto hidden max-w-3xl gap-1 px-4 md:flex">
          {TABS.map((t) => (
            <button key={t.key} onClick={() => setTab(t.key)} className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === t.key ? 'border-indigo-500 text-indigo-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
              <span className="inline-flex items-center gap-1.5">{t.icon}{t.label}</span>
            </button>
          ))}
        </nav>
      </header>

      {/* 月份切換（總覽 / 明細）*/}
      {showMonthBar && (
        <div className="mx-auto max-w-3xl px-4 pt-3">
          <div className="flex items-center justify-between rounded-lg bg-white px-3 py-2 shadow-sm">
            <button onClick={() => setMonth((m) => shiftMonth(m, -1))} className="px-3 py-1 text-lg text-gray-500">‹</button>
            <span className="font-semibold">{month}</span>
            <button onClick={() => setMonth((m) => shiftMonth(m, 1))} disabled={month >= currentMonth()} className="px-3 py-1 text-lg text-gray-500 disabled:opacity-30">›</button>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-3xl space-y-4 px-4 py-4">
        {/* 政策改版／政策上線前就加入：還沒確認現行版 → 只能查看、匯出、刪除（後端同樣擋寫入） */}
        {me.consentValid === false && (
          <button onClick={() => setTab('more')} className="w-full rounded-lg bg-amber-50 p-3 text-left text-sm text-amber-900">
            請先確認隱私權政策（v{me.policyVersion ?? POLICY_VERSION}），確認前只能查看、匯出與刪除自己的資料。點此前往確認。
          </button>
        )}
        {me.deleteScheduledAt && (
          <button onClick={() => setTab('more')} className="w-full rounded-lg bg-red-50 p-3 text-left text-sm text-red-800">
            這個家庭已排定刪除全部資料，請到「更多」查看日期與匯出資料。
          </button>
        )}
        {/* 已在家庭又點了別的家庭的邀請連結 */}
        {invite && invite.status === 'already_in_family' && (
          <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{joinErrorText('already_in_family', invite.currentFamilyName)}（邀請你的是「{invite.family.name}」）</p>
        )}
        {/* ===== 總覽 ===== */}
        {tab === 'overview' && (
          <>
            {userId && <MedicalHomeCard userId={userId} onOpen={() => setTab('medical')} />}
            <h2 className="px-1 pt-1 text-xs font-semibold text-gray-500">財務</h2>
            <section className="grid grid-cols-2 gap-3">
              <div className="rounded-lg bg-white p-4 shadow-sm">
                <p className="text-xs text-gray-500">本月支出</p>
                <p className="mt-1 text-2xl font-semibold text-red-500">{ntd(totalExpense)}</p>
              </div>
              <div className="rounded-lg bg-white p-4 shadow-sm">
                <p className="text-xs text-gray-500">本月收入</p>
                <p className="mt-1 text-2xl font-semibold text-emerald-500">{ntd(summary?.totalIncome ?? 0)}</p>
              </div>
            </section>

            {dataLoading && <p className="text-center text-sm text-gray-400">更新中…</p>}

            {/* 預算（整體 + 分類）*/}
            {userId && <BudgetSection userId={userId} month={month} onChanged={() => userId && loadMonth(userId, month)} />}

            <div className="md:grid md:grid-cols-2 md:gap-4 md:space-y-0 space-y-4">
              {/* 分類圓餅圖 */}
              <section className="rounded-lg bg-white p-4 shadow-sm">
                <h2 className="mb-2 text-sm font-semibold text-gray-700">支出分類占比</h2>
                {expenseCats.length === 0 ? (
                  <p className="py-8 text-center text-sm text-gray-400">這個月還沒有支出</p>
                ) : (
                  <>
                    <div className="h-48">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie data={expenseCats} dataKey="amount" nameKey="name" cx="50%" cy="50%" outerRadius={75} innerRadius={42}>
                            {expenseCats.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                          </Pie>
                          <Tooltip formatter={(v: number) => ntd(v)} />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                    <ul className="mt-2 space-y-1">
                      {expenseCats.map((c, i) => {
                        const pct = totalExpense > 0 ? Math.round((c.amount / totalExpense) * 100) : 0;
                        return (
                          <li key={c.name} className="flex items-center justify-between text-sm">
                            <span className="flex items-center gap-2"><span className="inline-block h-3 w-3 rounded-full" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />{c.name}</span>
                            <span className="text-gray-600">{ntd(c.amount)}　<span className="text-gray-400">{pct}%</span></span>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </section>

              {/* 成員占比 */}
              {summary && summary.byMember.length > 0 && (
                <section className="rounded-lg bg-white p-4 shadow-sm">
                  <h2 className="mb-2 text-sm font-semibold text-gray-700">成員支出占比</h2>
                  <ul className="space-y-2">
                    {summary.byMember.map((mem) => {
                      const pct = totalExpense > 0 ? Math.round((mem.amount / totalExpense) * 100) : 0;
                      return (
                        <li key={mem.memberId} className="text-sm">
                          <div className="flex justify-between"><span>{mem.name}</span><span className="text-gray-600">{ntd(mem.amount)}　<span className="text-gray-400">{pct}%</span></span></div>
                          <div className="mt-1 h-2 rounded-full bg-gray-100"><div className="h-2 rounded-full bg-indigo-400" style={{ width: `${pct}%` }} /></div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </div>

            {/* 收支趨勢 */}
            {userId && <TrendChart userId={userId} />}

            {/* 分帳結算 */}
            {settlement && settlement.memberCount > 1 && settlement.totalExpense > 0 && (
              <section className="rounded-lg bg-white p-4 shadow-sm">
                <h2 className="mb-1 text-sm font-semibold text-gray-700">分帳結算（均分）</h2>
                <p className="mb-2 text-xs text-gray-400">每人應分攤 {ntd(settlement.perPersonShare)}（{settlement.memberCount} 人）</p>
                {settlement.transfers.length === 0 ? (
                  <p className="py-2 text-center text-sm text-gray-400">大家分攤平均，免結算</p>
                ) : (
                  <ul className="space-y-1.5">
                    {settlement.transfers.map((tr, i) => (
                      <li key={i} className="flex items-center justify-between rounded-md bg-gray-50 px-3 py-2 text-sm">
                        <span><span className="font-medium">{tr.fromName}</span> → <span className="font-medium">{tr.toName}</span></span>
                        <span className="font-semibold text-indigo-600">{ntd(tr.amount)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}

        {/* ===== 全貌（淨資產、走勢、組成、現金流、負債還清）===== */}
        {tab === 'hub' && userId && <NetWorthSection userId={userId} month={month} />}

        {/* ===== 明細 ===== */}
        {tab === 'tx' && userId && <TransactionsSection userId={userId} month={month} onChanged={() => userId && loadMonth(userId, month)} />}

        {/* ===== 帳戶 ===== */}
        {tab === 'accounts' && userId && (
          <>
            <AccountsSection userId={userId} memberId={me.member.id} rev={rev} />
            <div id="transfers">
              <TransfersSection userId={userId} memberId={me.member.id} rev={rev} preset={preset} onChanged={bump} />
            </div>
            <CreditCardsSection userId={userId} memberId={me.member.id} />
            <LiabilitiesSection userId={userId} memberId={me.member.id} rev={rev} onPay={payLiability} onChanged={bump} />
          </>
        )}

        {/* ===== 醫療 ===== */}
        {tab === 'medical' && userId && <MedicalSection userId={userId} />}

        {/* ===== 更多 ===== */}
        {tab === 'more' && userId && (
          <>
            <RecurringSection userId={userId} />
            <GoalsSection userId={userId} />
            <section className="rounded-lg bg-white p-4 shadow-sm">
              <h2 className="mb-3 text-sm font-semibold text-gray-700">匯出</h2>
              <button onClick={doExport} className="flex w-full items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-left text-sm">
                <Icon name="download" size={16} />匯出本月 CSV（{month}）
              </button>
              <p className="mt-3 text-xs text-gray-400">更多功能陸續加入：儲蓄目標、趨勢圖、月報…</p>
            </section>
            <PrivacyDataSection userId={userId} onGone={() => setMe({ joined: false })} />
          </>
        )}
      </main>

      {/* 手機底部導覽 */}
      <nav className="fixed inset-x-0 bottom-0 z-40 flex border-t border-gray-200 bg-white md:hidden">
        {TABS.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)} className={`flex flex-1 flex-col items-center py-2 text-[11px] ${tab === t.key ? 'text-indigo-600' : 'text-gray-400'}`}>
            <span className="text-lg leading-none">{t.icon}</span>
            <span className="mt-0.5">{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
