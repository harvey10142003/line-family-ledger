// 隱私權政策全文版面（伺服器元件，純靜態、不載入 LIFF、不放任何追蹤碼）。手機優先：表格可橫向捲動。
import type { Block, ListItem, PolicyDoc } from '@/lib/privacy-policy';
import { POLICY_VERSIONS } from '@/lib/privacy-policy';

// **粗體** → <strong>；其餘原樣
function Inline({ text }: { text: string }) {
  const parts = text.split('**');
  return (
    <>
      {parts.map((s, i) => (i % 2 === 1 ? <strong key={i}>{s}</strong> : <span key={i}>{s}</span>))}
    </>
  );
}

function Items({ items, ordered }: { items: ListItem[]; ordered: boolean }) {
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag className={`${ordered ? 'list-decimal' : 'list-disc'} space-y-1.5 pl-5 text-[15px] leading-7 text-gray-700`}>
      {items.map((it, i) =>
        typeof it === 'string' ? (
          <li key={i}>
            <Inline text={it} />
          </li>
        ) : (
          <li key={i}>
            <Inline text={it.text} />
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {it.sub.map((s, j) => (
                <li key={j}>
                  <Inline text={s} />
                </li>
              ))}
            </ul>
          </li>
        ),
      )}
    </Tag>
  );
}

function BlockView({ b }: { b: Block }) {
  if (b.t === 'p')
    return (
      <p className="text-[15px] leading-7 text-gray-700">
        <Inline text={b.text} />
      </p>
    );
  if (b.t === 'ol') return <Items items={b.items} ordered />;
  if (b.t === 'ul') return <Items items={b.items} ordered={false} />;
  return (
    <div className="-mx-4 overflow-x-auto px-4">
      <table className="w-full min-w-[34rem] border-collapse text-left text-[13px] leading-6 text-gray-700">
        <thead>
          <tr className="bg-gray-100 text-gray-600">
            {b.head.map((h) => (
              <th key={h} className="border border-gray-200 px-2 py-1.5 font-semibold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.map((r, i) => (
            <tr key={i} className="align-top">
              {r.map((c, j) => (
                <td key={j} className="border border-gray-200 px-2 py-1.5">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function PolicyView({ doc, isLatest }: { doc: PolicyDoc; isLatest: boolean }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-6">
      <h1 className="text-xl font-bold text-gray-900">{doc.title}</h1>
      <p className="mt-2 text-sm text-gray-500">
        版本：v{doc.version}　更新日期：{doc.updatedAt}
        {!isLatest && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">舊版，僅供查閱</span>}
      </p>
      <p className="mt-4 text-[15px] leading-7 text-gray-700">{doc.intro}</p>

      <nav aria-label="目錄" className="mt-4 rounded-lg bg-white p-3 text-sm shadow-sm">
        <ul className="grid grid-cols-2 gap-x-3 gap-y-1">
          {doc.sections.map((s) => (
            <li key={s.id}>
              <a href={`#${s.id}`} className="text-indigo-600 underline">
                {s.title}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div className="mt-6 space-y-8">
        {doc.sections.map((s) => (
          <section key={s.id} id={s.id} className="space-y-3 scroll-mt-4">
            <h2 className="text-base font-semibold text-gray-900">{s.title}</h2>
            {s.blocks.map((b, i) => (
              <BlockView key={i} b={b} />
            ))}
          </section>
        ))}
      </div>

      <footer className="mt-10 border-t border-gray-200 pt-4 text-sm text-gray-600">
        <h2 className="text-sm font-semibold text-gray-800">歷次版本</h2>
        <ul className="mt-2 space-y-1">
          {POLICY_VERSIONS.map((p) => (
            <li key={p.version}>
              <a href={`/privacy/v${p.version}`} className="text-indigo-600 underline">
                v{p.version}
              </a>
            </li>
          ))}
        </ul>
      </footer>
    </main>
  );
}
