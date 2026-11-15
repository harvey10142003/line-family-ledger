'use client';

// 收據明細（記帳簿點開一筆有收據的紀錄）：表頭、全部明細（0 元也列，套餐內含／附屬選項縮排）、付款方式、發票號碼、原圖。
// 可逐項改分類與金額（存檔後依交易金額重新分攤）；總額與明細合計不符時提示。介面不放 emoji。
import { useEffect, useState, useCallback } from 'react';
import { apiGet, apiPatch, apiBlobUrl } from '@/lib/api';

type Item = {
  id: string;
  seq: number;
  name: string;
  quantity: number | null;
  amount: number;
  allocatedAmount: number;
  parentId: string | null;
  isComboPart: boolean;
  isOption: boolean;
  categoryId: string;
  categoryName: string;
};

type Detail = {
  transaction: { id: string; amount: number; categoryName: string; note: string | null; paidAt: string; memberName: string; accountName: string | null; canEdit: boolean };
  receipt: {
    hasImage: boolean;
    docType: string | null;
    merchantName: string | null;
    merchantBranch: string | null;
    merchantTaxId: string | null;
    merchantAddress: string | null;
    merchantPhone: string | null;
    purchasedAt: string | null;
    dateAdjusted: boolean;
    recognizedDate: string | null;
    invoiceNo: string | null;
    tradeSerial: string | null;
    machineNo: string | null;
    cashierNo: string | null;
    salesAmount: number | null;
    taxAmount: number | null;
    discountAmount: number | null;
    serviceCharge: number | null;
    totalAmount: number | null;
    paidAmount: number | null;
    paymentRaw: string | null;
    carrierType: string | null;
    carrierMasked: string | null;
    donationCode: string | null;
    tableNo: string | null;
    guestCount: number | null;
    remark: string | null;
  } | null;
  items: Item[];
  itemSum: number;
  allocatedSum: number;
  mismatch: boolean;
  categoryTotals: { name: string; amount: number }[];
  multiCategory: boolean;
};

type Category = { id: string; name: string; type: 'EXPENSE' | 'INCOME' };

const ntd = (n: number) => `$${n.toLocaleString('en-US')}`;
const DOC_LABEL: Record<string, string> = { E_INVOICE: '電子發票', RECEIPT: '收據', DETAIL: '明細單', BILL_PDF: '帳單 PDF' };

function taipeiDateTime(iso: string): string {
  const t = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

function Row({ label, value }: { label: string; value: string | number | null | undefined }) {
  if (value == null || value === '') return null;
  return (
    <div className="flex justify-between gap-3 py-0.5 text-sm">
      <span className="shrink-0 text-gray-500">{label}</span>
      <span className="min-w-0 break-all text-right text-gray-800">{value}</span>
    </div>
  );
}

export default function ReceiptDetailSheet({
  txId,
  categories,
  onClose,
  onEditTx,
  onChanged,
}: {
  txId: string;
  categories: Category[];
  onClose: () => void;
  onEditTx: () => void;
  onChanged: () => void;
}) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [edits, setEdits] = useState<Record<string, { categoryId?: string; amount?: string }>>({});
  const [busy, setBusy] = useState(false);
  const [editMode, setEditMode] = useState(false); // 預設只看；按「改明細」才出現分類／金額欄
  const [img, setImg] = useState<string | null | 'loading' | 'none'>(null);

  const load = useCallback(async () => {
    try {
      setD(await apiGet<Detail>(`/api/liff/transactions/${txId}/receipt`));
      setEdits({});
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    }
  }, [txId]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => () => {
    if (img && img !== 'loading' && img !== 'none') URL.revokeObjectURL(img);
  }, [img]);

  const showImage = async () => {
    setImg('loading');
    const url = await apiBlobUrl(`/api/liff/transactions/${txId}/receipt/image`).catch(() => null);
    setImg(url ?? 'none');
  };

  const dirty = Object.keys(edits).length > 0;
  const save = async () => {
    const items = Object.entries(edits).map(([id, e]) => ({
      id,
      ...(e.categoryId ? { categoryId: e.categoryId } : {}),
      ...(e.amount !== undefined && e.amount !== '' && Number.isFinite(Number(e.amount)) ? { amount: Number(e.amount) } : {}),
    }));
    setBusy(true);
    try {
      setD(await apiPatch<Detail>(`/api/liff/transactions/${txId}/receipt-items`, undefined, { items }));
      setEdits({});
      setEditMode(false);
      onChanged();
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const expenseCats = categories.filter((c) => c.type === 'EXPENSE');
  const r = d?.receipt;
  const canEdit = !!d?.transaction.canEdit;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[88vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-4 shadow-xl sm:rounded-2xl">
        {!d ? (
          <p className="py-8 text-center text-sm text-gray-400">{err ?? '載入中…'}</p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs text-gray-400">{r?.docType ? DOC_LABEL[r.docType] ?? '收據' : '收據'}</p>
                <h3 className="truncate text-base font-semibold">{[r?.merchantName, r?.merchantBranch].filter(Boolean).join(' ') || d.transaction.note || '收據'}</h3>
                <p className="text-xs text-gray-500">{taipeiDateTime(r?.purchasedAt ?? d.transaction.paidAt)}　{d.transaction.memberName}</p>
              </div>
              <p className="shrink-0 text-lg font-semibold">{ntd(d.transaction.amount)}</p>
            </div>

            {r?.dateAdjusted && (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">收據日期辨識為 {r.recognizedDate}，已改為記帳當天，請確認。</p>
            )}
            {d.mismatch && (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
                總額 {ntd(d.transaction.amount)} 與明細分攤合計 {ntd(d.allocatedSum)} 不符；分類統計會依明細比例分到總額。
              </p>
            )}

            <div className="rounded-lg bg-gray-50 px-3 py-2">
              <Row label="付款方式" value={r?.paymentRaw ? `${r.paymentRaw}（記在 ${d.transaction.accountName ?? '未指定'}）` : d.transaction.accountName} />
              <Row label="發票號碼" value={r?.invoiceNo} />
              <Row label="載具" value={r?.carrierMasked ? `${r.carrierType ? r.carrierType + ' ' : ''}${r.carrierMasked}` : null} />
              <Row label="愛心碼" value={r?.donationCode} />
              <Row label="統一編號" value={r?.merchantTaxId} />
              <Row label="交易序號" value={r?.tradeSerial} />
              <Row label="機台／收銀員" value={r?.machineNo || r?.cashierNo ? `${r?.machineNo ?? '-'}／${r?.cashierNo ?? '-'}` : null} />
              <Row label="桌號／人數" value={r?.tableNo || r?.guestCount ? `${r?.tableNo ?? '-'}／${r?.guestCount ?? '-'}` : null} />
              <Row label="地址" value={r?.merchantAddress} />
              <Row label="電話" value={r?.merchantPhone} />
              <Row label="備註" value={r?.remark} />
            </div>

            <div>
              <p className="mb-1 text-xs font-medium text-gray-500">明細（{d.items.length} 項）</p>
              <ul className="divide-y divide-gray-100 rounded-lg border border-gray-100">
                {d.items.map((it) => {
                  const e = edits[it.id] ?? {};
                  const child = !!it.parentId;
                  return (
                    <li key={it.id} className={`px-3 py-2 ${child ? 'bg-gray-50/60 pl-6' : ''}`}>
                      <div className="flex items-start justify-between gap-2 text-sm">
                        <span className={`min-w-0 break-words ${child ? 'text-gray-600' : 'text-gray-800'}`}>
                          {it.name}
                          {it.quantity && it.quantity !== 1 ? ` x${it.quantity}` : ''}
                          {it.isComboPart && <span className="ml-1 rounded bg-gray-100 px-1 text-[10px] text-gray-500">套餐內含</span>}
                          {it.isOption && <span className="ml-1 rounded bg-gray-100 px-1 text-[10px] text-gray-500">選項</span>}
                        </span>
                        <span className="shrink-0 text-gray-700">{it.amount === 0 ? '0 元' : ntd(it.amount)}</span>
                      </div>
                      {canEdit && editMode && !it.isOption ? (
                        <div className="mt-1 flex items-center gap-2">
                          <select
                            value={e.categoryId ?? it.categoryId}
                            onChange={(ev) => setEdits((s) => ({ ...s, [it.id]: { ...s[it.id], categoryId: ev.target.value } }))}
                            className="min-w-0 flex-1 rounded-md border border-gray-200 px-2 py-1 text-xs"
                          >
                            {expenseCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                          </select>
                          <input
                            value={e.amount ?? String(it.amount)}
                            onChange={(ev) => setEdits((s) => ({ ...s, [it.id]: { ...s[it.id], amount: ev.target.value } }))}
                            inputMode="decimal"
                            className="w-20 rounded-md border border-gray-200 px-2 py-1 text-right text-xs"
                            aria-label="小計"
                          />
                        </div>
                      ) : (
                        <p className="mt-0.5 text-[11px] text-gray-400">{it.categoryName}{it.allocatedAmount !== it.amount ? `　分攤 ${ntd(it.allocatedAmount)}` : ''}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
              {d.items.length === 0 && <p className="py-2 text-xs text-gray-400">這張收據沒有辨識到明細。</p>}
            </div>

            <div className="rounded-lg bg-gray-50 px-3 py-2">
              <Row label="明細合計" value={d.items.length ? ntd(d.itemSum) : null} />
              <Row label="銷售額" value={r?.salesAmount != null ? ntd(r.salesAmount) : null} />
              <Row label="稅額" value={r?.taxAmount != null ? ntd(r.taxAmount) : null} />
              <Row label="折扣" value={r?.discountAmount ? `-${ntd(r.discountAmount)}` : null} />
              <Row label="服務費" value={r?.serviceCharge ? ntd(r.serviceCharge) : null} />
              <Row label="總計" value={r?.totalAmount != null ? ntd(r.totalAmount) : null} />
              <Row label="實付" value={ntd(d.transaction.amount)} />
              {d.categoryTotals.length > 1 && <Row label="分類（依品項）" value={d.categoryTotals.map((c) => `${c.name} ${ntd(c.amount)}`).join('、')} />}
            </div>

            {r?.hasImage && (
              <div>
                {img === null && <button onClick={showImage} className="w-full rounded-lg border border-gray-200 py-2 text-sm text-gray-600">看收據原圖</button>}
                {img === 'loading' && <p className="text-center text-xs text-gray-400">載入原圖…</p>}
                {img === 'none' && <p className="text-center text-xs text-gray-400">原圖已過期（LINE 只保存一段時間）</p>}
                {img && img !== 'loading' && img !== 'none' && <img src={img} alt="收據原圖" className="w-full rounded-lg" />}
              </div>
            )}

            {err && <p className="text-xs text-red-500">{err}</p>}
            <div className="flex items-center justify-between pt-1">
              <div className="flex gap-2">
                {canEdit && !editMode && d.items.length > 0 && (
                  <button onClick={() => setEditMode(true)} className="rounded-lg border border-indigo-200 px-4 py-2 text-sm text-indigo-600">改明細</button>
                )}
                {canEdit && editMode && (
                  <button onClick={save} disabled={busy || !dirty} className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? '儲存中' : '儲存明細'}</button>
                )}
                <button onClick={onClose} className="rounded-lg border border-gray-200 px-4 py-2 text-sm text-gray-600">關閉</button>
              </div>
              {canEdit && <button onClick={onEditTx} className="text-sm text-indigo-600">編輯整筆</button>}
            </div>
            {!canEdit && <p className="text-xs text-gray-400">記在家人個人帳戶上，僅本人可修改。</p>}
          </div>
        )}
      </div>
    </div>
  );
}
