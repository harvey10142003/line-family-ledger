// 醫療功能補充告知全文（伺服器元件可用，也給 LIFF 同意畫面用；沒有 hook、沒有 LIFF）。
import { MEDICAL_NOTICE_SECTIONS, MEDICAL_NOTICE_UPDATED, MEDICAL_NOTICE_VERSION } from '@/lib/medical-notice';

export default function MedicalNotice({ heading = true }: { heading?: boolean }) {
  return (
    <section id="medical" className="space-y-3 scroll-mt-4">
      {heading && (
        <>
          <h2 className="text-base font-semibold text-gray-900">附錄：家庭醫療功能補充告知</h2>
          <p className="text-sm text-gray-500">
            版本：v{MEDICAL_NOTICE_VERSION}　更新日期：{MEDICAL_NOTICE_UPDATED}　（每位成員使用醫療功能前另外同意）
          </p>
        </>
      )}
      {MEDICAL_NOTICE_SECTIONS.map((s) => (
        <div key={s.title} className="space-y-1.5">
          <h3 className="text-sm font-semibold text-gray-800">{s.title}</h3>
          <ul className="list-disc space-y-1.5 pl-5 text-[15px] leading-7 text-gray-700">
            {s.items.map((it, i) => (
              <li key={i}>{it}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
