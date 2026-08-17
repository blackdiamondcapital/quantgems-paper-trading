# QuantGems 模擬交易網站

獨立於主站的模擬交易系統。Google 登入與 [財報引擎](https://fs.quantgems.com) 相同：走主站 Render 後端 OAuth，callback 以 `?token=` 回到本站。

## 開發啟動

```bash
npm install
cp .env.example .env   # 填入 VITE_BACKEND_URL
npm run dev
```

- 前端：`http://localhost:5178`
- 後端：`http://localhost:3012`

## 環境變數

### 前端（根目錄 `.env` / Vercel）

| 變數 | 說明 |
|------|------|
| `VITE_BACKEND_URL` | 主站後端（Render），OAuth／`/api/auth/me` |
| `VITE_SITE_URL` | 本站正式 origin（如 `https://paper.quantgems.com`） |
| `VITE_MAIN_SITE_URL` | 主站，預設 `https://www.quantgems.com` |
| `VITE_API_BASE` | 本站資料 API，未設定時預設 `/api` |

### 後端（`server/.env`）

```env
DATABASE_URL=postgresql://...
JWT_SECRET=...   # 必須與主站後端相同
SITE_ORIGIN=http://localhost:5178
```

## 登入流程（對齊財報引擎）

1. 使用者點右上角／空狀態「Google 登入」
2. 導向 `{VITE_BACKEND_URL}/api/auth/google?redirect={本站 origin}`
3. 主站 OAuth 完成後導回 `本站/?token=...`
4. 前端寫入 `quantgem_auth_token`，再呼叫主站或本站 `/api/auth/me`

主站後端需將本站 origin 列入 `OAUTH_REDIRECT_ALLOWLIST`／CORS（本 repo 已內建 `paper.quantgems.com` 與 localhost:5178）。

## 信用交易模擬規則

本站的融資融券為教學模擬，並非券商實際授信條件：

- 所有站內股票皆開放信用交易，不套用證交所／櫃買中心的個別資格名單。
- 融資自備款 40%、融資年利率 6.45%。
- 融券保證金 90%、融券費 0.08%。
- 信用交易期限 180 日；到期以最新收盤價強制平倉。
- 整戶維持率低於 130% 顯示追繳警示，低於 120% 以最新收盤價強制平倉。
- 手續費與證交稅沿用模擬交易站既有規則。

智慧單支援成交後自動建立停利／停損 OCO 與移動停損。系統以每日最新收盤價判斷是否觸發，因此不代表盤中真實成交結果。
## SEO 設定指南

網站為 Vue SPA，SEO 採「靜態基底 meta + 動態頁面 meta + Serverless 預渲染」三層：

### 1. 靜態基底（`index.html`）
- `title`／`description`／`keywords`／`canonical`／`og:*`／`twitter:*`
- JSON-LD `@graph`：`Organization`、`WebSite`、`WebApplication`、`FAQPage`
- `<noscript>` 摘要內容（無 JS 的抓取器／使用者也能讀到網站說明）
- `preconnect`／`dns-prefetch` 對主站 `www.quantgems.com` 與 Render 後端

### 2. 動態頁面 meta（`src/lib/seo.js`）

SPA 內路由以 JS 更新 `<head>`：

| 頁面 | 觸發 | 內容 |
|------|------|------|
| `/`（工作台） | `App.vue` mount／回到首頁 | `applyHomeSeo()` |
| `/share/:slug` | `PublicPerformanceView.vue` 資料載入後 | `applyShareSeo()`（含投資人、報酬率、總資產…） |
| `/share/:slug`（失效） | 資料載入失敗 | `applyShareMissingSeo()`，`noindex,follow` |

### 3. Serverless 預渲染（`api/share-page.js`，僅 Vercel）

`vercel.json` 將 `/share/:slug` rewrite 到 `api/share-page.js`：

- 一般瀏覽器 → 直接回傳 `dist/index.html`（低延遲，不打後端）
- 機器人（Facebook／Twitter／LINE／Googlebot…）→ 伺服器端抓取
  `/paper-trading/shares/:slug`，注入 `<title>`、meta、canonical、OG／Twitter、JSON-LD
  與 noscript 摘要
- 後端異常 → `noindex` 共用 meta

:::info
`functions.api/share-page.js.includeFiles` 會把 `dist/index.html` 打包進 function，
`dist` 已在 `.gitignore`，因此**必須經由 Vercel 建置**產生。
:::

### 4. OG 分享圖片（`public/og-image.png`）

以 Python + Pillow 產生 1200x630 品牌圖（含中文字型），變更設計後重新產生：

```bash
npm run generate:og
```

### 5. robots.txt 與 sitemap.xml

- `public/robots.txt`：允許抓取、`Disallow: /api/`、標註 sitemap
- `public/sitemap.xml`：首頁 URL（`lastmod` 為每次部署手動更新）

### 5. TDK（Title / Description / Keywords）

- 首頁 TDK 由 `index.html` 的靜態 meta 提供，並在 `src/lib/seo.js#applyHomeSeo()` 回復。
- `/share/:slug` 績效頁 **動態 TDK**（資料載入後）：

| 標籤 | 規則 | 例 |
|------|------|----|
| `<title>` | `${displayName}｜模擬交易 ${returnPct}｜QuantGems®` | `量化哥｜模擬交易 +15.50%｜QuantGems®` |
| `description` | 含報酬率、勝率、總資產、最大回撤、交易筆數 | 160 字以內，附「點閱查看圖表」引導 |
| `keywords` | `${displayName}，${competitionTitle}，` + 全站預設關鍵字 | 增加績效關鍵字組 |
| `canonical` | `https://paper.quantgems.com/share/${slug}` | 防止重複索引 |
| `og:type` | `article`，`twitter:card` = `summary_large_image` | 社群卡片 |
| JSON-LD | `WebPage` + `mainEntity: FinancialReport` | 結構化績效摘要 |

- 連結失效時 `applyShareMissingSeo()` 回傳 `noindex,follow`，避免錯誤頁被收錄。
- Vercel 預渲染函式 `api/share-page.js` 在伺服器端**取代**（非追加）`dist/index.html`
  中的 TDK／OG／Twitter 標籤，確保 Facebook／Twitter／LINE 等不跑 JS 的爬蟲也拿到
  分享頁自己的 TDK。

### 上線檢查清單

1. `npm run build` 後確認 `dist/index.html` 含 JSON-LD 與 noscript
2. 送出分享頁網址到 Facebook Debugger／Twitter Card Validator 檢視預覽
3. Google Search Console 提交 sitemap，觀察 `/share/` 頁面收錄
