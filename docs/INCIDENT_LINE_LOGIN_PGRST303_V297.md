# 宜羿 B2B V2.97｜2026-12-07 LINE 訂單／登入緊急故障處置

## 已確認事故（台灣時間）

- 2026-12-07 上午 9:08–9:09，私人 LINE 訂單群組內「廠商訂單追蹤」機器人對兩則訂單回覆「訂單處理失敗，請查看管理者 LINE 異常」。
- Supabase Auth 有成功核發登入憑證的紀錄；但正式 PostgREST REST API 多次對 `user_profiles`、`line_events`、`app_settings` 和 Edge Function 伺服器端 service role 呼叫回 `HTTP 401, PGRST303, JWT issued at future`。
- Supabase Project `qibeuakrryqjaiwbcorg` 為 ACTIVE_HEALTHY，資料庫 SQL 正常。原 LINE Webhook 先回 HTTP 200，再在背景呼叫 `line-worker`，當 `line_events` 插入失敗時會向 LINE 群組回傳失敗，但**沒有可靠保留原始訊息**。
- 2026-12-07 01:13 UTC 直接查詢：當日 `line_events` 新增 0、`orders` 新增 0；最後 LINE event 為 2026-12-04 08:44 UTC。上午兩則訊息**未能確認曾儲存**，不能視為已建立訂單。
- 偵測到 Supabase 後端伺服器持續於 2026-12-07 01:10 UTC 等時間回報 PGRST303；不是整個 PostgreSQL 停機，也不能由前端改密碼解決。
- 官方說明： https://supabase.com/kb/troubleshooting/postgrest-error-pgrst303-jwt-issued-at-future-dc3630
  建議升級專案使 PostgREST 至 **14.18 或更新版本**，版本需在 Supabase Dashboard 確認。此基礎設施升級需要帳號持有人操作；不應為此刪除帳號或重建資料表。

## 已部署的程式修復

### LINE 訂單資料安全保護
- 既有 `supabase/functions/line-webhook/index.ts` 由 V17 更新至 **V18**，保留原本的 LINE HMAC-SHA256 簽章驗證和退回訂單處理邏輯。
- 由 `npm:postgres@3.4.3` 及 Edge Function 自帶的 `SUPABASE_DB_URL` **直接連 PostgreSQL**，在回 LINE HTTP 200 前，把簽章驗證過的 LINE 原始文字訊息／收回事件寫入 `private.line_order_inbox`。
- 私有資料表只允許資料庫內部伺服器使用，`anon`、`authenticated` 無查詢權限。LINE 訊息 ID 為唯一鍵，重複送達不會重複進暫存。原始訊息資料不公開於商城網頁。
- 若直接資料庫暫存也失敗，Webhook **回 503 而非虛假的 200**。須在 LINE Developers 開啟 Webhook redelivery 以增加重新投遞機會。
- 如果 PostgREST 不可用，Webhook 不再呼叫故障的訂單 worker，而是回覆「訂單訊息已安全暫存；系統資料服務暫時異常…請勿重複貼單」。此訊息只代表暫存，**不代表已建立訂單**。
- PostgREST 正常時照舊透過 `line-worker` 解析和建立訂單，逐則核對 DB 狀態後標記已處理；未完成的訊息維持可重試狀態。
- `private.line_order_inbox` `status`：`queued`、`processing`、`processed`、`needs_review`；記錄 attempts、last_error、lease_expires_at、retry_after，避免處理程序競爭或永久卡住。

### 每分鐘補處理
- 新增 `supabase/functions/line-inbox-drain/index.ts` V1。
- 以 `SUPABASE_DB_URL` 直接讀取私有暫存表；只接受來自 Supabase Vault `catalog_line_cron_token` 的祕鑰驗證（X-Cron-Key）。
- Cron job `line_order_inbox_drain_every_minute` 每分鐘呼叫一次補處理 Function。
- 補處理前先用 service role 確認 REST `app_settings` 回應正常；若仍 PGRST303，暫停補處理，不會清除佇列，也不會盲目重複建立訂單。
- 數據 API 恢復後，逐批處理未完成原始 LINE 訊息，核對 `line_events` 的最終狀態後才標示已處理；多次錯誤可能轉為人工審查。
- 對 LINE 訊息收回事件，也有額外保護以免對已出貨訂單誤移回收桶。
- 仍沿用原本的 `line-worker` 訂單解析邏輯，沒有改動商品、訂單資料表或原 LINE Channel 密鑰。

### 網頁登入處理
- `app.js`：偵測 `PGRST303 / JWT issued at future`，若 Auth 已核發 session，就保留該 session，不再把資料 API 故障當成密碼錯誤或清除使用者 session。
- `index.html`：登入卡片新增「重新連線（保留已登入狀態）」按鈕，資料 API 恢復後可重新載入權限及管理畫面。
- `admin-tools-v228.js`、`index.html`、`app-version.json`：版號統一 **V2.97**；`app.js?build=297-line-login-recovery` 防止舊程式快取。
- 本次**沒有**重設管理員／員工／客戶密碼，也沒有關閉原 LINE 訂單機器人。

## 已完成的安全驗證
- 生產 SQL 可讀：Project 正常，LINE 私有 inbox 建立完成，anon/authenticated 無查詢權限。
- 已部署專用 DB 探測 Function，通過 `SUPABASE_DB_URL` 直接 PostgreSQL 查詢（HTTP 200）。
- 暫存表實際 SQL 插入＋SELECT＋ROLLBACK 測試通過，沒有留下任何測試資料。
- 補處理 Function 對受 Vault 保護的管理請求回 `{"ok":true,"deferred":true,"reason":"postgrest_unavailable"}` (HTTP 200)，表示 PostgREST 尚未恢復、佇列不會被消耗。
- 每分鐘 Cron 已啟用並能正確呼叫補處理 Function。
- 輔助探測 `line-db-probe` 已重新部署為回傳 410 的停用 Function，`verify_jwt=true`。
- **尚未能在真實 LINE 群組測試新訂單的完整送達、佇列落地和補處理成功**，需以新測試訊息驗證；也未完成 PostgREST 基礎設施升級。

## 下一步與資料核對（優先）
1. 管理者進入 Supabase Dashboard，Project Settings → Infrastructure，檢查可用的專案升級。若無可用版本，向 Supabase Support 附上 Project Ref、PGRST303、日期、HTTP 401 及影響描述，請求 PostgREST 14.18+ 升級。
2. 在 LINE Developers 的**原本訂單機器人 Channel**，確認「Webhook redelivery」啟用，Webhook URL 維持 `.../functions/v1/line-webhook`，**不可**改成專門發商品 DM 的 `catalog-line-webhook`。
3. 更新基礎設施並確認 REST 不再 PGRST303 後，使用 V2.97 網站測試 ADMIN／STAFF、商品訂單查詢和原 LINE 訂單匯入。
4. 查看 `private.line_order_inbox` 狀態分布及 `public.line_events`／`public.orders`，核對是否仍有 `queued`、`needs_review`。
5. **2026-12-07 上午 9:08–9:09，尚未在資料庫找到的兩則舊訊息**：務必與 LINE 群組原文核對，確認不存在後再單次手動補匯入。不能直接把機器人失敗回覆當成已處理成功。
6. 已暫存訊息補建訂單後，LINE 的原 replyToken 通常已過期，不一定會再收到原本的「已建立」即時回覆，以管理者訂單清單為準。

## 相關檔案
- `supabase/functions/line-webhook/index.ts`
- `supabase/functions/line-inbox-drain/index.ts`
- `supabase/migrations/20261207_line_order_inbox_v297.sql`
- `app.js`, `index.html`, `admin-tools-v228.js`, `app-version.json`
