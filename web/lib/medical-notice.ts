// 醫療功能補充告知（12-20，第 6 條特種個資的單獨告知與同意）。
//
// 內容放在 medical-notices.json（歷版陣列，新版在最前面）；後端 server/src/lib/medical-notices.json 是逐位元組相同的副本，
// 用來算「同意當下的告知全文雜湊」（server/test/medical.test.ts 比對兩份相同）。
// 舊版只增不刪：版本一旦上線，內容不得改寫；要改就新增一版，舊版留在 /privacy/medical/v{版本} 供成員查閱。
// 為什麼獨立成一份而不是改隱私權政策：政策已有成員同意紀錄，醫療功能要「每位成員另外同意」，版本號分開管理，
// 不會讓全體成員因為這次改動被要求重新確認政策。
// 顯示位置：/privacy 頁面下方（#medical）、LIFF 醫療頁初次使用的同意畫面。
import data from './medical-notices.json';

export interface NoticeSection {
  title: string;
  items: string[];
}

export interface NoticeVersion {
  version: string;
  updatedAt: string;
  sections: NoticeSection[];
}

export const MEDICAL_NOTICE_HISTORY: NoticeVersion[] = data as NoticeVersion[];

/** 現行版本（歷版陣列第一筆）。要等於後端 server/src/lib/medical.ts 的 MEDICAL_NOTICE_VERSION。 */
export const MEDICAL_NOTICE_VERSION = MEDICAL_NOTICE_HISTORY[0].version;
export const MEDICAL_NOTICE_UPDATED = MEDICAL_NOTICE_HISTORY[0].updatedAt;
export const MEDICAL_NOTICE_SECTIONS: NoticeSection[] = MEDICAL_NOTICE_HISTORY[0].sections;

export function getMedicalNotice(version: string): NoticeVersion | undefined {
  return MEDICAL_NOTICE_HISTORY.find((n) => n.version === version);
}

/** LIFF 同意畫面的勾選文字（版本跟著告知走；記進 MedicalConsentLog.checkboxVersion）。 */
export const MEDICAL_CHECKBOX_VERSION = 'b1';
export const MEDICAL_CONSENT_CHECKBOX = `我已閱讀醫療功能補充告知 v${MEDICAL_NOTICE_VERSION}，同意宇果國際行銷依告知內容加密保存與整理我的醫療單據，並將單據照片或 PDF 送交 Google Gemini 自動辨識（可能在境外處理）。`;
/** 替家人上傳的聲明（上傳畫面必勾；後端同文字版本 ud1）。 */
export const MEDICAL_UPLOAD_DECLARATION = '這份單據是我本人的，或是我未成年子女的，或已取得該家人同意上傳。';
