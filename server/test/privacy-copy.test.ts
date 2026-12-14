// 個資法落地 A、B（不需資料庫）：政策頁內容、版本單一來源、告知文字不得刪減、文案禁用字。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PRIVACY_POLICY_VERSION,
  PRIVACY_URL,
  consentPromptText,
  familyDeletionScheduledText,
  inactiveNoticeText,
  onboardingNoticeText,
  reconsentPromptText,
} from '../src/lib/privacy';
import { AI_NO_TRAINING_CLAUSE, POLICY_VERSION, POLICY_URL, POLICY_VERSIONS, buildPolicyV1, getPolicy, latestPolicy } from '../../web/lib/privacy-policy';

const ROOT = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

// 禁用字（對外文案）：最、第一、頂級、高雄、在地、全台
const BANNED = ['最', '第一', '頂級', '高雄', '在地', '全台'];

function policyText(noTraining: boolean): string {
  const doc = buildPolicyV1({ aiNoTrainingClause: noTraining });
  const out: string[] = [doc.title, doc.intro];
  for (const s of doc.sections) {
    out.push(s.title);
    for (const b of s.blocks) {
      if (b.t === 'p') out.push(b.text);
      else if (b.t === 'table') out.push(...b.head, ...b.rows.flat());
      else for (const it of b.items) out.push(...(typeof it === 'string' ? [it] : [it.text, ...it.sub]));
    }
  }
  return out.join('\n');
}

test('版本單一來源：後端、政策頁、LIFF 三處同一個版本號', () => {
  assert.equal(PRIVACY_POLICY_VERSION, '1.0');
  assert.equal(POLICY_VERSION, PRIVACY_POLICY_VERSION, 'web/lib/privacy-policy.ts 的版本要等於 server/src/lib/privacy.ts');
  assert.equal(POLICY_URL, PRIVACY_URL);
  assert.equal(latestPolicy().version, PRIVACY_POLICY_VERSION);
  assert.equal(POLICY_VERSIONS[0].version, PRIVACY_POLICY_VERSION);
  // 歷次版本可查：舊版保留不可覆寫
  assert.ok(getPolicy('1.0'));
  assert.equal(getPolicy('9.9'), null);
});

test('政策頁：十六個段落齊全，頂部有版本與更新日期，現行版與 /privacy/v1.0 內容相同', () => {
  const doc = latestPolicy();
  assert.equal(doc.sections.length, 16);
  assert.deepEqual(
    doc.sections.map((s) => s.title.split('、')[0]),
    ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六'],
  );
  assert.match(doc.updatedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(JSON.stringify(getPolicy('1.0')), JSON.stringify(doc));
});

test('政策頁：定案值都在（14 日等待期、24 個月、30 日、3 年、年滿 18 歲、已離開的成員、不收費）', () => {
  const t = policyText(false);
  for (const must of ['14 日', '24 個月', '30 日', '3 年', '年滿 18 歲', '已離開的成員', '不收取任何費用', '個資法第 13 條第 2 項', 'service@ugomk.com', '不使用第三方分析或廣告追蹤工具']) {
    assert.ok(t.includes(must), `政策缺「${must}」`);
  }
});

test('「不供模型訓練」這一款：Gemini 付費層確認前預設不上線，開了才出現', () => {
  assert.ok(!policyText(false).includes('不供模型訓練'));
  assert.ok(policyText(true).includes('不供模型訓練'));
  assert.ok(AI_NO_TRAINING_CLAUSE.includes('僅用於辨識'));
  // 預設（沒設環境變數）建出來的現行版不含這一款
  delete process.env.NEXT_PUBLIC_PRIVACY_AI_NO_TRAINING;
  assert.ok(!JSON.stringify(latestPolicy()).includes('不供模型訓練'));
});

test('加好友歡迎訊息：告知事項不得刪減，並附政策連結', () => {
  const t = onboardingNoticeText();
  for (const must of [
    '歡迎使用宇果家庭記帳',
    'LINE 名稱',
    '收支、帳戶、信用卡與負債資料',
    '收據照片與帳單檔案會送交 AI 服務（可能在境外處理）辨識',
    '隨時在記帳簿查看、匯出或刪除自己的資料',
    'https://money.ugomk.com/privacy',
    '年滿 18 歲',
  ]) {
    assert.ok(t.includes(must), `歡迎訊息缺「${must}」`);
  }
});

test('同意確認文字：含版本、政策連結、年滿 18 歲', () => {
  const t = consentPromptText();
  assert.ok(t.includes(`我已閱讀並同意隱私權政策（v${PRIVACY_POLICY_VERSION}），並確認已年滿 18 歲`));
  assert.ok(t.includes(PRIVACY_URL));
  assert.ok(reconsentPromptText('https://liff.line.me/x').includes('查看、匯出或刪除'));
});

test('文案禁用字：政策、LINE 告知與確認訊息、記帳簿隱私畫面都不得出現（最、第一、頂級、高雄、在地、全台）', () => {
  const texts: Record<string, string> = {
    '政策全文（含訓練條款）': policyText(true),
    歡迎訊息: onboardingNoticeText(),
    同意確認: consentPromptText(),
    重新確認: reconsentPromptText('https://liff.line.me/x'),
    刪除通知: familyDeletionScheduledText({ familyName: '施家', dueAt: new Date(), liffUrl: 'https://liff.line.me/x' }),
    不活躍通知: inactiveNoticeText({ familyName: '施家', deleteAt: new Date(), liffUrl: 'https://liff.line.me/x' }),
    'lib/privacy.ts': read('server/src/lib/privacy.ts'),
    'handlers/privacy.ts': read('server/src/line/handlers/privacy.ts'),
    'PolicyView.tsx': read('web/components/PolicyView.tsx'),
    'PrivacyDataSection.tsx': read('web/components/PrivacyDataSection.tsx'),
    'privacy-policy.ts（程式與註解）': read('web/lib/privacy-policy.ts'),
  };
  const hits: string[] = [];
  for (const [name, body] of Object.entries(texts)) for (const w of BANNED) if (body.includes(w)) hits.push(`${name}: ${w}`);
  assert.deepEqual(hits, []);
});

test('政策頁是靜態公開頁：不需登入、不載入 LIFF、不放追蹤碼', () => {
  for (const f of ['web/app/privacy/page.tsx', 'web/app/privacy/[version]/page.tsx', 'web/components/PolicyView.tsx']) {
    const code = read(f);
    assert.ok(!/@line\/liff|initLiff|getValidIdToken/.test(code), `${f} 不能碰 LIFF`);
    assert.ok(!/gtag|googletagmanager|fbq\(|facebook\.net|google-analytics|clarity\.ms/i.test(code), `${f} 不能有追蹤碼`);
    assert.ok(!/'use client'/.test(code), `${f} 應是伺服器元件（純靜態）`);
  }
  assert.match(read('web/app/privacy/page.tsx'), /dynamic = 'force-static'/);
  // 全站（web/）沒有第三方分析
  const layout = read('web/app/layout.tsx');
  assert.ok(!/<script|gtag|fbq/i.test(layout));
});

test('保存期限常數與政策一致', async () => {
  const p = await import('../src/lib/privacy');
  assert.equal(p.INACTIVE_FAMILY_MONTHS, 24);
  assert.equal(p.INACTIVE_NOTICE_DAYS, 30);
  assert.equal(p.FAMILY_DELETE_WAIT_DAYS, 14);
  assert.equal(p.AUDIT_RETENTION_YEARS, 3);
  assert.equal(p.ERASURE_LIST_DAYS, 30);
});
