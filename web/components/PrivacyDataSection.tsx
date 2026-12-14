'use client';

// 「更多」頁：隱私權政策與我的資料（個資法落地 C、D）。
// - 看政策、確認現行版本（政策改版、或政策上線前就加入的成員需要重新確認；沒確認前只能查看、匯出、刪除）。
// - 離開家庭／刪除我的資料：先看將刪除的數量與將去識別化保留的共同交易筆數，二次確認後才執行。
// - 建立者：先指定新建立者再離開，或刪除整個家庭（14 日等待期，期間可撤回；其他成員會收到 LINE 通知並可匯出）。
// 手機 375px 不需要橫向捲動；介面不放 emoji。
import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiSendResult } from '@/lib/api';
import { POLICY_VERSION } from '@/lib/privacy-policy';

type Status = {
  policyVersion: string;
  consent: { valid: boolean; version: string | null; consentedAt: string | null };
  isOwner: boolean;
  deletion: { scheduled: boolean; dueAt: string | null; requestedByMe: boolean };
};
type Preview = {
  personalAccounts: number;
  personalCards: number;
  personalLiabilities: number;
  personalTransactions: number;
  personalTransfers: number;
  retainedSharedTransactions: number;
  isLastMember: boolean;
  isOwner: boolean;
  blocked: 'owner_must_transfer' | null;
  otherMembers: { id: string; displayName: string }[];
};

const day = (iso: string) => {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
};

export default function PrivacyDataSection({ userId, onGone }: { userId: string; onGone?: () => void }) {
  const [st, setSt] = useState<Status | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [age, setAge] = useState(false);
  const [sure, setSure] = useState(false);
  const [newOwner, setNewOwner] = useState('');
  const [mode, setMode] = useState<'none' | 'me' | 'family'>('none');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSt(await apiGet<Status>('/api/liff/privacy/status', userId));
    } catch {
      setSt(null);
    }
  }, [userId]);
  useEffect(() => {
    load();
  }, [load]);

  const post = async (path: string, body: unknown) => {
    setBusy(true);
    setMsg(null);
    try {
      return await apiSendResult<any>('POST', path, body);
    } finally {
      setBusy(false);
    }
  };

  const reconsent = async () => {
    const r = await post('/api/liff/privacy/consent', { policyVersion: POLICY_VERSION, ageConfirmed: age });
    if (r.ok) {
      setMsg('已記錄您的確認，可以繼續使用了。');
      await load();
      if (typeof window !== 'undefined') setTimeout(() => window.location.reload(), 800);
    } else setMsg(r.data?.code === 'age_not_confirmed' ? '請先確認您已年滿 18 歲。' : r.data?.code === 'version_mismatch' ? '政策版本已更新，請重新整理頁面。' : `沒有成功（${r.status}）`);
  };

  const openErase = async () => {
    setMode('me');
    setSure(false);
    setMsg(null);
    try {
      setPreview(await apiGet<Preview>('/api/liff/privacy/erase-preview', userId));
    } catch (e: any) {
      setMsg(`讀取失敗：${e?.message ?? e}`);
    }
  };

  const doErase = async () => {
    const r = await post('/api/liff/privacy/erase-me', { confirm: true });
    if (r.ok) {
      setMsg('資料已刪除。感謝您使用宇果家庭記帳。');
      setPreview(null);
      setMode('none');
      onGone?.();
    } else if (r.data?.code === 'owner_must_transfer') setMsg('您是家庭建立者，請先指定新的建立者，或改為刪除整個家庭。');
    else setMsg(`沒有成功（${r.status}）`);
  };

  const doTransfer = async () => {
    const r = await post('/api/liff/privacy/transfer-owner', { memberId: newOwner });
    if (r.ok) {
      setMsg('已指定新的建立者，現在可以刪除您的資料了。');
      await load();
      await openErase();
    } else setMsg(`沒有成功（${r.status}）`);
  };

  const doFamilyDelete = async () => {
    const r = await post('/api/liff/privacy/family-delete', { confirm: true });
    if (r.ok) {
      setMsg(`已通知全體成員，${day(r.data.dueAt)} 到期後會刪除整個家庭；等待期內您可以撤回。`);
      setMode('none');
      await load();
    } else setMsg(`沒有成功（${r.status}）`);
  };

  const doCancel = async () => {
    const r = await post('/api/liff/privacy/family-delete/cancel', {});
    if (r.ok) {
      setMsg('已撤回刪除，家庭資料照常保留。');
      await load();
    } else setMsg(`沒有成功（${r.status}）`);
  };

  if (!st) return null;

  return (
    <section className="space-y-3 rounded-lg bg-white p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-gray-700">隱私權與我的資料</h2>

      <p className="text-[13px] text-gray-600">
        現行隱私權政策 v{st.policyVersion}
        {st.consent.valid && st.consent.consentedAt ? `，您已於 ${day(st.consent.consentedAt)} 確認。` : '，您還沒確認。'}{' '}
        <a href="/privacy" target="_blank" rel="noreferrer" className="text-indigo-600 underline">
          閱讀政策
        </a>
      </p>

      {!st.consent.valid && (
        <div className="space-y-2 rounded-md bg-amber-50 p-3 text-[13px] text-amber-900">
          <p>請先確認隱私權政策。確認之前，您仍可以查看、匯出與刪除自己的資料，其他操作暫時無法使用。</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={age} onChange={(e) => setAge(e.target.checked)} className="mt-1" />
            <span>我已閱讀並同意隱私權政策（v{st.policyVersion}），並確認已年滿 18 歲</span>
          </label>
          <button onClick={reconsent} disabled={busy || !age} className="w-full rounded-md bg-indigo-600 px-3 py-2 text-sm text-white disabled:opacity-40">
            確認並繼續使用
          </button>
        </div>
      )}

      {st.deletion.scheduled && st.deletion.dueAt && (
        <div className="space-y-2 rounded-md bg-red-50 p-3 text-[13px] text-red-800">
          <p>這個家庭已排定在 {day(st.deletion.dueAt)} 刪除全部資料。到期前您可以到下方匯出自己看得到的資料。</p>
          {st.isOwner && (
            <button onClick={doCancel} disabled={busy} className="w-full rounded-md border border-red-300 bg-white px-3 py-2 text-sm text-red-700 disabled:opacity-40">
              撤回刪除
            </button>
          )}
        </div>
      )}

      {mode === 'none' && (
        <div className="space-y-2">
          <button onClick={openErase} className="w-full rounded-md border border-gray-200 px-3 py-2 text-left text-sm">
            離開家庭／刪除我的資料
          </button>
          {st.isOwner && !st.deletion.scheduled && (
            <button
              onClick={() => {
                setMode('family');
                setSure(false);
                setMsg(null);
              }}
              className="w-full rounded-md border border-gray-200 px-3 py-2 text-left text-sm"
            >
              刪除整個家庭
            </button>
          )}
        </div>
      )}

      {mode === 'me' && preview && (
        <div className="space-y-2 rounded-md border border-gray-200 p-3 text-[13px] text-gray-700">
          <p className="font-medium">刪除前請確認</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              將刪除：您的身分資料、個人帳戶 {preview.personalAccounts} 個、個人信用卡 {preview.personalCards} 張、個人負債 {preview.personalLiabilities} 筆，以及它們的交易 {preview.personalTransactions} 筆、轉帳 {preview.personalTransfers} 筆與快照。
            </li>
            <li>
              家庭共同帳務中您記錄的 {preview.retainedSharedTransactions} 筆交易會去識別化後保留（記錄者改顯示「已離開的成員」，移除收據原圖連結與辨識文字，金額、日期、分類、商店名稱與備註保留）。想改備註，請先到「明細」頁修改。
            </li>
            {preview.isLastMember && <li>您是家庭裡僅剩的成員，整個家庭會一併刪除。</li>}
            <li>刪除後無法復原。若想先留一份，請先用上方「匯出」下載 CSV。</li>
          </ul>

          {preview.blocked === 'owner_must_transfer' && (
            <div className="space-y-2 rounded-md bg-amber-50 p-2 text-amber-900">
              <p>您是家庭建立者，家裡還有其他人。請先指定新的建立者，或改為「刪除整個家庭」。</p>
              <select value={newOwner} onChange={(e) => setNewOwner(e.target.value)} className="w-full rounded-md border border-gray-300 bg-white px-2 py-2 text-sm">
                <option value="">選擇新的建立者</option>
                {preview.otherMembers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </select>
              <button onClick={doTransfer} disabled={busy || !newOwner} className="w-full rounded-md bg-indigo-600 px-3 py-2 text-sm text-white disabled:opacity-40">
                指定為新建立者
              </button>
            </div>
          )}

          {!preview.blocked && (
            <>
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} className="mt-1" />
                <span>我了解並確定要刪除</span>
              </label>
              <button onClick={doErase} disabled={busy || !sure} className="w-full rounded-md bg-red-600 px-3 py-2 text-sm text-white disabled:opacity-40">
                確認刪除
              </button>
            </>
          )}
          <button onClick={() => setMode('none')} className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm">
            取消
          </button>
        </div>
      )}

      {mode === 'family' && (
        <div className="space-y-2 rounded-md border border-gray-200 p-3 text-[13px] text-gray-700">
          <p className="font-medium">刪除整個家庭</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>提出後，全部成員會收到 LINE 通知，並有 14 日等待期。</li>
            <li>等待期內您可以撤回；其他成員可以匯出自己看得到的資料。</li>
            <li>到期後會刪除全部成員、交易、帳戶、信用卡、轉帳、負債、預算、目標與快照，無法復原。</li>
          </ul>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} className="mt-1" />
            <span>我了解並確定要提出刪除</span>
          </label>
          <button onClick={doFamilyDelete} disabled={busy || !sure} className="w-full rounded-md bg-red-600 px-3 py-2 text-sm text-white disabled:opacity-40">
            提出刪除整個家庭
          </button>
          <button onClick={() => setMode('none')} className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm">
            取消
          </button>
        </div>
      )}

      {msg && <p className="text-[13px] text-gray-600">{msg}</p>}
    </section>
  );
}
