function money(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '--'
  return number.toLocaleString('zh-TW', { maximumFractionDigits: 0 })
}

function percent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '--'
  return `${number > 0 ? '+' : ''}${number.toFixed(2)}%`
}

function roundedRect(ctx, x, y, width, height, radius) {
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, radius)
}

function drawDiamond(ctx, x, y, size) {
  const gradient = ctx.createLinearGradient(x, y, x + size, y + size)
  gradient.addColorStop(0, '#67e8f9')
  gradient.addColorStop(0.55, '#38bdf8')
  gradient.addColorStop(1, '#818cf8')
  ctx.save()
  ctx.translate(x + size / 2, y + size / 2)
  ctx.rotate(Math.PI / 4)
  ctx.fillStyle = gradient
  ctx.shadowColor = 'rgba(56, 189, 248, .55)'
  ctx.shadowBlur = 24
  ctx.fillRect(-size * 0.34, -size * 0.34, size * 0.68, size * 0.68)
  ctx.restore()
}

export async function createPerformanceCardBlob(performance, shareUrl) {
  const canvas = document.createElement('canvas')
  canvas.width = 1200
  canvas.height = 630
  const ctx = canvas.getContext('2d')
  const background = ctx.createLinearGradient(0, 0, 1200, 630)
  background.addColorStop(0, '#050b16')
  background.addColorStop(0.55, '#08182a')
  background.addColorStop(1, '#0b2236')
  ctx.fillStyle = background
  ctx.fillRect(0, 0, 1200, 630)

  const glow = ctx.createRadialGradient(1030, 90, 0, 1030, 90, 430)
  glow.addColorStop(0, 'rgba(56, 189, 248, .18)')
  glow.addColorStop(1, 'rgba(56, 189, 248, 0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, 1200, 630)

  drawDiamond(ctx, 72, 66, 58)
  ctx.fillStyle = '#f1f5f9'
  ctx.font = '800 34px system-ui, -apple-system, sans-serif'
  ctx.fillText('QuantGems® 模擬交易系統', 158, 105)
  ctx.fillStyle = '#7dd3fc'
  ctx.font = '700 19px system-ui, -apple-system, sans-serif'
  ctx.fillText(performance.competition?.title || '模擬交易績效', 76, 160)

  ctx.fillStyle = '#94a3b8'
  ctx.font = '600 23px system-ui, -apple-system, sans-serif'
  ctx.fillText(performance.displayName || '匿名投資人', 76, 220)

  const gain = Number(performance.returnPct) >= 0
  ctx.fillStyle = gain ? '#f87171' : '#4ade80'
  ctx.font = '850 92px system-ui, -apple-system, sans-serif'
  ctx.fillText(percent(performance.returnPct), 70, 325)
  ctx.fillStyle = '#94a3b8'
  ctx.font = '600 19px system-ui, -apple-system, sans-serif'
  ctx.fillText('總報酬率', 76, 358)

  const metrics = [
    ['總資產', `NT$ ${money(performance.equity)}`],
    ['最大回撤', percent(performance.maxDrawdownPct)],
    ['交易筆數', `${money(performance.tradeCount)} 筆`],
    ['競賽排名', performance.competition?.rank ? `第 ${performance.competition.rank} 名` : '尚未取得名次'],
  ]
  metrics.forEach(([label, value], index) => {
    const x = 560 + (index % 2) * 286
    const y = 205 + Math.floor(index / 2) * 138
    roundedRect(ctx, x, y, 258, 108, 18)
    ctx.fillStyle = 'rgba(15, 35, 58, .78)'
    ctx.fill()
    ctx.strokeStyle = 'rgba(125, 211, 252, .16)'
    ctx.stroke()
    ctx.fillStyle = '#7f91ab'
    ctx.font = '600 17px system-ui, -apple-system, sans-serif'
    ctx.fillText(label, x + 22, y + 33)
    ctx.fillStyle = '#e0f2fe'
    ctx.font = '800 25px system-ui, -apple-system, sans-serif'
    ctx.fillText(value, x + 22, y + 73)
  })

  ctx.strokeStyle = 'rgba(148, 163, 184, .18)'
  ctx.beginPath()
  ctx.moveTo(76, 493)
  ctx.lineTo(1124, 493)
  ctx.stroke()
  ctx.fillStyle = '#94a3b8'
  ctx.font = '500 16px system-ui, -apple-system, sans-serif'
  ctx.fillText('模擬結果僅供研究與學習參考，不代表未來績效。', 76, 535)
  ctx.fillStyle = '#67e8f9'
  ctx.font = '700 17px system-ui, -apple-system, sans-serif'
  ctx.fillText('paper.quantgems.com', 76, 574)
  if (shareUrl) {
    ctx.fillStyle = '#64748b'
    ctx.font = '500 14px system-ui, -apple-system, sans-serif'
    ctx.textAlign = 'right'
    ctx.fillText(String(shareUrl).replace(/^https?:\/\//, '').slice(0, 72), 1124, 574)
    ctx.textAlign = 'left'
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('無法產生績效圖片'))
    }, 'image/png', 0.95)
  })
}

export function downloadPerformanceCard(blob, filename = 'quantgems-performance.png') {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
