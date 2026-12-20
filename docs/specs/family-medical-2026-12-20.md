# 家庭管理系統：醫療管理（第一期規格）

日期：2026-12-20　分支：feat/family-medical-1220（基底 origin/main d4e407a）　狀態：第一期已實作，未上線
需求來源：Shark 12-20「家庭財務中樞變成家庭管理系統，新增醫療管理：上傳自己的醫療單據照片或文件，系統自動歸類整理」。
12-20 稍晚 Shark 追加改第 5 點：醫療收據有自付金額就自動記帳，不再詢問（本文件已照改）。

## 1. 已定案的預設（可改的做成家庭設定）

| # | 項目 | 做法 | 可調 |
|---|---|---|---|
| 1 | 改名 | 頁面標題與首頁標頭改「家庭管理系統」；首頁（總覽）分「醫療」「財務」兩區；底部導覽加「醫療」。LINE@「宇果記帳」不改（列給 Shark 決定）。實際查證：原程式介面沒有「家庭財務中樞」這個字串（那是內部專案名），所以只有網頁標題、標頭、說明文案有改 | |
| 2 | 上傳入口 | LINE 傳圖片或 PDF；LIFF 醫療頁上傳（可多張，可勾「同一份的多頁」，一份最多 6 頁）。聊天圖先判斷種類，醫療走新流程、消費照舊、不確定用 Quick Reply 問一次。聊天打「醫療」或「看病」開頭可直接指定，說明文字裡有成員名字就當就診人 | |
| 3 | 自動歸類 | 9 種類型；欄位見 §3。Gemini 只回原文，金額與日期程式核對 | |
| 4 | 整理畫面 | 依成員、類型、年度、院所篩選；時間軸（依月份分組）；單筆詳情看原檔、手動改欄位；年度彙總；理賠清單 | |
| 5 | 和記帳串接 | **自動記帳，不再問**（見 §5） | |
| 6 | 回診提醒 | 前一天 09:00 推給就診人本人 | 家庭設定可關（家庭建立者） |
| 7 | 隱私 | 見 §6 | 保存年限：家庭設定 1～30 年（預設不自動刪） |
| 8 | 資料表 | 只加不改（expand），沿用開機 db push | 回退需 SKIP_DB_PUSH（§9） |

## 2. 資料模型（prisma/schema.prisma，預期 SQL 見 docs/deploy/family-medical-1220-expected-db-push.sql）

- `MedicalConsent`：每位成員一列（memberId 唯一）、告知版本、同意時間、撤回時間。**只是「現在狀態」，可被覆蓋，不當證據。**
- `MedicalConsentLog`（法務 M4，只增不改）：每次同意、撤回、撤回並刪除、就診人同意、就診人拒絕、替家人上傳聲明各一列：memberId、lineUserId、action、channel（liff／line_postback）、noticeVersion、noticeSha256（同意當下告知全文的雜湊）、checkboxVersion、documentId、userAgent（只有 LIFF；**不記 IP**）、createdAt。不掛外鍵；開機建 trigger（`ensureMedicalConsentLogAppendOnly`）擋 UPDATE／TRUNCATE，DELETE 只在自助刪除與刪除整個家庭的交易內放行（沿用 `ledger.consent_erase`）。
- `MedicalFamilySetting`：familyId、reminderEnabled（預設 true）、retentionYears（null＝不自動刪）、showFacilityInNote（預設 false，記帳備註是否附院所名）。
- `MedicalDocument`：uploaderMemberId、patientMemberId（null＝就診人未確認）、requestedPatientMemberId（被指定但還沒同意）、patientDeclined（就診人表示不同意登記）、visibility（PRIVATE／FAMILY，預設 PRIVATE）、docType、status（PENDING_MANUAL／NEEDS_REVIEW／READY）、visitDate、facility、department、doctor、**diagnosisEnc／medicationsEnc（欄位加密）**、totalAmount、selfPayAmount、coverage（NHI／SELF_PAY／MIXED／UNKNOWN）、nextVisitDate、nextVisitRemindedAt、unverified（待確認欄位名稱）、linkedTransactionId、expenseClaimed、aiSent。掛 Family（Cascade）；成員欄位不掛外鍵（成員離開時由 privacy-erase 明確處理，不讓外鍵擋住自助刪除）。
- `MedicalFile`：documentId（Cascade）、mimeType、byteSize、sha256（重複上傳偵測）、**data（bytea，AES-256-GCM 密文）**。

## 3. 辨識與欄位（原則同記帳：AI 只回原文，程式判斷）

- 兩次呼叫，都走 `ai/gemini-gateway.ts`、`binaryReason: 'medical_document'`、log 只記長度與類型：
  1. `classifyDocumentKind`：只回 RECEIPT／MEDICAL／UNSURE／OTHER，不抄任何文字。
  2. `parseMedicalDocument`（可多頁）：回欄位原文＋整份 rawText。rawText 只在記憶體用來核對，**不存庫**。
- `lib/medical.ts normalizeMedical`：
  - 金額：原文片段取數字，**數字必須也出現在 rawText 的金額集合裡**才採用；找不到＝留空並標待確認（`totalAmount`／`selfPayAmount`）。自付大於總額＝不合理，標待確認。
  - 日期：支援西元、民國（115/12/20、115年12月20日）；**原文片段要在 rawText 找得到**；就診日期不可在未來（容許 1 天）、不可早於 20 年前；下次回診日須在去年到後年之間、不早於就診日。不合格＝待確認。沒寫年份的不猜。
  - 就診人：姓名原文與成員顯示名稱或帳單戶名（解密後）完全一致，或遮罩（王○明）吻合，且只有一位才採用；同名多人、比不到＝待確認並用 Quick Reply／下拉讓使用者選。
  - 收據類沒給金額也算待確認；非收據類（診斷證明、處方…）金額空白不算待確認。
- 狀態：全部確認＝READY；有待確認＝NEEDS_REVIEW；沒送 AI 或辨識不出＝PENDING_MANUAL（待手動整理）。
- **付費層旗標**：沿用既有 `GEMINI_IMAGE_RECOGNITION_ENABLED=true`（11-05 起就是「Shark 確認 Gemini 為付費層才開」的語意，閘道已對所有二進位出口擋），**不另加 GEMINI_PAID_TIER**，避免兩個旗標不一致。沒開：不送、不取檔分類；指定「醫療」的單據只加密存檔，回覆與畫面都說明原因（「目前暫停影像辨識…待手動整理」）。
- 省成本與隱私：全家沒有任何人同意過醫療功能時，聊天圖片不做種類判斷（維持舊流程，不多送一次 AI）。**取捨**：這種家庭傳來的醫療收據會被當一般收據記帳（舊行為）；有人同意後才會判斷。

## 4. 整理畫面（web/components/MedicalSection.tsx，手機優先，無 emoji，圖示走 Icon.tsx）

紀錄（上傳卡＋篩選＋時間軸＋詳情底部抽屜）／年度（自付醫藥費合計、依成員、依院所、匯出 CSV，標明「僅供報稅列舉扣除醫藥費參考，不是稅務意見」；只算門診與住院收據的**已確認**自付金額，未確認的另列張數）／理賠（同人同日同院所歸一次就診，列缺收據或缺診斷證明書、已附理賠文件）／設定。手機照片上傳前先縮到長邊 2000px。

## 5. 和記帳串接（Shark 12-20 改）

- 條件（全部成立才記）：類型是門診或住院收據、自付金額 > 0 且**已確認**、就診日期**已確認**、這份文件還沒記過。**待確認的先不入帳，使用者在醫療頁補確認後才入帳。**
- 走既有 `recordTransaction` 單一出口：分類「醫療」、記錄者＝上傳者、帳戶＝上傳者可寫入的預設帳戶、日期＝就診日、備註**預設固定「醫療支出」**（法務 M1：不寫院所、診斷、藥品，因可見範圍不同）。只有「單據全家可見」「記在就診人自己的個人帳戶」「家庭設定『記帳備註顯示院所』開啟」三種情況才附院所名；可見範圍、就診人、設定改變時備註跟著同步。**就診人還沒同意（requestedPatientMemberId 有值）或已拒絕：不記帳**，本人同意後才補整理並記帳。來源：LINE 為 PHOTO、LIFF 為 MANUAL（**不新增 TransactionSource 列舉值**：舊映像讀到未知列舉值會整頁出錯，破壞回退安全）；「這筆來自醫療」以 `MedicalDocument.linkedTransactionId` 為準。
- 防重複：以醫療紀錄為準。`expenseClaimed` 用條件更新搶記帳權，同一份文件最多一筆（重複辨識、重複編輯、兩個請求同時進來都只入帳一次，有測試）；同一份檔案以 sha256 偵測重複上傳；聊天圖被判為醫療就不再走消費收據流程。
- 同步：在醫療頁改自付金額／就診日／院所 → 同步更新那筆支出；已連動的金額不可清空（409）。刪除醫療紀錄時畫面問「連支出一起刪／只刪醫療紀錄」（預設保留支出）；就診人本人離開家庭時，連動支出保留金額、日期、分類，**備註清空**。
- LINE 回覆照記帳既有格式（金額、日期、記錄者、帳戶、Quick Fix 改分類／改個人／刪除），附「這筆也已存到醫療」。在 LINE 用 Quick Fix 刪掉那筆支出時，醫療紀錄保留，不會重新入帳（expenseClaimed 已為 true）。
- **隱私副作用（已寫進告知）**：記帳那筆依帳戶的可見範圍顯示給全家，家人會看到「醫療支出 $150」與分類、日期（不含院所）。要避免：把那筆改到個人帳戶或刪除（醫療紀錄不受影響）。

## 6. 隱私（個資法第 6 條特種個資）

- **每位成員單獨同意**（`MedicalConsent` 現在狀態＋`MedicalConsentLog` 證據，告知版本 `MEDICAL_NOTICE_VERSION`＝1.1，LIFF 勾選或 LINE 按鈕；LINE 同意卡是法務草稿 C 的摘要）。沒同意：不能上傳（403 consent_required）、不會被別人登記成就診人。別人上傳或修改時指定一位沒同意的人：就診人先留空、記下 requestedPatientMemberId、**推播詢問本人**（推播不含任何醫療內容），本人按同意才登記；之前本人也看不到該文件。
  - **未同意的成年家人不送 AI（S5）**：就診人是 requestedPatientMemberId 時，單據只加密存檔、標待手動整理、不呼叫 Gemini、不記帳；本人在 LINE 同意後才補送一次 AI 並記帳。推播文字是法務草稿 D（說明來由、不同意也沒關係、會通知上傳者、接草稿 C 摘要）。
  - **就診人不同意（S4）**：不登記、單據標 `patientDeclined`（畫面標「就診人不同意登記」並建議刪除）、LINE 通知上傳者（不含任何醫療內容）、證據寫 ConsentLog `patient_decline`。
  - **替家人上傳聲明（M3，草稿 E）**：LIFF 上傳畫面必勾（沒帶 `declared=1` 後端回 400 `declaration_required`，每次上傳寫一列 `upload_declaration`，含 documentId 與 User-Agent）；LINE 第一次用「醫療」指令（或第一次傳醫療單據）先出按鈕確認，之後不再問。
  - **停止使用醫療功能（S3）**：原「撤回但保留資料」改名為「停止使用醫療功能（保留已存單據）」。之後不能上傳、不送 AI、不推回診提醒、不被登記成就診人；已存單據仍可查看、匯出、刪除（前端顯示停止使用畫面與重新同意按鈕，列表唯讀）。另有「撤回並刪除我的醫療資料」。
- **可見範圍**：`lib/access.ts` 新增 `medicalLevelFor／medicalWritableBy` 與 `AccessScope.medicalLevel／assertMedicalReadable／assertMedicalWritable`。預設只有就診人與上傳者；單筆可改全家可見（只有上傳者或就診人能改，**全家可見也只能讀不能改**）。看不到一律 404。新路由在 `registerMedicalRoutes`，由 `buildLiffRouter` 在 requireMember 之後掛載（liff-router-guard 守門仍過）。
- **原檔不放公開網址**：加密後存 `MedicalFile.data`（purpose `medical.file`，AAD 綁檔案 id）；讀取只經 `GET /medical/documents/:id/files/:fileId`，驗身分與可見範圍，`Cache-Control: no-store, private`、`nosniff`。既有收據原檔是 `line:<messageId>`（LINE 保存、後端代抓），不適用醫療（要長期保存），所以醫療另做私有儲存。MIME 以檔頭為準，只收 JPEG／PNG／WebP／PDF，單檔 8 MB、一份 6 頁。
- **欄位加密**：診斷、藥品用 `lib/field-crypto.ts` 新用途子金鑰 `medical.diagnosis`／`medical.medications`／`medical.file`（AAD 綁列 id）。`LEDGER_FIELD_KEY` 不可用 → 上傳 503 fail-closed。金鑰輪替腳本與開機自檢已涵蓋醫療欄位與原檔。測試掃整個資料庫確認診斷明文不存在於任何欄位。
- **送 Gemini**：見 §3。沒標付費層不送，且有測試證明傳輸層零呼叫。
- **稽核**（AuditLog，detail 只放 id、欄位名、筆數）：VIEW_MEDICAL（詳情、原檔每次記；列表／年度／理賠 10 分鐘節流記一次）、EXPORT_MEDICAL（寫不進稽核就 503 不匯出）、CREATE、EDIT、PERMISSION_CHANGE（可見範圍或就診人變更）、DELETE、MEDICAL_CONSENT、MEDICAL_CONSENT_WITHDRAW、MEDICAL_ERASE。subjectMemberId 一律是就診人（或上傳者），不會洩漏到別人的「家庭存取紀錄」。
- **刪除與保存**：沿用 52a1739 做法——`eraseMember`（離開家庭）：我是就診人的單據整份刪（含檔案）；我上傳、就診人是別的成員的改由就診人保管；我上傳且沒有就診人的刪除；同意紀錄刪除。`eraseFamily`：醫療文件、檔案、同意、設定全清。LIFF「撤回並刪除我的醫療資料」。保存年限排程併入 `runPrivacyRetention`（步驟 6，乾跑支援；家庭設定了年限才刪，依就診日，沒有就診日用上傳日）。保存期寫在告知：保存到自行刪除、離開家庭或家庭刪除為止。
- **告知文件**：不改隱私權政策 v1.0（避免全體成員被迫重新確認、也不用動 14 處測試與同意紀錄），改成獨立的「醫療功能補充告知」。內容放 `web/lib/medical-notices.json`（歷版陣列，新版在前，**只增不刪**；`server/src/lib/medical-notices.json` 是逐位元組相同的副本，測試比對），現行 v1.1（法務審查草稿 A：Google LLC／境外含美國／Google 短期保存不訓練／備份在 Cloudflare 30 日／24 個月未使用刪除／替家人上傳）；v1.0 保留為歷史版本，網址 `/privacy/medical/v1.0`、`/privacy/medical/v1.1`。顯示在 `/privacy` 頁下方（`#medical`）與 LIFF 同意畫面。同意當下記該版本物件 JSON 的 sha256（`medicalNoticeSha256`）。尚未上線，所以 1.0 → 1.1 不需要重新詢問任何人。公司名稱沿用政策現行寫法「宇果國際行銷」。
- 範例文字無「最／第一／頂級／高雄／在地／全台」，測試把關。

## 7. 回診提醒

`jobs/medical-reminder.ts`：每天 09:00（台北，併入 scheduler）找 nextVisitDate＝明天、尚未提醒、有就診人者；就診人已同意且沒撤回、家庭沒關提醒才推；先條件更新認領 `nextVisitRemindedAt` 再推（重跑與多機不重複）；推播只含日期、院所、科別。改回診日會重設提醒。手動觸發 `POST /jobs/medical-reminder`（需 CRON_SECRET）。

## 8. 測試（server/test/medical.test.ts 19 條、medical.db.test.ts 29 條）

可見範圍（第三人 404：詳情、原檔、修改、刪除、分析、列表、理賠）、全家可見只能讀、未同意不能上傳也不能被登記、本人在 LINE 同意才登記、金額與日期在原文找不到就待確認且不入帳、確認後才入帳一次、兩個請求同時搶只入一筆、改金額同步、刪除連動、未標付費層不送 Gemini（傳輸層零呼叫）、診斷明文不在資料庫任何欄位、稽核、匯出不含診斷、金鑰不可用 503、檔案檢查、LINE「醫療」指定與判斷流程、回診提醒冪等、保存年限乾跑與真跑、成員離開、家庭刪除；法務修正：就診人未同意不記帳也不送 AI、同意後才整理並記帳、記帳備註預設不含院所（全家可見／個人帳戶／設定開啟才附）、上傳聲明必勾、ConsentLog 只增不改（UPDATE／DELETE／TRUNCATE 被擋）、停止使用後仍可查看匯出刪除、就診人拒絕通知上傳者。既有 gateway 棘輪（gemini-egress）、liff-router-guard、web-no-emoji、csv 棘輪仍過。

## 9. 部署與回退風險

- 開機 db push 只加表，不需 --accept-data-loss。**回退到舊映像必須 SKIP_DB_PUSH=1**（舊映像會想刪新表），細節在 docs/deploy/rollback.md「家庭醫療管理」。
- web 與 server 要同窗換版（web 新分頁呼叫新 API；舊 web 不受影響）。
- 資料庫變大：原檔存 bytea，備份與 pg_dump 變久；上線後觀察 MedicalFile 大小，必要時第二期改物件儲存。
- LEDGER_FIELD_KEY 遺失＝醫療原檔與診斷永遠解不開（同 11-06 規定：搬機要帶同一把）。

## 10. 第二期（第一期沒做）

1. 非 LINE 成員的就診人（小孩、長輩）：需要監護人代為同意與代管的模型，法務確認後再做。
2. 醫療文件的家庭配額與總量上限（目前只有單檔 8 MB、單份 6 頁）。
3. 文字型 PDF 先在後端抽字再走遮罩文字通道（可減少送 AI 的影像）；PDF 密碼。
4. 原檔改物件儲存（GCS）＋私有簽名網址，資料庫只留索引。
5. LINE 內 Flex 訊息的醫療摘要卡、年度彙總推播；聊天「查醫療」指令。
6. 藥品用藥提醒、疫苗接種到期提醒；檢驗數值趨勢圖。
7. 保險理賠進度追蹤（送件日、核賠金額），核賠金額回扣年度醫藥費。
8. 把「醫療補充告知」併入隱私權政策本文；英文版。
8-1. **S1 同意拆兩個勾選**（法務建議）：「同意加密保存與整理」必勾、「同意送 Google Gemini 自動辨識（境外）」選勾；不勾 AI 時單據只加密存檔、手動整理。第一期合併成一個勾選（文字已明寫送 Gemini 與境外），拆分需改 ConsentLog 的 action 與前後端流程，列第二期。
9. 家庭擁有者的緊急存取（成員失能時）——需法務與產品決策，目前一律不提供。
10. 多張單據一次辨識結果的批次確認畫面；辨識品質回饋（成員標記錯誤欄位供調 prompt）。

## 11. 要 Shark 決定或親自做

1. **Gemini 付費層**：確認金鑰所屬專案是付費層後，設 `GEMINI_IMAGE_RECOGNITION_ENABLED=true`（影像辨識與醫療辨識共用同一個開關）。沒開之前醫療只能存檔＋手動整理。
2. LINE@ 名稱「宇果記帳」要不要改（程式與 LINE Console 都沒動）。
3. 告知文件走補充告知而不是改政策本文，這個做法是否接受；法務審查（12-20）已改完 M1–M4、S2–S5，S1（兩個勾選）列第二期；需執業律師確認的項目見 `D:/AI/research/legal/family-medical-notice-review-1220.md` 第五節。
4. 自動記帳會讓家人在共同帳戶看到「醫療支出＋金額＋日期」（備註已不含院所），是否接受（或預設改記到個人帳戶）。
5. 上線窗口與 `LEDGER_FIELD_KEY` 備份核對（沿用 11-07 的指紋核對流程）。
