// 個資法落地 C（不需資料庫）：同意紀錄只增不改的結構守門＋沒同意就不能建立成員。
// 資料庫層（trigger、實際寫入）見 privacy.db.test.ts。
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..', 'src');
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

let consent: typeof import('../src/services/privacy-consent');
let family: typeof import('../src/services/family');
let privacy: typeof import('../src/lib/privacy');

before(async () => {
  // 假的連線字串：驗證失敗要在碰資料庫之前就丟錯，連得上反而代表程式有問題
  process.env.DATABASE_URL = 'postgresql://x:y@127.0.0.1:1/none';
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= '1234567890-test';
  process.env.GEMINI_API_KEY ??= 'test-gemini';
  consent = await import('../src/services/privacy-consent');
  family = await import('../src/services/family');
  privacy = await import('../src/lib/privacy');
});

test('同意紀錄只增不改：程式裡沒有 privacyConsent 的 update／updateMany／upsert', () => {
  const bad: string[] = [];
  for (const f of walk(SRC)) {
    const code = strip(readFileSync(f, 'utf8'));
    if (/privacyConsent\s*\.\s*(update|updateMany|upsert)\s*\(/.test(code)) bad.push(relative(SRC, f));
    if (/(UPDATE|TRUNCATE)\s+"?PrivacyConsent"?/i.test(code)) bad.push(`${relative(SRC, f)} raw SQL`);
  }
  assert.deepEqual(bad, []);
});

test('同意紀錄的刪除只有「當事人刪除個人資料／刪除整個家庭」的交易內才放行（privacy-erase.ts），其他地方沒有', () => {
  const deleters: string[] = [];
  const setters: string[] = [];
  for (const f of walk(SRC)) {
    const code = strip(readFileSync(f, 'utf8'));
    if (/privacyConsent\s*\.\s*(delete|deleteMany)\s*\(/.test(code) || /DELETE\s+FROM\s+"?PrivacyConsent"?/i.test(code)) deleters.push(relative(SRC, f));
    if (/set_config\(\s*'ledger\.consent_erase'/.test(code)) setters.push(relative(SRC, f));
  }
  assert.deepEqual(deleters, [join('services', 'privacy-erase.ts')]);
  assert.deepEqual(setters, [join('services', 'privacy-erase.ts')]);
  // 刪除一定在設了變數的同一個函式之後
  const erase = strip(readFileSync(join(SRC, 'services', 'privacy-erase.ts'), 'utf8'));
  for (const m of erase.matchAll(/privacyConsent\.deleteMany/g)) {
    const before = erase.slice(0, m.index);
    assert.ok(before.lastIndexOf('allowConsentDelete(tx)') > before.lastIndexOf('$transaction('), '刪除前要先 allowConsentDelete(tx)');
  }
});

test('建立與加入家庭一定同交易寫同意紀錄（createFamily／joinFamily 都呼叫 writeConsentTx）', () => {
  const code = strip(readFileSync(join(SRC, 'services', 'family.ts'), 'utf8'));
  assert.equal((code.match(/writeConsentTx\(tx,/g) ?? []).length, 2);
  // 全專案只有 family.ts 建立 FamilyMember（占位成員在 privacy-erase.ts 用 upsert，不算「加入」）
  const creators: string[] = [];
  for (const f of walk(SRC)) {
    if (/familyMember\s*\.\s*create\s*\(/.test(strip(readFileSync(f, 'utf8')))) creators.push(relative(SRC, f));
  }
  assert.deepEqual(creators, [join('services', 'family.ts')]);
});

test('validateConsentInput：版本不對、沒確認年滿 18、沒有內容 → ConsentError', () => {
  const ok = consent.validateConsentInput({ policyVersion: privacy.PRIVACY_POLICY_VERSION, ageConfirmed: true, channel: 'liff' });
  assert.deepEqual(ok, { policyVersion: '1.0', ageConfirmed: true, channel: 'liff' });
  assert.equal(consent.validateConsentInput({ policyVersion: '1.0', ageConfirmed: true }).channel, 'line_postback');

  const code = (v: unknown) => {
    try {
      consent.validateConsentInput(v);
      return 'ok';
    } catch (e) {
      return e instanceof consent.ConsentError ? e.code : 'other';
    }
  };
  assert.equal(code(undefined), 'consent_required');
  assert.equal(code(null), 'consent_required');
  assert.equal(code({ policyVersion: '1.0', ageConfirmed: false }), 'age_not_confirmed');
  assert.equal(code({ policyVersion: '1.0' }), 'age_not_confirmed');
  assert.equal(code({ policyVersion: '1.0', ageConfirmed: 'true' }), 'age_not_confirmed', '字串 true 不算');
  assert.equal(code({ policyVersion: '0.9', ageConfirmed: true }), 'version_mismatch', '舊版本號被拒');
  assert.equal(code({ policyVersion: '2.0', ageConfirmed: true }), 'version_mismatch', '未來版本也不收');
  assert.equal(code({ ageConfirmed: true }), 'version_mismatch');
});

test('沒同意就不能建立：createFamily／joinFamily／joinFamilyByInvite 在碰資料庫前就丟 ConsentError', async () => {
  const bad: unknown[] = [undefined, { policyVersion: '1.0', ageConfirmed: false, channel: 'line_postback' }, { policyVersion: '0.1', ageConfirmed: true, channel: 'line_postback' }];
  for (const c of bad) {
    await assert.rejects(
      family.createFamily({ ownerLineId: 'U1', ownerDisplayName: 'x', familyName: 'f', consent: c as any }),
      consent.ConsentError,
    );
    await assert.rejects(
      family.joinFamily({ familyCode: 'ABCDEF', lineUserId: 'U1', displayName: 'x', consent: c as any }),
      consent.ConsentError,
    );
    await assert.rejects(family.joinFamilyByInvite({ rawCode: 'ABCDEF', lineUserId: 'U1', displayName: 'x', consent: c }), consent.ConsentError);
  }
});

test('版本比較與有效期：1.0 起算有效，空的無效', () => {
  assert.equal(privacy.compareVersion('1.0', '1.0'), 0);
  assert.equal(privacy.compareVersion('1.9', '1.10'), -1);
  assert.equal(privacy.compareVersion('2.0', '1.10'), 1);
  assert.equal(privacy.isConsentVersionValid('1.0'), true);
  assert.equal(privacy.isConsentVersionValid('2.0'), true);
  assert.equal(privacy.isConsentVersionValid('0.9'), false);
  assert.equal(privacy.isConsentVersionValid(null), false);
});

test('閘門預設開；PRIVACY_CONSENT_GATE=off 才關', () => {
  assert.equal(privacy.consentGateOn({}), true);
  assert.equal(privacy.consentGateOn({ PRIVACY_CONSENT_GATE: 'on' }), true);
  assert.equal(privacy.consentGateOn({ PRIVACY_CONSENT_GATE: 'off' }), false);
});

test('LINE 流程結構：建立／加入家庭只能從「我同意」之後的 pending 狀態進入，pending 一定帶 consent', () => {
  const code = strip(readFileSync(join(SRC, 'line', 'handlers', 'postback.ts'), 'utf8'));
  // 每一個 pending.set 都要帶 consent；不能有不帶 consent 的設定
  const sets = code.match(/pending\.set\([^)]*\)/g) ?? [];
  assert.ok(sets.length >= 2);
  for (const s of sets) assert.match(s, /consent/, s);
  // create_family／join_family 按鈕只出確認卡，不直接問名稱或家庭碼
  const createCase = code.slice(code.indexOf("case 'create_family'"), code.indexOf("case 'confirm_bill'"));
  assert.match(createCase, /sendConsentPrompt\(event\.replyToken, 'create_family'\)/);
  assert.match(createCase, /sendConsentPrompt\(event\.replyToken, 'join_family'\)/);
  assert.ok(!/awaiting_family_name|awaiting_family_code/.test(createCase));
});
