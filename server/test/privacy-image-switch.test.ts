// 收據影像／PDF 送 Gemini 的總開關（個資法落地，上線前置條件 G）：預設關閉；關閉時影像一個位元組都不會送出，
// 而且要明確告知家人「目前暫停影像辨識，請手動輸入」，不能默默失敗。（不需資料庫）
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let gw: typeof import('../src/ai/gemini-gateway');
let gem: typeof import('../src/ai/gemini');
let priv: typeof import('../src/lib/privacy');

before(async () => {
  process.env.DATABASE_URL ??= 'postgresql://x:y@127.0.0.1:1/none';
  process.env.LINE_CHANNEL_SECRET ??= 'test-secret';
  process.env.LINE_CHANNEL_ACCESS_TOKEN ??= 'test-token';
  process.env.LINE_LIFF_ID ??= '1234567890-test';
  process.env.GEMINI_API_KEY ??= 'test-gemini';
  gw = await import('../src/ai/gemini-gateway');
  gem = await import('../src/ai/gemini');
  priv = await import('../src/lib/privacy');
});

afterEach(() => {
  delete process.env.GEMINI_IMAGE_RECOGNITION_ENABLED;
});

const CATS = [{ name: '餐飲', type: 'EXPENSE' as const }];
const IMG = Buffer.alloc(2048, 7);

function spy() {
  const sent: unknown[] = [];
  const restore = gw.setGeminiTransportForTest({
    async generate(_m, _c, parts) {
      sent.push(parts);
      return JSON.stringify({ isReceipt: false, totalAmount: 0, merchant: '', paidAt: '', suggestedCategory: '餐飲', items: [], isBill: false, isSingleReceipt: false, transactions: [] });
    },
  });
  return { sent, restore };
}

test('預設關閉：沒設環境變數、設別的值，都是關', () => {
  assert.equal(priv.isImageRecognitionEnabled({}), false);
  assert.equal(priv.isImageRecognitionEnabled({ GEMINI_IMAGE_RECOGNITION_ENABLED: '' }), false);
  assert.equal(priv.isImageRecognitionEnabled({ GEMINI_IMAGE_RECOGNITION_ENABLED: '1' }), false);
  assert.equal(priv.isImageRecognitionEnabled({ GEMINI_IMAGE_RECOGNITION_ENABLED: 'TRUE' }), false);
  assert.equal(priv.isImageRecognitionEnabled({ GEMINI_IMAGE_RECOGNITION_ENABLED: 'true' }), true);
});

test('開關關閉：閘道拒絕任何二進位段落，傳輸層一次都沒被呼叫（影像不會送出）', async () => {
  const { sent, restore } = spy();
  try {
    await assert.rejects(
      gw.generateWithGemini({ purpose: 'receipt-ocr', generationConfig: {}, parts: ['辨識', { inlineData: { data: IMG, mimeType: 'image/jpeg' } }], binaryReason: 'image-ocr-needs-pixels' }),
      gw.GeminiImageDisabledError,
    );
    await assert.rejects(
      gw.generateWithGemini({ purpose: 'bill-pdf', generationConfig: {}, parts: [{ inlineData: { data: IMG, mimeType: 'application/pdf' } }], binaryReason: 'pdf-not-yet-text-extracted' }),
      gw.GeminiImageDisabledError,
    );
  } finally {
    restore();
  }
  assert.equal(sent.length, 0);
});

test('開關關閉：收據辨識與 PDF 帳單解析都丟 GeminiImageDisabledError（不是回 null 默默失敗），傳輸層沒被呼叫', async () => {
  const { sent, restore } = spy();
  try {
    await assert.rejects(gem.parseReceiptDocument(IMG, 'image/jpeg', CATS), gw.GeminiImageDisabledError);
    await assert.rejects(gem.parseReceiptDocument(IMG, 'application/pdf', CATS), gw.GeminiImageDisabledError);
    await assert.rejects(gem.parseBillFile(IMG, 'application/pdf', CATS), gw.GeminiImageDisabledError);
  } finally {
    restore();
  }
  assert.equal(sent.length, 0);
});

test('開關關閉：純文字記帳照常送出（只擋影像與 PDF）', async () => {
  const { sent, restore } = spy();
  try {
    await gem.parseLedgerText('午餐 120', CATS);
  } finally {
    restore();
  }
  assert.equal(sent.length, 1);
});

test('開關打開（GEMINI_IMAGE_RECOGNITION_ENABLED=true）才送出影像', async () => {
  process.env.GEMINI_IMAGE_RECOGNITION_ENABLED = 'true';
  const { sent, restore } = spy();
  try {
    await gem.parseReceiptDocument(IMG, 'image/jpeg', CATS);
  } finally {
    restore();
  }
  assert.equal(sent.length, 1);
});

test('提示文字：目前暫停影像辨識，請手動輸入', () => {
  assert.ok(priv.IMAGE_RECOGNITION_PAUSED_TEXT.includes('目前暫停影像辨識，請手動輸入'));
});

test('結構：圖片與 PDF 處理器都在抓檔、辨識之前先檢查開關，並接住 GeminiImageDisabledError', () => {
  const dir = join(__dirname, '..', 'src', 'line', 'handlers');
  for (const [file, fetchCall] of [
    ['message-image.ts', 'getMessageContent'],
    ['message-file.ts', 'getMessageContent'],
  ] as const) {
    const code = readFileSync(join(dir, file), 'utf8');
    const iSwitch = code.indexOf('isImageRecognitionEnabled()');
    const iFetch = code.indexOf(fetchCall);
    assert.ok(iSwitch > 0 && iFetch > 0 && iSwitch < iFetch, `${file}：開關檢查要在向 LINE 抓檔之前`);
    assert.match(code, /IMAGE_RECOGNITION_PAUSED_TEXT/);
    assert.match(code, /GeminiImageDisabledError/);
  }
  // parse 函式不能把 GeminiImageDisabledError 吞成 null
  const gemCode = readFileSync(join(__dirname, '..', 'src', 'ai', 'gemini.ts'), 'utf8');
  // 收據、帳單 PDF（舊）＋醫療判斷種類、醫療欄位辨識（12-20 新增）＝4 個都要讓呼叫端知道「暫停影像辨識」
  assert.equal((gemCode.match(/instanceof GeminiImageDisabledError\) throw err/g) ?? []).length, 4);
});
