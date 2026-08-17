<script setup>
import { computed, onMounted, ref } from 'vue'
import { fetchPublicPerformance } from '../services/api'
import { createPerformanceCardBlob, downloadPerformanceCard } from '../lib/performanceShare'
import { applyShareSeo, applyShareMissingSeo } from '../lib/seo'

const props = defineProps({
  slug: { type: String, required: true },
})

const loading = ref(true)
const sharing = ref(false)
const error = ref('')
const performance = ref(null)

const chartPoints = computed(() => {
  const history = performance.value?.equityHistory || []
  if (!history.length) return []
  const values = history.map((point) => Number(point.equity))
  const min = Math.min(...values)
  const max = Math.max(...values)
  const range = max - min || 1
  const step = history.length > 1 ? 100 / (history.length - 1) : 0
  return history.map((point, index) => ({
    ...point,
    x: index * step,
    y: 36 - ((Number(point.equity) - min) / range) * 30 - 3,
  }))
})

const chartPath = computed(() => chartPoints.value
  .map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
  .join(' '))

function fmtMoney(value) {
  if (!Number.isFinite(Number(value))) return '--'
  return Number(value).toLocaleString('zh-TW', { maximumFractionDigits: 0 })
}

function fmtPct(value) {
  if (!Number.isFinite(Number(value))) return '--'
  const number = Number(value)
  return `${number > 0 ? '+' : ''}${number.toFixed(2)}%`
}

async function sharePerformance() {
  if (!performance.value || sharing.value) return
  sharing.value = true
  try {
    const shareUrl = window.location.href
    const blob = await createPerformanceCardBlob(performance.value, shareUrl)
    const file = new File([blob], 'quantgems-performance.png', { type: 'image/png' })
    if (navigator.share && navigator.canShare?.({ files: [file] })) {
      await navigator.share({
        title: `${performance.value.displayName} 的 QuantGems® 模擬績效`,
        text: `我的模擬交易報酬率 ${fmtPct(performance.value.returnPct)}`,
        url: shareUrl,
        files: [file],
      })
      return
    }
    downloadPerformanceCard(blob)
    await navigator.clipboard?.writeText(shareUrl)
  } catch (err) {
    if (err?.name !== 'AbortError') error.value = '分享失敗，請稍後再試'
  } finally {
    sharing.value = false
  }
}

onMounted(async () => {
  try {
    performance.value = await fetchPublicPerformance(props.slug)
    // 資料載入後動態更新分享頁的 SEO（title／description／canonical／OG／JSON-LD）
    applyShareSeo(performance.value, props.slug)
  } catch (err) {
    error.value = String(err?.message || '此績效連結不存在或已撤銷')
    applyShareMissingSeo(props.slug)
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <main class="public-performance">
    <div v-if="loading" class="public-state" role="status">績效資料載入中…</div>
    <div v-else-if="error && !performance" class="public-state error">
      <strong>無法顯示績效</strong>
      <span>{{ error }}</span>
      <a href="/">返回模擬交易系統</a>
    </div>
    <template v-else-if="performance">
      <section class="public-hero">
        <div>
          <span class="public-kicker">{{ performance.competition?.title || '公開模擬績效' }}</span>
          <h2>{{ performance.displayName }}</h2>
          <p>{{ performance.accountName }}</p>
        </div>
        <div class="public-return">
          <span>總報酬率</span>
          <strong :class="Number(performance.returnPct) >= 0 ? 'up' : 'down'">
            {{ fmtPct(performance.returnPct) }}
          </strong>
          <small>總損益 {{ fmtMoney(performance.totalPnl) }} 元</small>
        </div>
      </section>

      <section class="public-metrics" aria-label="績效摘要">
        <article><span>目前總資產</span><strong>NT$ {{ fmtMoney(performance.equity) }}</strong></article>
        <article><span>最大回撤</span><strong>{{ fmtPct(performance.maxDrawdownPct) }}</strong></article>
        <article><span>交易勝率</span><strong>{{ fmtPct(performance.winRatePct) }}</strong></article>
        <article><span>交易筆數</span><strong>{{ fmtMoney(performance.tradeCount) }} 筆</strong></article>
        <article v-if="performance.competition">
          <span>競賽排名</span>
          <strong>{{ performance.competition.rank ? `第 ${performance.competition.rank} 名` : '資格累積中' }}</strong>
        </article>
      </section>

      <section class="public-chart">
        <header>
          <div>
            <span class="public-kicker">Equity curve</span>
            <h3>資產曲線</h3>
          </div>
          <span>持倉預設隱藏，僅公開整體績效</span>
        </header>
        <svg v-if="chartPath" viewBox="0 0 100 36" preserveAspectRatio="none" role="img" aria-label="公開資產曲線">
          <defs>
            <linearGradient id="publicEquity" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#22d3ee" />
              <stop offset="100%" stop-color="#818cf8" />
            </linearGradient>
          </defs>
          <line x1="0" y1="18" x2="100" y2="18" />
          <path :d="chartPath" fill="none" stroke="url(#publicEquity)" stroke-width="1.25" vector-effect="non-scaling-stroke" />
        </svg>
        <p v-else>完成交易後將開始累積資產曲線。</p>
      </section>

      <section class="public-actions">
        <div>
          <strong>你也想挑戰本月排名嗎？</strong>
          <span>以統一 1,000 萬虛擬資金練習策略與風險管理。</span>
        </div>
        <a class="primary" href="/?competition=1">加入本月競賽</a>
        <button type="button" :disabled="sharing" @click="sharePerformance">
          {{ sharing ? '產生圖片中…' : '分享這份績效' }}
        </button>
      </section>

      <p v-if="error" class="public-inline-error">{{ error }}</p>
      <p class="public-disclaimer">模擬結果不代表未來績效，內容僅供研究與學習參考。</p>
    </template>
  </main>
</template>

<style scoped>
.public-performance { display: flex; flex-direction: column; gap: 16px; color: #e2e8f0; }
.public-state { display: grid; place-items: center; min-height: 50vh; color: #94a3b8; }
.public-state.error { gap: 10px; }
.public-state a { color: #7dd3fc; }
.public-hero {
  display: flex; align-items: end; justify-content: space-between; gap: 24px;
  padding: clamp(24px, 5vw, 52px); border: 1px solid rgba(125,211,252,.16); border-radius: 20px;
  background: radial-gradient(circle at 90% 10%, rgba(56,189,248,.18), transparent 42%), linear-gradient(145deg,#0c1c31,#07111f);
}
.public-kicker { color: #38bdf8; font-size: .72rem; font-weight: 800; letter-spacing: .13em; text-transform: uppercase; }
.public-hero h2 { margin: 8px 0 4px; font-size: clamp(1.8rem,5vw,3.4rem); }
.public-hero p { margin: 0; color: #94a3b8; }
.public-return { display: flex; flex-direction: column; align-items: end; }
.public-return span,.public-return small { color: #94a3b8; }
.public-return strong { font-size: clamp(2.5rem,8vw,5.4rem); font-variant-numeric: tabular-nums; letter-spacing: -.06em; }
.up { color: #f87171; } .down { color: #4ade80; }
.public-metrics { display: grid; grid-template-columns: repeat(5,minmax(0,1fr)); gap: 10px; }
.public-metrics article { padding: 16px; border: 1px solid rgba(148,163,184,.14); border-radius: 13px; background: rgba(10,20,36,.75); }
.public-metrics span { display: block; color: #7f91ab; font-size: .72rem; }
.public-metrics strong { display: block; margin-top: 6px; font-size: 1rem; font-variant-numeric: tabular-nums; }
.public-chart { padding: 20px; border: 1px solid rgba(148,163,184,.14); border-radius: 16px; background: rgba(8,15,29,.72); }
.public-chart header { display: flex; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
.public-chart h3 { margin: 4px 0 0; }
.public-chart header > span,.public-chart p { color: #7f91ab; font-size: .72rem; }
.public-chart svg { width: 100%; height: 260px; }
.public-chart line { stroke: rgba(148,163,184,.15); stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; }
.public-actions { display: flex; align-items: center; gap: 12px; padding: 18px 20px; border-radius: 14px; background: rgba(14,165,233,.08); border: 1px solid rgba(56,189,248,.2); }
.public-actions > div { display: flex; flex: 1; flex-direction: column; gap: 3px; }
.public-actions span { color: #94a3b8; font-size: .78rem; }
.public-actions a,.public-actions button { min-height: 44px; padding: 10px 16px; border: 1px solid rgba(125,211,252,.35); border-radius: 9px; color: #dbeafe; background: rgba(56,189,248,.12); font-weight: 750; cursor: pointer; text-decoration: none; }
.public-actions .primary { background: #0ea5e9; color: #03111e; }
.public-inline-error { color: #fca5a5; text-align: center; }
.public-disclaimer { color: #64748b; font-size: .72rem; text-align: center; }
@media (max-width: 800px) {
  .public-hero { align-items: flex-start; flex-direction: column; }
  .public-return { align-items: flex-start; }
  .public-metrics { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .public-chart svg { height: 190px; }
  .public-actions { align-items: stretch; flex-direction: column; }
  .public-actions a,.public-actions button { text-align: center; }
}
@media (max-width: 430px) {
  .public-metrics { grid-template-columns: 1fr; }
  .public-chart header { flex-direction: column; }
}
</style>
