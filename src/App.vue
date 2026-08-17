<script setup>
import { computed, onMounted, watch } from 'vue'
import PaperTradingView from './components/PaperTradingView.vue'
import PublicPerformanceView from './components/PublicPerformanceView.vue'
import AuthBar from './components/AuthBar.vue'
import { useAuth } from './stores/auth'
import { buildOAuthStartUrl } from './lib/oauthStart'
import { MAIN_SITE_URL } from './lib/siteLinks'
import { applyHomeSeo } from './lib/seo'

const { authError, isAuthenticated, refreshUser } = useAuth()
const currentYear = new Date().getFullYear()
const publicShareSlug = computed(() => {
  const match = window.location.pathname.match(/^\/share\/([A-Za-z0-9_-]+)\/?$/)
  return match?.[1] || ''
})

// SPA 路由切換時，回到非分享頁一律恢復首頁預設 SEO
watch(publicShareSlug, (slug) => {
  if (!slug) applyHomeSeo()
})

function openGoogleLogin() {
  window.location.href = buildOAuthStartUrl('google')
}

function openChart(payload) {
  const symbol = encodeURIComponent(payload?.symbol || '2330')
  window.open(`${MAIN_SITE_URL}/?symbol=${symbol}`, '_blank', 'noopener,noreferrer')
}

onMounted(() => {
  applyHomeSeo()
  refreshUser()
})
</script>

<template>
  <div class="site-shell">
    <header class="site-header">
      <div class="site-brand">
        <div class="brand-mark">
          <img src="/quantgems-mark.svg" alt="" aria-hidden="true" />
          <i></i>
        </div>
        <div>
          <h1 class="brand-title">
            <span class="brand-title-name">QuantGems®</span>
            <span>模擬交易系統</span>
          </h1>
        </div>
      </div>
      <AuthBar />
    </header>

    <div v-if="authError && !isAuthenticated" class="auth-banner">
      {{ authError }}。請使用右上角「Google 登入」（與主站同一套帳號）。
    </div>

    <PublicPerformanceView v-if="publicShareSlug" :slug="publicShareSlug" />
    <PaperTradingView v-else @open-chart="openChart" @show-login="openGoogleLogin" />

    <footer class="product-footer">
      <span>© {{ currentYear }} QuantGems®｜模擬結果不代表未來績效，僅供研究與學習參考。</span>
      <nav aria-label="相關連結">
        <a :href="MAIN_SITE_URL" target="_blank" rel="noopener noreferrer">QuantGems® 主站</a>
        <a :href="`${MAIN_SITE_URL}/pricing`" target="_blank" rel="noopener noreferrer">訂閱方案</a>
        <a href="mailto:contact@quantgems.com">聯絡我們</a>
      </nav>
    </footer>
  </div>
</template>
