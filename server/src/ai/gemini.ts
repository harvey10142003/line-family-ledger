// Gemini-2.5-Flash — 同時負責文字記帳 parse + 收據圖片 OCR + PDF 帳單批次匯入
//
// 三個職責：
// 1. parseLedgerText: 「午餐 120」「台新轉 5000 到國泰」→ 每一筆的意圖＋欄位原文（數字、日期、帳戶由程式算）
// 2. parseReceiptDocument: 收據圖片／電子發票 PDF → 一張一筆的完整結構（表頭＋全部明細，lib/receipt.ts 整理）
// 3. parseBillFile: PDF 帳單 → 多筆 ParsedTransaction[]（信用卡月帳單、水電瓦斯）

// 這支只組 prompt 與 schema、整理回應；真正送出一律走 ai/gemini-gateway.ts（送出前遮罩、寫長度與命中數 log）。
import type { GenerationConfig } from '@google/generative-ai';
import { generateWithGemini, GeminiImageDisabledError, SchemaType } from './gemini-gateway';
import { logger } from '../logger';
import type { LedgerParseRaw } from '../lib/ledger-plan';
import type { RawReceipt } from '../lib/receipt';

// 錯誤只記類型：JSON.parse 的錯誤訊息會夾帶一段回應原文（可能有個資）
function errKind(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

export type ParsedTransaction = {
  amount: number;
  categoryName: string;
  note: string;
  type: 'EXPENSE' | 'INCOME';
  accountName?: string | null; // 付款帳戶提示，對不上家庭帳戶則 null
};


export type CategoryHint = { name: string; type: 'EXPENSE' | 'INCOME' };

// PDF 帳單的單筆交易（比文字記帳多一個日期）
export type ParsedBillItem = ParsedTransaction & { paidAt?: string };

// 階段 1（財務中樞 P1-5／P1-6 改版）：文字記帳＋一句話建轉帳。
//
// Gemini 只回「意圖＋欄位原文」：每一筆是支出、收入還是轉帳，金額、日期原文、帳戶原文、歸屬人原文、幣別原文、
// 轉帳的來源／目的原文。日期換算、帳戶比對、金額複核、本金＋利息＝總額、公司／家庭、外幣換台幣，全部由程式做
// （lib/ledger-plan.ts、lib/ledger-resolve.ts）。
// 送出前必須先遮罩卡號、帳號、身分證、手機（lib/mask.ts），這裡只收已遮罩的文字。
// 回 null＝Gemini 失敗；isLedger=false＝不是記帳。
const TRANSFER_KIND_ENUM = ['', 'ACCOUNT', 'CARD_PAYMENT', 'CASH_WITHDRAW', 'CASH_DEPOSIT', 'TIME_DEPOSIT', 'LOAN_REPAY', 'LEND', 'BORROW', 'COLLECT', 'SPOUSE'];

export async function parseLedgerText(
  maskedText: string,
  categories: CategoryHint[],
  hints: { paymentNames?: string[]; memberNames?: string[] } = {},
): Promise<LedgerParseRaw | null> {
  const categoryNames = categories.map((c) => c.name);
  const expenseNames = categories.filter((c) => c.type === 'EXPENSE').map((c) => c.name);
  const incomeNames = categories.filter((c) => c.type === 'INCOME').map((c) => c.name);
  const paymentNames = hints.paymentNames ?? [];
  const memberNames = hints.memberNames ?? [];
  const str = (description: string) => ({ type: SchemaType.STRING, description });
  const numb = (description: string) => ({ type: SchemaType.NUMBER, description });

  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        isLedger: { type: SchemaType.BOOLEAN, description: '這句話是否為記帳或轉帳（含金額）' },
        sharedAccountText: str('整句共用的付款方式原文（例如「現金」「刷台新」→「台新」），沒有就空字串'),
        sharedDateText: str('整句共用的日期原文（例如句首的「昨天」），沒有就空字串'),
        items: {
          type: SchemaType.ARRAY,
          description: '每一個有獨立金額的收支或轉帳各一筆',
          items: {
            type: SchemaType.OBJECT,
            properties: {
              intent: { type: SchemaType.STRING, format: 'enum', enum: ['EXPENSE', 'INCOME', 'TRANSFER'] },
              segment: str('原句中屬於這一筆的那一段原文（照抄，不要改寫）'),
              amount: numb('這一筆的金額（轉帳＝使用者說的總額）。「2萬」＝20000'),
              categoryName: { type: SchemaType.STRING, format: 'enum', enum: categoryNames.length ? categoryNames : ['其他支出'] },
              note: str('品項＋商家／地點，去掉金額、日期、付款方式'),
              dateText: str('這一筆的日期原文（照抄「昨天」「10/3」「上週五」），沒寫就空字串；不要自己換算'),
              accountText: str('這一筆的付款方式原文，沒提到就空字串'),
              ownerText: str('只有「幫 X 記」「X 的…」時填 X（成員名稱原文）；「跟 X 一起」不算，空字串'),
              currencyText: str('外幣幣別原文（美金、日圓、USD），台幣或沒寫就空字串'),
              transferKind: { type: SchemaType.STRING, format: 'enum', enum: TRANSFER_KIND_ENUM },
              fromText: str('轉帳的來源原文（帳戶、卡、成員名稱或「我」），沒寫就空字串'),
              toText: str('轉帳的目的原文，沒寫就空字串'),
              counterpartyText: str('借出、借入、收回借款的對象（例如「小明」），沒有就空字串'),
              principal: numb('還貸款有講本金才填，沒講填 0'),
              interest: numb('有講利息才填，沒講填 0'),
              fee: numb('有講手續費才填，沒講填 0'),
            },
            required: ['intent', 'segment', 'amount', 'categoryName', 'note', 'dateText', 'accountText', 'ownerText', 'currencyText', 'transferKind', 'fromText', 'toText', 'counterpartyText', 'principal', 'interest', 'fee'],
          },
        },
      },
      required: ['isLedger', 'sharedAccountText', 'sharedDateText', 'items'],
    },
  };

  const prompt = [
    '你是家庭記帳助理，只負責把使用者的一句話拆成「每一筆是什麼、欄位原文是什麼」。不要換算日期、不要猜帳戶、不要自己算金額。',
    '',
    '收支（EXPENSE／INCOME）：',
    '- 每個有獨立金額的品項各一筆，例如「早餐 豆漿25 蛋餅35」→ 兩筆；只有一個總金額（「午餐 120」）就一筆，不要自己拆。',
    '- 金額可能有「元」「塊」「$」「萬」「千」，取純數值。付款方式不是品項。商家或地點放進 note。',
    '- 預設支出，明顯是收入（薪水、獎金、收到錢）才 INCOME。',
    `- 支出分類只能從：${expenseNames.join('、')}；收入分類只能從：${incomeNames.join('、')}；找不到用「其他支出」「其他收入」。`,
    '- 有寫外幣（美金、日圓…）就把幣別原文放 currencyText，amount 照原幣金額，不要換台幣。',
    '- 有寫「公司」就讓 segment 保留「公司」兩個字。',
    '',
    '轉帳（TRANSFER，不算收支，只是錢從一個地方搬到另一個地方）：',
    '- ACCOUNT 一般轉帳（台新轉 5000 到國泰）／CARD_PAYMENT 繳信用卡／CASH_WITHDRAW 領現金／CASH_DEPOSIT 存現金到銀行／',
    '  TIME_DEPOSIT 存定存或定存解約／LOAN_REPAY 還貸款（房貸、車貸、信貸）／LEND 借錢給別人／BORROW 跟別人借錢／',
    '  COLLECT 別人還錢給我們／SPOUSE 家庭成員之間互轉（例如「Apple 轉 1 萬給我」：fromText＝Apple、toText＝我）。',
    '- fromText、toText 照抄原文（「臺銀」「國泰卡」「我的台新」「Apple」）；借貸對象放 counterpartyText。',
    '- 還貸款有寫本金、利息就分別填 principal、interest，amount 填總額；沒寫就填 0。',
    '- 同一句可以同時有轉帳和消費（「領現金 3000，然後午餐 120 用現金」→ 一筆轉帳＋一筆支出）。',
    '',
    '日期：照抄原文到 dateText（句首的日期也適用後面每一筆，直到出現新的日期）。',
    memberNames.length ? `家庭成員：${memberNames.join('、')}（「我」＝說話的人）。` : '',
    paymentNames.length ? `家庭現有的帳戶／卡名稱（只當參考，原文照抄）：${paymentNames.join('、')}` : '',
    '句子裡的 [卡號末4:1234]、[帳號末4:1234] 是遮罩過的號碼，照抄即可。',
    '如果根本不是記帳（打招呼、問問題），isLedger 設 false、items 空陣列。',
    '',
    `使用者輸入：「${maskedText}」`,
  ]
    .filter((x) => x !== '')
    .join('\n');

  try {
    const { text } = await generateWithGemini({ purpose: 'text-ledger', generationConfig, parts: [prompt] });
    const parsed = JSON.parse(text) as LedgerParseRaw;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      isLedger: !!parsed.isLedger,
      sharedAccountText: typeof parsed.sharedAccountText === 'string' ? parsed.sharedAccountText : '',
      sharedDateText: typeof parsed.sharedDateText === 'string' ? parsed.sharedDateText : '',
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch (err) {
    // 只記錯誤，不記使用者原句（可能含個資）
    logger.error({ error: errKind(err) }, 'parseLedgerText failed');
    return null;
  }
}

// 對話改設定（chat-settings 規格 2026-11-27）：只判斷意圖與抓欄位原文。
// 名稱是否合法、類型對照、金額、帳戶比對、權限，全部由程式做（lib/chat-settings.ts）。
// 送出前必須先遮罩（lib/mask.ts）。回 null＝Gemini 失敗。
export type SettingsParseRaw = {
  intent: 'ADD_ACCOUNT' | 'RENAME_ACCOUNT' | 'DEACTIVATE_ACCOUNT' | 'ACTIVATE_ACCOUNT' | 'ADD_CATEGORY' | 'RENAME_CATEGORY' | 'OTHER_SETTING' | 'NOT_SETTING';
  accountNameText: string; // 新增帳戶：新帳戶的名稱原文
  typeText: string; // 新增帳戶：類型原文（銀行、現金、電子支付…），沒說空字串
  currencyText: string; // 幣別原文，台幣或沒說空字串
  openingBalanceText: string; // 期初餘額那段原文（含單位，例如「5萬」），沒說空字串
  ownerText: string; // 歸屬原文：「我的」「個人」「Apple 的」「共同」，沒說空字串
  targetText: string; // 改名：要改的舊帳戶原文
  newNameText: string; // 改名：新名稱原文
  // P1：新增分類時的名稱與類型原文（支出／收入）；停用／啟用／改名的對象放 targetText
  categoryNameText: string;
  categoryTypeText: string;
};

export async function parseSettingsText(maskedText: string, hints: { accountNames?: string[]; memberNames?: string[] } = {}): Promise<SettingsParseRaw | null> {
  const str = (description: string) => ({ type: SchemaType.STRING, description });
  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        intent: { type: SchemaType.STRING, format: 'enum', enum: ['ADD_ACCOUNT', 'RENAME_ACCOUNT', 'DEACTIVATE_ACCOUNT', 'ACTIVATE_ACCOUNT', 'ADD_CATEGORY', 'RENAME_CATEGORY', 'OTHER_SETTING', 'NOT_SETTING'] },
        accountNameText: str('新增帳戶時，新帳戶名稱的原文（不含「帳戶」「新增」等字），沒有空字串'),
        typeText: str('帳戶類型原文（現金、銀行、電子支付、定存、證券…），使用者沒說空字串，不要自己猜'),
        currencyText: str('幣別原文（美金、日圓），台幣或沒說空字串'),
        openingBalanceText: str('期初餘額那一段原文（照抄含單位，例如「5萬」「期初 3000」），沒說空字串；不要自己算數字'),
        ownerText: str('歸屬原文：「我的」「個人」「Apple 的」「共同」「家人共用」，沒說空字串'),
        targetText: str('改名時，要被改的舊帳戶原文，沒有空字串'),
        newNameText: str('改名時，新名稱原文，沒有空字串'),
        categoryNameText: str('新增分類時，新分類名稱的原文（不含「分類」「新增」等字），沒有空字串'),
        categoryTypeText: str('新增分類時，說的是支出還是收入的原文，沒說空字串，不要自己猜'),
      },
      required: ['intent', 'accountNameText', 'typeText', 'currencyText', 'openingBalanceText', 'ownerText', 'targetText', 'newNameText', 'categoryNameText', 'categoryTypeText'],
    },
  };
  const prompt = [
    '你是家庭記帳助理，只負責判斷使用者這句話是不是「改設定」的指令，並把欄位原文抓出來。不要換算數字、不要猜沒說的欄位、不要改寫原文。',
    '',
    '意圖：',
    '- ADD_ACCOUNT：新增、建立、開一個帳戶（例如「幫我新增玉山銀行帳戶」「開一個現金帳戶叫零用金」）。',
    '- RENAME_ACCOUNT：把某個既有帳戶改名（例如「把台新改名叫台新薪轉」）。',
    '- DEACTIVATE_ACCOUNT：停用、關閉、不要再用某個帳戶（刪除帳戶也算，我們只做停用）。對象原文放 targetText。',
    '- ACTIVATE_ACCOUNT：重新啟用、恢復某個已停用的帳戶。對象原文放 targetText。',
    '- ADD_CATEGORY：新增一個記帳分類（例如「新增分類 寵物醫療」）。名稱放 categoryNameText，支出或收入放 categoryTypeText。',
    '- RENAME_CATEGORY：把某個分類改名（例如「把交通分類改名成通勤」）。舊名放 targetText，新名放 newNameText。',
    '- OTHER_SETTING：其他設定指令（改類型、改預算、信用卡…），但不是上面幾種。',
    '- NOT_SETTING：記帳、轉帳、閒聊、問問題，或根本不是設定指令。',
    '',
    hints.memberNames?.length ? `家庭成員：${hints.memberNames.join('、')}（「我」＝說話的人）。` : '',
    hints.accountNames?.length ? `家庭現有帳戶名稱（只當參考，原文照抄使用者寫的）：${hints.accountNames.join('、')}` : '',
    '句子裡的 [卡號末4:1234]、[帳號末4:1234] 是遮罩過的號碼，不要放進名稱。',
    '',
    `使用者輸入：「${maskedText}」`,
  ]
    .filter((x) => x !== '')
    .join('\n');
  try {
    const { text } = await generateWithGemini({ purpose: 'chat-settings', generationConfig, parts: [prompt] });
    const p = JSON.parse(text) as Partial<SettingsParseRaw>;
    if (!p || typeof p !== 'object') return null;
    const s = (v: unknown) => (typeof v === 'string' ? v : '');
    const INTENTS = ['ADD_ACCOUNT', 'RENAME_ACCOUNT', 'DEACTIVATE_ACCOUNT', 'ACTIVATE_ACCOUNT', 'ADD_CATEGORY', 'RENAME_CATEGORY', 'OTHER_SETTING'] as const;
    const intent = INTENTS.find((x) => x === p.intent) ?? 'NOT_SETTING';
    return {
      intent,
      accountNameText: s(p.accountNameText),
      typeText: s(p.typeText),
      currencyText: s(p.currencyText),
      openingBalanceText: s(p.openingBalanceText),
      ownerText: s(p.ownerText),
      targetText: s(p.targetText),
      newNameText: s(p.newNameText),
      categoryNameText: s(p.categoryNameText),
      categoryTypeText: s(p.categoryTypeText),
    };
  } catch (err) {
    // 只記錯誤類型，不記使用者原句
    logger.error({ error: errKind(err) }, 'parseSettingsText failed');
    return null;
  }
}

// 收據／發票辨識（11-15 改版：一張記成一筆）。回「完整結構」：表頭＋全部明細（0 元、套餐內含、附屬選項都要）＋
// 付款方式原文＋發票號碼。數字、日期合理性、遮罩、分攤、分類退回都由程式做（lib/receipt.ts normalizeReceipt），
// 這裡只組 prompt／schema 並把 JSON 原樣交回。圖片與 PDF 是二進位、沒辦法先遮罩（gateway 會記 binaryReason）。
// 回 null＝Gemini 失敗或回應不是 JSON。
export async function parseReceiptDocument(
  fileBuffer: Buffer,
  mimeType: string,
  categories: CategoryHint[],
): Promise<RawReceipt | null> {
  const expenseNames = categories.filter((c) => c.type === 'EXPENSE').map((c) => c.name);
  const S = (description: string) => ({ type: SchemaType.STRING, description });
  const N = (description: string) => ({ type: SchemaType.NUMBER, description });
  const B = (description: string) => ({ type: SchemaType.BOOLEAN, description });
  const catEnum = expenseNames.length ? expenseNames : ['其他支出'];

  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        isReceipt: B('這是否為收據／發票／明細單（看得出消費金額）'),
        docType: { type: SchemaType.STRING, format: 'enum', enum: ['E_INVOICE', 'RECEIPT', 'DETAIL', 'BILL_PDF'], description: 'E_INVOICE 電子發票證明聯／RECEIPT 收據／DETAIL 交易明細單／BILL_PDF 帳單' },
        merchantName: S('商店名稱（公司名或品牌，例「富利餐飲 肯德基」），沒有空字串'),
        merchantBranch: S('分店（例「高雄橋頭店」），沒有空字串'),
        merchantTaxId: S('賣方統一編號 8 碼，沒有空字串'),
        merchantAddress: S('商店地址，沒有空字串'),
        merchantPhone: S('商店電話，沒有空字串'),
        purchasedAt: S('消費日期時間，西元年「YYYY-MM-DD HH:mm」；民國年請加 1911；只有日期就「YYYY-MM-DD」；看不出來空字串'),
        printedAt: S('收據上另外印的列印時間（跟消費時間不同才填），格式同上，沒有空字串'),
        invoiceNo: S('發票號碼（兩個英文字母＋8 碼數字，例 HP30575429），沒有空字串'),
        randomCode: S('發票隨機碼 4 碼，沒有空字串'),
        tradeSerial: S('交易序號／單號（例 081-2754），沒有空字串'),
        machineNo: S('機台號碼，沒有空字串'),
        cashierNo: S('收銀員代號，沒有空字串'),
        pageInfo: S('頁次（例 1/1），沒有空字串'),
        itemsSubtotal: N('品項小計，沒有填 0'),
        salesAmount: N('銷售額（未稅），沒有填 0'),
        taxAmount: N('稅額，沒有填 0'),
        discountAmount: N('整單折扣金額（正數），沒有填 0'),
        serviceCharge: N('服務費，沒有填 0'),
        totalAmount: N('總計／合計'),
        paidAmount: N('實付金額（扣掉折扣、含稅），跟總計一樣就填一樣'),
        currency: S('幣別 ISO 代碼（台幣 TWD）'),
        paymentRaw: S('付款方式原文照抄（例「Kiosk LinePay-D/I」「VISA ****1234」「現金」），沒有空字串'),
        cardLast4: S('信用卡末四碼，沒有空字串'),
        carrierType: S('載具類型（手機條碼、自然人憑證、會員載具），沒有空字串'),
        carrierNo: S('載具號碼原文（例 /ABC1234），沒有空字串'),
        donationCode: S('愛心碼，沒有空字串'),
        tableNo: S('桌號，沒有空字串'),
        guestCount: N('人數，沒有填 0'),
        remark: S('收據上的備註原文，沒有空字串'),
        confidence: N('你對這次辨識的信心 0～1'),
        rawText: S('收據上看得到的全部文字，逐行照抄'),
        suggestedCategory: { type: SchemaType.STRING, format: 'enum', enum: catEnum, description: '整張收據最貼切的支出分類' },
        items: {
          type: SchemaType.ARRAY,
          description: '收據上每一行品項，照收據順序全部列出：0 元的、套餐內含的、附屬選項（去冰、甜度、加大）都要列',
          items: {
            type: SchemaType.OBJECT,
            properties: {
              name: S('品名原文'),
              quantity: N('數量，沒寫填 1'),
              unitPrice: N('單價，沒寫填 0'),
              amount: N('這一行的小計（0 元就填 0；折扣列填負數）'),
              taxFlag: S('稅別標記原文（TX、TZ、TF），沒有空字串'),
              isOption: B('是不是上一個品項的附屬選項（去冰、少糖、加大）'),
              isComboPart: B('是不是套餐內含的品項'),
              parentIndex: N('附屬選項或套餐內含品項所屬主品項在 items 陣列的索引（從 0 起）；主品項填 -1'),
              categoryName: { type: SchemaType.STRING, format: 'enum', enum: catEnum, description: '這個品項的支出分類' },
            },
            required: ['name', 'quantity', 'unitPrice', 'amount', 'taxFlag', 'isOption', 'isComboPart', 'parentIndex', 'categoryName'],
          },
        },
      },
      required: [
        'isReceipt', 'docType', 'merchantName', 'merchantBranch', 'merchantTaxId', 'merchantAddress', 'merchantPhone', 'purchasedAt', 'printedAt',
        'invoiceNo', 'randomCode', 'tradeSerial', 'machineNo', 'cashierNo', 'pageInfo', 'itemsSubtotal', 'salesAmount', 'taxAmount', 'discountAmount',
        'serviceCharge', 'totalAmount', 'paidAmount', 'currency', 'paymentRaw', 'cardLast4', 'carrierType', 'carrierNo', 'donationCode', 'tableNo',
        'guestCount', 'remark', 'confidence', 'rawText', 'suggestedCategory', 'items',
      ],
    },
  };

  const prompt = [
    '你是家庭記帳助理。請完整辨識這張收據／發票，一張收據就是一筆消費，不要拆成多筆。',
    `- 分類只能從：${expenseNames.join('、')}；找不到對應用「其他支出」。每個品項各自給分類（例如家樂福：食品歸餐飲、衛生紙歸生活）。`,
    '- items 照收據順序列出每一行品項，0 元的也要列（套餐內含的主餐、薯條、飲料常是 0 元），附屬選項（去冰、甜度）也要列並指向所屬品項。',
    '- totalAmount 是整張的合計；paidAmount 是實際付款金額。不要把單一品項當總額。',
    '- 日期一律寫西元年；收據印民國年（例 115/11/15）請換成西元（2026-11-15）。年份看不清楚就照你看到的寫，程式會檢查。',
    '- 付款方式照抄原文，不要改寫。載具號碼、隨機碼照抄（程式會遮罩，不會顯示）。',
    '- 如果根本不是收據（風景照、人像、聊天截圖），isReceipt 設 false、items 空陣列。',
  ].join('\n');

  try {
    const isPdf = mimeType === 'application/pdf';
    const { text } = await generateWithGemini({
      purpose: isPdf ? 'bill-pdf' : 'receipt-ocr',
      generationConfig,
      parts: [prompt, { inlineData: { data: fileBuffer, mimeType } }],
      binaryReason: isPdf ? 'pdf-not-yet-text-extracted' : 'image-ocr-needs-pixels',
    });
    const parsed = JSON.parse(text) as RawReceipt;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) throw err; // 暫停影像辨識：交給呼叫端回覆家人，不能當成辨識失敗吞掉
    logger.error({ error: errKind(err) }, 'parseReceiptDocument failed');
    return null;
  }
}

// 階段 2b：PDF 帳單批次解析（信用卡月帳單 / 水電瓦斯）。回傳多筆交易。
export async function parseBillFile(
  fileBuffer: Buffer,
  mimeType: string,
  categories: CategoryHint[],
): Promise<ParsedBillItem[] | 'SINGLE_RECEIPT' | null> {
  const categoryNames = categories.map((c) => c.name);
  const expenseNames = categories.filter((c) => c.type === 'EXPENSE').map((c) => c.name);
  const incomeNames = categories.filter((c) => c.type === 'INCOME').map((c) => c.name);

  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        isBill: {
          type: SchemaType.BOOLEAN,
          description: '這份檔案是否為帳單／對帳單／消費明細',
        },
        isSingleReceipt: {
          type: SchemaType.BOOLEAN,
          description: '這份檔案其實是「一張」發票／收據／購物明細（電子發票證明聯、網購訂單明細），不是列出多筆消費的月帳單',
        },
        transactions: {
          type: SchemaType.ARRAY,
          description: '帳單上的每一筆消費明細',
          items: {
            type: SchemaType.OBJECT,
            properties: {
              amount: { type: SchemaType.NUMBER, description: '金額正數' },
              type: { type: SchemaType.STRING, format: 'enum', enum: ['EXPENSE', 'INCOME'] },
              categoryName: { type: SchemaType.STRING, format: 'enum', enum: categoryNames },
              note: { type: SchemaType.STRING, description: '商家／品項描述' },
              paidAt: { type: SchemaType.STRING, description: '消費日期 YYYY-MM-DD，沒有就空字串' },
            },
            required: ['amount', 'type', 'categoryName', 'note', 'paidAt'],
          },
        },
      },
      required: ['isBill', 'isSingleReceipt', 'transactions'],
    },
  };

  const prompt = [
    '你是家庭記帳助理。請從這份帳單／對帳單擷取每一筆消費明細。',
    '規則：',
    '- 每筆 amount 取消費金額正數。退刷／退款視為 INCOME，其餘為 EXPENSE。',
    `- 支出分類只能從：${expenseNames.join('、')}；找不到對應用「其他支出」。`,
    `- 收入分類只能從：${incomeNames.join('、')}；找不到對應用「其他收入」。`,
    '- 略過小計、本期應繳總額、上期餘額、循環利息、繳款這類「彙總列」，只抓真正的單筆消費。',
    '- note 放商家名稱或品項。',
    '- 如果檔案不是帳單，isBill 設 false、transactions 空陣列。',
    '- 如果檔案是一張發票／收據（一次消費，多個品項），isSingleReceipt 設 true（信用卡月帳單、水電瓦斯帳單是 false）。',
  ].join('\n');

  try {
    const { text } = await generateWithGemini({
      purpose: 'bill-pdf',
      generationConfig,
      parts: [prompt, { inlineData: { data: fileBuffer, mimeType } }],
      // P2-1／P2-5 會先在後端用 pdf.js 抽文字、遮罩後改送文字段落；在那之前整份 PDF 原檔送出
      binaryReason: 'pdf-not-yet-text-extracted',
    });
    const parsed = JSON.parse(text) as {
      isBill: boolean;
      isSingleReceipt?: boolean;
      transactions: { amount: number; type: string; categoryName: string; note: string; paidAt: string }[];
    };

    // 一張發票／收據 → 交給收據流程（一張記成一筆、明細完整保存）；信用卡帳單維持逐筆
    if (parsed.isSingleReceipt === true) return 'SINGLE_RECEIPT';
    if (!parsed.isBill || !Array.isArray(parsed.transactions)) return null;

    const items: ParsedBillItem[] = parsed.transactions
      .filter((t) => t.amount && t.amount > 0)
      .map((t) => {
        const type = t.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
        let categoryName = t.categoryName;
        if (!categoryNames.includes(categoryName)) {
          categoryName = type === 'INCOME' ? '其他收入' : '其他支出';
        }
        return {
          amount: Math.round(t.amount * 100) / 100,
          type,
          categoryName,
          note: (t.note ?? '').trim(),
          paidAt: /^\d{4}-\d{2}-\d{2}$/.test(t.paidAt) ? t.paidAt : undefined,
        };
      });

    return items.length > 0 ? items : null;
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) throw err;
    logger.error({ error: errKind(err) }, 'parseBillFile failed');
    return null;
  }
}

// ===== 家庭醫療（12-20）=====
// 兩次呼叫：先 classifyDocumentKind（只回種類，不抽任何欄位），確定是醫療單據、成員也同意之後才 parseMedicalDocument。
// 一律走閘道（binaryReason medical_document）；影像辨識開關（付費層）沒開時閘道會丟 GeminiImageDisabledError，呼叫端要接。
export type DocumentKind = 'RECEIPT' | 'MEDICAL' | 'UNSURE' | 'OTHER';

export async function classifyDocumentKind(fileBuffer: Buffer, mimeType: string): Promise<DocumentKind> {
  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        kind: { type: SchemaType.STRING, format: 'enum', enum: ['RECEIPT', 'MEDICAL', 'UNSURE', 'OTHER'], description: 'RECEIPT 消費收據或發票（商店、餐飲、超市）／MEDICAL 醫療單據（醫院診所藥局的收據、診斷證明、處方、藥袋、檢驗報告、疫苗、轉診、保險理賠文件）／UNSURE 看不出來／OTHER 都不是' },
      },
      required: ['kind'],
    },
  };
  const prompt = '只判斷這份文件的種類，不要抄寫任何文字內容。醫院、診所、藥局、檢驗所開的單據算 MEDICAL；一般商店、餐廳、超市的收據發票算 RECEIPT。';
  try {
    const { text } = await generateWithGemini({
      purpose: 'medical-classify',
      generationConfig,
      parts: [prompt, { inlineData: { data: fileBuffer, mimeType } }],
      binaryReason: 'medical_document',
    });
    const k = (JSON.parse(text) as { kind?: unknown }).kind;
    return k === 'RECEIPT' || k === 'MEDICAL' || k === 'OTHER' ? k : 'UNSURE';
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) throw err;
    logger.error({ error: errKind(err) }, 'classifyDocumentKind failed');
    return 'UNSURE';
  }
}

/** 一份醫療文件（可多頁）→ 欄位原文。金額與日期由 lib/medical.ts normalizeMedical 在原文找得到才採用。 */
export async function parseMedicalDocument(files: { data: Buffer; mimeType: string }[]): Promise<import('../lib/medical').RawMedical | null> {
  const S = (description: string) => ({ type: SchemaType.STRING, description });
  const generationConfig: GenerationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: SchemaType.OBJECT,
      properties: {
        isMedical: { type: SchemaType.BOOLEAN, description: '是否為醫療單據' },
        docType: {
          type: SchemaType.STRING,
          format: 'enum',
          enum: ['OUTPATIENT_RECEIPT', 'INPATIENT_RECEIPT', 'DIAGNOSIS_CERT', 'PRESCRIPTION', 'LAB_REPORT', 'VACCINE', 'REFERRAL', 'INSURANCE_CLAIM', 'OTHER'],
          description: '門診收據／住院收據／診斷證明書／處方箋或藥袋／檢驗或檢查報告／疫苗紀錄／轉診單／保險理賠文件／其他',
        },
        patientNameText: S('病患姓名原文（照單據上的字，可能被遮成 王○明），沒有空字串'),
        visitDateText: S('就診日期原文照抄（例 115/12/20、2026-12-20、115年12月20日），沒有空字串'),
        facilityName: S('醫療院所名稱，沒有空字串'),
        department: S('科別，沒有空字串'),
        doctorName: S('醫師姓名，沒有空字串'),
        diagnosisText: S('診斷或病名原文，沒有空字串'),
        medications: { type: SchemaType.ARRAY, description: '藥品名稱清單，沒有空陣列', items: { type: SchemaType.STRING } },
        totalAmountText: S('醫療費用總額原文（含逗號照抄，例 1,250），沒有空字串'),
        selfPayAmountText: S('病人實際自付、應收或實收金額原文（部分負擔加自費加掛號費合計），沒有空字串'),
        coverage: { type: SchemaType.STRING, format: 'enum', enum: ['NHI', 'SELF_PAY', 'MIXED', 'UNKNOWN'], description: 'NHI 健保／SELF_PAY 全自費／MIXED 健保加自費項目／UNKNOWN 看不出來' },
        nextVisitDateText: S('下次回診日期原文照抄，沒有空字串'),
        rawText: S('單據上看得到的全部文字，逐行照抄（程式用它核對金額與日期）'),
        confidence: { type: SchemaType.NUMBER, description: '信心 0～1' },
      },
      required: ['isMedical', 'docType', 'patientNameText', 'visitDateText', 'facilityName', 'department', 'doctorName', 'diagnosisText', 'medications', 'totalAmountText', 'selfPayAmountText', 'coverage', 'nextVisitDateText', 'rawText', 'confidence'],
    },
  };
  const prompt = [
    '你是家庭醫療單據整理助理。請辨識這份醫療單據（多頁屬於同一份），只抄寫單據上看得到的內容，不要推測或補充。',
    '- 金額與日期一律照單據原文抄（totalAmountText、selfPayAmountText、visitDateText、nextVisitDateText），看不清楚就空字串，不要自己換算或編造。',
    '- 民國年不用換算，照抄即可（例 115/12/20）。',
    '- rawText 要完整抄出單據上的字，後面程式會用它核對你給的金額與日期。',
    '- 不是醫療單據時 isMedical 設 false。',
  ].join('\n');
  try {
    const { text } = await generateWithGemini({
      purpose: 'medical-extract',
      generationConfig,
      parts: [prompt, ...files.map((f) => ({ inlineData: { data: f.data, mimeType: f.mimeType } }))],
      binaryReason: 'medical_document',
    });
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as import('../lib/medical').RawMedical) : null;
  } catch (err) {
    if (err instanceof GeminiImageDisabledError) throw err;
    logger.error({ error: errKind(err) }, 'parseMedicalDocument failed');
    return null;
  }
}
