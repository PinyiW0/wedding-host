# 安全審查報告（issue #70）

全站安全縱深審查：站在攻擊者角度對 `server/api`（105 個端點）＋ `server/utils`／`server/db`／`server/middleware` 的存量掃描（非 diff 級）。多視角：授權（IDOR）、注入、資訊洩露、資源濫用。

- 審查日期：2026-07-13
- 範圍：`server/**` 全部 handler、授權鏈、簽名機制、密鑰設定
- 方法：`/security-review` 起手 + 四路對抗式掃描（租戶隔離 / 注入輸入驗證 / 資訊洩露 PII / 密鑰與基礎設施）

授權模型現況（供對照）：`server/middleware/auth.ts` 對登入者以 `hasWeddingScope` 驗 path 上的 `weddingId` 歸屬（新人限自有、接待員限綁定、管理者跨場放行），不符即 403；匿名存取以 HMAC 簽名（`w.` 婚禮／`g.` 賓客／`r.` 流程表角色／`s.` 流程表總覽）綁定 path `weddingId`。`enforced` 模式（production）無 token 即 401、無效 token 即 401、分享／賓客連結需簽名；`open` 模式（dev／e2e）無 token 退回預設管理員、簽名不強制。唯一例外是新人自己那場（`landingWeddingId`）的六支 open 路由：不驗簽章，遇到沒有這場權限的登入或無效 token 也當成沒登入放行（`isLandingOpen()`，見 R5）。

---

## 發現總表（依風險排序）

| # | 風險 | 端點 / 位置 | 類別 | 狀態 |
|---|------|------------|------|------|
| H1 | High | `nuxt.config.ts` runtimeConfig（`jwtSecret`／`guestLinkSecret`） | 密鑰硬編碼、無啟動守衛 | ✅ 已修 |
| H2 | High | `auth/login.post.ts` | 登入無 rate limiting（憑證爆破） | ✅ 已修 |
| H3 | High | `reception-accounts/[accountId].delete.ts` | 跨婚禮刪除接待帳號（IDOR） | ✅ 已修 |
| H4 | High | `blessings/index.get.ts` | 匿名簽名者可讀待審／被退祝福＋退件原因 | ✅ 已修 |
| M1 | Med | `venue-layout.put.ts` | mass assignment → 跨租戶寫入 | ✅ 已修 |
| M2 | Med | `thank-you-card/public/[guestId].get.ts` | 跨婚禮賓客姓名外洩＋存在探測 | ✅ 已修 |
| M3 | Med | `guests/index.get.ts` | 接待員可見 PII 欄位過寬 | ✅ 已修 |
| M4 | Med | 多端點（見下） | 數字欄未驗（NaN／浮點／溢位／負值）、enum 未白名單 | ✅ 已修 |
| M5 | Med | `uploads/presign.post.ts` | presign 無限簽發 → bucket 灌爆／成本 | ✅ 已修（限流）＋殘餘風險 |
| M6 | Med | `blessings/index.post.ts` | 冒用任意 `guestId` 上牆 | ✅ 已修 |
| M7 | Med | `nuxt.config.ts` | 無安全標頭（clickjacking／MIME sniff） | ✅ 已修 |
| L1 | Low | `weddings/[weddingId]/index.get.ts` | 匿名者取得 `ownerId`／`deletedAt` | ✅ 已修 |
| L2 | Low | `guests/[guestId]/cake-box-distribution.post.ts` | `cakeBoxTypeId` 未驗歸屬 | ✅ 已修 |
| L3 | Low | `thank-you-card/customizations.post.ts` | `guestId` 未驗歸屬（資料完整性） | ✅ 已修 |
| L4 | Low | `__test__/reset.post.ts` | 僅靠 `authMode` 防護（誤設 open 於 prod 會清庫） | 接受（部署清單把關） |
| R1 | 接受 | `guest-link.ts` | HMAC 連結無過期（業務約束） | 記錄殘餘風險 |
| R2 | 接受 | `guests/display-names`、`flowers` | 簽名者可列全賓客姓名（公開頁設計） | 記錄殘餘風險 |
| R3 | 接受 | `rate-limit.ts` | in-memory 限流於 serverless 為單實例 | 記錄殘餘風險 |
| R4 | 部分修補 | `app/layouts/default.vue`、`server/utils/jwt.ts`、`server/middleware/auth.ts` | 登出不撤銷 server 端 JWT（7 天重用視窗） | 重設密碼即作廢該帳號所有 JWT（issue #234）；登出仍只清本機，記錄殘餘風險 |

---

## High 風險（已全數修復）

### H1 — 密鑰硬編碼且無啟動守衛
`nuxt.config.ts` 的 `jwtSecret`、`guestLinkSecret` 有 `dev-only-...-change-me` 預設值。若正式站環境變數（`NUXT_JWT_SECRET`／`NUXT_GUEST_LINK_SECRET`）忘了覆蓋，攻擊者可用公開的預設值**偽造任意 JWT**（冒充管理者）與**偽造婚禮／賓客簽名連結**——等同全站淪陷。原本僅靠註解提醒，無強制。

**修補**：新增 `server/plugins/00.security-guard.ts` nitro 啟動外掛，`enforced` 模式下若偵測到密鑰仍為 dev 預設值或空字串，**直接 throw 阻止啟動**（fail-fast，避免帶著弱密鑰上線）。`open` 模式（dev／e2e）不受影響。

### H2 — 登入端點無 rate limiting
`auth/login.post.ts`（新人與接待帳號共用）無任何嘗試次數限制。端點雖已做帳號枚舉防護（一致訊息＋dummy hash 抹平時間差），但可被無限次爆破真實帳號密碼。

**修補**：新增 `server/utils/rate-limit.ts` 滑動視窗限流，`login.post.ts` 以「IP＋帳號」為 key 計**失敗**次數（成功即清零），15 分鐘內失敗達上限回 `429`。僅計失敗、成功重置，正常使用者不受影響。

### H3 — 跨婚禮刪除接待帳號（IDOR）
`reception-accounts/[accountId].delete.ts` 的 `where` 只比對 `accountId`、**未帶 `weddingId`**。此路由是普通 `auth` 類（非 adminOnly），新人 A 通過自有婚禮的範圍檢查後，即可送 `DELETE /weddings/{A}/reception-accounts/{B 的 accountId}` 刪掉**任意婚禮**的接待帳號（同目錄 PATCH 有正確雙重過濾，唯獨 delete 漏）。

**修補**：`where` 補 `and(eq(accountId), eq(weddingId))`。

### H4 — 匿名者可讀未審核／被退祝福＋退件原因
`blessings/index.get.ts` 分類為 `share`（婚禮簽名即可讀），但回傳該婚禮**全部**祝福，含 `status='submitted'`（未過審、可能含不當內容）、`status='rejected'` 加 `rejectReason`（新人／接待員寫的內部審核理由）與投稿者身分。每位賓客都持有效簽名，等於把「被退留言＋打槍理由」曝給全場。

**修補**：handler 依 `event.context.authUser` 分支——匿名（僅簽名）只回 `status='approved'` 並剔除 `rejectReason`；登入的管理端／接待員維持全量（審核所需）。此判別在 enforced 與 open 模式皆成立（管理端頁登入帶 token → authUser 存在；投影牆匿名頁只帶 `?sig=` → authUser 不存在）。

---

## Medium 風險（已全數修復）

- **M1 `venue-layout.put.ts`**：insert 分支 `values({ weddingId, ...body })` 的展開順序讓 `body.weddingId` 覆蓋 URL 值，可為他人婚禮建立佈局列（跨租戶寫入）。改為顯式白名單欄位。
- **M2 `thank-you-card/public/[guestId].get.ts`**：guest 查詢用裸 `guestId`、未帶 `weddingId`，可跨婚禮枚舉並讀出其他婚禮賓客姓名。補 `weddingId` 過濾。
- **M3 `guests/index.get.ts`**：接待員（RECEPTION_GET 白名單）拿到每位賓客的電話、郵寄地址、LINE id、內部備註、自由問答。報到／發喜餅只需 name/side/category/diet/partySize/childChairCount/tableName/status。改為接待員回精簡子集、`fields=full` 限管理端。**2026-11 更新（issue #217）**：備註改為接待員可讀、可寫（報到卡片要顯示並補寫），寫入走只改備註一欄的 `guests/[guestId]/notes.put.ts`；電話、地址、LINE id、自由問答仍剔除。
- **M4 輸入驗證**：多處數字欄（`shuttleCount`／`partySize`／`childChairCount`／禮金 `amount`／喜餅與品項金額／桌次 `capacity`）未經整數與範圍檢查即落 integer 欄，可致 `NaN`、浮點、int4 溢位（→ 500）、負值污染，並與座位展開迴圈組成放大式 DoS；`side`／`diet`／`rsvpAttending` 等 enum 欄無執行期白名單。新增 `server/utils/validation.ts`（`assertPositiveInt`／`assertEnum`）並套用。其中 `shuttleCount` 於**未登入可達**的公開 RSVP 端點，優先。
- **M5 `uploads/presign.post.ts`**：持婚禮簽名者可無限索取上傳 URL。已加限流（每 IP＋婚禮每分鐘上限）。R2 presigned PUT 無法在簽名內限制檔案大小（見殘餘風險 R）。
- **M6 `blessings/index.post.ts`**：持婚禮簽名者可帶任意 `body.guestId` 冒名投稿。改為驗證 `guestId` 屬於本婚禮，否則忽略（退回自填姓名模式）。
- **M7 安全標頭**：`nuxt.config.ts` 補 `routeRules` 全站標頭 `X-Frame-Options: SAMEORIGIN`（防點擊劫持）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`。嚴格 CSP 因可能影響現有 inline 樣式暫緩，列後續。

---

## Low 風險（已修復）

- **L1 `weddings/[weddingId]/index.get.ts`**：`share` 端點對匿名者回傳 `ownerId`（新人帳號主鍵）與 `deletedAt`。匿名時剔除，僅回公開頁所需欄位。
- **L2 `cake-box-distribution.post.ts`**：`cakeBoxTypeId` 未驗存在／歸屬，可指向跨婚禮或幽靈款式。補 `(weddingId, cakeBoxTypeId)` 存在檢查。
- **L3 `thank-you-card/customizations.post.ts`**：`body.guestId` 未驗歸屬（僅資料完整性，因 weddingId 恆為 path 值無跨租戶外洩）。補存在檢查。
- **L4 `__test__/reset.post.ts`**：由 middleware 在 `authMode==='enforced'`（production 預設）時 404。原評估想加碼「非 dev build 一律 404」以防 `NUXT_AUTH_MODE` 誤設 open，但 gate 本身即是 production build 靠 `NUXT_AUTH_MODE=open` 重新啟用 reset 來 seed（`scripts/docker-gate.sh`），任何 build-flag 守衛都無法區分「gate 的 open 生產建置」與「誤設 open 的真實生產」，會一併擋掉 gate 的 reset。且真實生產若誤設 open，全站 auth 都退回預設管理員（比 reset 可達更嚴重），本就不該發生。**故改由部署檢查清單把關 `NUXT_AUTH_MODE` 不得覆蓋為 open，不加 code 守衛。**

---

## 已檢查且確認安全的重點

- **SQL 注入**：全 codebase 僅兩處 raw SQL（`health` 的 `select 1`、`seed.ts` 的 TRUNCATE 用固定 schema 表名），其餘一律 drizzle 參數化。無 `sql.raw(userInput)`、無字串拼接。
- **Open redirect / 路徑跳脫**：`line-login/callback` 導回網址完全由驗證過的 state 組出、不採信 query；`uploads/presign` 的 `kind`（`/^[a-z0-9-]{1,32}$/`）與副檔名白名單、key 用 UUID。
- **時序攻擊**：HMAC 驗證（`guest-link`／`line-login`）與密碼驗證（`password.ts`）皆用 `timingSafeEqual`；登入端點抹平帳號枚舉時間差。
- **密碼**：scrypt 雜湊；全 server 無任何 response 帶出 `passwordHash`。
- **錯誤訊息**：全部 `createError` 用固定中文訊息，無一處回傳 `error.message`／stack／DB 原文。
- **stored XSS**：全前端零 `v-html`，Vue 預設轉義。
- **公開註冊收斂**：`admins` POST 於 enforced 下僅「系統零管理員」首開窗口或已登入管理者可用。
- **租戶隔離**：約 80 個 `weddings/[weddingId]/**` handler 的 UPDATE/DELETE/SELECT 子資源均已正確以 path `weddingId`（或經已驗證關聯）過濾（issue #48 修補留存），僅 H3／M2 兩處殘留、已補。

---

## 接受的殘餘風險（決定記錄）

### R1 — HMAC 簽名連結無過期
`guest-link.ts` 的 `w.`／`g.` 簽名不含時效。**這是刻意的業務約束**：連結由新人人工傳送、需長期有效（婚後謝卡數月內仍要能開），且已印出的實體 QR 立牌無法失效。加 TTL 會讓謝卡連結在婚後失效、實體 QR 報廢，成本不成比例。

- **緩解**：需要整批失效時輪換 `NUXT_GUEST_LINK_SECRET`（所有既有簽名一次作廢，適用「連結外流」事故）。
- **緩解（issue #170）**：後台複製的三種婚禮層級公開連結（公開回覆、故事、喜帖）改發 `/s/<code>` 短網址，`w.` 簽名不再出現在新人發出去的網址上——賓客截圖或轉傳時不會連簽名一起外流。簽名於 `server/routes/s/[code].get.ts` 轉址時現算，`short_links` 表只存「短碼 → 婚禮＋連結種類」，所以密鑰輪換不會讓已發出的短連結失效（短碼本身不帶授權）。
- **殘餘風險接受**：單一連結外洩後在密鑰輪換前持續有效；影響面限該婚禮的公開／賓客資料，無法跨婚禮、無法取得管理權限。

### R2 — 簽名者可列全婚禮賓客姓名
`guests/display-names` 與 `flowers` 對任一有效簽名回傳全婚禮賓客的 `guestId`＋`name`（花田另含手繪）。**這是投影牆／花田的公開頁設計**（現場需顯示賓客名）。姓名屬低敏感度且本就會在現場公開展示；`guestId` 單獨無法操作（賓客專屬動作需相符 `g` 簽名）。**接受**。

### R3 — in-memory 限流於 serverless 為單實例
`rate-limit.ts` 以行程內 Map 計數。Vercel serverless 多實例、冷啟動會重置，故無法跨實例協調、對分散式慢速爆破防護有限。

- **判斷**：本專案為低併發婚禮 SaaS，單一來源的腳本化爆破是主要威脅面，單實例限流已顯著提高門檻，且不需新增資料表／migration（維持 gate 穩定）。
- **升級路徑**：若實際出現濫用，改為 DB／KV 後端的共享限流（以 `login_attempts` 表或 Upstash Redis）。**目前接受單實例限制**。

### R4 — 登出不撤銷 server 端 JWT（issue #147；重設密碼作廢見 issue #234）
登出只做 `useAuthStore().clearAuth()` 清 client 狀態（`app/layouts/default.vue`），沒有 logout 端點。因此**已登出的 token 在簽發後 7 天內（`jwtExpiresIn`）仍可被接受**——若該字串在登出前已被第三方取得（共用電腦、側錄），登出動作擋不住它。

- **已修補（issue #234）：重設密碼即作廢該帳號所有 token**。`users`／`reception_accounts` 各有一欄 `token_version`，JWT 簽發時把當下的值寫進 `ver`；認證中介層每次請求本來就回查帳號那一列，順手比對兩者，對不上回 401。`POST /api/v1/admins` 是 public 路由、不經中介層，自己呼叫 `verifyAuthToken` 驗請求者，所以在端點內做同樣的比對（`admins/index.post.ts`）——**之後新增任何不經中介層、自己驗 token 的端點，都必須自行比對 `tokenVersion`**。兩支重設密碼端點（`users/[userId].patch.ts`、`reception-accounts/[accountId].patch.ts`）在同一句 UPDATE 把版本號 +1，所以重設前簽發的 token 從下一次請求起失效，其他帳號不受影響。不需要黑名單表，也不多任何查詢（每次已登入的請求多讀出 1 個整數）。
- **相容規則**：完全沒有 `ver` 的 token 是 #234 上線前簽發的，讀成 0（不把已登入的人踢掉）；有 `ver` 就必須是非負安全整數，否則整張無效（`verifyAuthToken`）。
- **其他緩解**：帳號一旦刪除即失效（`docs/architecture.md` §4.2）；token 僅存於 `sameSite: 'lax'` 的 cookie，未寫入 localStorage。
- **為什麼登出不跟著作廢**：版本號是整個帳號一起作廢。接待帳號常是多台裝置共用，一台按登出會把其他台全部踢掉。要做到「只登出這一台」得改成每次登入一筆紀錄的名冊制，成本效益不成比例。
- **殘餘風險接受**：登出後最長 7 天的 token 重用視窗——懷疑外流時重設該帳號密碼即可收掉（管理者自己的密碼見 `docs/ops.md`「管理員密碼救援」）。需要全站立刻失效時，輪換 `NUXT_JWT_SECRET`（所有既有 token 一次作廢）。
- **回滾會讓作廢失效**：回滾到 #234 之前的版本時，舊程式不看 `ver`，已作廢但未到期的 token 會重新被接受。因外流而重設過密碼、之後又必須回滾時，同時輪換 `NUXT_JWT_SECRET`（`docs/ops.md`「作廢某個帳號的登入憑證」）。
- **驗收**：`scripts/verify-token-revocation.mjs` 對 enforced 模式的伺服器走完整流程（gate 跑 open 模式，無效 token 會退回預設管理員，測不到 401）；單元測試 `test/unit/{jwt,auth-middleware,password-reset-token-version,admin-register-token-version}.spec.ts` 分別守憑證格式、中介層比對、端點遞增、建立管理員端點的自行比對。
- **相關限制**：本專案無 refresh token，JWT 到期即硬登出——使用者可能在操作中途被踢回登入頁。要改善須另補 `/auth/refresh` 端點與 rotation，屆時本條的撤銷設計需一併重評。

### R5 — 新人自己那場的公開頁讀取與出席回覆免簽章（issue #163，2026-09-16）
公開三頁（`/story`、`/invite`、`/gallery`）已寫死綁 `runtimeConfig.public.landingWeddingId`（`wedding-2cf97d94`），婚禮 ID 本來就在網址上，`w.` 簽章對這一場沒有多保護什麼；卻是上線當天每一次「出席回覆載入失敗」的原因——喜帖與相簿頁本身不打 API，入口網址少了 `?sig=` 也看不出異狀，一路點到出席回覆才三支 API 全部 403。

- **放行範圍**（`server/utils/route-auth.ts` 標 `open: true`，`server/middleware/auth.ts` 於 enforced 下比對 `landingWeddingId` 後跳過驗簽）：GET 婚禮詳情、`rsvp-config`、`line-oa`、`flowers`、`guest-schedule`（賓客版流程，issue #190 加入：只回賓客可見時段的時間／事項／場地／標記，與喜帖內容同級）；POST `guests/rsvp-public`。只放行這一個婚禮 ID。
- **訪客身上帶的登入不擋**（2026-09-17，PR #165 審查）：`useHttp` 在公開頁一樣會帶 token，原本中介層先走「已登入」分支——綁在別場的新人／接待員拿到 403，登入過期的人拿到 401（前端接著清登入態、導去 `/login`）。現在這六支（issue #190 加入 `guest-schedule`）遇到「沒有這場權限的登入」或「無效的 token」一律當成沒登入放行：不掛 `authUser`，婚禮詳情回的是剔除 `ownerId`／`deletedAt` 的匿名版。有這場權限的登入照舊走登入身分。判斷集中在 `isLandingOpen()`，其他路由的 401／403 不變。
- **維持要簽章**：其他婚禮 ID；賓客專屬連結（`g.`：謝卡、賓客 RSVP、綁 LINE）；投影牆讀取（`blessings`、`guests/display-names`、`projection-settings`）、流程表、祝福提交、圖片直傳——這些會列出賓客姓名或寫上牆。
- **殘餘風險接受**：任何人拿到網址都能讀這場的公開資料（新人姓名、日期、場地、RSVP 題目、花田手繪＋賓客名，見 R2）與提交出席回覆；提交仍是「待確認」狀態、由新人審核，且 `rsvp-public` 已有輸入驗證（M4）。做成多場婚禮的模板時，這條例外要一起拿掉（`landingWeddingId` 留空即整體回到要簽章）。

### 其他知情項（非缺陷）
- **流程表簽名 scope（issue #188／#190，已收斂）**：`rundown-items`、`rundown-roles` 與角色版（`rundown-roles/{roleId}/view`）只認登入、`r.`（同一角色）與 `s.`（總覽）簽名，賓客的 `w.`／`g.` 一律 403；賓客版 `/schedule` 改讀 `guest-schedule`，伺服器端只投影賓客可見時段的公開欄位。`s.` 另可「讀」婚禮層級分享資料（GET），不能打分享類寫入（公開 RSVP、祝福、上傳簽名）。殘餘風險：簽名不過期，`r.`／`s.` 連結外流只能輪換 `NUXT_GUEST_LINK_SECRET`（會連帶讓所有賓客連結失效）。
- **公開寫入無限量**：`rsvp-public`／`blessings` 提交無數量上限，理論上可灌爆待審佇列。已有 presign／登入限流基礎設施，若出現濫用可比照套用。
- **依賴套件的 `overrides`（issue #196）**：`package.json` 的 `overrides` 強制三處間接依賴的版本，讓 `npm audit` 不帶 moderate 以上。`npm audit fix --force` 給的解法是把 drizzle-kit 降到 0.18、exceljs 降到 3.4，故不採用。
  - `fontless` → `esbuild ^0.28.2`：`@nuxt/ui` 字型模組底下的 fontless 寫死 `esbuild ^0.27.0`，修補版 0.28.1 在範圍外。
  - `@esbuild-kit/core-utils` → `esbuild ^0.28.2`：drizzle-kit 列了 `@esbuild-kit/esm-loader` 但程式碼不載入，舊版 esbuild 0.18 從不執行，強制版本只為消掉報告。
  - `exceljs` → `uuid ^11.1.1`：exceljs 只用 `v4`，漏洞在 `v3/v5/v6` 帶 `buf` 參數時；11.x 仍提供 CommonJS 入口。
  - 上游放寬範圍後（fontless 接受 0.28、drizzle-kit 拿掉 esbuild-kit、exceljs 升 uuid）即可移除對應條目。
- **deepmerge 的 low 漏洞（GHSA-gcqx-w48m-w2h4，issue #196）**：`npm audit` 剩的 7 個 low 都是同一條鏈 nuxt → nitropack → `@rollup/plugin-node-resolve` → deepmerge。deepmerge 最新版 4.3.1 仍在受影響範圍，上游無修補版；只在建置階段合併 rollup 設定，不處理使用者輸入。

---

## 部署檢查清單（上線前必確認）

- [ ] `NUXT_JWT_SECRET`、`NUXT_GUEST_LINK_SECRET` 已在 Vercel 設為高熵隨機值（未設會被 H1 守衛擋下無法啟動）
- [ ] `NUXT_AUTH_MODE` 未被設為 `open`（production 預設 enforced，勿覆蓋）
- [ ] `NODE_ENV=production`（Vercel 自動）
