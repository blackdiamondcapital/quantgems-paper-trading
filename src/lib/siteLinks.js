/** QuantGems 生態系站點連結（與財報引擎同一套） */
export const MAIN_SITE_URL = String(import.meta.env.VITE_MAIN_SITE_URL || 'https://www.quantgems.com')
  .trim()
  .replace(/\/$/, '')

export const PRICING_URL = `${MAIN_SITE_URL}/pricing`

export const SITE_URL = String(import.meta.env.VITE_SITE_URL || 'https://paper.quantgems.com')
  .trim()
  .replace(/\/$/, '')

/** 與財報引擎預設相同的主站 Render 後端；正式環境建議用 Vercel env 覆寫 */
export const BACKEND_URL = String(
  import.meta.env.VITE_BACKEND_URL
    || 'https://taiwan-stock-returns-quantgems-vue-vercel.onrender.com'
)
  .trim()
  .replace(/\/$/, '')
