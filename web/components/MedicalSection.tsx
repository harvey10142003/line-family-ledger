'use client';

// 醫療（12-20）：同意、上傳（可多張）、時間軸列表與篩選、單筆詳情（原檔、手動改欄位、可見範圍、刪除）、
// 年度醫藥費彙總（報稅參考）、保險理賠清單、設定。手機優先；介面不放 emoji，圖示走 components/Icon。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiBlobUrl, apiDeleteResult, apiDownload, apiGet, apiSendResult, apiUploadResult } from '@/lib/api';
import { Icon } from '@/components/Icon';
import MedicalNotice from '@/components/MedicalNotice';
import { MEDICAL_CONSENT_CHECKBOX, MEDICAL_NOTICE_VERSION, MEDICAL_UPLOAD_DECLARATION } from '@/lib/medical-notice';

type Member = { id: string; name: string; consented: boolean; isMe: boolean };
type Status = {
  noticeVersion: string;
  consent: { granted: boolean; version: string | null };
  settings: { reminderEnabled: boolean; retentionYears: number | null; showFacilityInNote: boolean };
  isOwner: boolean;
  ai: { available: boolean };
  keyReady: boolean;
  types: { key: string; label: string }[];
  members: Member[];
};
type Doc = {
  id: string;
  docType: string;
  docTypeLabel: string;
  status: string;
  visibility: 'PRIVATE' | 'FAMILY';
  patientMemberId: string | null;
  patientName: string | null;
  requestedPatientMemberId: string | null;
  patientDeclined: boolean;
  uploaderName: string | null;
  canEdit: boolean;
  visitDate: string | null;
  facility: string | null;
  department: string | null;
  doctor: string | null;
  totalAmount: number | null;
  selfPayAmount: number | null;
  coverage: string;
  nextVisitDate: string | null;
  unverified: string[];
  linkedTransactionId: string | null;
  pageCount: number;
  diagnosis?: string | null;
  medications?: string[];
  files?: { id: string; mimeType: string; byteSize: number }[];
};

const ntd = (n: number | null) => (n == null ? '—' : `$${n.toLocaleString('en-US')}`);
const FIELD_LABEL: Record<string, string> = { visitDate: '就診日期', totalAmount: '總金額', selfPayAmount: '自付金額', nextVisitDate: '下次回診日', patient: '就診人' };
const COVERAGE: Record<string, string> = { NHI: '健保', SELF_PAY: '自費', MIXED: '健保加自費', UNKNOWN: '未標示' };
const thisYear = () => new Date().getFullYear();

const ERR: Record<string, string> = {
  consent_required: '請先同意醫療功能',
  field_key_unavailable: '加密金鑰尚未就緒，暫時不能上傳',
  file_type: '只接受 JPG、PNG、WebP 或 PDF',
  file_too_large: '檔案太大（上限 8 MB）',
  too_many_pages: '一份單據最多 6 頁',
  amount_locked: '這筆金額已連動記帳，要清空請先刪除那筆支出',
  declaration_required: '請先勾選上傳聲明',
};

// 手機照片先縮小再傳（長邊 2000px、JPEG）：省流量、也避開上傳上限
async function shrinkImage(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/') || file.size < 1_200_000) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    const blob: Blob | null = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    return blob ?? file;
  } catch {
    return file;
  }
}

function Badge({ children, tone = 'gray' }: { children: React.ReactNode; tone?: 'gray' | 'amber' | 'indigo' | 'green' }) {
  const t = { gray: 'bg-gray-100 text-gray-600', amber: 'bg-amber-100 text-amber-800', indigo: 'bg-indigo-50 text-indigo-700', green: 'bg-emerald-50 text-emerald-700' }[tone];
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] ${t}`}>{children}</span>;
}

export default function MedicalSection({ userId }: { userId: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [sub, setSub] = useState<'list' | 'year' | 'claims' | 'settings'>('list');
  const [err, setErr] = useState<string | null>(null);
  const loadStatus = useCallback(async () => {
    try {
      setStatus(await apiGet<Status>('/api/liff/medical/status', userId));
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    }
  }, [userId]);
  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  if (err) return <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{err}</p>;
  if (!status) return <p className="text-center text-sm text-gray-400">載入中…</p>;
  // 從沒同意過 → 只出同意畫面；停止使用（或告知改版需重新同意）→ 已存的單據照樣能看、匯出、刪除，只是不能上傳
  const stopped = !status.consent.granted && status.consent.version !== null;
  if (!status.consent.granted && !stopped) return <ConsentCard onDone={loadStatus} />;

  const tabs = [
    { k: 'list', label: '紀錄' },
    { k: 'year', label: '年度' },
    { k: 'claims', label: '理賠' },
    { k: 'settings', label: '設定' },
  ] as const;
  return (
    <div className="space-y-3">
      {stopped && <StoppedBanner onDone={loadStatus} />}
      <div className="flex gap-1 rounded-lg bg-white p-1 shadow-sm">
        {tabs.map((t) => (
          <button key={t.k} onClick={() => setSub(t.k)} className={`flex-1 rounded-md py-2 text-sm font-medium ${sub === t.k ? 'bg-indigo-500 text-white' : 'text-gray-600'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {sub === 'list' && <MedicalList status={status} readOnly={stopped} />}
      {sub === 'year' && <MedicalYear status={status} />}
      {sub === 'claims' && <MedicalClaims />}
      {sub === 'settings' && <MedicalSettings status={status} onChanged={loadStatus} />}
    </div>
  );
}

// ---------- 同意 ----------
function StoppedBanner({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="space-y-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
      <p>你目前停止使用醫療功能（或告知內容已更新，需要重新同意）：不能上傳、辨識、收到回診提醒，也不會被登記為就診人。已存的單據仍可查看、匯出、刪除。</p>
      {!open ? <button onClick={() => setOpen(true)} className="w-full rounded-lg bg-white px-4 py-2 text-sm font-medium text-indigo-700">重新同意並開始使用</button> : <ConsentCard onDone={onDone} />}
    </section>
  );
}

function ConsentCard({ onDone }: { onDone: () => void }) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    const r = await apiSendResult('POST', '/api/liff/medical/consent', { version: MEDICAL_NOTICE_VERSION });
    setBusy(false);
    if (r.ok) onDone();
    else setMsg(r.data?.code === 'consent_required' ? '請先確認隱私權政策' : '無法儲存同意，請稍後再試');
  };
  return (
    <section className="space-y-3 rounded-lg bg-white p-4 shadow-sm">
      <h2 className="flex items-center gap-2 text-base font-bold"><Icon name="medical" />使用醫療功能前，請先另外同意</h2>
      <p className="text-sm text-gray-600">醫療資料屬於特種個人資料。每位家人各自同意，沒同意就不能上傳，也不會被別人登記成就診人。</p>
      <div className="max-h-72 overflow-y-auto rounded-lg border border-gray-100 p-3"><MedicalNotice heading={false} /></div>
      <label className="flex items-start gap-2 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
        <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="mt-1" />
        <span>{MEDICAL_CONSENT_CHECKBOX}</span>
      </label>
      <button onClick={go} disabled={!checked || busy} className="w-full rounded-lg bg-indigo-500 px-4 py-3 text-sm font-medium text-white disabled:opacity-50">{busy ? '儲存中…' : '同意並開始使用'}</button>
      {msg && <p className="text-sm text-red-600">{msg}</p>}
    </section>
  );
}

// ---------- 紀錄 ----------
function MedicalList({ status, readOnly = false }: { status: Status; readOnly?: boolean }) {
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [filter, setFilter] = useState({ patient: '', type: '', year: '', facility: '' });
  const [open, setOpen] = useState<string | null>(null);
  const [rev, setRev] = useState(0);
  const load = useCallback(async () => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) if (v) q.set(k, v);
    const r = await apiGet<{ documents: Doc[] }>(`/api/liff/medical/documents?${q.toString()}`);
    setDocs(r.documents);
  }, [filter]);
  useEffect(() => {
    load();
  }, [load, rev]);

  const facilities = useMemo(() => [...new Set((docs ?? []).map((d) => d.facility).filter((x): x is string => !!x))], [docs]);
  const groups = useMemo(() => {
    const m = new Map<string, Doc[]>();
    for (const d of docs ?? []) {
      const k = d.visitDate ? d.visitDate.slice(0, 7) : '日期待確認';
      m.set(k, [...(m.get(k) ?? []), d]);
    }
    return [...m.entries()];
  }, [docs]);

  return (
    <>
      {!readOnly && <UploadCard status={status} onUploaded={() => setRev((r) => r + 1)} />}
      <section className="grid grid-cols-2 gap-2 rounded-lg bg-white p-3 shadow-sm">
        <select value={filter.patient} onChange={(e) => setFilter({ ...filter, patient: e.target.value })} className="rounded border border-gray-200 px-2 py-2 text-sm">
          <option value="">全部成員</option>
          {status.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
        <select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })} className="rounded border border-gray-200 px-2 py-2 text-sm">
          <option value="">全部類型</option>
          {status.types.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
        </select>
        <select value={filter.year} onChange={(e) => setFilter({ ...filter, year: e.target.value })} className="rounded border border-gray-200 px-2 py-2 text-sm">
          <option value="">全部年度</option>
          {Array.from({ length: 8 }, (_, i) => thisYear() - i).map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <select value={filter.facility} onChange={(e) => setFilter({ ...filter, facility: e.target.value })} className="rounded border border-gray-200 px-2 py-2 text-sm">
          <option value="">全部院所</option>
          {facilities.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
      </section>
      {docs === null ? <p className="text-center text-sm text-gray-400">載入中…</p> : docs.length === 0 ? (
        <p className="rounded-lg bg-white p-6 text-center text-sm text-gray-400">還沒有醫療紀錄。上傳單據，或在 LINE 傳照片、PDF 給「宇果記帳」。</p>
      ) : (
        groups.map(([month, list]) => (
          <section key={month} className="space-y-2">
            <h3 className="px-1 text-xs font-semibold text-gray-500">{month}</h3>
            <ul className="space-y-2">
              {list.map((d) => (
                <li key={d.id}>
                  <button onClick={() => setOpen(d.id)} className="w-full rounded-lg bg-white p-3 text-left shadow-sm">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{d.facility ?? '院所待填'}{d.department ? `　${d.department}` : ''}</p>
                        <p className="mt-0.5 text-xs text-gray-500">{d.visitDate ?? '日期待確認'}　{d.docTypeLabel}　{d.patientName ?? '就診人未確認'}</p>
                      </div>
                      <p className="shrink-0 text-sm font-semibold">{d.selfPayAmount != null ? ntd(d.selfPayAmount) : ''}</p>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {d.patientDeclined && <Badge tone="amber">就診人不同意登記</Badge>}
                      {d.status === 'PENDING_MANUAL' && <Badge tone="amber">待手動整理</Badge>}
                      {d.unverified.length > 0 && d.status !== 'PENDING_MANUAL' && <Badge tone="amber">待確認 {d.unverified.map((u) => FIELD_LABEL[u] ?? u).join('、')}</Badge>}
                      {d.visibility === 'FAMILY' ? <Badge tone="indigo">全家可見</Badge> : <Badge><Icon name="lock" size={11} /> 僅本人與上傳者</Badge>}
                      {d.linkedTransactionId && <Badge tone="green">已記帳</Badge>}
                      {d.nextVisitDate && <Badge>下次回診 {d.nextVisitDate}</Badge>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      {open && <DetailSheet id={open} status={status} onClose={() => setOpen(null)} onChanged={() => setRev((r) => r + 1)} />}
    </>
  );
}

// ---------- 上傳 ----------
function UploadCard({ status, onUploaded }: { status: Status; onUploaded: () => void }) {
  const me = status.members.find((m) => m.isMe);
  const [patient, setPatient] = useState(me?.id ?? '');
  const [merge, setMerge] = useState(false);
  const [declared, setDeclared] = useState(false); // 替家人上傳聲明：必勾
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const errText = (r: { status: number; data: any }) => ERR[r.data?.code] ?? (r.status === 413 ? ERR.file_too_large : `上傳失敗（${r.status}）`);

  const onFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const files = [...list];
    setMsg(null);
    try {
      const groups = merge ? [files] : files.map((f) => [f]);
      let done = 0;
      let paused = false;
      for (const g of groups) {
        setBusy(`上傳中 ${done + 1}／${groups.length}`);
        const first = await apiUploadResult<{ id: string; duplicateOf?: string }>(`/api/liff/medical/documents?declared=1${patient ? `&patientMemberId=${encodeURIComponent(patient)}` : ''}`, await shrinkImage(g[0]));
        if (!first.ok) throw new Error(errText(first));
        if (first.data.duplicateOf) {
          setMsg('其中一份之前已經上傳過了，沒有重複建立');
          done++;
          continue;
        }
        for (const extra of g.slice(1)) {
          const r = await apiUploadResult(`/api/liff/medical/documents/${first.data.id}/pages`, await shrinkImage(extra));
          if (!r.ok) throw new Error(errText(r));
        }
        setBusy(`整理中 ${done + 1}／${groups.length}`);
        const a = await apiSendResult<{ aiSkipped: boolean }>('POST', `/api/liff/medical/documents/${first.data.id}/analyze`, {});
        if (a.ok && a.data.aiSkipped) paused = true;
        done++;
      }
      setMsg(paused ? '已加密存檔，標示為「待手動整理」（目前暫停影像辨識），請點進去自己填欄位' : '完成，已整理成醫療紀錄');
      onUploaded();
    } catch (e: any) {
      setMsg(e?.message ?? '上傳失敗');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="space-y-2 rounded-lg bg-white p-4 shadow-sm">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-700"><Icon name="upload" />上傳醫療單據</h2>
      {!status.keyReady && <p className="rounded bg-red-50 p-2 text-xs text-red-700">加密金鑰尚未就緒，暫時不能上傳。</p>}
      {!status.ai.available && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">目前暫停影像辨識：單據會先加密存檔並標示「待手動整理」，請自己填日期、院所與金額。</p>}
      <label className="block text-xs text-gray-500">就診人
        <select value={patient} onChange={(e) => setPatient(e.target.value)} className="mt-1 w-full rounded border border-gray-200 px-2 py-2 text-sm">
          <option value="">讓系統從單據判斷</option>
          {status.members.map((m) => <option key={m.id} value={m.id}>{m.name}{m.isMe ? '（我）' : m.consented ? '' : '（尚未同意，會先問本人）'}</option>)}
        </select>
      </label>
      <label className="flex items-start gap-2 rounded bg-gray-50 p-2 text-xs text-gray-700"><input type="checkbox" checked={declared} onChange={(e) => setDeclared(e.target.checked)} className="mt-0.5" /><span>{MEDICAL_UPLOAD_DECLARATION}</span></label>
      <label className="flex items-center gap-2 text-xs text-gray-600"><input type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} />選的多張是同一份單據的不同頁（最多 6 頁）</label>
      <label className={`flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-indigo-500 px-4 py-3 text-sm font-medium text-white ${busy || !status.keyReady || !declared ? 'pointer-events-none opacity-50' : ''}`}>
        <Icon name="upload" size={16} />{busy ?? '選擇照片或 PDF（可多張）'}
        <input type="file" accept="image/*,application/pdf" multiple className="hidden" disabled={!!busy || !status.keyReady || !declared} onChange={(e) => { onFiles(e.target.files); e.target.value = ''; }} />
      </label>
      {msg && <p className="text-xs text-gray-600">{msg}</p>}
    </section>
  );
}

// ---------- 詳情 ----------
function DetailSheet({ id, status, onClose, onChanged }: { id: string; status: Status; onClose: () => void; onChanged: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [form, setForm] = useState<Record<string, any>>({});
  const [thumbs, setThumbs] = useState<{ id: string; url: string | null; mime: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);

  const load = useCallback(async () => {
    const d = await apiGet<Doc>(`/api/liff/medical/documents/${id}`);
    setDoc(d);
    setForm({
      docType: d.docType, visitDate: d.visitDate ?? '', facility: d.facility ?? '', department: d.department ?? '', doctor: d.doctor ?? '',
      totalAmount: d.totalAmount ?? '', selfPayAmount: d.selfPayAmount ?? '', coverage: d.coverage, nextVisitDate: d.nextVisitDate ?? '',
      diagnosis: d.diagnosis ?? '', medications: (d.medications ?? []).join('\n'), patientMemberId: d.patientMemberId ?? '', visibility: d.visibility,
    });
    const t: { id: string; url: string | null; mime: string }[] = [];
    for (const f of d.files ?? []) t.push({ id: f.id, mime: f.mimeType, url: await apiBlobUrl(`/api/liff/medical/documents/${id}/files/${f.id}`) });
    setThumbs(t);
  }, [id]);
  useEffect(() => {
    load().catch(() => setMsg('找不到這份單據'));
    return () => setThumbs((p) => { p.forEach((x) => x.url && URL.revokeObjectURL(x.url)); return []; });
  }, [load]);

  const save = async () => {
    if (!doc) return;
    const body: Record<string, unknown> = {};
    const num = (v: any) => (v === '' || v == null ? null : Number(v));
    const same = (a: any, b: any) => (a ?? '') === (b ?? '');
    if (form.docType !== doc.docType) body.docType = form.docType;
    for (const k of ['visitDate', 'facility', 'department', 'doctor', 'nextVisitDate', 'coverage'] as const) if (!same(form[k], (doc as any)[k])) body[k] = form[k] === '' ? null : form[k];
    if (!same(num(form.totalAmount), doc.totalAmount)) body.totalAmount = num(form.totalAmount);
    if (!same(num(form.selfPayAmount), doc.selfPayAmount)) body.selfPayAmount = num(form.selfPayAmount);
    if (!same(form.diagnosis, doc.diagnosis)) body.diagnosis = form.diagnosis || null;
    const meds = String(form.medications).split('\n').map((x) => x.trim()).filter(Boolean);
    if (meds.join('\n') !== (doc.medications ?? []).join('\n')) body.medications = meds;
    if (!same(form.patientMemberId, doc.patientMemberId)) body.patientMemberId = form.patientMemberId || null;
    if (form.visibility !== doc.visibility) body.visibility = form.visibility;
    if (Object.keys(body).length === 0) return setMsg('沒有修改');
    const r = await apiSendResult<{ booked: { amount: number } | null }>('PATCH', `/api/liff/medical/documents/${id}`, body);
    if (!r.ok) return setMsg(ERR[(r.data as any)?.code] ?? '儲存失敗');
    setMsg(r.data.booked ? `已儲存，並自動記一筆醫療支出 ${ntd(r.data.booked.amount)}` : '已儲存');
    onChanged();
    await load();
  };

  const del = async (withTx: boolean) => {
    const r = await apiDeleteResult(`/api/liff/medical/documents/${id}${withTx ? '?deleteTransaction=1' : ''}`);
    if (!r.ok) return setMsg('刪除失敗');
    onChanged();
    onClose();
  };

  const input = 'w-full rounded border border-gray-200 px-2 py-2 text-sm';
  const flag = (k: string) => (doc?.unverified.includes(k) ? <Badge tone="amber">待確認</Badge> : null);
  const ro = !doc?.canEdit;

  return (
    <div className="fixed inset-0 z-50 flex items-end bg-black/40 md:items-center md:justify-center" onClick={onClose}>
      <div className="max-h-[92vh] w-full overflow-y-auto rounded-t-2xl bg-white p-4 md:max-w-lg md:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-bold">單據詳情</h2>
          <button onClick={onClose} className="px-2 text-gray-500">關閉</button>
        </div>
        {!doc ? <p className="text-sm text-gray-400">{msg ?? '載入中…'}</p> : (
          <div className="space-y-3">
            {doc.status === 'PENDING_MANUAL' && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">這份單據待手動整理{status.ai.available ? '' : '（目前暫停影像辨識）'}：請填日期、院所與金額。</p>}
            {doc.patientDeclined && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">就診人表示不同意登記，這份單據只有你看得到，也沒有送 AI 辨識或記帳。建議直接刪除。</p>}
            {doc.requestedPatientMemberId && <p className="rounded bg-indigo-50 p-2 text-xs text-indigo-800">已請被指定的就診人本人同意；同意前只有上傳者看得到。</p>}
            <div className="flex gap-2 overflow-x-auto">
              {thumbs.map((t) => t.url ? (t.mime === 'application/pdf'
                ? <a key={t.id} href={t.url} target="_blank" rel="noreferrer" className="flex h-24 w-20 shrink-0 items-center justify-center rounded border border-gray-200 text-xs text-indigo-600 underline">開啟 PDF</a>
                : <a key={t.id} href={t.url} target="_blank" rel="noreferrer"><img src={t.url} alt="單據原檔" className="h-24 w-20 shrink-0 rounded border border-gray-200 object-cover" /></a>
              ) : <span key={t.id} className="flex h-24 w-20 shrink-0 items-center justify-center rounded border text-xs text-gray-400">無法讀取</span>)}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="col-span-2 text-xs text-gray-500">類型
                <select disabled={ro} value={form.docType} onChange={(e) => setForm({ ...form, docType: e.target.value })} className={input}>{status.types.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}</select>
              </label>
              <label className="text-xs text-gray-500">就診日期 {flag('visitDate')}<input disabled={ro} type="date" value={form.visitDate} onChange={(e) => setForm({ ...form, visitDate: e.target.value })} className={input} /></label>
              <label className="text-xs text-gray-500">就診人 {flag('patient')}
                <select disabled={ro} value={form.patientMemberId} onChange={(e) => setForm({ ...form, patientMemberId: e.target.value })} className={input}>
                  <option value="">未確認</option>
                  {status.members.map((m) => <option key={m.id} value={m.id}>{m.name}{m.consented || m.isMe ? '' : '（尚未同意）'}</option>)}
                </select>
              </label>
              <label className="text-xs text-gray-500">醫療院所<input disabled={ro} value={form.facility} onChange={(e) => setForm({ ...form, facility: e.target.value })} className={input} /></label>
              <label className="text-xs text-gray-500">科別<input disabled={ro} value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} className={input} /></label>
              <label className="text-xs text-gray-500">醫師<input disabled={ro} value={form.doctor} onChange={(e) => setForm({ ...form, doctor: e.target.value })} className={input} /></label>
              <label className="text-xs text-gray-500">健保或自費
                <select disabled={ro} value={form.coverage} onChange={(e) => setForm({ ...form, coverage: e.target.value })} className={input}>{Object.entries(COVERAGE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
              </label>
              <label className="text-xs text-gray-500">總金額 {flag('totalAmount')}<input disabled={ro} inputMode="decimal" value={form.totalAmount} onChange={(e) => setForm({ ...form, totalAmount: e.target.value })} className={input} /></label>
              <label className="text-xs text-gray-500">自付金額 {flag('selfPayAmount')}<input disabled={ro} inputMode="decimal" value={form.selfPayAmount} onChange={(e) => setForm({ ...form, selfPayAmount: e.target.value })} className={input} /></label>
              <label className="col-span-2 text-xs text-gray-500">下次回診日（前一天早上 9 點提醒就診人） {flag('nextVisitDate')}<input disabled={ro} type="date" value={form.nextVisitDate} onChange={(e) => setForm({ ...form, nextVisitDate: e.target.value })} className={input} /></label>
              <label className="col-span-2 text-xs text-gray-500">診斷（加密保存）<textarea disabled={ro} rows={2} value={form.diagnosis} onChange={(e) => setForm({ ...form, diagnosis: e.target.value })} className={input} /></label>
              <label className="col-span-2 text-xs text-gray-500">藥品（一行一個，加密保存）<textarea disabled={ro} rows={3} value={form.medications} onChange={(e) => setForm({ ...form, medications: e.target.value })} className={input} /></label>
              <label className="col-span-2 text-xs text-gray-500">誰看得到
                <select disabled={ro} value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value })} className={input}>
                  <option value="PRIVATE">只有就診人本人與上傳者</option>
                  <option value="FAMILY">全家可見</option>
                </select>
              </label>
            </div>
            {doc.linkedTransactionId && <p className="rounded bg-emerald-50 p-2 text-xs text-emerald-800">這份單據已自動記一筆醫療支出（備註只寫「醫療支出」，全家可見或記在就診人個人帳戶時才附院所名）。改自付金額會一起更新那筆支出。</p>}
            <p className="text-xs text-gray-400">上傳者：{doc.uploaderName}</p>
            {msg && <p className="text-sm text-indigo-700">{msg}</p>}
            {!ro && (
              <div className="space-y-2">
                <button onClick={save} className="w-full rounded-lg bg-indigo-500 px-4 py-3 text-sm font-medium text-white">儲存</button>
                {!confirmDel ? (
                  <button onClick={() => setConfirmDel(true)} className="w-full rounded-lg border border-red-200 px-4 py-3 text-sm text-red-600">刪除這份單據</button>
                ) : (
                  <div className="space-y-2 rounded-lg bg-red-50 p-3 text-sm text-red-800">
                    <p>確定刪除？原檔與診斷、藥品會一併永久刪除。{doc.linkedTransactionId ? '這份單據在記帳有一筆醫療支出，要不要一起刪？' : ''}</p>
                    {doc.linkedTransactionId ? (
                      <div className="flex gap-2">
                        <button onClick={() => del(true)} className="flex-1 rounded bg-red-600 px-3 py-2 text-white">連支出一起刪</button>
                        <button onClick={() => del(false)} className="flex-1 rounded border border-red-300 px-3 py-2">只刪醫療紀錄</button>
                      </div>
                    ) : <button onClick={() => del(false)} className="w-full rounded bg-red-600 px-3 py-2 text-white">確定刪除</button>}
                    <button onClick={() => setConfirmDel(false)} className="w-full text-xs text-gray-600">取消</button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 年度 ----------
function MedicalYear({ status }: { status: Status }) {
  const [year, setYear] = useState(thisYear());
  const [patient, setPatient] = useState('');
  const [data, setData] = useState<any>(null);
  useEffect(() => {
    apiGet(`/api/liff/medical/summary?year=${year}${patient ? `&patient=${patient}` : ''}`).then(setData).catch(() => setData(null));
  }, [year, patient]);
  return (
    <section className="space-y-3 rounded-lg bg-white p-4 shadow-sm">
      <div className="grid grid-cols-2 gap-2">
        <select value={year} onChange={(e) => setYear(Number(e.target.value))} className="rounded border border-gray-200 px-2 py-2 text-sm">{Array.from({ length: 8 }, (_, i) => thisYear() - i).map((y) => <option key={y} value={y}>{y} 年</option>)}</select>
        <select value={patient} onChange={(e) => setPatient(e.target.value)} className="rounded border border-gray-200 px-2 py-2 text-sm"><option value="">全部成員</option>{status.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
      </div>
      {!data ? <p className="text-sm text-gray-400">載入中…</p> : (
        <>
          <div className="rounded-lg bg-indigo-50 p-3">
            <p className="text-xs text-indigo-700">{year} 年自付醫藥費合計（{data.receiptCount} 張收據）</p>
            <p className="text-2xl font-semibold text-indigo-900">{ntd(data.selfPayTotal)}</p>
            {data.missingAmountCount > 0 && <p className="mt-1 text-xs text-amber-800">另有 {data.missingAmountCount} 張收據的自付金額還沒確認，未計入。</p>}
          </div>
          <p className="rounded bg-gray-50 p-2 text-xs text-gray-600">{data.disclaimer}</p>
          <div>
            <h3 className="mb-1 text-xs font-semibold text-gray-500">依成員</h3>
            <ul className="space-y-1">{data.byPatient.map((p: any) => <li key={p.patientMemberId ?? 'none'} className="flex justify-between text-sm"><span>{p.patientName}（{p.count} 張）</span><span>{ntd(p.selfPay)}</span></li>)}</ul>
          </div>
          <div>
            <h3 className="mb-1 text-xs font-semibold text-gray-500">依院所</h3>
            <ul className="space-y-1">{data.byFacility.map((f: any) => <li key={f.facility} className="flex justify-between text-sm"><span>{f.facility}（{f.count} 張）</span><span>{ntd(f.selfPay)}</span></li>)}</ul>
          </div>
          <button onClick={() => apiDownload(`/api/liff/medical/export?year=${year}`, undefined, `medical-${year}.csv`)} className="flex w-full items-center gap-2 rounded-lg border border-gray-200 px-4 py-3 text-left text-sm"><Icon name="download" size={16} />匯出 {year} 年明細 CSV（不含診斷與藥品）</button>
        </>
      )}
    </section>
  );
}

// ---------- 理賠 ----------
function MedicalClaims() {
  const [visits, setVisits] = useState<any[] | null>(null);
  useEffect(() => {
    apiGet<{ visits: any[] }>('/api/liff/medical/claims').then((r) => setVisits(r.visits)).catch(() => setVisits([]));
  }, []);
  if (!visits) return <p className="text-center text-sm text-gray-400">載入中…</p>;
  const label = { complete: '文件齊全', missing: '缺文件', claimed: '已附理賠文件' } as const;
  const tone = { complete: 'green', missing: 'amber', claimed: 'indigo' } as const;
  return (
    <section className="space-y-2">
      <p className="rounded-lg bg-white p-3 text-xs text-gray-600 shadow-sm">同一位就診人、同一天、同院所的收據與診斷證明歸成一次就診，列出還缺哪些文件。申請前仍請以保險公司要求的文件為準。</p>
      {visits.length === 0 ? <p className="rounded-lg bg-white p-6 text-center text-sm text-gray-400">沒有收據、診斷證明或理賠文件</p> : visits.map((v, i) => (
        <div key={i} className="rounded-lg bg-white p-3 shadow-sm">
          <div className="flex items-center justify-between"><p className="text-sm font-medium">{v.visitDate ?? '日期待確認'}　{v.facility ?? '院所未標示'}</p><Badge tone={tone[v.state as keyof typeof tone]}>{label[v.state as keyof typeof label]}</Badge></div>
          <p className="mt-0.5 text-xs text-gray-500">{v.patientName}</p>
          {v.missing.length > 0 && <p className="mt-1 text-xs text-amber-800">還缺：{v.missing.join('、')}</p>}
        </div>
      ))}
    </section>
  );
}

// ---------- 設定 ----------
function MedicalSettings({ status, onChanged }: { status: Status; onChanged: () => void }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [years, setYears] = useState(status.settings.retentionYears ? String(status.settings.retentionYears) : '');
  const put = async (body: object) => {
    const r = await apiSendResult('PUT', '/api/liff/medical/settings', body);
    setMsg(r.ok ? '已儲存' : '只有家庭建立者可以改這個設定');
    onChanged();
  };
  const withdraw = async (eraseData: boolean) => {
    if (eraseData && !window.confirm('會刪除你作為就診人的全部單據（含原檔），你上傳但就診人是其他家人的單據改由對方保管。確定？')) return;
    const r = await apiSendResult('POST', '/api/liff/medical/consent/withdraw', { eraseData });
    setMsg(r.ok ? (eraseData ? '已停止使用並刪除你的醫療資料' : '已停止使用醫療功能，已存的單據保留') : '操作失敗');
    onChanged();
  };
  return (
    <section className="space-y-4 rounded-lg bg-white p-4 shadow-sm">
      <div>
        <h3 className="text-sm font-semibold text-gray-700">家庭設定{status.isOwner ? '' : '（只有家庭建立者可修改）'}</h3>
        <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" disabled={!status.isOwner} checked={status.settings.reminderEnabled} onChange={(e) => put({ reminderEnabled: e.target.checked })} />回診提醒（前一天早上 9 點推給就診人）</label>
        <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" disabled={!status.isOwner} checked={status.settings.showFacilityInNote} onChange={(e) => put({ showFacilityInNote: e.target.checked })} />記帳備註顯示院所（預設關：備註只寫「醫療支出」）</label>
        <div className="mt-2 flex items-center gap-2 text-sm">
          <span>自動刪除</span>
          <select disabled={!status.isOwner} value={years} onChange={(e) => { setYears(e.target.value); put({ retentionYears: e.target.value ? Number(e.target.value) : null }); }} className="rounded border border-gray-200 px-2 py-1">
            <option value="">不自動刪除</option>
            {[3, 5, 7, 10].map((y) => <option key={y} value={y}>超過 {y} 年的單據</option>)}
          </select>
        </div>
      </div>
      <div className="space-y-2 border-t border-gray-100 pt-3">
        <h3 className="text-sm font-semibold text-gray-700">我的醫療同意</h3>
        <p className="text-xs text-gray-500">「停止使用」之後：不能再上傳、辨識，也不會收到回診提醒，不會被登記成就診人；已存的單據保留，仍可查看、匯出、刪除。要連資料一起刪，選下面的「撤回並刪除」。</p>
        <button onClick={() => withdraw(false)} className="w-full rounded-lg border border-gray-200 px-4 py-3 text-sm">停止使用醫療功能（保留已存單據）</button>
        <button onClick={() => withdraw(true)} className="w-full rounded-lg border border-red-200 px-4 py-3 text-sm text-red-600">撤回並刪除我的醫療資料</button>
      </div>
      <p className="text-xs text-gray-400"><a href="/privacy#medical" target="_blank" rel="noreferrer" className="underline">醫療功能補充告知</a>（v{MEDICAL_NOTICE_VERSION}）　<a href="/privacy/medical/v1.0" target="_blank" rel="noreferrer" className="underline">舊版 v1.0</a></p>
      {msg && <p className="text-sm text-indigo-700">{msg}</p>}
    </section>
  );
}

// ---------- 首頁「醫療」區塊（總覽分頁用）----------
export function MedicalHomeCard({ userId, onOpen }: { userId: string; onOpen: () => void }) {
  const [info, setInfo] = useState<{ granted: boolean; pending: number; upcoming: { date: string; label: string }[]; year: number; total: number } | null>(null);
  useEffect(() => {
    (async () => {
      try {
        const st = await apiGet<Status>('/api/liff/medical/status', userId);
        if (!st.consent.granted) return setInfo({ granted: false, pending: 0, upcoming: [], year: thisYear(), total: 0 });
        const [l, s] = await Promise.all([apiGet<{ documents: Doc[] }>('/api/liff/medical/documents'), apiGet<any>(`/api/liff/medical/summary?year=${thisYear()}`)]);
        const today = new Date().toISOString().slice(0, 10);
        setInfo({
          granted: true,
          pending: l.documents.filter((d) => d.status !== 'READY').length,
          upcoming: l.documents.filter((d) => d.nextVisitDate && d.nextVisitDate >= today).sort((a, b) => a.nextVisitDate!.localeCompare(b.nextVisitDate!)).slice(0, 3).map((d) => ({ date: d.nextVisitDate!, label: `${d.patientName ?? ''} ${d.facility ?? ''}` })),
          year: thisYear(),
          total: s.selfPayTotal,
        });
      } catch {
        setInfo(null);
      }
    })();
  }, [userId]);
  return (
    <section className="rounded-lg bg-white p-4 shadow-sm">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-700"><Icon name="medical" />醫療</h2>
        <button onClick={onOpen} className="text-xs text-indigo-600">進入醫療</button>
      </div>
      {!info ? <p className="text-sm text-gray-400">載入中…</p> : !info.granted ? (
        <button onClick={onOpen} className="w-full rounded-lg bg-gray-50 p-3 text-left text-sm text-gray-600">上傳醫療單據，自動歸類整理。第一次使用需要另外同意。</button>
      ) : (
        <div className="space-y-1 text-sm">
          <p className="flex justify-between"><span className="text-gray-500">{info.year} 年自付醫藥費</span><span className="font-semibold">{ntd(info.total)}</span></p>
          <p className="flex justify-between"><span className="text-gray-500">待確認或待整理</span><span>{info.pending} 份</span></p>
          {info.upcoming.map((u) => <p key={u.date + u.label} className="flex justify-between"><span className="text-gray-500">下次回診 {u.date}</span><span className="truncate pl-2">{u.label}</span></p>)}
        </div>
      )}
    </section>
  );
}
