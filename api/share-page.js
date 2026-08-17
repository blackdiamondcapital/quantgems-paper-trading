/**
 * QuantGems(r) 模擬交易系統 — 公開績效分享頁伺服器端 SSR
 *
 * 針對主流社群／搜尋爬蟲（FB/Twitter/LINE/Googlebot 等），於伺服端取得績效資料，
 * 並以「取代」（而非追加）的方式寫入正確的 <title>、meta description/keywords/
 * robots、canonical 與 OG／Twitter 標籤，確保即使不執行 JS 的 crawler 也能看到
 * 分享頁自己的 TDK。
 *
 * 非機器人與無 slug 請求則直接回傳靜態模板（SPA），讓前端 Vue 接管。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_URL = String(
  process.env.BACKEND_URL ||
    'https://taiwan-stock-returns-quantgems-vue-vercel.onrender.com'
).replace(/\/+$/, '')
const SITE_URL = String(
  process.env.SITE_URL || 'https://paper.quantgems.com'
).replace(/\/+$/, '')
const OG_IMAGE = `${SITE_URL}/og-image.png`
const DEFAULT_KEYWORDS =
  'QuantGems,台股模擬交易,虛擬交易,融資融券,智慧單,投資練習,風險管理,台股,模擬交易,股票'

const BOT_RE =
  /(?:google|bing|baidu|duckduckgo|yahoo|slurp|facebookexternalhit|twitterbot|linkedinbot|naver|ahrefs|semrush|petalbot|embedly|telegram|whatsapp|line|discord|preview|bot|crawler|spider)/i

const FALLBACK_TEMPLATE =
  '<!doctype html><html lang="zh-Hant"><head>' +
  '<meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>QuantGems® 模擬交易系統｜練習台股策略與風險管理</title>' +
  '<meta name="description" content="使用 QuantGems® 模擬交易系統，以虛擬資金練習台股現股、融資融券與智慧單。">' +
  '<meta name="keywords" content="' + DEFAULT_KEYWORDS + '">' +
  '<meta name="robots" content="index,follow">' +
  '<link rel="canonical" href="' + SITE_URL + '/">' +
  '<meta property="og:url" content="' + SITE_URL + '/">' +
  '</head><body><div id="app"></div></body></html>'

const DIST_INDEX_CANDIDATES = [
  // Vercel serverless：includeFiles "dist/index.html" 把打包好的 index.html
  // 放進函式資料夾，因此執行期可從 __dirname/dist/index.html 讀取。
  path.join(__dirname, 'dist', 'index.html'),
  // 本地 dev /部屬 root 的 dist
  path.join(__dirname, '..', 'dist', 'index.html'),
  // public/ 備份
  path.join(__dirname, '..', 'public', 'template.html'),
  path.join(__dirname, '..', 'public', 'index.html'),
]

function readFirstExisting(candidates) {
  for (const c of candidates) {
    try {
      return readFileSync(c, 'utf8')
    } catch {
      // try next candidate
    }
  }
  return FALLBACK_TEMPLATE
}

function readAppHtml() {
  return readFirstExisting(DIST_INDEX_CANDIDATES)
}

function escapeHtml(value) {
  if (value == null) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function fmtPct(value) {
  const n = Number(value)
  return Number.isFinite(n) ? `${n > 0 ? '+' : ''}${n.toFixed(2)}%` : '--'
}

function fmtMoney(value) {
  const n = Number(value)
  return Number.isFinite(n)
    ? n.toLocaleString('zh-TW', { maximumFractionDigits: 0 })
    : '--'
}

/** 建立 `<meta .../>` 或 `<link .../>` 標籤字串 */
function tag(type, attrName, attrValue, content) {
  if (type === 'link') {
    return `<link rel="${escapeHtml(attrName)}" href="${escapeHtml(attrValue)}" />`
  }
  return `<meta ${attrName}="${escapeHtml(attrValue)}" content="${escapeHtml(content)}" />`
}

/**
 * 公開績效分享頁 TDK + JSON-LD。
 * @param {object} perf  來自後端 `/paper-trading/shares/:slug` 的 data
 * @param {string} slug  分享 slug
 */
function buildShareSeo(perf, slug) {
  const canonical = `${SITE_URL}/share/${encodeURIComponent(slug)}`
  const displayName = perf?.displayName || '匿名投資人'
  const returnPct = fmtPct(perf?.returnPct)
  const winRate = fmtPct(perf?.winRatePct)
  const competitionTitle = perf?.competition?.title || '模擬交易績效'
  const tradeCount = Number(perf?.tradeCount) || 0

  const title = `${displayName}｜模擬交易 ${returnPct}｜QuantGems®`
  const description =
    `${displayName} 在「${competitionTitle}」的模擬交易績效：總報酬率 ${returnPct}、` +
    `勝率 ${winRate}、總資產 NT$ ${fmtMoney(perf?.equity)}、` +
    `最大回撤 ${fmtPct(perf?.maxDrawdownPct)}、交易 ${tradeCount} 筆。` +
    '點閱即可查看完整持倉圖表，學習以虛擬資金練習台股策略與風險管理。'
  const keywords = `${displayName},${competitionTitle},${DEFAULT_KEYWORDS}`

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebPage',
        '@id': `${canonical}#webpage`,
        url: canonical,
        name: title,
        description,
        inLanguage: 'zh-Hant',
        dateModified: perf?.sharedAt || undefined,
        isPartOf: { '@id': `${SITE_URL}/#website` },
        mainEntity: {
          '@type': 'FinancialReport',
          name: competitionTitle,
          description:
            `QuantGems 模擬交易績效：總報酬率 ${returnPct}、總損益 NT$ ${fmtMoney(perf?.totalPnl)}、` +
            `交易筆數 ${tradeCount} 筆。`,
        },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: '模擬交易系統',
            item: `${SITE_URL}/`,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: `${displayName} 的模擬交易績效`,
            item: canonical,
          },
        ],
      },
    ],
  }

  const noscript = `<noscript><div class="seo-share-summary" style="max-width:760px;margin:0 auto;padding:28px 20px;font-family:system-ui,sans-serif;color:#e2e8f0;background:#0b2236;line-height:1.7">\n` +
    `  <strong style="font-size:1.15rem">${escapeHtml(displayName)} 的模擬交易績效</strong>\n` +
    `  <ul style="list-style:none;padding:12px 0;margin:0">\n` +
    `    <li>競賽：${escapeHtml(competitionTitle)}</li>\n` +
    `    <li>總報酬率：${escapeHtml(returnPct)}</li>\n` +
    `    <li>勝率：${escapeHtml(winRate)}</li>\n` +
    `    <li>總資產：NT$ ${escapeHtml(fmtMoney(perf?.equity))}</li>\n` +
    `    <li>最大回撤：${escapeHtml(fmtPct(perf?.maxDrawdownPct))}</li>\n` +
    `    <li>交易筆數：${escapeHtml(String(tradeCount))}</li>\n` +
    `  </ul>\n` +
    `  <p style="font-size:.85rem;color:#94a3b8;margin:0">模擬結果僅供研究與學習參考，不代表未來績效。</p>\n` +
    `</div></noscript>`

  return {
    title,
    description,
    keywords,
    canonical,
    robots: 'index,follow,max-image-preview:large',
    jsonLd,
    noscript,
  }
}

/** 分享連結不存在／已撤銷時的 TDK（放送 noindex） */
function buildMissingSeo(slug) {
  const canonical = `${SITE_URL}/share/${encodeURIComponent(slug)}`
  const title = '此績效連結不存在或已撤銷｜QuantGems® 模擬交易系統'
  const description =
    '這份模擬交易績效連結已不存在或撤銷。立即前往 QuantGems® 模擬交易系統，用虛擬資金練習台股。'
  return {
    title,
    description,
    keywords: DEFAULT_KEYWORDS,
    canonical,
    robots: 'noindex,follow',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': `${canonical}#webpage`,
      url: canonical,
      name: title,
      description,
      inLanguage: 'zh-Hant',
    },
  }
}


/**
 * 將分享頁 SEO 資訊「取代」進入 HTML 模板。
 * 採取取代 existing <title>/<meta>/<link canonical>/<og>/<twitter>，
 * 而非追加，確保社群爬蟲拿到的是分享頁自己的 TDK。
 */
function injectHead(template, seo) {
  let out = template
  // <title>
  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(seo.title)}</title>`)
  // meta（存在則取代）
  out = out.replace(/<meta name="description"[^>]*>/i, tag('meta', 'name', 'description', seo.description))
  out = out.replace(/<meta name="keywords"[^>]*>/i, tag('meta', 'name', 'keywords', seo.keywords))
  out = out.replace(/<meta name="robots"[^>]*>/i, tag('meta', 'name', 'robots', seo.robots))
  out = out.replace(/<link rel="canonical"[^>]*>/i, tag('link', 'canonical', seo.canonical))
  // Open Graph
  out = out.replace(/<meta property="og:type"[^>]*>/i, tag('meta', 'property', 'og:type', 'article'))
  out = out.replace(/<meta property="og:title"[^>]*>/i, tag('meta', 'property', 'og:title', seo.title))
  out = out.replace(/<meta property="og:description"[^>]*>/i, tag('meta', 'property', 'og:description', seo.description))
  out = out.replace(/<meta property="og:url"[^>]*>/i, tag('meta', 'property', 'og:url', seo.canonical))
  out = out.replace(/<meta property="og:image"[^>]*>/i, tag('meta', 'property', 'og:image', OG_IMAGE))
  out = out.replace(/<meta property="og:image:alt"[^>]*>/i, tag('meta', 'property', 'og:image:alt', seo.title))
  // Twitter
  out = out.replace(/<meta name="twitter:card"[^>]*>/i, tag('meta', 'name', 'twitter:card', 'summary_large_image'))
  out = out.replace(/<meta name="twitter:title"[^>]*>/i, tag('meta', 'name', 'twitter:title', seo.title))
  out = out.replace(/<meta name="twitter:description"[^>]*>/i, tag('meta', 'name', 'twitter:description', seo.description))
  out = out.replace(/<meta name="twitter:image"[^>]*>/i, tag('meta', 'name', 'twitter:image', OG_IMAGE))
      // 移除既有 JSON-LD（避免分享頁同呈現首頁 @graph WebApplication／FAQPage），
  // 再插入頁面專屬 JSON-LD。改用字串 indexOf（不靠正規式）以避免反斜線轉義問題。
  if (seo.jsonLd) {
    const LD_OPEN = '<script type="application/ld+json">'
    let i0 = out.indexOf(LD_OPEN)
    while (i0 !== -1) {
      const i1 = out.indexOf('</script>', i0)
      if (i1 === -1) break
      out = out.slice(0, i0) + out.slice(i1 + '</script>'.length)
      i0 = out.indexOf(LD_OPEN)
    }
    out = out.replace('</head>', `<script type="application/ld+json">${JSON.stringify(seo.jsonLd)}</script></head>`)
  }
  return out
}

/** @param {import('node:http').IncomingMessage} req */
export default async function handler(req, res) {
  const ua = req.headers['user-agent'] || ''
  const url = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`)
  const slug = url.searchParams.get('slug')

  // 無 slug 或 非爬蟲 → 交由前端 SPA  CSR
  if (!slug || !BOT_RE.test(ua)) {
    const html = readAppHtml()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  const template = readAppHtml()
  let seo
  try {
    const backendUrl = `${BACKEND_URL}/paper-trading/shares/${encodeURIComponent(slug)}`
    const resp = await fetch(backendUrl, { signal: AbortSignal.timeout(4000) })
    if (!resp.ok) throw new Error(`backend ${resp.status}`)
    const json = await resp.json()
    if (json && json.data) {
      seo = buildShareSeo(json.data, slug)
    } else if (json && json.url) {
      seo = buildShareSeo(json, slug)
    } else {
      seo = buildMissingSeo(slug)
    }
  } catch {
    // 後端拉不到資料 → noindex 頁面
    seo = buildMissingSeo(slug)
  }

  let html = injectHead(template, seo)
  if (seo.noscript) {
    html = html.replace(
      '<div id="app"></div>',
      `<div id="app">${seo.noscript}</div>`
    )
  }

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    // 分享頁快取：5 分鐘，容許社群 crawler 拿到新資料
    'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=60',
    'CDN-Cache-Control': 'public, max-age=300',
  })
  res.end(html)
}

