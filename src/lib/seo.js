/**
 * QuantGems® 模擬交易系統 —— 動態 SEO 工具
 *
 * 網站為 Vue SPA：首頁 meta 由 index.html 提供，而「公開績效分享頁」(/share/:slug)
 * 的資料需向後端取得，因此在載入後用本模組動態更新 <title>、meta、canonical、OG／
 * Twitter 標籤與 JSON-LD，確保搜尋引擎與社群機器人看到正確的頁面資訊。
 */
import { SITE_URL } from './siteLinks.js'

const JSONLD_ID = 'seo-jsonld'
const OG_IMAGE = `${SITE_URL}/og-image.png`

const DEFAULT_TITLE = 'QuantGems® 模擬交易系統｜練習台股策略與風險管理'
const DEFAULT_DESCRIPTION =
  'QuantGems® 模擬交易系統提供免費虛擬資金，讓你練習台股現股、融資融券與智慧單，學習停利停損、移動停損與風險管理，建立可追蹤的投資紀律。'
const DEFAULT_KEYWORDS =
  'QuantGems,台股模擬交易,虛擬交易,模擬下單,免費模擬,現股模擬,融資融券,信用交易,智慧單,停利停損,移動停損,投資練習,風險管理,台股,股票模擬'

function upsertMeta(selector, makeAttrs) {
  let el = document.head.querySelector(selector)
  if (!el) {
    el = document.createElement('meta')
    document.head.appendChild(el)
  }
  const attrs = makeAttrs()
  Object.entries(attrs).forEach(([key, value]) => {
    if (value == null || value === '') el.removeAttribute(key)
    else el.setAttribute(key, value)
  })
}

function upsertCanonical(href) {
  let el = document.head.querySelector('link[rel="canonical"]')
  if (!el) {
    el = document.createElement('link')
    el.setAttribute('rel', 'canonical')
    document.head.appendChild(el)
  }
  el.setAttribute('href', href)
}

function upsertJsonLd(data) {
  let script = document.getElementById(JSONLD_ID)
  if (!script) {
    script = document.createElement('script')
    script.type = 'application/ld+json'
    script.id = JSONLD_ID
    document.head.appendChild(script)
  }
  script.textContent = JSON.stringify(data)
}

function fmtPct(value) {
  if (!Number.isFinite(Number(value))) return '--'
  const n = Number(value)
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`
}

function fmtMoney(value) {
  if (!Number.isFinite(Number(value))) return '--'
  return Number(value).toLocaleString('zh-TW', { maximumFractionDigits: 0 })
}

/** 套用一組完整的頁面 SEO 資訊。 */
export function applySeo({
  title,
  description,
  keywords = DEFAULT_KEYWORDS,
  canonical,
  robots,
  ogType = 'website',
  ogImage = OG_IMAGE,
  jsonLd,
}) {
  document.title = title || DEFAULT_TITLE
  upsertMeta('meta[name="description"]', () => ({ name: 'description', content: description || DEFAULT_DESCRIPTION }))
  upsertMeta('meta[name="keywords"]', () => ({ name: 'keywords', content: keywords || DEFAULT_KEYWORDS }))
  upsertMeta('meta[name="author"]', () => ({ name: 'author', content: 'QuantGems®' }))
  upsertMeta('meta[name="copyright"]', () => ({ name: 'copyright', content: 'QuantGems®' }))
  upsertMeta('meta[name="robots"]', () => ({ name: 'robots', content: robots ?? 'index,follow,max-image-preview:large' }))
  if (canonical) upsertCanonical(canonical)

  upsertMeta('meta[property="og:type"]', () => ({ property: 'og:type', content: ogType }))
  upsertMeta('meta[property="og:title"]', () => ({ property: 'og:title', content: title || DEFAULT_TITLE }))
  upsertMeta('meta[property="og:description"]', () => ({
    property: 'og:description',
    content: description || DEFAULT_DESCRIPTION,
  }))
  upsertMeta('meta[property="og:url"]', () => ({ property: 'og:url', content: canonical || SITE_URL }))
  upsertMeta('meta[property="og:image"]', () => ({ property: 'og:image', content: ogImage }))
  upsertMeta('meta[property="og:image:alt"]', () => ({ property: 'og:image:alt', content: title || DEFAULT_TITLE }))
  if (ogImage.startsWith('https:')) {
    upsertMeta('meta[property="og:image:secure_url"]', () => ({ property: 'og:image:secure_url', content: ogImage }))
  }
  upsertMeta('meta[property="og:image:type"]', () => ({ property: 'og:image:type', content: 'image/png' }))

  upsertMeta('meta[name="twitter:card"]', () => ({ name: 'twitter:card', content: 'summary_large_image' }))
  upsertMeta('meta[name="twitter:title"]', () => ({ name: 'twitter:title', content: title || DEFAULT_TITLE }))
  upsertMeta('meta[name="twitter:description"]', () => ({
    name: 'twitter:description',
    content: description || DEFAULT_DESCRIPTION,
  }))
  upsertMeta('meta[name="twitter:image"]', () => ({ name: 'twitter:image', content: ogImage }))
  upsertMeta('meta[name="twitter:domain"]', () => {
    const url = canonical || SITE_URL
    try {
      return { name: 'twitter:domain', content: new URL(url).hostname }
    } catch {
      return { name: 'twitter:domain', content: 'paper.quantgems.com' }
    }
  })

  if (jsonLd) upsertJsonLd(jsonLd)
}

/** 首頁／模擬交易工作台預設 SEO（對齊 index.html）。 */
export function applyHomeSeo() {
  applySeo({
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    keywords: DEFAULT_KEYWORDS,
    canonical: `${SITE_URL}/`,
    robots: 'index,follow,max-image-preview:large',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': `${SITE_URL}/#webpage`,
      url: `${SITE_URL}/`,
      name: DEFAULT_TITLE,
      description: DEFAULT_DESCRIPTION,
      inLanguage: 'zh-Hant',
      isPartOf: { '@id': `${SITE_URL}/#website` },
    },
  })
}
/** 分享連結無效或資料載入失敗時，避免錯誤 meta 被索引。 */
export function applyShareMissingSeo(slug) {
  const canonical = `${SITE_URL}/share/${encodeURIComponent(slug)}`
  applySeo({
    title: '此績效連結不存在或已撤銷｜QuantGems® 模擬交易系統',
    description:
      '這份模擬交易績效連結已不存在或撤銷。立即前往 QuantGems® 模擬交易系統，用虛擬資金練習台股。',
    keywords: DEFAULT_KEYWORDS,
    canonical,
    robots: 'noindex,follow',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': `${canonical}#webpage`,
      url: canonical,
      name: '此績效連結不存在或已撤銷',
      inLanguage: 'zh-Hant',
    },
  })
}

/**
 * 公開績效分享頁套用動態 SEO。
 * @param {object} performance 後端 `/paper-trading/shares/:slug` 回傳的 data
 * @param {string} slug        分享連結的 slug
 */
export function applyShareSeo(performance, slug) {
  const canonical = `${SITE_URL}/share/${encodeURIComponent(slug)}`
  const displayName = performance?.displayName || '匿名投資人'
  const returnPct = fmtPct(performance?.returnPct)
  const competitionTitle = performance?.competition?.title || '模擬交易績效'
  const winRate = fmtPct(performance?.winRatePct)

  const title = `${displayName}｜模擬交易 ${returnPct}｜QuantGems®`
  const description =
    `${displayName} 在「${competitionTitle}」的模擬交易績效：總報酬率 ${returnPct}、` +
    `勝率 ${winRate}、總資產 NT$ ${fmtMoney(performance?.equity)}、` +
    `最大回撤 ${fmtPct(performance?.maxDrawdownPct)}、交易 ${Number(performance?.tradeCount) || 0} 筆。` +
    '點閱即可查看完整持倉圖表，學習以虛擬資金練習台股策略與風險管理。'
  const keywords = `${displayName},${competitionTitle},${DEFAULT_KEYWORDS}`

  applySeo({
    title,
    description,
    keywords,
    canonical,
    robots: 'index,follow,max-image-preview:large',
    ogType: 'article',
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'WebPage',
          '@id': `${canonical}#webpage`,
          url: canonical,
          name: title,
          description,
          inLanguage: 'zh-Hant',
          dateModified: performance?.sharedAt || undefined,
          isPartOf: { '@id': `${SITE_URL}/#website` },
          mainEntity: {
            '@type': 'FinancialReport',
            name: competitionTitle,
            description:
              `QuantGems 模擬交易績效：總報酬率 ${returnPct}、總損益 NT$ ${fmtMoney(performance?.totalPnl)}、` +
              `交易筆數 ${Number(performance?.tradeCount) || 0} 筆。`,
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
    },
  })
}