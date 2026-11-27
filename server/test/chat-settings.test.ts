// 對話改設定：純函式（規則閘門、原文落地、名稱、類型、期初餘額、名稱衝突）。不碰資料庫。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAccountName,
  checkOpeningBalance,
  cleanAccountName,
  findNameConflict,
  foreignCurrencyOf,
  groundedText,
  guessAccountType,
  isCancelWord,
  looksLikeSettingsCommand,
  parseTypeValue,
} from '../src/lib/chat-settings';

test('規則閘門：設定指令放行，記帳與轉帳不放行', () => {
  for (const s of ['幫我新增玉山銀行帳戶', '新增 LINE Bank 帳戶', '開一個現金帳戶叫零用金', '把台新改名叫台新薪轉', '台新更名為台新薪轉', '把國泰帳戶改成國泰薪轉', '停用國泰活存帳戶']) {
    assert.equal(looksLikeSettingsCommand(s), true, s);
  }
  for (const s of ['午餐 120', '昨天 晚餐 300', '台新轉 5000 到國泰', '午餐 120 現金帳戶', '從臺銀繳國泰卡 24261', '金額改成 150', '']) {
    assert.equal(looksLikeSettingsCommand(s), false, s);
  }
  assert.equal(looksLikeSettingsCommand('新增帳戶'.padEnd(90, '字')), false, '太長不當指令');
});

test('取消字眼', () => {
  for (const s of ['取消', '不要了', '算了', ' 不用 ', 'cancel']) assert.equal(isCancelWord(s), true, s);
  for (const s of ['午餐 120', '不要吃太多', '取消訂閱 199']) assert.equal(isCancelWord(s), false, s);
});

test('原文必須真的出現在原句：AI 編的欄位當沒說', () => {
  const sentence = '幫我新增玉山銀行帳戶 期初 5 萬';
  assert.equal(groundedText('玉山銀行', sentence), '玉山銀行');
  assert.equal(groundedText('期初 5 萬', sentence), '期初 5 萬');
  assert.equal(groundedText('國泰世華', sentence), '');
  assert.equal(groundedText('', sentence), '');
  assert.equal(groundedText('LINE BANK', '新增 line bank 帳戶'), 'LINE BANK', '大小寫與全半形不影響');
});

test('名稱：去掉尾巴的「帳戶」、長度、帳號長串、純符號', () => {
  assert.equal(cleanAccountName('  玉山銀行  帳戶 '), '玉山銀行');
  assert.deepEqual(checkAccountName('玉山銀行帳戶'), { ok: true, name: '玉山銀行' });
  assert.deepEqual(checkAccountName('假帳戶'), { ok: true, name: '假帳戶' }, '剩不到 2 個字就不去尾巴');
  assert.deepEqual(checkAccountName('我的零用金'), { ok: true, name: '我的零用金' });
  assert.deepEqual(checkAccountName(''), { ok: false, reason: 'empty' });
  assert.deepEqual(checkAccountName('帳戶'), { ok: false, reason: 'empty' });
  assert.deepEqual(checkAccountName('一二三四五六七八九十一二三四五六七八九十一'), { ok: false, reason: 'too_long' });
  assert.deepEqual(checkAccountName('808-12345678901'), { ok: false, reason: 'looks_like_number' });
  assert.deepEqual(checkAccountName('---'), { ok: false, reason: 'symbols_only' });
  assert.equal(checkAccountName('零用金\n\u0000').ok, true);
});

test('類型對照：由程式做；信用卡不是帳戶；對不到就問', () => {
  assert.deepEqual(guessAccountType('銀行'), { status: 'type', type: 'BANK' });
  assert.deepEqual(guessAccountType('', '玉山銀行'), { status: 'type', type: 'BANK' });
  assert.deepEqual(guessAccountType('現金'), { status: 'type', type: 'CASH' });
  assert.deepEqual(guessAccountType('', '零用金'), { status: 'type', type: 'CASH' });
  assert.deepEqual(guessAccountType('電子支付'), { status: 'type', type: 'EPAYMENT' });
  assert.deepEqual(guessAccountType('', 'LINE Pay'), { status: 'type', type: 'EPAYMENT' });
  assert.deepEqual(guessAccountType('定存'), { status: 'type', type: 'TIME_DEPOSIT' });
  assert.deepEqual(guessAccountType('信用卡'), { status: 'credit_card' });
  assert.deepEqual(guessAccountType('', 'LINE Bank'), { status: 'type', type: 'BANK' });
  assert.deepEqual(guessAccountType('', '玉山'), { status: 'unknown' });
  assert.deepEqual(guessAccountType('', ''), { status: 'unknown' });
  assert.equal(parseTypeValue('BANK'), 'BANK');
  assert.equal(parseTypeValue('CREDIT_CARD'), null, '按鈕值只認選項內的');
  assert.equal(parseTypeValue('DROP TABLE'), null);
});

test('期初餘額：程式從原文再抓一次，必須恰好一個非負數', () => {
  assert.deepEqual(checkOpeningBalance(''), { status: 'none' });
  assert.deepEqual(checkOpeningBalance('期初 5 萬'), { status: 'ok', amount: 50000 });
  assert.deepEqual(checkOpeningBalance('3000'), { status: 'ok', amount: 3000 });
  assert.deepEqual(checkOpeningBalance('期初 3000 或 5000'), { status: 'unclear' });
  assert.deepEqual(checkOpeningBalance('很多'), { status: 'unclear' });
});

test('外幣：只在有講外幣時回代碼', () => {
  assert.equal(foreignCurrencyOf('美金'), 'USD');
  assert.equal(foreignCurrencyOf('台幣'), null);
  assert.equal(foreignCurrencyOf(''), null);
});

test('名稱衝突：含停用、含別名、全半形與「銀行」「帳戶」字樣', () => {
  const accts = [
    { id: 'a1', name: '玉山銀行', aliases: ['玉山'], isArchived: false, ownerMemberId: null, writable: true },
    { id: 'a2', name: 'LINE Bank', aliases: [], isArchived: true, ownerMemberId: null, writable: true },
    { id: 'a3', name: 'Apple 私房', aliases: [], isArchived: false, ownerMemberId: 'm2', writable: false },
  ];
  assert.equal(findNameConflict('玉山', accts)?.id, 'a1');
  assert.equal(findNameConflict('玉山銀行帳戶', accts)?.id, 'a1');
  assert.equal(findNameConflict('line bank', accts)?.id, 'a2');
  assert.equal(findNameConflict('Apple 私房', accts)?.id, 'a3');
  assert.equal(findNameConflict('國泰', accts), null);
  assert.equal(findNameConflict('玉山銀行', accts, 'a1'), null, '改名時排除自己');
});

test('名稱：英文小寫 s 不會被當空白換掉（Esun、Costco）', () => {
  assert.equal(cleanAccountName('Esun'), 'Esun');
  assert.deepEqual(checkAccountName('Esun Bank'), { ok: true, name: 'Esun Bank' });
  assert.deepEqual(checkAccountName('Costco  家用'), { ok: true, name: 'Costco 家用' });
});

// ---------- P1 ----------
import { guessCategoryType, matchByName, parseOwnerText } from '../src/lib/chat-settings';
import { cleanCategoryName, CategoryError } from '../src/services/categories';

test('P1 規則閘門：停用／啟用帳戶、新增／改名分類放行；單純記帳不放行', () => {
  for (const s of ['停用玉山帳戶', '啟用舊戶頭帳戶', '重新啟用電子錢包戶頭', '新增分類 寵物醫療', '把交通分類改成通勤', '新增一個收入類別']) assert.equal(looksLikeSettingsCommand(s), true, s);
  for (const s of ['午餐 120 分類餐飲', '今天分類不知道怎麼記', '轉 5000 到國泰']) assert.equal(looksLikeSettingsCommand(s), false, s);
});

test('P1 matchByName：完全相同唯一、包含關係多個＝候選、尾巴「帳戶」去掉但不剩 1 字', () => {
  const cats = [{ id: '1', name: '醫療保健' }, { id: '2', name: '醫療用品' }, { id: '3', name: '交通' }, { id: '4', name: '舊戶頭' }];
  assert.equal(matchByName('交通分類', cats).status, 'unique');
  assert.equal(matchByName('醫療', cats).status, 'ambiguous');
  assert.equal(matchByName('舊戶頭', cats).status, 'unique');
  assert.equal(matchByName('不存在', cats).status, 'none');
  assert.equal(matchByName('', cats).status, 'none');
});

test('P1 分類類型與歸屬：沒說就是 null（要問），不猜', () => {
  assert.equal(guessCategoryType('收入'), 'INCOME');
  assert.equal(guessCategoryType('支出'), 'EXPENSE');
  assert.equal(guessCategoryType(''), null);
  assert.equal(guessCategoryType('寵物'), null);
  const ms = [{ id: 'a', displayName: 'Shark' }, { id: 'b', displayName: 'Apple' }];
  assert.deepEqual(parseOwnerText('共同', 'a', ms), { kind: 'shared' });
  assert.deepEqual(parseOwnerText('我的', 'a', ms), { kind: 'self' });
  assert.deepEqual(parseOwnerText('Apple 的', 'a', ms), { kind: 'member', id: 'b' });
  assert.deepEqual(parseOwnerText('Shark', 'a', ms), { kind: 'self' });
  assert.equal(parseOwnerText('', 'a', ms), null);
  assert.equal(parseOwnerText('隨便', 'a', ms), null);
});

test('P1 分類名稱：去控制字元與尾巴「分類」、長度、長串數字、純符號', () => {
  assert.equal(cleanCategoryName('運\u0007動\u0000'), '運動');
  assert.equal(cleanCategoryName('  寵物   醫療分類 '), '寵物 醫療');
  assert.throws(() => cleanCategoryName('分類'), CategoryError);
  assert.throws(() => cleanCategoryName('！！！'), CategoryError);
  assert.throws(() => cleanCategoryName('一二三四五六七八九十一二三'), CategoryError);
  assert.throws(() => cleanCategoryName('12345678901'), CategoryError);
});
