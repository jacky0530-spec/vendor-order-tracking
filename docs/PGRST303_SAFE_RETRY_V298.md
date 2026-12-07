# 宜羿 B2B V2.98｜PGRST303 JWT 時間驗證錯誤：安全讀取重試

時間：2026-12-07（台灣時間）

## 故障背景
- 正式使用者 iPad 版 V2.97 登入畫面出現：「已取得登入憑證，但 Supabase 資料 API 暫時拒絕 JWT（PGRST303）」。
- 2026-12-07 約 09:37 TST 日誌：Auth `/auth/v1/token` 多次 200，但 `/rest/v1/user_profiles` 與 `/rest/v1/app_settings` 仍有多次 401，偶有 `user_profiles` 200。屬間歇性 JWT 時間錯誤。
- 先前 `app.js` 的 `authFetch` **對任何 401 都刷新 Auth session**。此錯誤與憑證過期不同，產生新 JWT 可能再次受時間誤差影響。
- Supabase 官方正解為升級至包含 PostgREST 14.18+ 的專案環境；應於 Dashboard Project Settings → Infrastructure 核對可用更新。
- 此次僅是登入穩定度的有限緩解，不是 Supabase 伺服器端修復。

## 程式修改
- `app.js`: `authFetch(url,options,refreshAllowed=true,skewAttempt=0)`
  - HTTP status 非 401 直接回傳，不增加請求。
  - 401 時檢視 `res.clone().text()`，只針對 `PGRST303` 或 `JWT issued at future` 啟動重試。
  - 原存取憑證保留。只有 `GET` / `HEAD` 可有限次重試，最多額外 5 次，延遲依次為 600、900、1200、1500、1800 毫秒。
  - `POST` / `PATCH` / `PUT` / `DELETE` 等寫入請求不在這個重試邏輯中重送，避免重複訂單。
  - 對其他非 PGRST303 的 401，保留既有 Auth token refresh（最多一次），避免影響真正過期登入憑證。
- `index.html`、`admin-tools-v228.js`、`app-version.json`：版本 V2.98，快取參數 `build=298-pgrst303-read-retry`。
- **沒有**變更 LINE Webhook、LINE 暫存訂單、Supabase 資料庫、密碼、RLS 或 Auth 設定。

## 驗證
- 最新 `app.js` 通過 JavaScript 語法測試。
- 模擬 REST 回應的單元測試：
  - 前 3 次 401 PGRST303，第 4 次成功 → 回傳 200，並全程使用同一 JWT、沒有 refresh。
  - JWT 真正過期時的 401 → 正常 refresh 一次，再以新 JWT 成功。
  - POST 遇 PGRST303 → 不重新送寫入。
  - 持續 PGRST303 → 第 6 次請求後停止，不會無限循環或反覆刷新憑證。
  - 延遲序列確認 600、900、1200、1500、1800ms。
- GitHub 已更新 V2.98；**尚未在真實管理員帳號及 iPad 瀏覽器端完成登入驗證**。
- 2026-12-07 上午 09:35 前後，PostgREST 仍有 401；需繼續以 Infrastructure 升級為根本解法。

## 後續操作
1. iPad 瀏覽器以 `https://jacky0530-spec.github.io/vendor-order-tracking/?build=298-pgrst303-read-retry` 開啟最新版。
2. 點「重新連線（保留已登入狀態）」，確認是否可以進入管理畫面。若仍出現 PGRST303，請停止反覆登入，不要改密碼。
3. 管理者前往 `https://supabase.com/dashboard/project/qibeuakrryqjaiwbcorg/settings/infrastructure`，檢查專案升級；若無選項，向 Supabase Support 提供 PGRST303 401 與專案 ref。
4. 等後端恢復，核對 LINE `private.line_order_inbox` 6 則待處理訊息及較早失敗訊息，避免漏單與重複建立。
