<script setup>
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useAuth } from '../stores/auth'
import {
  fetchPaperAccounts,
  createPaperAccount,
  resetPaperAccount,
  deletePaperAccount,
  fetchPaperAccountDetail,
  placePaperOrder,
  cancelPaperOrder,
  fetchPaperQuote,
  cancelPaperSmartOrder,
  fetchCurrentCompetition,
  fetchMyCompetitionEntry,
  joinCurrentCompetition,
  fetchCompetitionLeaderboard,
  createPerformanceShare,
  revokePerformanceShare,
  fetchPublicPerformance,
} from '../services/api'
import { createPerformanceCardBlob, downloadPerformanceCard } from '../lib/performanceShare'

const emit = defineEmits(['open-chart', 'show-login'])

const { isAuthenticated, user } = useAuth()

const DASHBOARD_CACHE_TTL_MS = 5 * 60 * 1000

function dashboardCacheKey(suffix) {
  return `paper_dashboard_${user.value?.id || 'guest'}_${suffix}`
}

function readDashboardCache(suffix) {
  try {
    const cached = JSON.parse(sessionStorage.getItem(dashboardCacheKey(suffix)) || 'null')
    if (!cached || Date.now() - Number(cached.savedAt || 0) > DASHBOARD_CACHE_TTL_MS) return null
    return cached.data
  } catch {
    return null
  }
}

function writeDashboardCache(suffix, data) {
  try {
    sessionStorage.setItem(dashboardCacheKey(suffix), JSON.stringify({ savedAt: Date.now(), data }))
  } catch {}
}

const loading = ref(false)
const accounts = ref([])
const activeAccountId = ref(null)
const detail = ref(null)
const orders = ref([])
const trades = ref([])
const smartOrders = ref([])
const leaderboard = ref([])
const competition = ref(null)
const competitionEntry = ref(null)
const competitionLoading = ref(false)
const competitionJoining = ref(false)
const competitionName = ref('')
const errorMessage = ref('')
const noticeMessage = ref('')
const shareOpen = ref(false)
const shareBusy = ref(false)
const shareName = ref('')
const shareInfo = ref(null)
const sharePerformance = ref(null)
const sharePreviewUrl = ref('')
let sharePreviewBlob = null

const showCreateForm = ref(false)
const createName = ref('')
const createCash = ref(100000000)
const creating = ref(false)

const orderSymbol = ref('')
const orderSide = ref('buy')
const tradeMode = ref('cash')
const orderType = ref('market')
const orderQuantity = ref(1000)
const orderLimitPrice = ref('')
const orderSubmitting = ref(false)
const quote = ref(null)
const quoteLoading = ref(false)
const smartEnabled = ref(false)
const smartTakeProfitPct = ref(10)
const smartStopLossPct = ref(5)
const smartTrailPercent = ref('')
const orderFormEl = ref(null)
const orderReviewDialog = ref(null)
const refreshing = ref(false)
const tradeBaselineReady = ref(false)
const lastTradeId = ref(0)
const orderDrawerOpen = ref(false)
const orderReviewOpen = ref(false)
const chartHoverIndex = ref(null)
const positionsView = ref(
  typeof window !== 'undefined' && window.localStorage.getItem('paper_positions_view') === 'cards'
    ? 'cards'
    : 'table'
)
const density = ref(
  typeof window !== 'undefined' && window.localStorage.getItem('paper_density') === 'cozy'
    ? 'cozy'
    : 'compact'
)
const showMoreMetrics = ref(false)
const chartRange = ref('ALL')
const positionSortKey = ref('marketValue')
const positionSortDir = ref('desc')
let refreshTimer = null
let orderReviewReturnFocus = null

const activeTab = ref('positions')

const activeAccount = computed(() => accounts.value.find((a) => a.id === activeAccountId.value) || null)
const summary = computed(() => detail.value?.summary || null)
const positions = computed(() => detail.value?.positions || [])
const creditPositions = computed(() => detail.value?.creditPositions || [])
const creditRules = computed(() => detail.value?.creditRules || {})
const equityHistory = computed(() => detail.value?.equityHistory || [])
const visualEquityHistory = computed(() => {
  if (equityHistory.value.length > 1) return equityHistory.value
  const current = equityHistory.value[0]
  const latestEquity = Number(current?.equity ?? summary.value?.equity ?? activeAccount.value?.initialCash ?? 0)
  return [
    { date: '起始', equity: Number(activeAccount.value?.initialCash ?? latestEquity) },
    { date: current?.date || '目前', equity: latestEquity },
  ]
})
const pendingOrders = computed(() => orders.value.filter((o) => o.status === 'pending'))
const activeSmartOrders = computed(() => smartOrders.value.filter((o) => o.status === 'active'))
const isOpeningOrder = computed(() => (
  (tradeMode.value === 'cash' && orderSide.value === 'buy')
  || (tradeMode.value === 'margin' && orderSide.value === 'buy')
  || (tradeMode.value === 'short' && orderSide.value === 'sell')
))
const tradeActionOptions = computed(() => {
  if (tradeMode.value === 'margin') {
    return [{ value: 'buy', label: '融資買進' }, { value: 'sell', label: '融資賣出' }]
  }
  if (tradeMode.value === 'short') {
    return [{ value: 'sell', label: '融券賣出' }, { value: 'buy', label: '融券回補' }]
  }
  return [{ value: 'buy', label: '現股買進' }, { value: 'sell', label: '現股賣出' }]
})

const estimatedAmount = computed(() => {
  const qty = Number(orderQuantity.value)
  const price = orderType.value === 'market'
    ? (quote.value?.price ?? null)
    : Number(orderLimitPrice.value)
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) return null
  return Math.round(price * qty)
})

const estimatedCredit = computed(() => {
  if (estimatedAmount.value === null || tradeMode.value === 'cash') return null
  const amount = estimatedAmount.value
  const fee = Math.max(20, Math.round(amount * 0.001425))
  if (tradeMode.value === 'margin' && orderSide.value === 'buy') {
    return {
      label: '預估融資自備款',
      value: Math.round(amount * 0.4) + fee,
      detail: `融資金額約 ${fmtMoney(Math.round(amount * 0.6))}`,
    }
  }
  if (tradeMode.value === 'short' && orderSide.value === 'sell') {
    const tax = Math.round(amount * 0.003)
    const shortFee = Math.round(amount * 0.0008)
    return {
      label: '預估融券保證金與費用',
      value: Math.round(amount * 0.9) + fee + tax + shortFee,
      detail: `保證金 ${fmtMoney(Math.round(amount * 0.9))}`,
    }
  }
  return null
})

const estimatedFee = computed(() => (
  estimatedAmount.value === null ? null : Math.max(20, Math.round(estimatedAmount.value * 0.001425))
))
const estimatedTax = computed(() => (
  estimatedAmount.value === null || orderSide.value !== 'sell'
    ? 0
    : Math.round(estimatedAmount.value * 0.003)
))

const availableCash = computed(() => Number(summary.value?.cash ?? 0))

const referencePrice = computed(() => {
  const price = orderType.value === 'market'
    ? Number(quote.value?.price)
    : Number(orderLimitPrice.value)
  return Number.isFinite(price) && price > 0 ? price : null
})

// 單張（1,000 股）需要準備的現金，用於推算可下單張數
const cashPerLot = computed(() => {
  const price = referencePrice.value
  if (!price) return null
  const amount = price * 1000
  const fee = Math.max(20, Math.round(amount * 0.001425))
  if (tradeMode.value === 'margin' && orderSide.value === 'buy') {
    return Math.round(amount * 0.4) + fee
  }
  if (tradeMode.value === 'short' && orderSide.value === 'sell') {
    return Math.round(amount * 0.9) + fee + Math.round(amount * 0.003) + Math.round(amount * 0.0008)
  }
  return Math.round(amount) + fee
})

const affordableLots = computed(() => {
  if (!isOpeningOrder.value) return null
  const unit = cashPerLot.value
  if (!unit || unit <= 0) return null
  return Math.max(0, Math.floor(availableCash.value / unit))
})

const closableLots = computed(() => {
  if (isOpeningOrder.value) return null
  const symbol = String(orderSymbol.value || '').trim().toUpperCase()
  if (!symbol) return null
  const source = tradeMode.value === 'cash'
    ? positions.value.find((p) => String(p.symbol).toUpperCase() === symbol)
    : creditPositions.value.find((p) => String(p.symbol).toUpperCase() === symbol && p.mode === tradeMode.value)
  return source ? Math.floor(Number(source.quantity) / 1000) : 0
})

const maxLots = computed(() => (isOpeningOrder.value ? affordableLots.value : closableLots.value))
const orderLots = computed(() => Math.floor(Number(orderQuantity.value) / 1000) || 0)

const estimatedTotalCost = computed(() => {
  if (estimatedAmount.value === null) return null
  if (estimatedCredit.value) return estimatedCredit.value.value
  if (orderSide.value === 'buy') return estimatedAmount.value + (estimatedFee.value || 0)
  return estimatedAmount.value - (estimatedFee.value || 0) - (estimatedTax.value || 0)
})

// 信用交易平倉會同時償還融資或返還擔保品，估算易誤導，僅在現股模式顯示
const cashAfterOrder = computed(() => {
  if (estimatedTotalCost.value === null || !summary.value || tradeMode.value !== 'cash') return null
  return orderSide.value === 'buy'
    ? availableCash.value - estimatedTotalCost.value
    : availableCash.value + estimatedTotalCost.value
})

const orderIssues = computed(() => {
  const issues = []
  const symbol = String(orderSymbol.value || '').trim()
  const qty = Number(orderQuantity.value)
  if (!symbol) issues.push('請輸入股票代號')
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty) || qty % 1000 !== 0) {
    issues.push('台股整股交易需以 1,000 股為單位')
  }
  if (orderType.value !== 'market' && !(Number(orderLimitPrice.value) > 0)) {
    issues.push('請輸入有效的委託價格')
  }
  if (affordableLots.value !== null && orderLots.value > affordableLots.value) {
    issues.push(`可用現金約可下 ${fmtMoney(affordableLots.value)} 張，請調整股數或改用限價`)
  }
  if (closableLots.value !== null && symbol && orderLots.value > closableLots.value) {
    issues.push(closableLots.value > 0
      ? `目前 ${symbol.toUpperCase()} 最多可平倉 ${fmtMoney(closableLots.value)} 張`
      : `目前沒有可平倉的 ${symbol.toUpperCase()} 部位`)
  }
  return issues
})

const orderReady = computed(() => orderIssues.value.length === 0)

function fmtMoney(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--'
  return Number(value).toLocaleString('zh-TW', { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function fmtPct(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--'
  const n = Number(value)
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`
}

function fmtSigned(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--'
  const n = Number(value)
  return `${n > 0 ? '+' : ''}${fmtMoney(n)}`
}

function pnlClass(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n === 0) return 'flat'
  return n > 0 ? 'up' : 'down'
}

function fmtDate(value) {
  if (!value) return '--'
  try {
    return new Date(value).toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return String(value).slice(0, 16)
  }
}

function fmtDateOnly(value) {
  if (!value) return '--'
  try {
    return new Date(value).toLocaleDateString('zh-TW', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  } catch {
    return String(value).slice(0, 10)
  }
}

const sideLabel = { buy: '買進', sell: '賣出' }
const tradeModeLabel = { cash: '現股', margin: '融資', short: '融券' }
const orderTypeLabel = { market: '市價（收盤價）', limit: '限價', stop_loss: '停損' }
const statusLabel = { pending: '等待觸價', filled: '已成交', cancelled: '已取消', rejected: '已拒絕' }
const smartStatusLabel = { active: '監控中', triggered: '已觸發', cancelled: '已取消' }
const smartTriggerLabel = { take_profit: '停利', stop_loss: '停損', trailing_stop: '移動停損' }

const equityPath = computed(() => {
  return chartPoints.value
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
    .join(' ')
})

const chartRangeOptions = [
  { value: '1M', label: '1個月', days: 30 },
  { value: '3M', label: '3個月', days: 90 },
  { value: '6M', label: '6個月', days: 180 },
  { value: '1Y', label: '1年', days: 365 },
  { value: 'ALL', label: '全部', days: null },
]

const rangedEquityHistory = computed(() => {
  const history = visualEquityHistory.value
  const option = chartRangeOptions.find((item) => item.value === chartRange.value)
  if (!option?.days || history.length < 3) return history
  const lastTime = new Date(history[history.length - 1]?.date).getTime()
  const cutoff = (Number.isFinite(lastTime) ? lastTime : Date.now()) - option.days * 86400000
  const filtered = history.filter((point) => {
    const time = new Date(point.date).getTime()
    return !Number.isFinite(time) || time >= cutoff
  })
  return filtered.length >= 2 ? filtered : history.slice(-2)
})

const chartBaseline = computed(() => {
  const value = Number(activeAccount.value?.initialCash)
  return Number.isFinite(value) && value > 0 ? value : null
})

// 圖表座標統一以「資產區間 ∪ 初始資金」計算，讓基準線永遠落在可視範圍內
const chartScale = computed(() => {
  const values = rangedEquityHistory.value.map((point) => Number(point.equity)).filter(Number.isFinite)
  if (!values.length) return null
  const pool = chartBaseline.value === null ? values : [...values, chartBaseline.value]
  const min = Math.min(...pool)
  const max = Math.max(...pool)
  return { min, max, range: max - min || 1 }
})

function chartY(value) {
  const scale = chartScale.value
  if (!scale) return 18
  return 36 - ((Number(value) - scale.min) / scale.range) * 30 - 3
}

const chartPoints = computed(() => {
  const history = rangedEquityHistory.value
  if (!history.length || !chartScale.value) return []
  const step = history.length > 1 ? 100 / (history.length - 1) : 0
  return history.map((point, index) => ({
    ...point,
    x: index * step,
    y: chartY(point.equity),
  }))
})

const chartBaselineY = computed(() => (chartBaseline.value === null ? null : chartY(chartBaseline.value)))

const equityAreaPath = computed(() => {
  if (!equityPath.value || !chartPoints.value.length) return ''
  const last = chartPoints.value[chartPoints.value.length - 1]
  return `${equityPath.value} L${last.x.toFixed(2)},36 L0,36 Z`
})

const hoveredChartPoint = computed(() => (
  chartHoverIndex.value === null ? null : chartPoints.value[chartHoverIndex.value] || null
))
const lastChartPoint = computed(() => chartPoints.value[chartPoints.value.length - 1] || null)

const equityChartSummary = computed(() => {
  if (!rangedEquityHistory.value.length) return null
  const first = rangedEquityHistory.value[0]
  const last = rangedEquityHistory.value[rangedEquityHistory.value.length - 1]
  const values = rangedEquityHistory.value.map((point) => Number(point.equity))
  const change = Number(last.equity) - Number(first.equity)
  return {
    firstDate: first.date,
    lastDate: last.date,
    latest: Number(last.equity),
    high: Math.max(...values),
    low: Math.min(...values),
    change,
    changePct: Number(first.equity) > 0 ? (change / Number(first.equity)) * 100 : null,
  }
})

const orderReview = computed(() => ({
  mode: tradeModeLabel[tradeMode.value] || tradeMode.value,
  action: tradeActionOptions.value.find((option) => option.value === orderSide.value)?.label || sideLabel[orderSide.value],
  symbol: String(orderSymbol.value || '').trim().toUpperCase(),
  quantity: Number(orderQuantity.value),
  type: orderTypeLabel[orderType.value] || orderType.value,
  amount: estimatedAmount.value,
  requiredCash: estimatedCredit.value?.value
    ?? (orderSide.value === 'buy' && estimatedAmount.value !== null
      ? estimatedAmount.value + (estimatedFee.value || 0)
      : estimatedAmount.value),
}))

function onChartPointerMove(event) {
  if (!chartPoints.value.length) return
  const rect = event.currentTarget.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  chartHoverIndex.value = Math.round(ratio * (chartPoints.value.length - 1))
}

function setPositionsView(view) {
  positionsView.value = view
  try { window.localStorage.setItem('paper_positions_view', view) } catch {}
}

function setDensity(value) {
  density.value = value
  try { window.localStorage.setItem('paper_density', value) } catch {}
}

const positionColumns = [
  { key: 'symbol', label: '股票', type: 'text' },
  { key: 'openedAt', label: '買進日期', type: 'text' },
  { key: 'quantity', label: '股數', type: 'num' },
  { key: 'avgCost', label: '平均成本', type: 'num' },
  { key: 'price', label: '最新收盤', type: 'num' },
  { key: 'marketValue', label: '市值', type: 'num' },
  { key: 'unrealizedPnl', label: '未實現損益', type: 'num' },
  { key: 'unrealizedPnlPct', label: '報酬率', type: 'num' },
]

const sortedPositions = computed(() => {
  const key = positionSortKey.value
  const dir = positionSortDir.value === 'asc' ? 1 : -1
  const column = positionColumns.find((item) => item.key === key)
  return [...positions.value].sort((a, b) => {
    if (column?.type === 'text') {
      return String(a[key] ?? '').localeCompare(String(b[key] ?? ''), 'zh-Hant') * dir
    }
    const av = Number(a[key])
    const bv = Number(b[key])
    if (!Number.isFinite(av) && !Number.isFinite(bv)) return 0
    if (!Number.isFinite(av)) return 1
    if (!Number.isFinite(bv)) return -1
    return (av - bv) * dir
  })
})

function toggleSort(key) {
  if (positionSortKey.value === key) {
    positionSortDir.value = positionSortDir.value === 'asc' ? 'desc' : 'asc'
    return
  }
  positionSortKey.value = key
  positionSortDir.value = positionColumns.find((item) => item.key === key)?.type === 'text' ? 'asc' : 'desc'
}

function sortState(key) {
  if (positionSortKey.value !== key) return 'none'
  return positionSortDir.value === 'asc' ? 'ascending' : 'descending'
}

function setLots(lots) {
  const value = Math.max(1, Math.floor(Number(lots) || 0))
  orderQuantity.value = value * 1000
}

function setLotRatio(ratio) {
  if (!maxLots.value) return
  setLots(Math.max(1, Math.floor(maxLots.value * ratio)))
}

async function loadAccounts() {
  if (!isAuthenticated.value) return
  loading.value = true
  errorMessage.value = ''
  try {
    accounts.value = await fetchPaperAccounts()
    writeDashboardCache('accounts', accounts.value)
    if (accounts.value.length && !accounts.value.some((a) => a.id === activeAccountId.value)) {
      activeAccountId.value = accounts.value[0].id
    }
    if (!accounts.value.length) {
      activeAccountId.value = null
      detail.value = null
      showCreateForm.value = true
    }
  } catch (e) {
    errorMessage.value = String(e?.message || '載入模擬帳戶失敗，請稍後再試')
    // API 失敗時仍露出建立表單，避免登入後整頁空白
    if (!accounts.value.length) {
      activeAccountId.value = null
      detail.value = null
      showCreateForm.value = true
    }
  } finally {
    loading.value = false
  }
}

async function loadDetail({ notifyFills = false } = {}) {
  if (!activeAccountId.value || refreshing.value) return
  refreshing.value = true
  try {
    // 詳情請求會先撮合掛單，因此委託／成交需在它完成後再查，避免拿到舊狀態。
    const d = await fetchPaperAccountDetail(activeAccountId.value)
    const o = d?.orders ?? []
    const t = d?.trades ?? []
    const s = d?.smartOrders ?? []
    detail.value = d
    orders.value = o
    trades.value = t
    smartOrders.value = s
    writeDashboardCache(`detail_${activeAccountId.value}`, d)
    const newestTradeId = t.reduce((max, trade) => Math.max(max, Number(trade.id) || 0), 0)
    if (notifyFills && tradeBaselineReady.value && newestTradeId > lastTradeId.value) {
      const newCount = t.filter((trade) => Number(trade.id) > lastTradeId.value).length
      noticeMessage.value = `${newCount} 筆委託已成交，帳戶資料已更新`
    }
    lastTradeId.value = newestTradeId
    tradeBaselineReady.value = true
  } catch (e) {
    errorMessage.value = '載入帳戶資料失敗'
  } finally {
    refreshing.value = false
  }
}

async function hydrateCachedDashboard() {
  const cachedAccounts = readDashboardCache('accounts')
  if (!cachedAccounts?.length) return
  accounts.value = cachedAccounts
  const storedAccountId = Number(sessionStorage.getItem(dashboardCacheKey('active_account')))
  activeAccountId.value = cachedAccounts.some((account) => account.id === storedAccountId)
    ? storedAccountId
    : cachedAccounts[0].id
  await nextTick()
  const cachedDetail = readDashboardCache(`detail_${activeAccountId.value}`)
  if (!cachedDetail) return
  detail.value = cachedDetail
  orders.value = cachedDetail.orders ?? []
  trades.value = cachedDetail.trades ?? []
  smartOrders.value = cachedDetail.smartOrders ?? []
}

async function loadCompetition() {
  if (competitionLoading.value) return
  competitionLoading.value = true
  try {
    const current = await fetchCurrentCompetition()
    competition.value = current
    const [ranking, myEntry] = await Promise.all([
      fetchCompetitionLeaderboard(current.season.slug),
      isAuthenticated.value ? fetchMyCompetitionEntry() : Promise.resolve(null),
    ])
    leaderboard.value = ranking.entries
    competition.value = {
      ...current,
      season: ranking.season || current.season,
      participantCount: ranking.participantCount,
    }
    competitionEntry.value = myEntry
  } catch (err) {
    errorMessage.value = String(err?.message || '本月競賽暫時無法載入，請稍後再試')
  } finally {
    competitionLoading.value = false
  }
}

async function openCompetition() {
  activeTab.value = 'competition'
  await loadCompetition()
}

function enterCompetitionAccount() {
  if (!competitionEntry.value?.accountId) return
  activeAccountId.value = Number(competitionEntry.value.accountId)
  activeTab.value = 'positions'
}

async function joinCompetition() {
  if (competitionJoining.value) return
  competitionJoining.value = true
  try {
    const resp = await joinCurrentCompetition(
      competitionName.value || user.value?.full_name || user.value?.username || '匿名參賽者'
    )
    await Promise.all([loadAccounts(), loadCompetition()])
    if (resp?.data?.accountId) activeAccountId.value = Number(resp.data.accountId)
    noticeMessage.value = resp?.message || '已加入本月競賽'
  } catch (err) {
    errorMessage.value = String(err?.message || '加入競賽失敗')
  } finally {
    competitionJoining.value = false
  }
}

function competitionRemainingText() {
  const end = new Date(competition.value?.season?.endsAt).getTime()
  if (!Number.isFinite(end)) return '--'
  const remaining = Math.max(0, end - Date.now())
  const days = Math.floor(remaining / 86400000)
  const hours = Math.floor((remaining % 86400000) / 3600000)
  return days > 0 ? `${days} 天 ${hours} 小時` : `${hours} 小時`
}

function clearSharePreview() {
  if (sharePreviewUrl.value) URL.revokeObjectURL(sharePreviewUrl.value)
  sharePreviewUrl.value = ''
  sharePreviewBlob = null
}

function closeShare() {
  shareOpen.value = false
  clearSharePreview()
}

async function openShare() {
  if (!activeAccountId.value || !summary.value) return
  shareName.value = user.value?.full_name || user.value?.username || '匿名投資人'
  shareInfo.value = null
  sharePerformance.value = null
  clearSharePreview()
  shareOpen.value = true
}

async function preparePerformanceShare() {
  if (shareBusy.value || !activeAccountId.value) return
  shareBusy.value = true
  try {
    const response = await createPerformanceShare(activeAccountId.value, shareName.value)
    const slug = response?.data?.slug
    const url = `${window.location.origin}/share/${slug}`
    const publicPerformance = await fetchPublicPerformance(slug)
    const blob = await createPerformanceCardBlob(publicPerformance, url)
    clearSharePreview()
    sharePreviewBlob = blob
    sharePreviewUrl.value = URL.createObjectURL(blob)
    shareInfo.value = { ...response.data, url }
    sharePerformance.value = publicPerformance
  } catch (err) {
    errorMessage.value = String(err?.message || '建立分享內容失敗')
  } finally {
    shareBusy.value = false
  }
}

async function sharePerformanceCard() {
  if (!sharePreviewBlob || !shareInfo.value || !sharePerformance.value) return
  try {
    const file = new File([sharePreviewBlob], 'quantgems-performance.png', { type: 'image/png' })
    if (navigator.share && navigator.canShare?.({ files: [file] })) {
      await navigator.share({
        title: `${sharePerformance.value.displayName} 的 QuantGems® 模擬績效`,
        text: `我的模擬交易報酬率 ${fmtPct(sharePerformance.value.returnPct)}`,
        url: shareInfo.value.url,
        files: [file],
      })
      return
    }
    downloadPerformanceCard(sharePreviewBlob)
    await navigator.clipboard?.writeText(shareInfo.value.url)
    noticeMessage.value = '績效圖片已下載，公開連結已複製'
  } catch (err) {
    if (err?.name !== 'AbortError') errorMessage.value = '分享失敗，請稍後再試'
  }
}

async function copyShareLink() {
  if (!shareInfo.value?.url) return
  try {
    await navigator.clipboard.writeText(shareInfo.value.url)
    noticeMessage.value = '公開績效連結已複製'
  } catch {
    errorMessage.value = '瀏覽器無法自動複製，請手動複製連結'
  }
}

async function revokeShare() {
  if (!activeAccountId.value || !window.confirm('確定撤銷這個公開績效連結嗎？')) return
  try {
    await revokePerformanceShare(activeAccountId.value)
    noticeMessage.value = '公開績效連結已撤銷'
    closeShare()
  } catch (err) {
    errorMessage.value = String(err?.message || '撤銷連結失敗')
  }
}

async function onCreateAccount() {
  if (creating.value) return
  creating.value = true
  errorMessage.value = ''
  try {
    const resp = await createPaperAccount({
      name: createName.value || '模擬帳戶',
      initialCash: Number(createCash.value) || 100000000,
    })
    if (resp?.success) {
      showCreateForm.value = false
      createName.value = ''
      await loadAccounts()
      if (resp.data?.id) activeAccountId.value = resp.data.id
      noticeMessage.value = '帳戶已建立'
    } else {
      errorMessage.value = resp?.message || '建立帳戶失敗'
    }
  } catch (e) {
    errorMessage.value = '建立帳戶失敗，請稍後再試'
  } finally {
    creating.value = false
  }
}

async function onResetAccount() {
  if (!activeAccountId.value) return
  if (!window.confirm('確定要重置帳戶嗎？所有持倉、委託與交易紀錄將被清除。')) return
  try {
    const resp = await resetPaperAccount(activeAccountId.value)
    if (resp?.success) {
      noticeMessage.value = '帳戶已重置'
      await Promise.all([loadAccounts(), loadDetail()])
    } else {
      errorMessage.value = resp?.message || '重置失敗'
    }
  } catch {
    errorMessage.value = '重置失敗，請稍後再試'
  }
}

async function onDeleteAccount() {
  if (!activeAccountId.value) return
  if (!window.confirm('確定要刪除此帳戶嗎？此動作無法復原。')) return
  try {
    const resp = await deletePaperAccount(activeAccountId.value)
    if (resp?.success) {
      activeAccountId.value = null
      detail.value = null
      await loadAccounts()
      noticeMessage.value = '帳戶已刪除'
    } else {
      errorMessage.value = resp?.message || '刪除失敗'
    }
  } catch {
    errorMessage.value = '刪除失敗，請稍後再試'
  }
}

async function onFetchQuote() {
  const symbol = String(orderSymbol.value || '').trim()
  if (!symbol) return
  quoteLoading.value = true
  quote.value = null
  try {
    quote.value = await fetchPaperQuote(symbol)
  } catch {
    quote.value = null
    errorMessage.value = `查無 ${symbol.toUpperCase()} 的報價`
  } finally {
    quoteLoading.value = false
  }
}

async function requestOrderReview() {
  const symbol = String(orderSymbol.value || '').trim()
  const qty = Number(orderQuantity.value)
  errorMessage.value = ''
  if (!symbol) {
    errorMessage.value = '請輸入股票代號'
    return
  }
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty) || qty % 1000 !== 0) {
    errorMessage.value = '台股整股交易需以 1,000 股為單位'
    return
  }
  if (orderType.value !== 'market' && !(Number(orderLimitPrice.value) > 0)) {
    errorMessage.value = '請輸入有效的委託價格'
    return
  }
  if (!quote.value || quote.value.symbol !== symbol.toUpperCase()) {
    await onFetchQuote()
    if (!quote.value) return
  }
  orderReviewOpen.value = true
}

async function confirmOrder() {
  orderReviewOpen.value = false
  await onSubmitOrder()
  if (!errorMessage.value) orderDrawerOpen.value = false
}

async function onSubmitOrder() {
  if (orderSubmitting.value || !activeAccountId.value) return
  errorMessage.value = ''
  noticeMessage.value = ''
  const symbol = String(orderSymbol.value || '').trim()
  if (!symbol) {
    errorMessage.value = '請輸入股票代號'
    return
  }
  const qty = Number(orderQuantity.value)
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty) || qty % 1000 !== 0) {
    errorMessage.value = '台股整股交易需以 1,000 股為單位'
    return
  }
  orderSubmitting.value = true
  try {
    const resp = await placePaperOrder(activeAccountId.value, {
      symbol,
      side: orderSide.value,
      tradeMode: tradeMode.value,
      orderType: orderType.value,
      quantity: qty,
      limitPrice: orderType.value === 'market' ? undefined : Number(orderLimitPrice.value),
      smartConfig: smartEnabled.value && isOpeningOrder.value
        ? {
            takeProfitPct: Number(smartTakeProfitPct.value) || undefined,
            stopLossPct: Number(smartStopLossPct.value) || undefined,
            trailPercent: Number(smartTrailPercent.value) || undefined,
          }
        : undefined,
    })
    if (resp?.success) {
      noticeMessage.value = resp.message || '委託已送出'
      await loadDetail()
    } else {
      errorMessage.value = resp?.message || '下單失敗'
    }
  } catch (e) {
    errorMessage.value = String(e?.message || '下單失敗，請稍後再試')
  } finally {
    orderSubmitting.value = false
  }
}

async function onCancelOrder(orderId) {
  try {
    const resp = await cancelPaperOrder(activeAccountId.value, orderId)
    if (resp?.success) {
      noticeMessage.value = '委託已取消'
      await loadDetail()
    } else {
      errorMessage.value = resp?.message || '取消失敗'
    }
  } catch {
    errorMessage.value = '取消失敗，請稍後再試'
  }
}

async function onCancelSmartOrder(smartOrderId) {
  try {
    const resp = await cancelPaperSmartOrder(activeAccountId.value, smartOrderId)
    if (resp?.success) {
      noticeMessage.value = '智慧單已取消'
      await loadDetail()
    }
  } catch (e) {
    errorMessage.value = String(e?.message || '取消智慧單失敗')
  }
}

function onOpenChart(symbol) {
  emit('open-chart', { symbol, name: symbol })
}

async function prepareQuickOrder(position, side, sellAll = false) {
  tradeMode.value = 'cash'
  orderSymbol.value = position.symbol
  orderSide.value = side
  orderType.value = 'market'
  orderLimitPrice.value = ''
  orderQuantity.value = sellAll ? Number(position.quantity) : 1000
  quote.value = position.price !== null
    ? { symbol: position.symbol, name: position.name, price: position.price, date: position.priceDate }
    : null
  if (window.matchMedia('(max-width: 760px)').matches) orderDrawerOpen.value = true
  await new Promise((resolve) => window.requestAnimationFrame(resolve))
  orderFormEl.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

async function prepareCreditClose(position) {
  tradeMode.value = position.mode
  orderSymbol.value = position.symbol
  orderSide.value = position.mode === 'short' ? 'buy' : 'sell'
  orderType.value = 'market'
  orderLimitPrice.value = ''
  orderQuantity.value = Number(position.quantity)
  smartEnabled.value = false
  quote.value = position.price !== null
    ? { symbol: position.symbol, name: position.name, price: position.price, date: position.priceDate }
    : null
  if (window.matchMedia('(max-width: 760px)').matches) orderDrawerOpen.value = true
  await new Promise((resolve) => window.requestAnimationFrame(resolve))
  orderFormEl.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function openOrderDrawer() {
  orderDrawerOpen.value = true
}

function closeOverlays() {
  orderReviewOpen.value = false
  orderDrawerOpen.value = false
  if (shareOpen.value) closeShare()
}

function onEscape(event) {
  if (event.key === 'Escape') closeOverlays()
}

function closeOrderReview() {
  orderReviewOpen.value = false
}

function onOrderReviewKeydown(event) {
  if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault()
    if (!orderSubmitting.value) confirmOrder()
    return
  }
  if (event.key !== 'Tab') return
  const dialog = orderReviewDialog.value
  const focusable = dialog
    ? [...dialog.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')]
    : []
  if (!focusable.length) {
    event.preventDefault()
    dialog?.focus()
    return
  }
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function startAutoRefresh() {
  window.clearInterval(refreshTimer)
  refreshTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && isAuthenticated.value && activeAccountId.value) {
      loadDetail({ notifyFills: true })
    }
  }, 30000)
}

watch(activeAccountId, (accountId) => {
  if (accountId) {
    try { sessionStorage.setItem(dashboardCacheKey('active_account'), String(accountId)) } catch {}
  }
  detail.value = null
  orders.value = []
  trades.value = []
  smartOrders.value = []
  tradeBaselineReady.value = false
  lastTradeId.value = 0
  loadDetail()
})

watch(orderReviewOpen, async (isOpen) => {
  if (isOpen) {
    orderReviewReturnFocus = document.activeElement
    await nextTick()
    orderReviewDialog.value?.focus()
    return
  }
  await nextTick()
  if (orderReviewReturnFocus instanceof HTMLElement) orderReviewReturnFocus.focus()
  orderReviewReturnFocus = null
})

watch(tradeMode, (mode) => {
  orderSide.value = mode === 'short' ? 'sell' : 'buy'
  if (!isOpeningOrder.value) smartEnabled.value = false
})

watch(orderSide, () => {
  if (!isOpeningOrder.value) smartEnabled.value = false
})

watch(noticeMessage, (val) => {
  if (val) window.setTimeout(() => { noticeMessage.value = '' }, 4000)
})

watch(errorMessage, (val) => {
  if (val) window.setTimeout(() => {
    if (errorMessage.value === val) errorMessage.value = ''
  }, 6000)
})

// Google 登入是非同步完成；掛載時可能尚未登入，需在登入後再載入
watch(
  isAuthenticated,
  async (ok) => {
    if (!ok) {
      accounts.value = []
      activeAccountId.value = null
      detail.value = null
      competitionEntry.value = null
      showCreateForm.value = false
      return
    }
    await hydrateCachedDashboard()
    await loadAccounts()
    if (new URLSearchParams(window.location.search).get('competition') === '1') {
      await openCompetition()
    }
  },
  { immediate: true }
)

onMounted(() => {
  startAutoRefresh()
  window.addEventListener('keydown', onEscape)
})

onUnmounted(() => {
  window.clearInterval(refreshTimer)
  window.removeEventListener('keydown', onEscape)
  clearSharePreview()
})
</script>

<template>
  <section class="paper-trading" :class="`density-${density}`">
    <header class="pt-header">
      <div class="pt-heading">
        <h2 class="pt-title">模擬交易</h2>
        <p class="pt-subtitle">以每日收盤價撮合的虛擬資金交易練習，含手續費 0.1425% 與證交稅 0.3% 模擬。不涉及真實金錢，僅供學習參考。</p>
      </div>
      <div v-if="isAuthenticated && accounts.length" class="pt-header-actions">
        <button
          type="button"
          class="pt-btn competition-cta"
          :class="{ active: activeTab === 'competition' }"
          @click="openCompetition"
        >本月競賽</button>
        <button v-if="activeAccount && summary" type="button" class="pt-btn primary" @click="openShare">分享績效</button>
        <button type="button" class="pt-btn ghost" @click="showCreateForm = !showCreateForm">＋ 新增帳戶</button>
        <button v-if="!activeAccount?.competition" type="button" class="pt-btn ghost" @click="onResetAccount">重置帳戶</button>
        <button v-if="!activeAccount?.competition" type="button" class="pt-btn danger" @click="onDeleteAccount">刪除帳戶</button>
      </div>
    </header>

    <div v-if="!isAuthenticated" class="pt-login-hint">
      <p>使用 QuantGems® 主站同一套 Google 帳號登入後，即可建立模擬帳戶練習台股交易。</p>
      <button type="button" class="pt-btn google" @click="emit('show-login')">
        <svg class="pt-g-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
          <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
          <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
          <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
        </svg>
        Google 登入
      </button>
    </div>

    <template v-else>
      <div class="pt-toast-stack" aria-live="polite">
        <Transition name="toast">
          <div v-if="errorMessage" class="pt-alert error">
            <span class="pt-toast-icon">!</span>
            <span>{{ errorMessage }}</span>
            <button type="button" aria-label="關閉錯誤訊息" @click="errorMessage = ''">×</button>
            <i></i>
          </div>
        </Transition>
        <Transition name="toast">
          <div v-if="noticeMessage" class="pt-alert notice">
            <span class="pt-toast-icon">✓</span>
            <span>{{ noticeMessage }}</span>
            <button type="button" aria-label="關閉通知" @click="noticeMessage = ''">×</button>
            <i></i>
          </div>
        </Transition>
      </div>

      <div v-if="accounts.length > 1 && activeTab !== 'competition'" class="pt-account-tabs">
        <span class="pt-account-label">交易帳戶</span>
        <button
          v-for="account in accounts"
          :key="account.id"
          type="button"
          class="pt-account-tab"
          :class="{ active: account.id === activeAccountId }"
          @click="activeAccountId = account.id"
        >
          <span v-if="account.competition" class="pt-account-competition-dot" aria-label="競賽帳戶">◆</span>
          {{ account.name }}
        </button>
      </div>

      <div v-if="showCreateForm && activeTab !== 'competition'" class="pt-card pt-create-form">
        <h3>建立模擬帳戶</h3>
        <div class="pt-form-row">
          <label>
            帳戶名稱
            <input v-model="createName" type="text" maxlength="60" placeholder="模擬帳戶" />
          </label>
          <label>
            初始資金（10 萬 ~ 1 億）
            <input v-model.number="createCash" type="number" min="100000" max="100000000" step="100000" />
          </label>
          <button type="button" class="pt-btn primary" :disabled="creating" @click="onCreateAccount">
            {{ creating ? '建立中…' : '建立帳戶' }}
          </button>
        </div>
      </div>

      <section v-if="!activeAccount && activeTab !== 'competition'" class="pt-card pt-first-competition">
        <div>
          <span class="pt-section-kicker">Monthly challenge</span>
          <h3>或直接加入本月模擬投資賽</h3>
          <p>系統會建立統一 1,000 萬的專用帳戶，不需要先建立一般帳戶。</p>
        </div>
        <button type="button" class="pt-btn primary" @click="openCompetition">
          {{ competitionLoading ? '競賽載入中…' : '查看本月競賽' }}
        </button>
      </section>

      <section v-if="activeTab === 'competition'" class="pt-competition-section pt-competition-page">
        <div v-if="competitionLoading && !competition" class="pt-card pt-empty" role="status">本月競賽載入中…</div>
        <template v-else-if="competition">
          <div class="pt-competition-page-nav">
            <button v-if="activeAccount" type="button" class="pt-btn ghost" @click="activeTab = 'positions'">← 返回交易工作台</button>
          </div>
          <div class="pt-competition-hero">
            <div>
              <span class="pt-section-kicker">Monthly challenge</span>
              <h3>{{ competition.season.title }}</h3>
              <p>每位參賽者使用統一 1,000 萬虛擬資金，依總報酬率排名。</p>
            </div>
            <dl>
              <div><dt>剩餘時間</dt><dd>{{ competitionRemainingText() }}</dd></div>
              <div><dt>參賽人數</dt><dd>{{ fmtMoney(competition.participantCount) }} 人</dd></div>
              <div><dt>取得名次</dt><dd>至少 {{ competition.season.minimumTrades }} 筆成交</dd></div>
            </dl>
          </div>

          <div v-if="!competitionEntry" class="pt-card pt-competition-join">
            <div>
              <span class="pt-section-kicker">公平起跑</span>
              <h3>建立本月專用競賽帳戶</h3>
              <p>競賽帳戶無法重置或刪除，賽季結束後會自動鎖定並保留成績。</p>
            </div>
            <label>
              排行榜暱稱
              <input v-model="competitionName" type="text" maxlength="24" :placeholder="user?.full_name || user?.username || '匿名參賽者'" />
            </label>
            <button type="button" class="pt-btn primary" :disabled="competitionJoining" @click="joinCompetition">
              {{ competitionJoining ? '建立中…' : '以 1,000 萬加入競賽' }}
            </button>
          </div>

          <div v-else class="pt-competition-status">
            <div>
              <span>我的目前名次</span>
              <strong>{{ competitionEntry.rank ? `第 ${competitionEntry.rank} 名` : '資格累積中' }}</strong>
            </div>
            <div>
              <span>目前報酬</span>
              <strong :class="pnlClass(competitionEntry.returnPct)">{{ fmtPct(competitionEntry.returnPct) }}</strong>
            </div>
            <div>
              <span>成交進度</span>
              <strong>{{ competitionEntry.tradeCount }} / {{ competition.season.minimumTrades }} 筆</strong>
            </div>
            <button type="button" class="pt-btn primary" @click="enterCompetitionAccount">進入競賽帳戶</button>
          </div>

          <div class="pt-card pt-table-wrap">
            <div class="pt-content-toolbar">
              <div>
                <span class="pt-section-kicker">Leaderboard</span>
                <strong>本月排行榜</strong>
              </div>
              <span class="pt-board-rules">未滿 {{ competition.season.minimumTrades }} 筆成交暫不列名次</span>
            </div>
            <div v-if="leaderboard.length" class="pt-table-scroll">
              <table class="pt-table">
                <thead>
                  <tr>
                    <th>名次</th>
                    <th>參賽者</th>
                    <th class="num">報酬率</th>
                    <th class="num">最大回撤</th>
                    <th class="num">總資產</th>
                    <th class="num">成交筆數</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in leaderboard" :key="row.entryId" :class="{ 'my-entry': row.entryId === competitionEntry?.entryId }">
                    <td>{{ row.rank || '—' }}</td>
                    <td>{{ row.displayName }}</td>
                    <td class="num" :class="pnlClass(row.returnPct)">{{ fmtPct(row.returnPct) }}</td>
                    <td class="num" :class="pnlClass(row.maxDrawdownPct)">{{ fmtPct(row.maxDrawdownPct) }}</td>
                    <td class="num">{{ fmtMoney(row.equity) }}</td>
                    <td class="num">{{ fmtMoney(row.tradeCount) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="pt-empty">成為本月第一位參賽者。</p>
          </div>
        </template>
      </section>

      <template v-if="activeAccount && summary && activeTab !== 'competition'">
        <div v-if="summary.maintenanceStatus === 'warning'" class="pt-risk-banner warning" role="status">
          整戶維持率 {{ fmtPct(summary.maintenancePct) }} 低於 130%，請補充資金或降低信用部位。
        </div>
        <div v-else-if="summary.maintenanceStatus === 'liquidation'" class="pt-risk-banner danger" role="alert">
          整戶維持率 {{ fmtPct(summary.maintenancePct) }} 低於 120%，系統將以最新收盤價強制平倉。
        </div>

        <div class="pt-workspace-grid">
          <div class="pt-overview-column" :class="{ refreshing }">
            <div class="pt-account-hero">
              <div class="pt-hero-balance">
                <span class="pt-section-kicker">{{ activeAccount.name }}</span>
                <span v-if="activeAccount.competition" class="pt-competition-account-badge">
                  本月競賽帳戶・{{ activeAccount.competition.active ? '進行中' : '已結束' }}
                </span>
                <span class="label">投資組合總資產</span>
                <strong class="hero-value">NT$ {{ fmtMoney(summary.equity) }}</strong>
                <div class="pt-hero-performance">
                  <span :class="pnlClass(summary.returnPct)">{{ fmtPct(summary.returnPct) }} 總報酬</span>
                  <span :class="pnlClass(summary.dailyPnl)">今日 {{ fmtSigned(summary.dailyPnl) }}</span>
                </div>
              </div>
              <div class="pt-hero-chart">
                <div v-if="hoveredChartPoint" class="pt-chart-tooltip">
                  <span>{{ hoveredChartPoint.date }}</span>
                  <strong>NT$ {{ fmtMoney(hoveredChartPoint.equity) }}</strong>
                </div>
                <svg
                  v-if="equityPath"
                  viewBox="0 0 100 36"
                  preserveAspectRatio="none"
                  role="img"
                  aria-label="資產曲線"
                  @pointermove="onChartPointerMove"
                  @pointerleave="chartHoverIndex = null"
                >
                  <defs>
                    <linearGradient id="equityArea" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stop-color="#38bdf8" stop-opacity=".32" />
                      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
                    </linearGradient>
                  </defs>
                  <path :d="equityAreaPath" fill="url(#equityArea)" />
                  <path :d="equityPath" fill="none" stroke="#67e8f9" stroke-width="1.25" stroke-linecap="round" />
                  <circle
                    v-if="hoveredChartPoint"
                    :cx="hoveredChartPoint.x"
                    :cy="hoveredChartPoint.y"
                    r="1.7"
                    fill="#ecfeff"
                    stroke="#0891b2"
                    stroke-width=".8"
                  />
                </svg>
                <span v-else class="sub">完成交易後將建立資產曲線</span>
              </div>
            </div>
            <div class="pt-summary-grid" aria-label="帳戶核心指標">
              <div class="pt-summary-card">
                <span class="label">可用現金</span>
                <strong class="value">{{ fmtMoney(summary.cash) }}</strong>
                <span class="sub">委託保留 {{ fmtMoney(summary.reservedCash) }}</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">持倉市值</span>
                <strong class="value">{{ fmtMoney(summary.marketValue) }}</strong>
                <span class="sub">{{ positions.length }} 檔現股・{{ creditPositions.length }} 筆信用</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">未實現損益</span>
                <strong class="value" :class="pnlClass(summary.unrealizedPnl)">{{ fmtSigned(summary.unrealizedPnl) }}</strong>
                <span class="sub">依最新收盤價</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">已實現損益</span>
                <strong class="value" :class="pnlClass(summary.realizedPnl)">{{ fmtSigned(summary.realizedPnl) }}</strong>
                <span class="sub">累計費用 {{ fmtMoney(summary.totalFee + summary.totalTax) }}</span>
              </div>
            </div>

            <button
              type="button"
              class="pt-metrics-toggle"
              :class="{ open: showMoreMetrics }"
              :aria-expanded="showMoreMetrics"
              aria-controls="pt-secondary-metrics"
              @click="showMoreMetrics = !showMoreMetrics"
            >
              <span>{{ showMoreMetrics ? '收合進階指標' : '展開進階指標' }}</span>
              <small>今日損益・勝率・最大回撤{{ creditPositions.length ? '・信用風險' : '' }}</small>
              <i aria-hidden="true"></i>
            </button>

            <div
              v-show="showMoreMetrics"
              id="pt-secondary-metrics"
              class="pt-summary-grid secondary"
              aria-label="帳戶進階指標"
            >
              <div class="pt-summary-card">
                <span class="label">今日損益</span>
                <strong class="value" :class="pnlClass(summary.dailyPnl)">{{ fmtSigned(summary.dailyPnl) }}</strong>
                <span class="sub">{{ fmtPct(summary.dailyPnlPct) }}</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">交易勝率</span>
                <strong class="value">{{ fmtPct(summary.winRatePct) }}</strong>
                <span class="sub">{{ summary.winningTrades }} 勝／{{ summary.closedTrades }} 筆已平倉</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">最大回撤</span>
                <strong class="value" :class="pnlClass(summary.maxDrawdownPct)">{{ fmtPct(summary.maxDrawdownPct) }}</strong>
                <span class="sub">依最近 365 日資產曲線</span>
              </div>
              <div class="pt-summary-card">
                <span class="label">初始資金</span>
                <strong class="value">{{ fmtMoney(activeAccount.initialCash) }}</strong>
                <span class="sub">總報酬 {{ fmtPct(summary.returnPct) }}</span>
              </div>
              <div v-if="creditPositions.length" class="pt-summary-card credit">
                <span class="label">信用交易淨值</span>
                <strong class="value">{{ fmtMoney(summary.creditNetValue) }}</strong>
                <span class="sub">融資餘額 {{ fmtMoney(summary.marginDebt) }}</span>
              </div>
              <div v-if="creditPositions.length" class="pt-summary-card credit">
                <span class="label">整戶維持率</span>
                <strong
                  class="value"
                  :class="{ up: summary.maintenanceStatus === 'healthy', down: summary.maintenanceStatus !== 'healthy' }"
                >{{ fmtPct(summary.maintenancePct) }}</strong>
                <span class="sub">130% 警示・120% 強制平倉</span>
              </div>
            </div>
          </div>

        <div
          ref="orderFormEl"
          class="pt-card pt-order-form"
          :class="{ 'mobile-open': orderDrawerOpen }"
        >
          <div class="pt-card-title-row">
            <div>
              <span class="pt-section-kicker">交易委託</span>
              <h3>建立委託</h3>
            </div>
            <div class="pt-order-head-actions">
              <span class="pt-refresh-status">{{ refreshing ? '更新中…' : '30 秒自動更新' }}</span>
              <button type="button" class="pt-drawer-close" aria-label="關閉下單面板" @click="orderDrawerOpen = false">×</button>
            </div>
          </div>
          <div class="pt-form-row">
            <label>
              交易模式
              <select v-model="tradeMode">
                <option value="cash">現股</option>
                <option value="margin">融資</option>
                <option value="short">融券</option>
              </select>
            </label>
            <label>
              股票代號
              <div class="pt-symbol-input">
                <input
                  v-model="orderSymbol"
                  type="text"
                  maxlength="12"
                  placeholder="例：2330"
                  @keyup.enter="onFetchQuote"
                />
                <button type="button" class="pt-btn ghost small" :disabled="quoteLoading" @click="onFetchQuote">
                  {{ quoteLoading ? '查詢中…' : '查報價' }}
                </button>
              </div>
            </label>
            <label>
              方向
              <select v-model="orderSide">
                <option v-for="option in tradeActionOptions" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </label>
            <label>
              委託類型
              <select v-model="orderType">
                <option value="market">市價（最新收盤價）</option>
                <option value="limit">限價（收盤觸價）</option>
                <option value="stop_loss" :disabled="orderSide !== 'sell'">停損（收盤觸價賣出）</option>
              </select>
            </label>
            <label>
              股數（整張）
              <input
                v-model.number="orderQuantity"
                type="number"
                min="1000"
                step="1000"
                @keyup.enter="requestOrderReview"
              />
            </label>
            <label v-if="orderType !== 'market'">
              {{ orderType === 'stop_loss' ? '停損價' : '委託價' }}
              <input
                v-model.number="orderLimitPrice"
                type="number"
                min="0.01"
                step="0.05"
                @keyup.enter="requestOrderReview"
              />
            </label>
          </div>

          <div class="pt-lot-row">
            <span class="pt-lot-caption">快速張數</span>
            <div class="pt-lot-chips" role="group" aria-label="快速選擇委託張數">
              <button
                v-for="lot in [1, 5, 10, 20]"
                :key="`lot-${lot}`"
                type="button"
                class="pt-chip"
                :class="{ active: orderLots === lot }"
                @click="setLots(lot)"
              >{{ lot }} 張</button>
              <button
                v-for="ratio in [0.25, 0.5, 1]"
                :key="`ratio-${ratio}`"
                type="button"
                class="pt-chip ratio"
                :disabled="!maxLots"
                @click="setLotRatio(ratio)"
              >{{ ratio === 1 ? '全部' : `${ratio * 100}%` }}</button>
            </div>
            <span v-if="maxLots !== null" class="pt-lot-hint">
              {{ isOpeningOrder ? '可用資金上限' : '可平倉' }} {{ fmtMoney(maxLots) }} 張
            </span>
            <span v-else class="pt-lot-hint muted">查詢報價後可估算上限</span>
          </div>

          <div class="pt-order-meta">
            <span v-if="quote">
              {{ quote.symbol }} {{ quote.name }} 最新收盤 <strong>{{ fmtMoney(quote.price, 2) }}</strong>（{{ String(quote.date).slice(0, 10) }}）
            </span>
            <span v-if="estimatedCredit" class="pt-credit-estimate">
              {{ estimatedCredit.label }} <strong>{{ fmtMoney(estimatedCredit.value) }}</strong>
              （{{ estimatedCredit.detail }}）
            </span>
          </div>

          <dl v-if="estimatedAmount !== null" class="pt-cost-preview">
            <div>
              <dt>成交金額</dt>
              <dd>{{ fmtMoney(estimatedAmount) }}</dd>
            </div>
            <div>
              <dt>手續費</dt>
              <dd>{{ fmtMoney(estimatedFee) }}</dd>
            </div>
            <div v-if="estimatedTax">
              <dt>交易稅</dt>
              <dd>{{ fmtMoney(estimatedTax) }}</dd>
            </div>
            <div class="total">
              <dt>{{ orderSide === 'buy' && tradeMode !== 'short' ? '預估支出' : '預估收入' }}</dt>
              <dd>{{ fmtMoney(estimatedTotalCost) }}</dd>
            </div>
            <div v-if="cashAfterOrder !== null">
              <dt>成交後現金</dt>
              <dd :class="{ down: cashAfterOrder < 0 }">{{ fmtMoney(cashAfterOrder) }}</dd>
            </div>
          </dl>

          <ul v-if="orderIssues.length" class="pt-order-issues" aria-live="polite">
            <li v-for="issue in orderIssues" :key="issue">{{ issue }}</li>
          </ul>

          <button
            type="button"
            class="pt-btn pt-order-submit"
            :class="orderSide === 'buy' ? 'buy' : 'sell'"
            :disabled="orderSubmitting || !orderReady"
            @click="requestOrderReview"
          >{{ orderSubmitting ? '送出中…' : `預覽${orderSide === 'buy' ? '買進' : '賣出'}委託` }}</button>
          <p class="pt-order-shortcut">在股數或價格欄位按 Enter 可直接預覽委託，Esc 可關閉視窗。</p>
          <div v-if="isOpeningOrder" class="pt-smart-panel" :class="{ enabled: smartEnabled }">
            <label class="pt-smart-toggle">
              <input v-model="smartEnabled" type="checkbox" />
              <span>
                <strong>成交後啟用智慧單</strong>
                <small>停利、停損與移動停損採二擇一機制，任一條件觸發後即平倉。</small>
              </span>
            </label>
            <div v-if="smartEnabled" class="pt-smart-fields">
              <label>
                停利幅度
                <span><input v-model.number="smartTakeProfitPct" type="number" min="0.1" max="100" step="0.5" /> %</span>
              </label>
              <label>
                停損幅度
                <span><input v-model.number="smartStopLossPct" type="number" min="0.1" max="100" step="0.5" /> %</span>
              </label>
              <label>
                移動停損
                <span><input v-model.number="smartTrailPercent" type="number" min="0.1" max="50" step="0.5" placeholder="不啟用" /> %</span>
              </label>
            </div>
          </div>
          <p v-if="tradeMode !== 'cash'" class="pt-credit-rule-note">
            模擬規則：所有股票皆開放信用交易；融資自備 40%、年息 6.45%，融券保證金 90%、融券費 0.08%，期限 180 日。
          </p>
        </div>
        </div>

        <section class="pt-card pt-equity-chart-card" aria-labelledby="equity-chart-title">
          <header class="pt-equity-chart-header">
            <div>
              <span class="pt-section-kicker">資產追蹤</span>
              <h3 id="equity-chart-title">資產曲線</h3>
            </div>
            <div class="pt-equity-chart-tools">
              <div class="pt-range-switch" role="group" aria-label="資產曲線期間">
                <button
                  v-for="option in chartRangeOptions"
                  :key="option.value"
                  type="button"
                  :class="{ active: chartRange === option.value }"
                  :aria-pressed="chartRange === option.value"
                  @click="chartRange = option.value"
                >{{ option.label }}</button>
              </div>
              <div v-if="equityChartSummary" class="pt-equity-chart-stats">
                <span>
                  目前資產
                  <strong>NT$ {{ fmtMoney(equityChartSummary.latest) }}</strong>
                </span>
                <span>
                  區間損益
                  <strong :class="pnlClass(equityChartSummary.change)">
                    {{ fmtSigned(equityChartSummary.change) }}（{{ fmtPct(equityChartSummary.changePct) }}）
                  </strong>
                </span>
                <span>
                  區間高低
                  <strong>{{ fmtMoney(equityChartSummary.high) }} / {{ fmtMoney(equityChartSummary.low) }}</strong>
                </span>
              </div>
            </div>
          </header>
          <div v-if="equityPath && equityChartSummary" class="pt-equity-visual">
            <div class="pt-equity-axis" aria-hidden="true">
              <span>{{ fmtMoney(equityChartSummary.high) }}</span>
              <span>{{ fmtMoney((equityChartSummary.high + equityChartSummary.low) / 2) }}</span>
              <span>{{ fmtMoney(equityChartSummary.low) }}</span>
            </div>
            <div class="pt-equity-plot">
              <div v-if="hoveredChartPoint" class="pt-chart-tooltip">
                <span>{{ hoveredChartPoint.date }}</span>
                <strong>NT$ {{ fmtMoney(hoveredChartPoint.equity) }}</strong>
              </div>
              <svg
                viewBox="0 0 100 36"
                preserveAspectRatio="none"
                role="img"
                :aria-label="`從 ${equityChartSummary.firstDate} 到 ${equityChartSummary.lastDate} 的資產曲線，目前資產 ${fmtMoney(equityChartSummary.latest)} 元`"
                @pointermove="onChartPointerMove"
                @pointerleave="chartHoverIndex = null"
              >
                <defs>
                  <linearGradient id="equityAreaLarge" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#38bdf8" stop-opacity=".38" />
                    <stop offset="100%" stop-color="#38bdf8" stop-opacity=".015" />
                  </linearGradient>
                  <linearGradient id="equityStrokeLarge" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stop-color="#22d3ee" />
                    <stop offset="55%" stop-color="#60a5fa" />
                    <stop offset="100%" stop-color="#a78bfa" />
                  </linearGradient>
                </defs>
                <g class="pt-equity-grid-lines">
                  <line x1="0" y1="3" x2="100" y2="3" />
                  <line x1="0" y1="18" x2="100" y2="18" />
                  <line x1="0" y1="33" x2="100" y2="33" />
                </g>
                <path :d="equityAreaPath" fill="url(#equityAreaLarge)" />
                <line
                  v-if="chartBaselineY !== null"
                  class="pt-equity-baseline"
                  x1="0"
                  :y1="chartBaselineY"
                  x2="100"
                  :y2="chartBaselineY"
                />
                <path :d="equityPath" fill="none" stroke="url(#equityStrokeLarge)" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" />
                <circle
                  v-if="lastChartPoint"
                  :cx="lastChartPoint.x"
                  :cy="lastChartPoint.y"
                  r="1.45"
                  fill="#e0f2fe"
                  stroke="#38bdf8"
                  stroke-width=".8"
                />
                <circle
                  v-if="hoveredChartPoint"
                  :cx="hoveredChartPoint.x"
                  :cy="hoveredChartPoint.y"
                  r="1.8"
                  fill="#fff"
                  stroke="#0891b2"
                  stroke-width=".8"
                />
              </svg>
              <div class="pt-equity-dates" aria-hidden="true">
                <span>{{ equityChartSummary.firstDate }}</span>
                <span>{{ equityChartSummary.lastDate }}</span>
              </div>
            </div>
          </div>
          <p v-if="equityPath && chartBaseline !== null" class="pt-equity-legend">
            <span class="pt-legend-line" aria-hidden="true"></span>
            虛線為初始資金 {{ fmtMoney(chartBaseline) }} 元的損益平衡基準
          </p>
          <div v-else class="pt-equity-empty">
            <span class="pt-loading-orbit" aria-hidden="true"></span>
            <strong>資產曲線準備中</strong>
            <small>完成第一筆交易後，系統將每日記錄資產變化。</small>
          </div>
        </section>

        <div class="pt-tabbar">
          <div class="pt-tabs" role="group" aria-label="交易資料分頁">
            <button type="button" class="pt-tab" :aria-pressed="activeTab === 'positions'" :class="{ active: activeTab === 'positions' }" @click="activeTab = 'positions'">持倉 <b>{{ positions.length + creditPositions.length }}</b></button>
            <button type="button" class="pt-tab" :aria-pressed="activeTab === 'orders'" :class="{ active: activeTab === 'orders' }" @click="activeTab = 'orders'">委託 <b>{{ pendingOrders.length }}</b></button>
            <button type="button" class="pt-tab" :aria-pressed="activeTab === 'trades'" :class="{ active: activeTab === 'trades' }" @click="activeTab = 'trades'">成交</button>
            <button type="button" class="pt-tab" :aria-pressed="activeTab === 'credit'" :class="{ active: activeTab === 'credit' }" @click="activeTab = 'credit'">信用部位 <b>{{ creditPositions.length }}</b></button>
            <button type="button" class="pt-tab" :aria-pressed="activeTab === 'smart'" :class="{ active: activeTab === 'smart' }" @click="activeTab = 'smart'">智慧單 <b>{{ activeSmartOrders.length }}</b></button>
          </div>
          <div class="pt-view-toggle pt-density-toggle" role="group" aria-label="列表顯示密度">
            <button type="button" :class="{ active: density === 'compact' }" @click="setDensity('compact')">緊湊</button>
            <button type="button" :class="{ active: density === 'cozy' }" @click="setDensity('cozy')">舒適</button>
          </div>
        </div>

        <div v-if="activeTab === 'positions'" class="pt-card pt-table-wrap pt-positions-table-card">
          <div class="pt-content-toolbar">
            <div>
              <span class="pt-section-kicker">投資組合</span>
              <strong>全部持倉</strong>
            </div>
            <div class="pt-view-toggle" aria-label="持倉顯示方式">
              <button type="button" :class="{ active: positionsView === 'table' }" @click="setPositionsView('table')">表格</button>
              <button type="button" :class="{ active: positionsView === 'cards' }" @click="setPositionsView('cards')">卡片</button>
            </div>
          </div>
          <div v-if="positions.length && positionsView === 'table'" class="pt-table-scroll pt-desktop-table">
          <table class="pt-table sortable">
            <thead>
              <tr>
                <th
                  v-for="column in positionColumns"
                  :key="column.key"
                  :class="[column.type === 'num' ? 'num' : '', 'sortable-th', { sorted: positionSortKey === column.key }]"
                  :aria-sort="sortState(column.key)"
                >
                  <button type="button" @click="toggleSort(column.key)">
                    {{ column.label }}
                    <span class="pt-sort-icon" aria-hidden="true">{{ positionSortKey === column.key ? (positionSortDir === 'asc' ? '▲' : '▼') : '⇅' }}</span>
                  </button>
                </th>
                <th>快捷交易</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="pos in sortedPositions" :key="pos.symbol">
                <td>
                  <button type="button" class="pt-symbol-link" @click="onOpenChart(pos.symbol)">
                    {{ pos.symbol }}<span v-if="pos.name" class="pt-symbol-name">{{ pos.name }}</span>
                  </button>
                </td>
                <td>{{ fmtDateOnly(pos.openedAt) }}</td>
                <td class="num">{{ fmtMoney(pos.quantity) }}</td>
                <td class="num">{{ fmtMoney(pos.avgCost, 2) }}</td>
                <td class="num">{{ pos.price !== null ? fmtMoney(pos.price, 2) : '--' }}</td>
                <td class="num">{{ pos.marketValue !== null ? fmtMoney(pos.marketValue) : '--' }}</td>
                <td class="num" :class="pnlClass(pos.unrealizedPnl)">{{ fmtSigned(pos.unrealizedPnl) }}</td>
                <td class="num" :class="pnlClass(pos.unrealizedPnlPct)">{{ fmtPct(pos.unrealizedPnlPct) }}</td>
                <td>
                  <div class="pt-quick-actions">
                    <button type="button" class="pt-btn buy small" @click="prepareQuickOrder(pos, 'buy')">加碼 1 張</button>
                    <button type="button" class="pt-btn sell small" @click="prepareQuickOrder(pos, 'sell', true)">全部賣出</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
          <div
            v-if="positions.length"
            class="pt-mobile-positions"
            :class="{ 'desktop-visible': positionsView === 'cards' }"
          >
            <article v-for="pos in sortedPositions" :key="`mobile-${pos.symbol}`" class="pt-position-card">
              <div class="pt-position-head">
                <button type="button" class="pt-symbol-link" @click="onOpenChart(pos.symbol)">
                  {{ pos.symbol }}
                  <span v-if="pos.name" class="pt-symbol-name">{{ pos.name }}</span>
                </button>
                <strong :class="pnlClass(pos.unrealizedPnlPct)">{{ fmtPct(pos.unrealizedPnlPct) }}</strong>
              </div>
              <div class="pt-position-value">
                <span>市值</span>
                <strong>{{ pos.marketValue !== null ? fmtMoney(pos.marketValue) : '--' }}</strong>
              </div>
              <dl class="pt-position-metrics">
                <div>
                  <dt>買進日期</dt>
                  <dd>{{ fmtDateOnly(pos.openedAt) }}</dd>
                </div>
                <div>
                  <dt>持有股數</dt>
                  <dd>{{ fmtMoney(pos.quantity) }}</dd>
                </div>
                <div>
                  <dt>平均成本</dt>
                  <dd>{{ fmtMoney(pos.avgCost, 2) }}</dd>
                </div>
                <div>
                  <dt>最新收盤</dt>
                  <dd>{{ pos.price !== null ? fmtMoney(pos.price, 2) : '--' }}</dd>
                </div>
                <div>
                  <dt>未實現損益</dt>
                  <dd :class="pnlClass(pos.unrealizedPnl)">{{ fmtSigned(pos.unrealizedPnl) }}</dd>
                </div>
              </dl>
              <div class="pt-quick-actions">
                <button type="button" class="pt-btn buy small" @click="prepareQuickOrder(pos, 'buy')">加碼 1 張</button>
                <button type="button" class="pt-btn sell small" @click="prepareQuickOrder(pos, 'sell', true)">全部賣出</button>
              </div>
            </article>
          </div>
          <section v-if="creditPositions.length" class="pt-positions-credit">
            <div class="pt-subsection-heading">
              <div>
                <span class="pt-section-kicker">信用部位</span>
                <strong>融資融券部位</strong>
              </div>
              <span>{{ creditPositions.length }} 筆</span>
            </div>
            <div class="pt-credit-grid">
              <article v-for="pos in creditPositions" :key="`holding-${pos.mode}-${pos.symbol}`" class="pt-credit-card">
                <header>
                  <div>
                    <span class="pt-credit-mode" :class="pos.mode">{{ tradeModeLabel[pos.mode] }}</span>
                    <button type="button" class="pt-symbol-link" @click="onOpenChart(pos.symbol)">
                      {{ pos.symbol }} <span v-if="pos.name" class="pt-symbol-name">{{ pos.name }}</span>
                    </button>
                  </div>
                  <strong :class="pnlClass(pos.unrealizedPnlPct)">{{ fmtPct(pos.unrealizedPnlPct) }}</strong>
                </header>
                <div class="pt-credit-main">
                  <span>信用淨值</span>
                  <strong>{{ fmtMoney(pos.netValue) }}</strong>
                  <small :class="pnlClass(pos.unrealizedPnl)">未實現 {{ fmtSigned(pos.unrealizedPnl) }}</small>
                </div>
                <dl class="pt-credit-metrics">
                  <div><dt>股數</dt><dd>{{ fmtMoney(pos.quantity) }}</dd></div>
                  <div><dt>成本／放空價</dt><dd>{{ fmtMoney(pos.avgCost, 2) }}</dd></div>
                  <div><dt>最新收盤</dt><dd>{{ fmtMoney(pos.price, 2) }}</dd></div>
                  <div><dt>{{ pos.mode === 'margin' ? '融資餘額' : '擔保品' }}</dt><dd>{{ fmtMoney(pos.mode === 'margin' ? pos.principal : pos.collateral) }}</dd></div>
                  <div><dt>累計利息</dt><dd>{{ fmtMoney(pos.accruedInterest) }}</dd></div>
                  <div><dt>開倉／到期</dt><dd>{{ fmtDateOnly(pos.openedOn) }} → {{ fmtDateOnly(pos.dueOn) }}</dd></div>
                </dl>
                <button type="button" class="pt-btn primary credit-close" @click="prepareCreditClose(pos)">
                  {{ pos.mode === 'short' ? '融券回補' : '融資賣出' }}
                </button>
              </article>
            </div>
          </section>
          <p v-if="!positions.length && !creditPositions.length" class="pt-empty">尚無持倉，先從上方下單開始吧。</p>
        </div>

        <div v-if="activeTab === 'orders'" class="pt-card pt-table-wrap">
          <div v-if="orders.length" class="pt-table-scroll">
          <table class="pt-table">
            <thead>
              <tr>
                <th>時間</th>
                <th>股票</th>
                <th>模式</th>
                <th>方向</th>
                <th>類型</th>
                <th class="num">股數</th>
                <th class="num">委託價</th>
                <th class="num">成交價</th>
                <th>狀態</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="order in orders" :key="order.id">
                <td>{{ fmtDate(order.createdAt) }}</td>
                <td>{{ order.symbol }}</td>
                <td>{{ tradeModeLabel[order.tradeMode] || order.tradeMode }}</td>
                <td :class="order.side === 'buy' ? 'up' : 'down'">{{ sideLabel[order.side] || order.side }}</td>
                <td>{{ orderTypeLabel[order.orderType] || order.orderType }}</td>
                <td class="num">{{ fmtMoney(order.quantity) }}</td>
                <td class="num">{{ order.limitPrice !== null ? fmtMoney(order.limitPrice, 2) : '--' }}</td>
                <td class="num">{{ order.filledPrice !== null ? fmtMoney(order.filledPrice, 2) : '--' }}</td>
                <td>
                  {{ statusLabel[order.status] || order.status }}
                  <span v-if="order.rejectReason" class="pt-reject">（{{ order.rejectReason }}）</span>
                </td>
                <td>
                  <button
                    v-if="order.status === 'pending'"
                    type="button"
                    class="pt-btn ghost small"
                    @click="onCancelOrder(order.id)"
                  >取消</button>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
          <p v-else class="pt-empty">尚無委託紀錄。</p>
        </div>

        <div v-if="activeTab === 'trades'" class="pt-card pt-table-wrap">
          <div v-if="trades.length" class="pt-table-scroll">
          <table class="pt-table">
            <thead>
              <tr>
                <th>時間</th>
                <th>股票</th>
                <th>模式</th>
                <th>方向</th>
                <th class="num">股數</th>
                <th class="num">成交價</th>
                <th class="num">手續費</th>
                <th class="num">交易稅</th>
                <th class="num">已實現損益</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="trade in trades" :key="trade.id">
                <td>{{ fmtDate(trade.tradedAt) }}</td>
                <td>{{ trade.symbol }}</td>
                <td>{{ tradeModeLabel[trade.tradeMode] || trade.tradeMode }}</td>
                <td :class="trade.side === 'buy' ? 'up' : 'down'">{{ sideLabel[trade.side] || trade.side }}</td>
                <td class="num">{{ fmtMoney(trade.quantity) }}</td>
                <td class="num">{{ fmtMoney(trade.price, 2) }}</td>
                <td class="num">{{ fmtMoney(trade.fee) }}</td>
                <td class="num">{{ fmtMoney(trade.tax) }}</td>
                <td class="num" :class="pnlClass(trade.realizedPnl)">{{ trade.realizedPnl !== null ? fmtSigned(trade.realizedPnl) : '--' }}</td>
              </tr>
            </tbody>
          </table>
          </div>
          <p v-else class="pt-empty">尚無成交紀錄。</p>
        </div>

        <div v-if="activeTab === 'credit'" class="pt-credit-section">
          <div v-if="creditPositions.length" class="pt-credit-grid">
            <article v-for="pos in creditPositions" :key="`${pos.mode}-${pos.symbol}`" class="pt-credit-card">
              <header>
                <div>
                  <span class="pt-credit-mode" :class="pos.mode">{{ tradeModeLabel[pos.mode] }}</span>
                  <button type="button" class="pt-symbol-link" @click="onOpenChart(pos.symbol)">
                    {{ pos.symbol }} <span v-if="pos.name" class="pt-symbol-name">{{ pos.name }}</span>
                  </button>
                </div>
                <strong :class="pnlClass(pos.unrealizedPnlPct)">{{ fmtPct(pos.unrealizedPnlPct) }}</strong>
              </header>
              <div class="pt-credit-main">
                <span>信用淨值</span>
                <strong>{{ fmtMoney(pos.netValue) }}</strong>
                <small :class="pnlClass(pos.unrealizedPnl)">未實現 {{ fmtSigned(pos.unrealizedPnl) }}</small>
              </div>
              <dl class="pt-credit-metrics">
                <div><dt>股數</dt><dd>{{ fmtMoney(pos.quantity) }}</dd></div>
                <div><dt>成本／放空價</dt><dd>{{ fmtMoney(pos.avgCost, 2) }}</dd></div>
                <div><dt>最新收盤</dt><dd>{{ fmtMoney(pos.price, 2) }}</dd></div>
                <div><dt>{{ pos.mode === 'margin' ? '融資餘額' : '擔保品' }}</dt><dd>{{ fmtMoney(pos.mode === 'margin' ? pos.principal : pos.collateral) }}</dd></div>
                <div><dt>累計利息</dt><dd>{{ fmtMoney(pos.accruedInterest) }}</dd></div>
                <div><dt>開倉／到期</dt><dd>{{ fmtDateOnly(pos.openedOn) }} → {{ fmtDateOnly(pos.dueOn) }}</dd></div>
              </dl>
              <button type="button" class="pt-btn primary credit-close" @click="prepareCreditClose(pos)">
                {{ pos.mode === 'short' ? '融券回補' : '融資賣出' }}
              </button>
            </article>
          </div>
          <div v-else class="pt-card pt-empty">尚無融資或融券部位。</div>
        </div>

        <div v-if="activeTab === 'smart'" class="pt-card pt-table-wrap">
          <div v-if="smartOrders.length" class="pt-table-scroll">
          <table class="pt-table">
            <thead>
              <tr>
                <th>建立時間</th>
                <th>股票</th>
                <th>模式</th>
                <th class="num">股數</th>
                <th class="num">停利價</th>
                <th class="num">停損價</th>
                <th class="num">移動停損</th>
                <th>狀態</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="smart in smartOrders" :key="smart.id">
                <td>{{ fmtDate(smart.createdAt) }}</td>
                <td>{{ smart.symbol }}</td>
                <td>{{ tradeModeLabel[smart.tradeMode] || smart.tradeMode }}</td>
                <td class="num">{{ fmtMoney(smart.quantity) }}</td>
                <td class="num">{{ fmtMoney(smart.takeProfitPrice, 2) }}</td>
                <td class="num">{{ fmtMoney(smart.stopLossPrice, 2) }}</td>
                <td class="num">{{ smart.trailPercent ? `${smart.trailPercent}%` : '--' }}</td>
                <td>
                  {{ smartStatusLabel[smart.status] || smart.status }}
                  <span v-if="smart.triggeredBy" class="pt-smart-trigger">
                    （{{ smartTriggerLabel[smart.triggeredBy] || smart.triggeredBy }}）
                  </span>
                </td>
                <td>
                  <button
                    v-if="smart.status === 'active'"
                    type="button"
                    class="pt-btn ghost small"
                    @click="onCancelSmartOrder(smart.id)"
                  >取消</button>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
          <p v-else class="pt-empty">尚無智慧單。可在建立買進或融券委託時啟用。</p>
        </div>

      </template>

      <div v-else-if="activeAccount && activeTab !== 'competition'" class="pt-skeleton-workspace" aria-label="正在載入交易資料" aria-busy="true">
        <div class="pt-skeleton-main">
          <div class="pt-skeleton-block hero">
            <div class="pt-skeleton-status" role="status">
              <span class="pt-loading-spinner" aria-hidden="true"></span>
              <strong>資料載入中…</strong>
              <small>正在同步帳戶、持倉與最新行情</small>
            </div>
          </div>
          <div class="pt-skeleton-grid">
            <div v-for="index in 8" :key="index" class="pt-skeleton-block metric"></div>
          </div>
        </div>
        <div class="pt-skeleton-block ticket"></div>
      </div>
      <div v-else-if="loading && activeTab !== 'competition'" class="pt-empty">載入中…</div>
      <div v-else-if="!showCreateForm && !activeAccount && activeTab !== 'competition'" class="pt-empty">
        尚無模擬帳戶。
        <button type="button" class="pt-btn primary" style="margin-left:8px" @click="showCreateForm = true">建立帳戶</button>
      </div>
    </template>

    <Transition name="fade">
      <button
        v-if="orderDrawerOpen"
        type="button"
        class="pt-drawer-backdrop"
        aria-label="關閉下單面板"
        @click="orderDrawerOpen = false"
      ></button>
    </Transition>

    <button
      v-if="isAuthenticated && activeAccount && summary"
      type="button"
      class="pt-mobile-order-fab"
      @click="openOrderDrawer"
    >
      <span>＋</span> 建立委託
    </button>

    <Teleport to="body">
      <Transition name="modal">
        <div v-if="orderReviewOpen" class="pt-modal-layer" role="presentation" @click.self="closeOrderReview">
          <section
            ref="orderReviewDialog"
            class="pt-order-review"
            role="dialog"
            aria-modal="true"
            aria-labelledby="order-review-title"
            tabindex="-1"
            @keydown="onOrderReviewKeydown"
          >
            <header>
              <div>
                <span class="pt-section-kicker">委託確認</span>
                <h3 id="order-review-title">確認委託內容</h3>
              </div>
              <button type="button" aria-label="關閉確認視窗" @click="closeOrderReview">×</button>
            </header>
            <div class="pt-review-symbol">
              <div>
                <strong>{{ orderReview.symbol }}</strong>
                <span>{{ quote?.name || '股票委託' }}</span>
              </div>
              <span class="pt-review-action" :class="orderSide === 'buy' ? 'buy' : 'sell'">
                {{ orderReview.mode }}・{{ orderReview.action }}
              </span>
            </div>
            <dl>
              <div><dt>委託類型</dt><dd>{{ orderReview.type }}</dd></div>
              <div><dt>委託股數</dt><dd>{{ fmtMoney(orderReview.quantity) }} 股</dd></div>
              <div><dt>參考價格</dt><dd>{{ fmtMoney(quote?.price, 2) }}</dd></div>
              <div><dt>預估交易金額</dt><dd>NT$ {{ fmtMoney(orderReview.amount) }}</dd></div>
              <div><dt>預估手續費</dt><dd>NT$ {{ fmtMoney(estimatedFee) }}</dd></div>
              <div v-if="estimatedTax"><dt>預估交易稅</dt><dd>NT$ {{ fmtMoney(estimatedTax) }}</dd></div>
              <div v-if="estimatedCredit"><dt>{{ estimatedCredit.label }}</dt><dd>NT$ {{ fmtMoney(orderReview.requiredCash) }}</dd></div>
              <div v-if="smartEnabled && isOpeningOrder"><dt>智慧單</dt><dd>停利 {{ smartTakeProfitPct }}%・停損 {{ smartStopLossPct }}%</dd></div>
            </dl>
            <p>模擬交易以最新收盤價撮合，實際成交結果可能與盤中價格不同。按 Enter 送出、Esc 返回修改。</p>
            <div class="pt-review-actions">
              <button type="button" class="pt-btn ghost" @click="closeOrderReview">返回修改</button>
              <button
                type="button"
                class="pt-btn"
                :class="orderSide === 'buy' ? 'buy' : 'sell'"
                :disabled="orderSubmitting"
                @click="confirmOrder"
              >{{ orderSubmitting ? '送出中…' : '確認送出委託' }}</button>
            </div>
          </section>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal">
        <div v-if="shareOpen" class="pt-modal-layer" role="presentation" @click.self="closeShare">
          <section class="pt-share-dialog" role="dialog" aria-modal="true" aria-labelledby="share-dialog-title">
            <header>
              <div>
                <span class="pt-section-kicker">績效分享</span>
                <h3 id="share-dialog-title">建立公開績效卡</h3>
              </div>
              <button type="button" aria-label="關閉分享視窗" @click="closeShare">×</button>
            </header>
            <p class="pt-share-privacy">只公開整體績效、資產曲線與暱稱；不公開持倉、委託、Email 或真實姓名。</p>
            <label class="pt-share-name">
              公開暱稱
              <input v-model="shareName" type="text" maxlength="24" placeholder="匿名投資人" />
            </label>
            <button
              v-if="!shareInfo"
              type="button"
              class="pt-btn primary pt-share-create"
              :disabled="shareBusy || !shareName.trim()"
              @click="preparePerformanceShare"
            >{{ shareBusy ? '產生績效卡中…' : '建立公開連結與績效卡' }}</button>
            <template v-else>
              <img v-if="sharePreviewUrl" class="pt-share-preview" :src="sharePreviewUrl" alt="QuantGems 模擬績效分享卡預覽" />
              <div class="pt-share-link">
                <input :value="shareInfo.url" type="text" readonly aria-label="公開績效連結" />
                <button type="button" class="pt-btn ghost" @click="copyShareLink">複製</button>
              </div>
              <div class="pt-share-actions">
                <button type="button" class="pt-btn primary" @click="sharePerformanceCard">分享圖片與連結</button>
                <button type="button" class="pt-btn ghost" @click="downloadPerformanceCard(sharePreviewBlob)">下載圖片</button>
                <button type="button" class="pt-btn danger" @click="revokeShare">撤銷公開連結</button>
              </div>
            </template>
          </section>
        </div>
      </Transition>
    </Teleport>
  </section>
</template>

<style scoped>
.paper-trading {
  --pt-gap: 12px;
  --pt-card-pad: 14px;
  --pt-cell-y: 5px;
  --pt-cell-x: 9px;
  --pt-table-font: 0.75rem;
  --pt-metric-pad: 11px 12px;

  display: flex;
  flex-direction: column;
  gap: var(--pt-gap);
  color: #e2e8f0;
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
}

.paper-trading.density-cozy {
  --pt-gap: 16px;
  --pt-card-pad: 17px;
  --pt-cell-y: 9px;
  --pt-cell-x: 11px;
  --pt-table-font: 0.79rem;
  --pt-metric-pad: 14px;
}

.pt-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
  padding: 4px 2px 2px;
}

.pt-heading {
  min-width: 0;
}

.pt-kicker-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 5px;
}

.pt-kicker,
.pt-section-kicker {
  color: #38bdf8;
  font-size: 0.62rem;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.pt-market-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: rgba(148, 163, 184, 0.9);
  font-size: 0.65rem;
}

.pt-market-badge i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #2dd4bf;
  box-shadow: 0 0 8px rgba(45, 212, 191, 0.75);
}

.pt-title {
  margin: 0;
  font-size: clamp(1.55rem, 3vw, 2.1rem);
  font-weight: 850;
  letter-spacing: -0.035em;
}

.pt-subtitle {
  margin: 7px 0 0;
  font-size: 0.75rem;
  color: rgba(148, 163, 184, 0.82);
  max-width: 720px;
  line-height: 1.6;
}

.pt-header-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.pt-btn {
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(22, 33, 53, 0.88);
  color: #e2e8f0;
  border-radius: 9px;
  padding: 8px 14px;
  font-size: 0.76rem;
  font-weight: 700;
  cursor: pointer;
  transition: transform 0.15s, background 0.15s, border-color 0.15s;
}

.pt-btn:hover { background: rgba(51, 65, 85, 0.9); transform: translateY(-1px); }
.pt-btn:active { transform: translateY(0); }
.pt-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.pt-btn.small { padding: 5px 10px; font-size: 0.72rem; }
.pt-btn.ghost { background: transparent; }
.pt-btn.primary { background: rgba(56, 189, 248, 0.2); border-color: rgba(56, 189, 248, 0.5); color: #bae6fd; }
.pt-btn.primary:hover { background: rgba(56, 189, 248, 0.3); }
.pt-btn.google {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  background: #fff;
  border-color: rgba(148, 163, 184, 0.35);
  color: #1f2937;
  font-weight: 700;
}
.pt-btn.google:hover { background: #f8fafc; }
.pt-g-icon { width: 16px; height: 16px; flex-shrink: 0; }
.pt-btn.danger { border-color: rgba(248, 113, 113, 0.4); color: #fca5a5; }
.pt-btn.danger:hover { background: rgba(248, 113, 113, 0.12); }
.pt-btn.buy { background: rgba(248, 113, 113, 0.18); border-color: rgba(248, 113, 113, 0.55); color: #fca5a5; }
.pt-btn.buy:hover { background: rgba(248, 113, 113, 0.3); }
.pt-btn.sell { background: rgba(74, 222, 128, 0.15); border-color: rgba(74, 222, 128, 0.5); color: #86efac; }
.pt-btn.sell:hover { background: rgba(74, 222, 128, 0.26); }

.pt-login-hint {
  padding: 40px 20px;
  text-align: center;
  border: 1px dashed rgba(148, 163, 184, 0.3);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.pt-alert {
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 0.78rem;
  backdrop-filter: blur(12px);
}
.pt-alert.error { background: rgba(248, 113, 113, 0.12); border: 1px solid rgba(248, 113, 113, 0.35); color: #fca5a5; }
.pt-alert.notice { background: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.3); color: #bae6fd; }

.pt-account-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px;
  border: 1px solid rgba(148, 163, 184, 0.12);
  border-radius: 12px;
  background: rgba(8, 15, 29, 0.58);
}

.pt-account-label {
  margin: 0 4px;
  color: rgba(148, 163, 184, 0.72);
  font-size: 0.66rem;
  font-weight: 700;
}

.pt-account-tab {
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(15, 23, 42, 0.6);
  color: rgba(203, 213, 225, 0.85);
  border-radius: 999px;
  padding: 5px 14px;
  font-size: 0.76rem;
  cursor: pointer;
}
.pt-account-tab.active {
  background: rgba(56, 189, 248, 0.18);
  border-color: rgba(56, 189, 248, 0.5);
  color: #e0f2fe;
}

.pt-card {
  background: linear-gradient(145deg, rgba(15, 23, 42, 0.78), rgba(8, 15, 29, 0.86));
  border: 1px solid rgba(148, 163, 184, 0.13);
  border-radius: 14px;
  padding: var(--pt-card-pad);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.12);
}

.pt-card h3 {
  margin: 0 0 10px;
  font-size: 0.9rem;
  font-weight: 800;
}

.pt-card-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.pt-card-title-row h3 { margin: 0; }

.pt-refresh-status {
  color: rgba(148, 163, 184, 0.8);
  font-size: 0.68rem;
}

.pt-form-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 10px;
  align-items: flex-end;
}

.pt-form-row label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.72rem;
  color: rgba(148, 163, 184, 0.9);
}

.pt-form-row input,
.pt-form-row select {
  height: 38px;
  background: rgba(5, 10, 22, 0.74);
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 9px;
  color: #e2e8f0;
  padding: 7px 10px;
  font-size: 0.82rem;
  min-width: 0;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.pt-form-row input:focus,
.pt-form-row select:focus {
  border-color: rgba(56, 189, 248, 0.65);
  box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.08);
  outline: none;
}

.pt-symbol-input {
  display: flex;
  gap: 6px;
}

.pt-lot-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.pt-lot-caption {
  color: rgba(148, 163, 184, 0.78);
  font-size: 0.68rem;
  font-weight: 700;
}

.pt-lot-chips { display: flex; gap: 5px; flex-wrap: wrap; }

.pt-chip {
  min-height: 30px;
  padding: 4px 11px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 999px;
  background: rgba(5, 10, 22, 0.7);
  color: rgba(203, 213, 225, 0.9);
  font-size: 0.72rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}

.pt-chip:hover:not(:disabled) { border-color: rgba(56, 189, 248, 0.5); color: #e0f2fe; }
.pt-chip.active { border-color: rgba(56, 189, 248, 0.6); background: rgba(56, 189, 248, 0.16); color: #e0f2fe; }
.pt-chip.ratio { border-style: dashed; }
.pt-chip:disabled { opacity: 0.4; cursor: not-allowed; }

.pt-lot-hint { color: rgba(125, 211, 252, 0.85); font-size: 0.68rem; }
.pt-lot-hint.muted { color: rgba(148, 163, 184, 0.6); }

.pt-cost-preview {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
  gap: 8px;
  margin: 10px 0 0;
  padding: 10px 12px;
  border: 1px solid rgba(148, 163, 184, 0.14);
  border-radius: 11px;
  background: rgba(5, 10, 22, 0.5);
}

.pt-cost-preview div { min-width: 0; }
.pt-cost-preview dt { color: rgba(148, 163, 184, 0.75); font-size: 0.65rem; }
.pt-cost-preview dd {
  margin: 3px 0 0;
  color: #dbeafe;
  font-size: 0.84rem;
  font-weight: 750;
  font-variant-numeric: tabular-nums;
}
.pt-cost-preview .total dt { color: rgba(125, 211, 252, 0.9); }
.pt-cost-preview .total dd { color: #7dd3fc; }

.pt-order-issues {
  margin: 10px 0 0;
  padding: 9px 12px 9px 26px;
  border: 1px solid rgba(248, 113, 113, 0.3);
  border-radius: 10px;
  background: rgba(248, 113, 113, 0.08);
  color: #fca5a5;
  font-size: 0.72rem;
  line-height: 1.6;
}

.pt-order-submit {
  width: 100%;
  min-height: 44px;
  margin-top: 10px;
  font-size: 0.84rem;
}

.pt-order-shortcut {
  margin: 7px 0 0;
  color: rgba(148, 163, 184, 0.6);
  font-size: 0.65rem;
  text-align: center;
}

.pt-order-meta {
  margin-top: 8px;
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  font-size: 0.74rem;
  color: rgba(148, 163, 184, 0.9);
}

.pt-credit-estimate { color: #67e8f9; }

.pt-smart-panel {
  margin-top: 12px;
  padding: 11px 12px;
  border: 1px solid rgba(148, 163, 184, 0.14);
  border-radius: 11px;
  background: rgba(5, 10, 22, 0.45);
}

.pt-smart-panel.enabled {
  border-color: rgba(56, 189, 248, 0.3);
  background: rgba(14, 165, 233, 0.055);
}

.pt-smart-toggle {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  cursor: pointer;
}

.pt-smart-toggle input { margin-top: 3px; accent-color: #38bdf8; }
.pt-smart-toggle span { display: flex; flex-direction: column; gap: 2px; }
.pt-smart-toggle strong { font-size: 0.76rem; color: #dbeafe; }
.pt-smart-toggle small { font-size: 0.67rem; color: rgba(148, 163, 184, 0.8); }

.pt-smart-fields {
  display: grid;
  grid-template-columns: repeat(3, minmax(120px, 180px));
  gap: 10px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid rgba(148, 163, 184, 0.1);
}

.pt-smart-fields label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: rgba(148, 163, 184, 0.86);
  font-size: 0.68rem;
}

.pt-smart-fields label span {
  display: flex;
  align-items: center;
  gap: 6px;
}

.pt-smart-fields input {
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 8px;
  background: rgba(5, 10, 22, 0.74);
  color: #e2e8f0;
}

.pt-credit-rule-note {
  margin: 10px 0 0;
  color: rgba(251, 191, 36, 0.82);
  font-size: 0.66rem;
  line-height: 1.5;
}

.pt-summary-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.pt-summary-grid.secondary { margin-top: 8px; }

.pt-summary-card {
  position: relative;
  overflow: hidden;
  background: linear-gradient(145deg, rgba(17, 27, 47, 0.88), rgba(9, 16, 30, 0.9));
  border: 1px solid rgba(148, 163, 184, 0.13);
  border-radius: 12px;
  padding: var(--pt-metric-pad);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 4px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.025);
}

.pt-summary-card::after {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 2px;
  background: rgba(56, 189, 248, 0.42);
}

.pt-summary-card.credit::after { background: rgba(45, 212, 191, 0.66); }

.pt-metrics-toggle {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 40px;
  padding: 8px 12px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  border-radius: 11px;
  background: rgba(8, 15, 29, 0.55);
  color: rgba(203, 213, 225, 0.92);
  font-size: 0.74rem;
  font-weight: 700;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}

.pt-metrics-toggle:hover { border-color: rgba(56, 189, 248, 0.38); background: rgba(14, 26, 46, 0.7); }
.pt-metrics-toggle small { color: rgba(148, 163, 184, 0.72); font-size: 0.67rem; font-weight: 600; }

.pt-metrics-toggle i {
  margin-left: auto;
  width: 7px;
  height: 7px;
  border-right: 2px solid rgba(148, 163, 184, 0.8);
  border-bottom: 2px solid rgba(148, 163, 184, 0.8);
  transform: rotate(45deg) translate(-2px, -2px);
  transition: transform 0.2s;
}

.pt-metrics-toggle.open i { transform: rotate(-135deg) translate(-2px, -2px); }

.pt-summary-card .label { font-size: 0.67rem; font-weight: 650; color: rgba(148, 163, 184, 0.85); }
.pt-summary-card .value {
  font-size: 1.12rem;
  font-weight: 820;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.025em;
}
.pt-summary-card .sub { font-size: 0.68rem; color: rgba(148, 163, 184, 0.75); }

.pt-equity-card { grid-column: span 2; }
.pt-equity-card svg { width: 100%; height: 48px; overflow: visible; }

.up { color: #f87171; }
.down { color: #4ade80; }
.flat { color: rgba(203, 213, 225, 0.85); }

.pt-tabbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.pt-tabs {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  padding: 5px;
  width: fit-content;
  max-width: 100%;
  border: 1px solid rgba(148, 163, 184, 0.12);
  border-radius: 11px;
  background: rgba(8, 15, 29, 0.68);
}

.pt-density-toggle { flex: 0 0 auto; }

.pt-tab {
  border: 1px solid transparent;
  background: transparent;
  color: rgba(203, 213, 225, 0.8);
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 0.82rem;
  cursor: pointer;
}
.pt-tab.active {
  background: rgba(56, 189, 248, 0.13);
  border-color: rgba(56, 189, 248, 0.28);
  color: #e0f2fe;
  box-shadow: 0 5px 14px rgba(2, 132, 199, 0.1);
}

.pt-table-wrap { overflow-x: auto; }

.pt-table-scroll {
  max-height: min(64vh, 680px);
  overflow: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.35) transparent;
}

.pt-table-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.pt-table-scroll::-webkit-scrollbar-thumb { border-radius: 8px; background: rgba(148, 163, 184, 0.3); }

.pt-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--pt-table-font);
}

.pt-table th,
.pt-table td {
  padding: var(--pt-cell-y) var(--pt-cell-x);
  text-align: left;
  border-bottom: 1px solid rgba(148, 163, 184, 0.1);
  white-space: nowrap;
}

.pt-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  color: rgba(148, 163, 184, 0.85);
  font-weight: 700;
  font-size: 0.65rem;
  letter-spacing: 0.025em;
  text-transform: uppercase;
  background: rgba(10, 18, 33, 0.97);
  border-bottom: 1px solid rgba(148, 163, 184, 0.2);
}

.pt-table tbody tr:nth-child(even) { background: rgba(148, 163, 184, 0.032); }
.pt-table tbody tr:hover { background: rgba(56, 189, 248, 0.075); }
.pt-table tbody tr:last-child td { border-bottom: none; }

.pt-table .num { text-align: right; }
.pt-table td.num { font-variant-numeric: tabular-nums; }

.pt-table th.sortable-th { padding: 0; }

.pt-table th.sortable-th button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: var(--pt-cell-y) var(--pt-cell-x);
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  letter-spacing: inherit;
  text-transform: inherit;
  cursor: pointer;
}

.pt-table th.sortable-th.num button { justify-content: flex-end; }
.pt-table th.sortable-th button:hover { color: #e0f2fe; }
.pt-table th.sortable-th.sorted button { color: #7dd3fc; }
.pt-sort-icon { font-size: 0.58rem; opacity: 0.55; }
.pt-table th.sortable-th.sorted .pt-sort-icon { opacity: 1; }

.pt-positions-table-card {
  padding: 20px;
}

.pt-positions-table-card .pt-content-toolbar {
  margin-bottom: 16px;
}

.pt-positions-table-card .pt-content-toolbar strong {
  font-size: 1rem;
}

.pt-positions-table-card .pt-table {
  font-size: 0.84rem;
}

.pt-positions-table-card .pt-table th,
.pt-positions-table-card .pt-table td {
  padding: 11px 12px;
}

.pt-positions-table-card .pt-table thead th {
  font-size: 0.84rem;
  font-weight: 780;
  letter-spacing: 0.015em;
}

.pt-positions-table-card .pt-table th.sortable-th {
  padding: 0;
}

.pt-positions-table-card .pt-table th.sortable-th button {
  padding: 11px 12px;
}

.pt-positions-table-card .pt-symbol-link {
  font-size: 0.86rem;
}

.pt-positions-table-card .pt-quick-actions .pt-btn.small {
  min-height: 34px;
  padding-inline: 10px;
  font-size: 0.72rem;
}

.pt-quick-actions {
  display: flex;
  gap: 6px;
}

.pt-mobile-positions { display: none; }

.pt-positions-credit {
  margin-top: 18px;
  padding-top: 18px;
  border-top: 1px solid rgba(148, 163, 184, .12);
}
.pt-subsection-heading {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.pt-subsection-heading > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pt-subsection-heading > span {
  color: #7f91ab;
  font-size: 12px;
}

.pt-credit-section { display: flex; flex-direction: column; gap: 10px; }
.pt-credit-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }

.pt-credit-card {
  padding: 15px;
  border: 1px solid rgba(45, 212, 191, 0.18);
  border-radius: 14px;
  background:
    radial-gradient(circle at 100% 0, rgba(45, 212, 191, 0.08), transparent 40%),
    linear-gradient(145deg, rgba(13, 25, 42, 0.92), rgba(7, 14, 27, 0.94));
}

.pt-credit-card header,
.pt-credit-card header > div {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pt-credit-card header { justify-content: space-between; }

.pt-credit-mode {
  padding: 3px 7px;
  border-radius: 999px;
  font-size: 0.62rem;
  font-weight: 800;
}
.pt-credit-mode.margin { color: #bae6fd; background: rgba(14, 165, 233, 0.16); }
.pt-credit-mode.short { color: #fde68a; background: rgba(245, 158, 11, 0.14); }

.pt-credit-main {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 3px 10px;
  margin: 14px 0;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.1);
}
.pt-credit-main span { color: rgba(148, 163, 184, 0.8); font-size: 0.68rem; }
.pt-credit-main strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
.pt-credit-main small { grid-column: 1 / -1; font-size: 0.68rem; }

.pt-credit-metrics {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin: 0 0 14px;
}
.pt-credit-metrics div { min-width: 0; }
.pt-credit-metrics dt { color: rgba(148, 163, 184, 0.72); font-size: 0.62rem; }
.pt-credit-metrics dd {
  margin: 3px 0 0;
  overflow: hidden;
  color: #dbeafe;
  font-size: 0.74rem;
  font-weight: 700;
  text-overflow: ellipsis;
}
.pt-btn.credit-close { width: 100%; }

.pt-risk-banner {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 0.74rem;
  font-weight: 700;
}
.pt-risk-banner.warning { color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.35); background: rgba(245, 158, 11, 0.1); }
.pt-risk-banner.danger { color: #fecaca; border: 1px solid rgba(248, 113, 113, 0.4); background: rgba(248, 113, 113, 0.11); }
.pt-smart-trigger { color: #7dd3fc; font-size: 0.68rem; }

.pt-position-card {
  padding: 14px;
  border: 1px solid rgba(148, 163, 184, 0.14);
  border-radius: 13px;
  background: rgba(8, 15, 29, 0.66);
}

.pt-position-head,
.pt-position-value {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.pt-position-head {
  padding-bottom: 11px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.1);
}

.pt-position-value {
  padding: 12px 0 6px;
}

.pt-position-value span,
.pt-position-metrics dt {
  color: rgba(148, 163, 184, 0.76);
  font-size: 0.66rem;
}

.pt-position-value strong {
  font-size: 1.15rem;
  font-variant-numeric: tabular-nums;
}

.pt-position-metrics {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 10px;
  margin: 8px 0 14px;
}

.pt-position-metrics div {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pt-position-metrics dd {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.pt-board-rules {
  margin: 0 0 10px;
  color: rgba(148, 163, 184, 0.8);
  font-size: 0.7rem;
}

.pt-account-competition-dot { margin-right: 4px; color: #67e8f9; font-size: .64rem; }
.pt-first-competition {
  display: flex; align-items: center; justify-content: space-between; gap: 18px;
  border-color: rgba(34,211,238,.2);
  background: linear-gradient(135deg,rgba(14,165,233,.08),rgba(8,15,29,.88));
}
.pt-first-competition h3 { margin: 4px 0; }
.pt-first-competition p { margin: 0; color: #8da0ba; font-size: .75rem; }
.pt-competition-account-badge {
  width: fit-content;
  padding: 4px 8px;
  border: 1px solid rgba(34, 211, 238, .28);
  border-radius: 999px;
  background: rgba(34, 211, 238, .09);
  color: #a5f3fc;
  font-size: .66rem;
  font-weight: 750;
}
.pt-btn.competition-cta {
  border-color: rgba(34, 211, 238, .38);
  background: rgba(34, 211, 238, .09);
  color: #a5f3fc;
}
.pt-btn.competition-cta:hover,
.pt-btn.competition-cta.active {
  border-color: rgba(34, 211, 238, .62);
  background: rgba(34, 211, 238, .18);
  box-shadow: 0 7px 20px rgba(8, 145, 178, .13);
}
.pt-competition-section { display: flex; flex-direction: column; gap: 12px; }
.pt-competition-page { animation: pt-competition-enter .24s ease-out both; }
.pt-competition-page-nav { display: flex; justify-content: flex-start; }
@keyframes pt-competition-enter {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
.pt-competition-hero {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 24px;
  padding: 24px;
  overflow: hidden;
  border: 1px solid rgba(34, 211, 238, .2);
  border-radius: 16px;
  background:
    radial-gradient(circle at 90% 10%, rgba(34, 211, 238, .16), transparent 42%),
    linear-gradient(145deg, rgba(12, 31, 51, .98), rgba(6, 16, 30, .98));
}
.pt-competition-hero h3 { margin: 5px 0; font-size: clamp(1.35rem, 3vw, 2rem); }
.pt-competition-hero p,.pt-competition-join p { margin: 0; color: #8da0ba; font-size: .75rem; }
.pt-competition-hero dl { display: grid; grid-template-columns: repeat(3,minmax(110px,1fr)); gap: 8px; margin: 0; }
.pt-competition-hero dl div {
  padding: 11px 12px;
  border: 1px solid rgba(148,163,184,.13);
  border-radius: 10px;
  background: rgba(7,17,31,.55);
}
.pt-competition-hero dt,.pt-competition-status span { color: #7f91ab; font-size: .65rem; }
.pt-competition-hero dd { margin: 4px 0 0; color: #e0f2fe; font-size: .78rem; font-weight: 750; }
.pt-competition-join { display: grid; grid-template-columns: 1fr minmax(180px,280px) auto; align-items: end; gap: 18px; }
.pt-competition-join h3 { margin: 4px 0 5px; }
.pt-competition-join label,.pt-share-name {
  display: flex; flex-direction: column; gap: 5px; color: #94a3b8; font-size: .7rem;
}
.pt-competition-join input,.pt-share-name input,.pt-share-link input {
  min-height: 42px; padding: 8px 11px; border: 1px solid rgba(148,163,184,.22); border-radius: 9px;
  background: rgba(5,10,22,.75); color: #e2e8f0; font: inherit;
}
.pt-competition-status { display: grid; grid-template-columns: repeat(3,1fr) auto; gap: 8px; }
.pt-competition-status > div {
  padding: 12px 14px; border: 1px solid rgba(148,163,184,.13); border-radius: 11px; background: rgba(8,15,29,.68);
}
.pt-competition-status strong { display: block; margin-top: 4px; font-size: 1rem; }
.pt-table tr.my-entry { background: rgba(34,211,238,.09); }

.pt-share-dialog {
  width: min(680px, calc(100vw - 28px));
  max-height: min(90vh, 820px);
  overflow-y: auto;
  padding: 22px;
  border: 1px solid rgba(125,211,252,.22);
  border-radius: 18px;
  background: linear-gradient(155deg,#0d1d31,#07111f);
  color: #e2e8f0;
  box-shadow: 0 30px 90px rgba(0,0,0,.55);
}
.pt-share-dialog header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.pt-share-dialog h3 { margin: 4px 0 0; }
.pt-share-dialog header > button {
  width: 34px; height: 34px; border: 1px solid rgba(148,163,184,.18); border-radius: 50%;
  background: rgba(148,163,184,.08); color: #cbd5e1; font-size: 1.2rem; cursor: pointer;
}
.pt-share-privacy { padding: 10px 12px; border-radius: 10px; background: rgba(14,165,233,.07); color: #94a3b8; font-size: .72rem; line-height: 1.55; }
.pt-share-create { width: 100%; min-height: 44px; margin-top: 14px; }
.pt-share-preview { display: block; width: 100%; margin-top: 14px; border: 1px solid rgba(148,163,184,.15); border-radius: 12px; }
.pt-share-link { display: grid; grid-template-columns: 1fr auto; gap: 8px; margin-top: 12px; }
.pt-share-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.pt-share-actions .pt-btn { flex: 1 1 150px; min-height: 44px; }

.pt-symbol-link {
  background: none;
  border: none;
  color: #7dd3fc;
  cursor: pointer;
  font-size: 0.76rem;
  padding: 0;
  font-weight: 700;
}
.pt-symbol-link:hover { text-decoration: underline; }
.pt-symbol-name {
  margin-left: 6px;
  color: rgba(203, 213, 225, 0.7);
  font-weight: 400;
}

.pt-reject { color: #fca5a5; font-size: 0.68rem; }

.pt-empty {
  padding: 24px;
  text-align: center;
  color: rgba(148, 163, 184, 0.75);
  font-size: 0.8rem;
}

/* Premium FinTech workspace */
.pt-workspace-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(300px, 0.9fr);
  align-items: start;
  gap: 14px;
}

.pt-overview-column {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 10px;
}
.pt-overview-column.refreshing { animation: data-refresh .65s ease; }
@keyframes data-refresh {
  50% { opacity: .72; filter: saturate(.75); }
}

.pt-account-hero {
  position: relative;
  display: grid;
  grid-template-columns: minmax(220px, 0.85fr) minmax(260px, 1.15fr);
  align-items: stretch;
  min-height: 210px;
  overflow: hidden;
  border: 1px solid rgba(125, 211, 252, 0.16);
  border-radius: 20px;
  background:
    radial-gradient(circle at 8% 10%, rgba(14, 165, 233, 0.17), transparent 42%),
    radial-gradient(circle at 95% 0%, rgba(45, 212, 191, 0.09), transparent 40%),
    linear-gradient(145deg, rgba(15, 27, 48, 0.96), rgba(6, 13, 26, 0.97));
  box-shadow: 0 24px 65px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.035);
}

.pt-account-hero::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(105deg, transparent 42%, rgba(255, 255, 255, 0.018) 50%, transparent 58%);
}

.pt-hero-balance {
  z-index: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 24px;
}

.pt-hero-balance .label {
  margin-top: 16px;
  color: rgba(148, 163, 184, 0.8);
  font-size: 0.72rem;
}

.hero-value {
  margin-top: 5px;
  font-size: clamp(1.75rem, 3.3vw, 2.65rem);
  font-weight: 850;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.045em;
}

.pt-hero-performance {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 15px;
}

.pt-hero-performance span {
  padding: 5px 8px;
  border: 1px solid rgba(148, 163, 184, 0.12);
  border-radius: 999px;
  background: rgba(3, 8, 18, 0.34);
  font-size: 0.68rem;
  font-weight: 750;
}

.pt-hero-chart {
  position: relative;
  display: flex;
  min-width: 0;
  align-items: center;
  padding: 22px 20px 18px 0;
}

.pt-hero-chart svg {
  width: 100%;
  height: 135px;
  overflow: visible;
  cursor: crosshair;
  filter: drop-shadow(0 7px 12px rgba(14, 165, 233, 0.13));
}

.pt-chart-tooltip {
  position: absolute;
  top: 18px;
  right: 18px;
  z-index: 3;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 9px;
  border: 1px solid rgba(125, 211, 252, 0.22);
  border-radius: 9px;
  background: rgba(4, 10, 22, 0.88);
  box-shadow: 0 12px 25px rgba(0, 0, 0, 0.24);
  backdrop-filter: blur(12px);
  pointer-events: none;
}
.pt-chart-tooltip span { color: #94a3b8; font-size: 0.58rem; }
.pt-chart-tooltip strong { color: #e0f2fe; font-size: 0.72rem; font-variant-numeric: tabular-nums; }

.pt-equity-chart-card {
  order: 20;
  overflow: hidden;
  background:
    radial-gradient(circle at 15% 0%, rgba(14, 165, 233, .1), transparent 34rem),
    linear-gradient(145deg, rgba(12, 23, 42, .96), rgba(5, 12, 24, .98));
}
.pt-equity-chart-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  margin-bottom: 18px;
}
.pt-equity-chart-header h3 { margin: 3px 0 0; }
.pt-equity-chart-tools {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 10px;
}
.pt-range-switch {
  display: flex;
  gap: 3px;
  padding: 3px;
  border: 1px solid rgba(148, 163, 184, .13);
  border-radius: 9px;
  background: rgba(5, 10, 22, .5);
}
.pt-range-switch button {
  min-height: 28px;
  padding: 4px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #64748b;
  font-size: .68rem;
  font-weight: 700;
  cursor: pointer;
  transition: background .15s, color .15s;
}
.pt-range-switch button:hover { color: #cbd5f5; }
.pt-range-switch button.active { background: rgba(56, 189, 248, .14); color: #bae6fd; }
.pt-equity-baseline {
  stroke: rgba(250, 204, 21, .55);
  stroke-width: .8;
  stroke-dasharray: 3 2.5;
  vector-effect: non-scaling-stroke;
}
.pt-equity-legend {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 12px 0 0;
  color: rgba(148, 163, 184, .72);
  font-size: .66rem;
}
.pt-legend-line {
  display: inline-block;
  width: 22px;
  border-top: 2px dashed rgba(250, 204, 21, .7);
}
.pt-equity-chart-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(110px, 1fr));
  gap: 8px;
}
.pt-equity-chart-stats > span {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border: 1px solid rgba(148, 163, 184, .11);
  border-radius: 10px;
  background: rgba(15, 23, 42, .48);
  color: #7f91ab;
  font-size: .67rem;
}
.pt-equity-chart-stats strong {
  color: #dbeafe;
  font-size: .78rem;
  font-variant-numeric: tabular-nums;
}
.pt-equity-visual {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 10px;
  min-height: 260px;
}
.pt-equity-axis {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 4px 0 24px;
  color: #64748b;
  font-size: .65rem;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.pt-equity-plot { position: relative; min-width: 0; }
.pt-equity-plot svg {
  display: block;
  width: 100%;
  height: 235px;
  overflow: visible;
  cursor: crosshair;
  filter: drop-shadow(0 12px 18px rgba(14, 165, 233, .12));
}
.pt-equity-grid-lines line {
  stroke: rgba(148, 163, 184, .12);
  stroke-width: .35;
  stroke-dasharray: 2 2;
  vector-effect: non-scaling-stroke;
}
.pt-equity-dates {
  display: flex;
  justify-content: space-between;
  padding-top: 7px;
  color: #64748b;
  font-size: .65rem;
}
.pt-equity-plot .pt-chart-tooltip { top: 8px; right: 12px; }
.pt-equity-empty {
  min-height: 220px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #cbd5e1;
  text-align: center;
}
.pt-equity-empty small { color: #64748b; }
.pt-loading-orbit {
  width: 38px;
  height: 38px;
  border: 1px solid rgba(56, 189, 248, .35);
  border-radius: 50%;
  box-shadow: inset 0 0 18px rgba(56, 189, 248, .12);
  position: relative;
}
.pt-loading-orbit::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 16px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #67e8f9;
  box-shadow: 0 0 12px #22d3ee;
  transform-origin: 3px 17px;
  animation: loading-spin 1.5s linear infinite;
}

.pt-summary-card {
  min-height: 76px;
  transition: transform .22s ease, border-color .22s ease, box-shadow .22s ease;
}
.density-cozy .pt-summary-card { min-height: 92px; }
.pt-summary-card:hover {
  z-index: 2;
  transform: translateY(-3px);
  border-color: rgba(125, 211, 252, 0.26);
  box-shadow: 0 17px 35px rgba(0, 0, 0, 0.2);
}

.pt-order-form {
  position: sticky;
  top: 90px;
  z-index: 8;
  border-color: rgba(125, 211, 252, 0.17);
  background:
    radial-gradient(circle at 100% 0, rgba(14, 165, 233, 0.08), transparent 36%),
    linear-gradient(160deg, rgba(14, 24, 42, 0.96), rgba(7, 14, 27, 0.98));
  max-height: calc(100vh - 110px);
  overflow-y: auto;
  box-shadow: 0 24px 55px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.03);
}

.pt-order-form .pt-form-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.pt-order-form .pt-form-row > button { grid-column: 1 / -1; min-height: 42px; }
.pt-order-head-actions { display: flex; align-items: center; gap: 8px; }
.pt-drawer-close { display: none; }

.pt-tabs {
  position: static;
  flex: 1 1 420px;
  width: auto;
  padding: 5px;
  flex-wrap: nowrap;
  overflow-x: auto;
  border-radius: 13px;
  background: rgba(6, 13, 26, 0.78);
  backdrop-filter: blur(18px);
  scrollbar-width: none;
}
.pt-tabs::-webkit-scrollbar { display: none; }
.pt-tab { position: relative; flex: 0 0 auto; min-height: 34px; }
.pt-tab b {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.12);
  color: #94a3b8;
  font-size: 0.6rem;
}
.pt-tab.active b { background: rgba(56, 189, 248, 0.2); color: #bae6fd; }
.pt-tab::after {
  content: '';
  position: absolute;
  right: 12px;
  bottom: 1px;
  left: 12px;
  height: 2px;
  border-radius: 999px;
  background: linear-gradient(90deg, #38bdf8, #2dd4bf);
  transform: scaleX(0);
  transition: transform .2s ease;
}
.pt-tab.active::after { transform: scaleX(1); }

.pt-content-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.pt-content-toolbar > div:first-child { display: flex; flex-direction: column; gap: 2px; }
.pt-content-toolbar strong { font-size: 0.88rem; }
.pt-view-toggle {
  display: flex;
  gap: 3px;
  padding: 3px;
  border: 1px solid rgba(148, 163, 184, 0.12);
  border-radius: 9px;
  background: rgba(5, 10, 22, 0.5);
}
.pt-view-toggle button {
  padding: 5px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #64748b;
  font-size: 0.66rem;
  cursor: pointer;
}
.pt-view-toggle button.active { background: rgba(56, 189, 248, 0.13); color: #bae6fd; }
.pt-mobile-positions.desktop-visible {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.pt-position-card,
.pt-credit-card {
  transition: transform .2s ease, border-color .2s ease, box-shadow .2s ease;
}
.pt-position-card:hover,
.pt-credit-card:hover {
  transform: translateY(-3px);
  border-color: rgba(125, 211, 252, .25);
  box-shadow: 0 17px 38px rgba(0, 0, 0, .2);
}
.pt-table tbody tr { transition: background .16s ease; }
.pt-table tbody tr:hover { background: rgba(56, 189, 248, .045); }

.pt-toast-stack {
  position: fixed;
  top: 88px;
  right: max(16px, calc((100vw - 1280px) / 2));
  z-index: 100;
  display: flex;
  width: min(360px, calc(100vw - 28px));
  flex-direction: column;
  gap: 8px;
}
.pt-alert {
  position: relative;
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 9px;
  overflow: hidden;
  padding: 11px 12px;
  box-shadow: 0 18px 45px rgba(0, 0, 0, 0.3);
  background: rgba(8, 15, 29, 0.94) !important;
}
.pt-alert button {
  border: 0;
  background: transparent;
  color: currentColor;
  font-size: 1rem;
  cursor: pointer;
  opacity: .72;
}
.pt-toast-icon {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.08);
  font-weight: 900;
}
.pt-alert > i {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 2px;
  background: currentColor;
  transform-origin: left;
  animation: toast-progress 4s linear forwards;
}
.pt-alert.error > i { animation-duration: 6s; }
@keyframes toast-progress { to { transform: scaleX(0); } }
.toast-enter-active, .toast-leave-active { transition: opacity .25s ease, transform .25s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateX(24px) scale(.98); }

.pt-mobile-order-fab,
.pt-drawer-backdrop { display: none; }

.pt-modal-layer {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(1, 5, 14, 0.72);
  backdrop-filter: blur(12px);
}
.pt-order-review {
  width: min(480px, 100%);
  overflow: hidden;
  border: 1px solid rgba(125, 211, 252, 0.2);
  border-radius: 20px;
  background:
    radial-gradient(circle at 100% 0, rgba(14, 165, 233, 0.13), transparent 38%),
    #0a1221;
  box-shadow: 0 35px 90px rgba(0, 0, 0, 0.48);
}
.pt-order-review header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: 18px 20px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.11);
}
.pt-order-review h3 { margin: 3px 0 0; font-size: 1.05rem; }
.pt-order-review header button {
  border: 0;
  background: transparent;
  color: #94a3b8;
  font-size: 1.3rem;
  cursor: pointer;
}
.pt-review-symbol {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px;
}
.pt-review-symbol > div { display: flex; flex-direction: column; gap: 2px; }
.pt-review-symbol strong { font-size: 1.3rem; }
.pt-review-symbol span { color: #94a3b8; font-size: .7rem; }
.pt-review-action {
  padding: 6px 9px;
  border-radius: 999px;
  font-size: .7rem !important;
  font-weight: 800;
}
.pt-review-action.buy { color: #fecaca !important; background: rgba(248, 113, 113, .12); }
.pt-review-action.sell { color: #bbf7d0 !important; background: rgba(74, 222, 128, .1); }
.pt-order-review dl { margin: 0; padding: 0 20px; }
.pt-order-review dl div {
  display: flex;
  justify-content: space-between;
  gap: 15px;
  padding: 9px 0;
  border-bottom: 1px solid rgba(148, 163, 184, 0.08);
}
.pt-order-review dt { color: #64748b; font-size: .7rem; }
.pt-order-review dd { margin: 0; color: #e2e8f0; font-size: .74rem; font-weight: 700; text-align: right; }
.pt-order-review > p { margin: 15px 20px 0; color: #64748b; font-size: .66rem; line-height: 1.5; }
.pt-review-actions { display: grid; grid-template-columns: 1fr 1.35fr; gap: 9px; padding: 18px 20px 20px; }
.modal-enter-active, .modal-leave-active { transition: opacity .22s ease; }
.modal-enter-active .pt-order-review, .modal-leave-active .pt-order-review { transition: transform .25s ease, opacity .2s ease; }
.modal-enter-from, .modal-leave-to { opacity: 0; }
.modal-enter-from .pt-order-review, .modal-leave-to .pt-order-review { opacity: 0; transform: translateY(16px) scale(.97); }
.fade-enter-active, .fade-leave-active { transition: opacity .2s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

.pt-skeleton-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(300px, .9fr);
  gap: 14px;
}
.pt-skeleton-main { display: flex; flex-direction: column; gap: 10px; }
.pt-skeleton-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.pt-skeleton-block {
  position: relative;
  overflow: hidden;
  border: 1px solid rgba(148, 163, 184, .09);
  border-radius: 16px;
  background: rgba(15, 23, 42, .56);
}
.pt-skeleton-block::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, transparent 20%, rgba(148, 163, 184, .08) 45%, transparent 70%);
  transform: translateX(-100%);
  animation: skeleton-shimmer 1.25s ease-in-out infinite;
}
.pt-skeleton-status {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #e2e8f0;
  text-align: center;
}
.pt-skeleton-status strong { font-size: 17px; letter-spacing: .04em; }
.pt-skeleton-status small { color: #7f91ab; font-size: 12px; }
.pt-loading-spinner {
  width: 27px;
  height: 27px;
  border: 3px solid rgba(56, 189, 248, .18);
  border-top-color: #38bdf8;
  border-radius: 50%;
  animation: loading-spin .75s linear infinite;
}
@keyframes loading-spin { to { transform: rotate(360deg); } }
.pt-skeleton-block.hero { min-height: 210px; }
.pt-skeleton-block.metric { min-height: 92px; }
.pt-skeleton-block.ticket { min-height: 470px; }
@keyframes skeleton-shimmer { to { transform: translateX(100%); } }

@media (max-width: 900px) {
  .pt-workspace-grid { grid-template-columns: 1fr; }
  .pt-skeleton-workspace { grid-template-columns: 1fr; }
  .pt-skeleton-block.ticket { min-height: 150px; }
  .pt-order-form { position: relative; top: auto; }
  .pt-summary-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .pt-credit-grid { grid-template-columns: 1fr; }
}

@media (max-width: 760px) {
  .paper-trading { padding-bottom: calc(76px + env(safe-area-inset-bottom)); }
  .pt-equity-chart-header { flex-direction: column; }
  .pt-equity-chart-tools { align-items: stretch; width: 100%; }
  .pt-equity-chart-stats { width: 100%; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pt-equity-chart-stats > span:last-child { grid-column: 1 / -1; }
  .pt-equity-visual { grid-template-columns: 1fr; min-height: 205px; }
  .pt-equity-axis { display: none; }
  .pt-equity-plot svg { height: 180px; }
  .pt-account-hero {
    grid-template-columns: 1fr;
    min-height: 0;
  }
  .pt-hero-balance { padding: 20px 18px 8px; }
  .pt-hero-chart { min-height: 125px; padding: 0 16px 12px; }
  .pt-hero-chart svg { height: 110px; }
  .pt-chart-tooltip { top: 4px; right: 16px; }
  .pt-order-form {
    position: fixed;
    right: 0;
    bottom: 0;
    left: 0;
    z-index: 151;
    max-height: min(86vh, 760px);
    overflow-y: auto;
    margin: 0;
    padding: 18px 16px calc(18px + env(safe-area-inset-bottom));
    border-right: 0;
    border-bottom: 0;
    border-left: 0;
    border-radius: 22px 22px 0 0;
    transform: translateY(105%);
    visibility: hidden;
    transition: transform .3s cubic-bezier(.22, .8, .24, 1), visibility .3s;
  }
  .pt-order-form.mobile-open {
    transform: translateY(0);
    visibility: visible;
  }
  .pt-drawer-close {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 1px solid rgba(148, 163, 184, .15);
    border-radius: 50%;
    background: rgba(148, 163, 184, .07);
    color: #cbd5e1;
    font-size: 1.1rem;
    cursor: pointer;
  }
  .pt-drawer-backdrop {
    position: fixed;
    inset: 0;
    z-index: 150;
    display: block;
    border: 0;
    background: rgba(1, 5, 14, .68);
    backdrop-filter: blur(8px);
  }
  .pt-mobile-order-fab {
    position: fixed;
    right: 16px;
    bottom: calc(15px + env(safe-area-inset-bottom));
    z-index: 90;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 48px;
    padding: 10px 18px;
    border: 1px solid rgba(103, 232, 249, .4);
    border-radius: 999px;
    background: linear-gradient(135deg, #0284c7, #0f766e);
    color: white;
    box-shadow: 0 16px 38px rgba(2, 132, 199, .34), inset 0 1px 0 rgba(255,255,255,.18);
    font-size: .78rem;
    font-weight: 850;
    cursor: pointer;
  }
  .pt-mobile-order-fab span { font-size: 1.05rem; }
  .pt-mobile-positions.desktop-visible { grid-template-columns: 1fr; }
  .pt-modal-layer { align-items: end; padding: 0; }
  .pt-order-review { border-radius: 22px 22px 0 0; padding-bottom: env(safe-area-inset-bottom); }
  .modal-enter-from .pt-order-review, .modal-leave-to .pt-order-review { transform: translateY(100%); }
}

@media (max-width: 640px) {
  .paper-trading { gap: 13px; }
  .pt-header { align-items: flex-start; }
  .pt-header-actions { width: 100%; }
  .pt-header-actions .pt-btn { flex: 1; padding-inline: 8px; }
  .pt-subtitle { font-size: 0.82rem; line-height: 1.65; }
  .pt-form-row { grid-template-columns: 1fr; align-items: stretch; }
  .pt-form-row input, .pt-form-row select { min-width: 0; width: 100%; }
  .pt-summary-grid { grid-template-columns: repeat(2, 1fr); }
  .pt-skeleton-grid { grid-template-columns: repeat(2, 1fr); }
  .pt-summary-card { min-height: 88px; padding: 12px; }
  .pt-summary-card .value { font-size: 1rem; }
  .pt-tabs {
    flex: 1 1 100%;
    width: 100%;
    flex-wrap: nowrap;
    overflow-x: auto;
  }
  .pt-tab { flex: 0 0 auto; min-height: 44px; }
  .pt-btn,
  .pt-view-toggle button { min-height: 44px; }
  .pt-btn,
  .pt-tab,
  .pt-view-toggle button,
  .pt-form-row label,
  .pt-summary-card .label,
  .pt-summary-card .sub,
  .pt-credit-main span,
  .pt-credit-main small,
  .pt-credit-metrics dt,
  .pt-equity-chart-stats > span,
  .pt-smart-toggle small,
  .pt-section-kicker { font-size: 0.8rem; }
  .pt-card { padding: 12px; }
  .pt-card-title-row { align-items: flex-end; }
  .pt-smart-fields { grid-template-columns: 1fr; }
  .pt-symbol-input input { flex: 1; }
  .pt-desktop-table { display: none; }
  .pt-mobile-positions { display: grid; gap: 10px; }
  .pt-credit-metrics { grid-template-columns: repeat(2, 1fr); }
  .pt-quick-actions { flex-direction: column; }
  .pt-quick-actions .pt-btn { width: 100%; }
  .pt-tabbar { align-items: stretch; }
  .pt-density-toggle { align-self: flex-end; }
  .pt-chip { min-height: 36px; font-size: 0.78rem; }
  .pt-lot-hint { width: 100%; font-size: 0.76rem; }
  .pt-cost-preview { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pt-cost-preview dt { font-size: 0.72rem; }
  .pt-order-issues { font-size: 0.78rem; }
  .pt-metrics-toggle { min-height: 44px; font-size: 0.8rem; }
  .pt-metrics-toggle small { display: none; }
  .pt-equity-chart-tools { align-items: stretch; width: 100%; }
  .pt-range-switch { overflow-x: auto; }
  .pt-range-switch button { flex: 1 0 auto; min-height: 40px; }
  .pt-table-scroll { max-height: none; }
  .pt-competition-hero { align-items: stretch; flex-direction: column; padding: 18px; }
  .pt-first-competition { align-items: stretch; flex-direction: column; }
  .pt-competition-hero dl { grid-template-columns: 1fr; }
  .pt-competition-join { grid-template-columns: 1fr; align-items: stretch; }
  .pt-competition-join input { min-height: 44px; width: 100%; }
  .pt-competition-status { grid-template-columns: 1fr 1fr; }
  .pt-competition-status .pt-btn { grid-column: 1 / -1; }
  .pt-share-dialog { padding: 18px 14px calc(18px + env(safe-area-inset-bottom)); }
  .pt-share-link { grid-template-columns: 1fr; }
}

@media (prefers-reduced-motion: reduce) {
  .pt-competition-page { animation: none; }
}
</style>
