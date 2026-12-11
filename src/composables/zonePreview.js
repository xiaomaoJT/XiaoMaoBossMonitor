/**
 * 区域设置页「划线快照」纯逻辑（§5.236）
 * ----------------------------------------------------------------------------
 * 这个文件只做两件事：
 *   1. 给一组区域算「划线签名」——只有 zone.rect 变化才算划线变化；
 *      改名、改推送开关、折叠四边面板都不算，绝不触发重新取帧。
 *   2. 把归一化 rect 换算成四边中点，并给快照预览画框 / 区域名 / 边名。
 *
 * 边中点与 CameraTile.vue 共用同一份实现，避免「设置页画的边」和「画面上
 * 真正判边的边」两边漂移。判边本身仍在 useTracker.crossingEdge，本文件不碰。
 */
import { EDGE_KEYS } from './useTracker.js'

const n6 = (v) => {
  const x = Number(v)
  return Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0
}

/** 只含划线几何的签名；调用方用它决定要不要重新取一次画面快照 */
export function zoneRectSignature(zones) {
  return (Array.isArray(zones) ? zones : [])
    .map((z) => {
      const r = z && z.rect
      if (!r) return ''
      return `${z.id}:${n6(r.x)},${n6(r.y)},${n6(r.w)},${n6(r.h)}`
    })
    .filter(Boolean)
    .sort()
    .join('|')
}

/** 通道 + 区域 id 的稳定 key，用于行与预览框联动高亮 */
export function zoneRowKey(camId, id) {
  return `${camId}:${id}`
}

/** 四边中点（设备像素坐标）；顺序与 useTracker.EDGE_KEYS 一致 */
export function edgeMidpoints(rect, w, h) {
  if (!rect) return []
  const x = n6(rect.x) * w
  const y = n6(rect.y) * h
  const rw = n6(rect.w) * w
  const rh = n6(rect.h) * h
  const pts = {
    top: { x: x + rw / 2, y },
    bottom: { x: x + rw / 2, y: y + rh },
    left: { x, y: y + rh / 2 },
    right: { x: x + rw, y: y + rh / 2 }
  }
  return EDGE_KEYS.map((e) => ({ e, x: pts[e].x, y: pts[e].y }))
}

/**
 * 在快照预览的 canvas 上叠加区域框、区域名、自定义边名。
 * 底图由 <img> 铺在 canvas 下面；这里只画叠加层，不碰检测链。
 */
export function drawZoneSnapshot(ctx, zones, opts = {}) {
  if (!ctx) return
  const w = Math.max(1, Number(opts.w) || 1)
  const h = Math.max(1, Number(opts.h) || 1)
  const dpr = Math.max(1, Number(opts.dpr) || 1)
  const activeKey = opts.activeKey || ''
  const keyOf = opts.keyOf || ((z) => z && z.id)
  ctx.clearRect(0, 0, w, h)

  for (const z of Array.isArray(zones) ? zones : []) {
    if (!z || !z.rect) continue
    const r = z.rect
    const x = n6(r.x) * w
    const y = n6(r.y) * h
    const rw = n6(r.w) * w
    const rh = n6(r.h) * h
    const active = !!activeKey && keyOf(z) === activeKey
    const flowOnly = !!z.flowOnly

    ctx.setLineDash(flowOnly ? [3 * dpr, 3 * dpr] : [6 * dpr, 4 * dpr])
    ctx.lineWidth = Math.max(1, (active ? 2 : 1.4) * dpr)
    ctx.strokeStyle = flowOnly
      ? 'rgba(148, 163, 184, 0.9)'
      : active
        ? 'rgba(250, 204, 21, 0.98)'
        : 'rgba(34, 211, 238, 0.72)'
    if (active) {
      ctx.fillStyle = 'rgba(250, 204, 21, 0.10)'
      ctx.fillRect(x, y, rw, rh)
    }
    ctx.strokeRect(x, y, rw, rh)
    ctx.setLineDash([])

    const label = z.name || '区域'
    ctx.font = `${Math.round(10.5 * dpr)}px -apple-system, "PingFang SC", sans-serif`
    const tw = ctx.measureText(label).width
    ctx.fillStyle = 'rgba(6, 30, 38, 0.82)'
    ctx.fillRect(x, y, tw + 10 * dpr, 15 * dpr)
    ctx.fillStyle = active ? '#ffe6a8' : '#a9edff'
    ctx.fillText(label, x + 5 * dpr, y + 11 * dpr)

    if (z.edges && typeof z.edges === 'object') {
      ctx.font = `${Math.round(10 * dpr)}px -apple-system, "PingFang SC", sans-serif`
      for (const m of edgeMidpoints(r, w, h)) {
        const cfg = z.edges[m.e]
        const name = cfg && typeof cfg.name === 'string' ? cfg.name.trim() : ''
        if (!name) continue
        const ew = ctx.measureText(name).width
        ctx.fillStyle = 'rgba(6, 30, 38, 0.82)'
        ctx.fillRect(m.x - ew / 2 - 4 * dpr, m.y - 8 * dpr, ew + 8 * dpr, 14 * dpr)
        ctx.fillStyle = '#ffd48a'
        ctx.fillText(name, m.x - ew / 2, m.y + 2 * dpr)
      }
    }
  }
}
