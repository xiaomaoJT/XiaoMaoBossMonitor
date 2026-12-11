/**
 * 轻量多目标跟踪器（零模型，纯几何）
 * ----------------------------------------------------------------------------
 * 为什么需要它：人形检测每一帧都是「一堆互不相干的框」，没有身份。
 * 而下面这些事情全部依赖同一个人的**跨帧连续性**：
 *
 *   - 走入区域 / 走出区域   → 要知道「这一帧的框」和「上一帧的框」是同一个人
 *   - 徘徊检测             → 要知道这个人在这儿待了多久、动没动地方
 *   - 人员计数             → 要知道是不是同一个人的第 N 帧（否则一帧算一个人）
 *   - 人脸去重             → 同一个人不需要每隔 5 秒重复提人脸特征
 *
 * 所以它是这四项功能的公共底座，本身不花任何算力（不跑模型）。
 *
 * 算法：IoU + 质心距离的贪心匹配（比匈牙利算法简单，实际效果足够），
 * 匹配不上的轨迹进入「丢失容忍」状态而不是立刻删除——人被遮挡一两帧很常见，
 * 直接删掉会导致同一个人被当成两个人反复计数。
 */

const EPS = 1e-6
/** §5.221 关联预测：最多按最近速度外推 0.5s，速度本身也限幅，防止单帧抖动把轨迹打飞 */
const MAX_PREDICT_SEC = 0.5
const MAX_PREDICT_V = 1.2
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function iou(a, b) {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const w = x2 - x1
  const h = y2 - y1
  if (w <= 0 || h <= 0) return 0
  const inter = w * h
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

/** 归一化矩形是否包含点 */
export function rectHas(rect, x, y) {
  if (!rect) return true
  return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h
}

/** 检测框的「脚点」：区域判定用它比用中心点更符合直觉（人站在区域内） */
export function footOf(box) {
  return { x: box.x + box.w / 2, y: box.y + box.h }
}

/* ============ §5.232 区域四边命名与判边 ============
 * 区域是轴对齐矩形 {x,y,w,h}，四条边天然存在。几何 key 固定，业务名由用户自定义
 * （存在 zone.edges[edge].name，空则回落 EDGE_FALLBACK）。判边只在 enter/exit 边沿
 * 那一帧调用一次（O(4) 线段相交），不逐帧算、不新增模型，零推理开销。 */
export const EDGE_KEYS = ['top', 'bottom', 'left', 'right']
export const EDGE_FALLBACK = { top: '上边', bottom: '下边', left: '左边', right: '右边' }
/** 取边的显示名：自定义名优先，空回落几何方位名 */
export function edgeNameOf(zone, edge) {
  const custom = zone && zone.edges && zone.edges[edge] && zone.edges[edge].name
  return (typeof custom === 'string' && custom.trim()) ? custom.trim() : (EDGE_FALLBACK[edge] || '边')
}

/**
 * 判边：取「跨界前脚点 → 当前脚点」线段，与矩形四边求交，交点落在哪条边归哪条边。
 * enter 时从历史倒查最后一个区外点，exit 时倒查最后一个区内点；无有效线段返回 null
 * （调用方标 edgeStale=true，如轨迹消失型出场）。
 * @returns {{edge:'top'|'bottom'|'left'|'right'}|null}
 */
export function crossingEdge(rect, history, foot, entering) {
  if (!rect || !foot || !Array.isArray(history) || history.length < 2) return null
  const prev = (() => {
    for (let i = history.length - 1; i >= 0; i--) {
      const p = history[i]
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue
      // enter 找区外点（inside!==true），exit 找区内点（inside!==false）
      if (rectHas(rect, p.x, p.y) !== entering) return p
    }
    return null
  })()
  if (!prev) return null
  const L = rect.x, R = rect.x + rect.w, T = rect.y, B = rect.y + rect.h
  const sides = [
    { edge: 'top', ax: L, ay: T, bx: R, by: T },
    { edge: 'bottom', ax: L, ay: B, bx: R, by: B },
    { edge: 'left', ax: L, ay: T, bx: L, by: B },
    { edge: 'right', ax: R, ay: T, bx: R, by: B }
  ]
  const cross = (ax, ay, bx, by) => ax * by - ay * bx
  const rx = foot.x - prev.x, ry = foot.y - prev.y
  let best = null
  for (const s of sides) {
    const sx = s.bx - s.ax, sy = s.by - s.ay
    const denom = cross(rx, ry, sx, sy)
    if (Math.abs(denom) < 1e-12) continue // 平行：贴边走，不算穿越
    const qx = s.ax - prev.x, qy = s.ay - prev.y
    const t = cross(qx, qy, sx, sy) / denom
    const u = cross(qx, qy, rx, ry) / denom
    if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) continue
    if (!best || t < best.t) best = { edge: s.edge, t }
  }
  return best ? { edge: best.edge } : null
}

/**
 * §5.224 出区外推：短暂丢失（misses>0）时用已平滑的 vx/vy 预测当前脚点。
 * 只在轨迹已确认（hits>=3）时速度才有可信度；dt 与速度都限幅，避免单帧抖动
 * 把脚点打飞。misses===0 一律用真实脚点，绝不外推。
 */
export function predictedFoot(tr, t) {
  if (!tr || !tr.foot) return null
  if (!tr.misses || tr.hits < 3) return tr.foot
  const dt = Math.max(0, Math.min(MAX_PREDICT_SEC, (t - (tr.lastSeen || 0)) / 1000))
  if (!dt) return tr.foot
  return {
    x: tr.foot.x + clamp(tr.vx || 0, -MAX_PREDICT_V, MAX_PREDICT_V) * dt,
    y: tr.foot.y + clamp(tr.vy || 0, -MAX_PREDICT_V, MAX_PREDICT_V) * dt
  }
}

/** §5.224 身份随事件走：轨迹消失后消费侧不再回已删除的 res.tracks 找人脸 */
export function faceGid(tr) {
  return tr && tr.face && tr.face.id ? tr.face.name : null
}

/**
 * §5.218 区域用途判据：标记了 `flowOnly` 的区域只给人员流向当「进出闸门」。
 *
 * 它仍然要产生 enter / exit 边沿，流向引擎靠这两类事件串链；但它不再产生
 * 走入 / 走出 / 徘徊报警，也不进人员计数 / 驻留 / 分钟线统计。
 * 判据放在零依赖的 tracker 层，前端 useAiExtras 与后端 analyzer 共用同一份。
 */
export function isFlowOnlyZone(zone) {
  return !!(zone && zone.flowOnly === true)
}

export class Tracker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.iouThreshold=0.2] 匹配所需的最小 IoU
   * @param {number} [opts.maxDistance=0.22] 匹配允许的最大质心距离（归一化）
   * @param {number} [opts.maxMisses=12] 连续多少帧没匹配上才删除轨迹
   * @param {number} [opts.minHits=2] 连续命中多少帧才算「确认目标」
   * @param {number} [opts.historyMs=60000] 轨迹位置历史保留时长
   * @param {number} [opts.exitPredictMisses=3] §5.224 短暂丢失仍做区域检查的帧数上限；
   *        用 vx/vy 外推脚点，人刚出画就产 exit，不再等 12 帧轨迹消失
   */
  constructor(opts = {}) {
    this.iouThreshold = opts.iouThreshold ?? 0.2
    this.maxDistance = opts.maxDistance ?? 0.22
    this.maxMisses = opts.maxMisses ?? 12
    this.minHits = opts.minHits ?? 2
    this.historyMs = opts.historyMs ?? 60000
    this.historyMax = opts.historyMax ?? 180
    this.exitPredictMisses = opts.exitPredictMisses ?? 3

    /** @type {Array} 活动轨迹 */
    this.tracks = []
    this.nextId = 1
    /** @type {Array} 检测区域（由外部按通道配置注入） */
    this.zones = []
    /*
     * 累计统计。§5.182：
     *   - stats 是**全通道汇总**（画面人数 current / 总进 totalIn / 总出 totalOut），
     *     等于各开启计数的真实区域之和，老代码读它照常工作；
     *   - zoneStats 是**按区域独立累计**：zoneId -> { totalIn, totalOut }。
     *     只有真实区域（非虚拟）且 countEnabled !== false 才累计。
     *     两级分段 + 重启恢复都从这里取，stats 由它求和派生。
     * §5.189：zoneQuality 是**另一套量纲**，回答「区内去重人数 / 峰值同时人数 /
     * 平均停留」，不碰 totalIn，避免与「累计经过人次」混成一条统计。
     */
    this.stats = { current: 0, totalIn: 0, totalOut: 0 }
    /** @type {Object<string,{totalIn:number,totalOut:number}>} */
    this.zoneStats = {}
    /** @type {Object<string,{keys:Set<string>,peak:number,dwellSum:number,dwellSamples:number}>} */
    this.zoneQuality = {}
    /**
     * §5.195 分钟峰值线 + 停留直方图：zoneId -> { minutes:{'m':峰值}, dwellBuckets:[9] }。
     * 与 zoneQuality 同为「区内人数」量纲，但这里按本地分钟存时间线，
     * 只记边沿时刻（踏入取此刻区内人数、离开记一次停留），不是每帧轮询。
     */
    this.zoneTimeline = {}
  }

  /** 停留时长落哪个桶（与 seriesStats.DWELL_EDGES_MS 同口径，内嵌避免探针切片缺依赖） */
  _dwellBucket(ms) {
    const edges = [1000, 3000, 10000, 30000, 60000, 180000, 600000, 1800000]
    const v = Number(ms)
    if (!Number.isFinite(v) || v <= 0) return 0
    for (let i = 0; i < edges.length; i += 1) if (v < edges[i]) return i
    return 8
  }

  /** 是否计入某区域的计数（真实区域 + 非仅流向区域 + 区域级计数开关默认开） */
  _countsFor(zone) {
    return !!(zone && !zone.virtual && !isFlowOnlyZone(zone) && zone.countEnabled !== false)
  }

  /** 由 zoneStats 重算全通道汇总 totalIn / totalOut */
  _recountStats() {
    let ti = 0
    let to = 0
    for (const zs of Object.values(this.zoneStats)) {
      ti += zs.totalIn || 0
      to += zs.totalOut || 0
    }
    this.stats.totalIn = ti
    this.stats.totalOut = to
  }

  /**
   * §5.182 / §5.189 恢复注入：把某天各区域的累计人次与驻留快照灌进计数器
   * （重启后从今日存档续上）。zoneQuality 是新增的可选第二参，老调用方不受影响。
   * @param {Object<string,{totalIn?:number,totalOut?:number}>} zoneCounts zoneId -> 累计
   * @param {Object<string,object>} [zoneQuality] zoneId -> 驻留快照
   */
  restoreZoneCounts(zoneCounts, zoneQuality, zoneTimeline) {
    this.zoneStats = {}
    if (zoneCounts && typeof zoneCounts === 'object') {
      for (const [id, raw] of Object.entries(zoneCounts)) {
        const ti = Math.max(0, Math.floor(Number(raw && raw.totalIn) || 0))
        const to = Math.max(0, Math.floor(Number(raw && raw.totalOut) || 0))
        this.zoneStats[id] = { totalIn: ti, totalOut: to }
      }
    }
    this._recountStats()
    this.restoreZoneQuality(zoneQuality)
    this.restoreZoneTimeline(zoneTimeline)
  }

  /** §5.189 恢复区域驻留快照：keys 用来续上当日去重，unique 兼容只有聚合值的老档 */
  restoreZoneQuality(zoneQuality) {
    this.zoneQuality = {}
    if (!zoneQuality || typeof zoneQuality !== 'object') return
    for (const [id, raw] of Object.entries(zoneQuality)) {
      const z = raw && typeof raw === 'object' ? raw : {}
      const keys = Array.isArray(z.keys) ? z.keys.map((k) => String(k).slice(0, 32)).filter(Boolean).slice(0, 512) : []
      const uniq = Math.max(0, Math.floor(Number(z.unique) || 0))
      this.zoneQuality[String(id).slice(0, 64)] = {
        keys: new Set(keys),
        unique: Math.max(uniq, keys.length),
        peak: Math.max(0, Math.floor(Number(z.peak) || 0)),
        dwellSum: Math.max(0, Math.floor(Number(z.dwellSum) || 0)),
        dwellSamples: Math.max(0, Math.floor(Number(z.dwellSamples) || 0))
      }
    }
  }

  /** §5.195 恢复当日分钟线 / 停留直方图（老档没有就留空，不碰别的快照） */
  restoreZoneTimeline(zoneTimeline) {
    this.zoneTimeline = {}
    if (!zoneTimeline || typeof zoneTimeline !== 'object') return
    for (const [id, raw] of Object.entries(zoneTimeline)) {
      const z = raw && typeof raw === 'object' ? raw : {}
      const minutes = {}
      const src = z.minutes && typeof z.minutes === 'object' ? z.minutes : {}
      for (const [m, v] of Object.entries(src)) {
        const min = Math.floor(Number(m))
        const peak = Math.max(0, Math.floor(Number(v) || 0))
        if (min >= 0 && min < 1440 && peak > 0) minutes[String(min)] = peak
      }
      const hist = Array.isArray(z.dwellBuckets) ? z.dwellBuckets : []
      this.zoneTimeline[String(id).slice(0, 64)] = {
        name: String(z.name || '区域').slice(0, 24),
        minutes,
        dwellBuckets: Array.from({ length: 9 }, (_, i) => Math.max(0, Math.floor(Number(hist[i]) || 0)))
      }
    }
  }

  /** 每日 00:00 归零：累计与驻留都清，轨迹保留（避免跨天误判为走出） */
  clearZoneCounts() {
    this.zoneStats = {}
    this.zoneQuality = {}
    this.zoneTimeline = {}
    this._recountStats()
  }

  /** §5.189 区域驻留桶（真实且开启计数的区域才建） */
  _zoneQualityFor(zoneId) {
    let zq = this.zoneQuality[zoneId]
    if (!zq) {
      zq = { keys: new Set(), unique: 0, peak: 0, dwellSum: 0, dwellSamples: 0 }
      this.zoneQuality[zoneId] = zq
    }
    return zq
  }

  /** §5.189 去重键：优先人脸库 id（跨轨迹稳定），陌生人退回本通道 trackId */
  _zoneTrackKey(tr) {
    const faceId = Math.max(0, Math.floor(Number(tr && tr.face && tr.face.id) || 0))
    if (faceId > 0) return `f${faceId}`
    return `t${Math.max(0, Math.floor(Number(tr && tr.id) || 0))}`
  }

  /** §5.195 分钟线桶（真实且开启计数的区域才建） */
  _zoneTimelineFor(zoneId) {
    let zt = this.zoneTimeline[zoneId]
    if (!zt) {
      zt = { name: '区域', minutes: {}, dwellBuckets: Array(9).fill(0) }
      this.zoneTimeline[zoneId] = zt
    }
    return zt
  }

  /** §5.189 / §5.195 踏入区域：记去重身份 + 此刻区内人数峰值（含该分钟的时间线） */
  _qualityEnter(zone, tr, at = Date.now()) {
    if (!this._countsFor(zone)) return
    const zq = this._zoneQualityFor(zone.id)
    zq.keys.add(this._zoneTrackKey(tr))
    zq.unique = zq.keys.size
    const inside = this._insideCount(zone.id)
    zq.peak = Math.max(zq.peak, inside)
    const zt = this._zoneTimelineFor(zone.id)
    zt.name = zone.name || zt.name
    const d = new Date(Math.max(0, Number(at) || 0))
    const minute = d.getHours() * 60 + d.getMinutes()
    const m = String(minute)
    if (inside > (zt.minutes[m] || 0)) zt.minutes[m] = inside
  }

  /** §5.189 / §5.195 离开区域：累计真实停留 + 落入分钟时间线的分桶（短停留也记） */
  _qualityLeave(zone, dwellMs, at = Date.now()) {
    if (!this._countsFor(zone)) return
    const ms = Number(dwellMs)
    if (!Number.isFinite(ms) || ms <= 0) return
    const zq = this._zoneQualityFor(zone.id)
    zq.dwellSum += ms
    zq.dwellSamples += 1
    const zt = this._zoneTimelineFor(zone.id)
    zt.dwellBuckets[this._dwellBucket(ms)] += 1
    // at 仅用于将来扩展；分桶不需要时刻，保留参数让调用方语义一致
    void at
  }

  /** 区域级累计快照，供采样事件携带 / 存档：{ zoneId: { name, totalIn, totalOut } } */
  zoneCountSnapshot() {
    const out = {}
    for (const zone of this.zones) {
      if (!this._countsFor(zone)) continue
      const zs = this.zoneStats[zone.id]
      out[zone.id] = {
        name: zone.name || '区域',
        totalIn: (zs && zs.totalIn) || 0,
        totalOut: (zs && zs.totalOut) || 0
      }
    }
    return out
  }

  /** §5.189 区域驻留快照：Set 不直接过 IPC，keys 只留前 512 个供重启续去重 */
  zoneQualitySnapshot() {
    const out = {}
    for (const zone of this.zones) {
      if (!this._countsFor(zone)) continue
      const zq = this.zoneQuality[zone.id]
      const keys = zq ? Array.from(zq.keys).slice(0, 512) : []
      out[zone.id] = {
        name: zone.name || '区域',
        unique: zq ? Math.max(zq.unique, keys.length) : 0,
        peak: (zq && zq.peak) || 0,
        dwellSum: (zq && zq.dwellSum) || 0,
        dwellSamples: (zq && zq.dwellSamples) || 0,
        keys
      }
    }
    return out
  }

  /** §5.195 分钟线快照：60 秒采样随 countStatOnly 一起落日存档，供 p50/p95 与峰值时间线用 */
  zoneTimelineSnapshot() {
    const out = {}
    for (const zone of this.zones) {
      if (!this._countsFor(zone)) continue
      const zt = this.zoneTimeline[zone.id]
      if (!zt) continue
      // 有界：最多 360 个分钟键，超了丢峰值最小的（可视化只看高峰）
      const entries = Object.entries(zt.minutes)
        .map(([m, v]) => [Number(m), Math.max(0, Math.floor(Number(v) || 0))])
        .filter(([m, v]) => m >= 0 && m < 1440 && v > 0)
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 360)
        .sort((a, b) => a[0] - b[0])
      const minutes = {}
      for (const [m, v] of entries) minutes[String(m)] = v
      out[zone.id] = {
        name: zone.name || zt.name || '区域',
        minutes,
        dwellBuckets: zt.dwellBuckets.slice(0, 9)
      }
    }
    return out
  }

  /** 更新区域配置（设置里改了区域后调用） */
  setZones(zones) {
    this.zones = Array.isArray(zones) ? zones : []
    // 区域被删掉时，轨迹里对应的状态也清掉，避免残留
    const ids = new Set(this.zones.map((z) => z.id))
    for (const tr of this.tracks) {
      Object.keys(tr.zones).forEach((k) => {
        if (!ids.has(k)) delete tr.zones[k]
      })
    }
    // §5.182 / §5.189：区域被删时同步清掉累计与驻留，避免幽灵段；重算汇总
    let changed = false
    for (const k of Object.keys(this.zoneStats)) {
      if (!ids.has(k)) { delete this.zoneStats[k]; changed = true }
    }
    for (const k of Object.keys(this.zoneQuality)) {
      if (!ids.has(k)) delete this.zoneQuality[k]
    }
    for (const k of Object.keys(this.zoneTimeline)) {
      if (!ids.has(k)) delete this.zoneTimeline[k]
    }
    if (changed) this._recountStats()
  }

  reset() {
    this.tracks = []
    this.nextId = 1
    this.stats = { current: 0, totalIn: 0, totalOut: 0 }
    this.zoneStats = {}
    this.zoneQuality = {}
    this.zoneTimeline = {}
  }

  /** 已确认（连续命中达标）的轨迹 */
  get confirmed() {
    return this.tracks.filter((t) => t.hits >= this.minHits && t.misses === 0)
  }

  /**
   * 喂一帧检测结果。
   * @param {Array<{x:number,y:number,w:number,h:number,score:number}>} detections 归一化框
   * @param {number} [now] 时间戳（毫秒），默认取当前时间
   * @returns {{tracks:Array, events:Array}} events 里是 enter / exit / loiter 边沿事件
   */
  update(detections, now) {
    const t = now || Date.now()
    const list = Array.isArray(detections) ? detections : []
    const events = []

    /* ---------- 1. 贪心匹配 ---------- */
    const pairs = []
    for (const tr of this.tracks) {
      for (let i = 0; i < list.length; i++) {
        const d = list[i]
        const ov = iou(tr.box, d)
        const dcx = d.x + d.w / 2
        const dcy = d.y + d.h / 2
        const distNow = Math.hypot(dcx - tr.cx, dcy - tr.cy)
        /*
         * §5.221 速度外推：原来只算当前位置距离，人走快一点、或短暂丢失后重新出现，
         * 就超过 maxDistance 被当成新轨迹；旧轨迹带着 12 帧前的框消失，
         * 流向起点抓拍于是把旧框画到新画面上。这里用已平滑的 vx/vy 预测一帧，
         * 只在轨迹已确认且速度可信时生效；限幅 + 短窗口避免把 A 匹到 B。
         */
        const dt = Math.max(0, Math.min(MAX_PREDICT_SEC, (t - tr.lastSeen) / 1000))
        const canPredict = tr.hits >= 3 && tr.misses <= 2 && dt > 0.05
        const pcx = canPredict ? tr.cx + clamp(tr.vx, -MAX_PREDICT_V, MAX_PREDICT_V) * dt : tr.cx
        const pcy = canPredict ? tr.cy + clamp(tr.vy, -MAX_PREDICT_V, MAX_PREDICT_V) * dt : tr.cy
        const dist = canPredict ? Math.min(distNow, Math.hypot(dcx - pcx, dcy - pcy)) : distNow
        // IoU 和质心距离满足其一就允许配对：IoU 管慢速，距离（含预测）管快速移动
        if (ov < this.iouThreshold && dist > this.maxDistance) continue
        const cost = 1 - ov + (dist / Math.max(EPS, this.maxDistance)) * 0.45
        pairs.push({ tr, i, cost })
      }
    }
    pairs.sort((a, b) => a.cost - b.cost)

    const usedTrack = new Set()
    const usedDet = new Set()
    for (const p of pairs) {
      if (usedTrack.has(p.tr.id) || usedDet.has(p.i)) continue
      usedTrack.add(p.tr.id)
      usedDet.add(p.i)
      this._bind(p.tr, list[p.i], t)
    }

    /* ---------- 2. 未匹配的轨迹：丢失计数 ---------- */
    for (const tr of this.tracks) {
      if (!usedTrack.has(tr.id)) tr.misses += 1
    }

    /* ---------- 3. 未匹配的检测：新建轨迹 ---------- */
    for (let i = 0; i < list.length; i++) {
      if (!usedDet.has(i)) this.tracks.push(this._born(list[i], t))
    }

    /* ---------- 4. 清掉长时间没出现的轨迹 ---------- */
    if (this.tracks.some((tr) => tr.misses > this.maxMisses)) {
      const gone = this.tracks.filter((tr) => tr.misses > this.maxMisses)
      // 轨迹消失也算「离开」：否则人走出画面后，区域里的计数会一直挂着他
      for (const tr of gone) this._zoneLeaveAll(tr, t, events)
      this.tracks = this.tracks.filter((tr) => tr.misses <= this.maxMisses)
    }

    /* ---------- 5. 区域规则（进出 / 徘徊） ----------
     * §5.224 短暂丢失也检查：小区域 + 贴边视角下人一出区域往往紧接着出画，
     * 若只在 misses===0 才检查，这段空档就没有事件，要等 12 帧轨迹消失才补。
     * 外推脚点只在 hits>=3 的已确认轨迹上生效，误判风险可控。 */
    for (const tr of this.tracks) {
      if (tr.hits >= this.minHits && tr.misses <= this.exitPredictMisses) this._zoneCheck(tr, t, events)
    }

    /* ---------- 6. 统计 ---------- */
    this.stats.current = this.confirmed.length

    return { tracks: this.tracks, events }
  }

  /* ==================== 内部 ==================== */
  _born(box, t) {
    const foot = footOf(box)
    return {
      id: this.nextId++,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      score: box.score || 0,
      cx: box.x + box.w / 2,
      cy: box.y + box.h / 2,
      foot,
      /** 速度（归一化单位 / 秒），做指数平滑 */
      vx: 0,
      vy: 0,
      hits: 1,
      misses: 0,
      firstSeen: t,
      lastSeen: t,
      /** 每个区域的进出 / 徘徊状态 */
      zones: {},
      history: [{ t, x: foot.x, y: foot.y }],
      /** 人脸识别结果（由外部回填，用于去重） */
      face: null,
      /** 上一次「尝试」提特征的时刻（成功或失败都记）—— 失败重试的节流闸门 */
      faceAt: 0,
      /** 上一次「成功」提特征的时刻——复用闸门只看这个，避免一次失败就把人锁死一个去重窗 */
      faceOkAt: 0,
      /**
       * 上一次发起「头区补检」的时刻（无论检出与否都记）。
       * tracksDueForFace 的窗口节流**只看它** —— 不能复用 faceAt：
       * faceAt 只在「检出脸并去提特征」时才写，漏检的人头会永远没被记过 → 每帧都重检。
       */
      faceSearchAt: 0
    }
  }

  _bind(tr, box, t) {
    const ncx = box.x + box.w / 2
    const ncy = box.y + box.h / 2
    const dt = Math.max(1, t - tr.lastSeen) / 1000
    const vx = (ncx - tr.cx) / dt
    const vy = (ncy - tr.cy) / dt
    // 指数平滑，避免单帧抖动把速度打飞
    tr.vx = tr.vx * 0.6 + vx * 0.4
    tr.vy = tr.vy * 0.6 + vy * 0.4

    tr.box = { x: box.x, y: box.y, w: box.w, h: box.h }
    tr.score = box.score || tr.score
    tr.cx = ncx
    tr.cy = ncy
    tr.foot = footOf(box)
    tr.hits += 1
    tr.misses = 0
    tr.lastSeen = t

    tr.history.push({ t, x: tr.foot.x, y: tr.foot.y })
    this._trimHistory(tr, t)
  }

  _trimHistory(tr, t) {
    const minT = t - this.historyMs
    let cut = 0
    while (cut < tr.history.length - 2 && tr.history[cut].t < minT) cut += 1
    if (cut > 0) tr.history.splice(0, cut)
    if (tr.history.length > this.historyMax) {
      tr.history.splice(0, tr.history.length - this.historyMax)
    }
  }

  /** 轨迹在最近窗口内的活动范围（外接矩形对角线长度，归一化） */
  _span(tr, t, windowMs) {
    const from = t - windowMs
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let n = 0
    for (let i = tr.history.length - 1; i >= 0; i--) {
      const h = tr.history[i]
      if (h.t < from) break
      if (h.x < minX) minX = h.x
      if (h.y < minY) minY = h.y
      if (h.x > maxX) maxX = h.x
      if (h.y > maxY) maxY = h.y
      n += 1
    }
    if (n < 2) return 0
    return Math.hypot(maxX - minX, maxY - minY)
  }

  /**
   * 某个区域内此刻有几个人（含刚踏入的那一个）。
   *
   * 只给事件文案用：`有 N 人走入 …`。以前区域事件里只有「有人」，用户看不出
   * 这是一个人还是一群人（2026-11-07 反馈「人数和通道名都没有，不够直观」）。
   * 口径固定为「此刻该区域内的轨迹数」—— 单人事件仍然是 1，不会出现 0。
   */
  _insideCount(zoneId) {
    let n = 0
    for (const tr of this.tracks) {
      const z = tr.zones && tr.zones[zoneId]
      if (z && z.inside) n += 1
    }
    return n
  }

  /** 离开全部区域（轨迹消失时用） */
  _zoneLeaveAll(tr, t, events) {
    for (const key of Object.keys(tr.zones)) {
      const st = tr.zones[key]
      if (!st.inside) continue
      st.inside = false
      const zone = this.zones.find((z) => z.id === key)
      const dwellMs = st.since ? t - st.since : 0
      // §5.189 短停留也计入真实驻留，但它不该产生 exit 事件 / totalOut
      this._qualityLeave(zone, dwellMs, t)
      if (zone && zone.enterExit !== false) {
        events.push({
          kind: 'exit',
          zoneId: key,
          zoneName: zone.name || '区域',
          trackId: tr.id,
          at: t,
          box: { ...tr.box },
          /**
           * §5.221 轨迹消失型出场的 box 是最后一次成功匹配的位置，最多已经旧了
           * maxMisses 帧。抓拍侧必须据此改用「最后位置」标注或同身份的新框，
           * 不能把它当成当前帧的人体框画成实心蓝框。
           */
          boxStale: true,
          boxAt: tr.lastSeen || t,
          dwellMs,
          gone: true,
          // §5.224 身份随事件走：这是最容易丢身份的一条路径
          gid: faceGid(tr),
          // 走出的是「这一个人」；区域里还剩几个不影响这条事件的主体
          people: 1,
          // 虚拟区域（人员流向的「画面全区域」）：只产事件，不计入人员计数
          virtual: !!zone.virtual,
          // §5.218 仅流向区域：事件只喂流向引擎，不作为区域事件 / 计数
          flowOnly: isFlowOnlyZone(zone),
          // §5.232 轨迹消失型出场没有真实跨界脚点，边判不出 → 如实标 stale，文案说方向不确定
          edge: null,
          edgeName: '',
          edgeStale: true
        })
        if (this._countsFor(zone)) {
          const zs = this.zoneStats[key] || (this.zoneStats[key] = { totalIn: 0, totalOut: 0 })
          zs.totalOut += 1
          this._recountStats()
        }
      }
    }
  }

  _zoneCheck(tr, t, events) {
    if (!this.zones.length) return
    // §5.224 短暂丢失用外推脚点判进出；misses===0 时 predictedFoot 直接返回真实脚点
    const foot = predictedFoot(tr, t) || tr.foot
    for (const zone of this.zones) {
      const rect = zone.rect
      const inNow = rectHas(rect, foot.x, foot.y)
      let st = tr.zones[zone.id]
      if (!st) {
        st = { inside: false, since: 0, loitered: false, lastSeen: 0 }
        tr.zones[zone.id] = st
      }
      if (inNow) st.lastSeen = t

      /* ---- 进入 ---- */
      if (inNow && !st.inside) {
        st.inside = true
        st.since = t
        st.loitered = false
        // §5.189 独立于 enter 事件 / totalIn：只要真实计数区域就记驻留质量
        this._qualityEnter(zone, tr, t)
        if (zone.enterExit !== false) {
          // §5.232 判边：跨界前脚点→当前脚点线段与矩形四边求交；判不出标 stale
          const cr = crossingEdge(rect, tr.history, foot, true)
          events.push({
            kind: 'enter',
            zoneId: zone.id,
            zoneName: zone.name || '区域',
            trackId: tr.id,
            at: t,
            box: { ...tr.box },
            score: tr.score,
            // §5.224 身份随事件走：消费侧不再回 res.tracks 找（轨迹消失时已被删）
            gid: faceGid(tr),
            // 此刻该区域里有几个人（含刚踏入的这一个）：事件文案「有 N 人走入 …」
            people: Math.max(1, this._insideCount(zone.id)),
            // 虚拟区域（人员流向的「画面全区域」）：只产事件，不计入人员计数
            virtual: !!zone.virtual,
            // §5.218 仅流向区域：事件只喂流向引擎，不作为区域事件 / 计数
            flowOnly: isFlowOnlyZone(zone),
            // §5.232 四边：edge=几何 key、edgeName=显示名；判不出边则 edgeStale
            edge: cr ? cr.edge : null,
            edgeName: cr ? edgeNameOf(zone, cr.edge) : '',
            edgeStale: !cr
          })
          if (this._countsFor(zone)) {
            const zs = this.zoneStats[zone.id] || (this.zoneStats[zone.id] = { totalIn: 0, totalOut: 0 })
            zs.totalIn += 1
            this._recountStats()
          }
        }
      } else if (!inNow && st.inside) {
        /* ---- 离开 ---- */
        st.inside = false
        const dwellMs = st.since ? t - st.since : 0
        // §5.189 真实停留先记账，再按事件门槛决定是否产 exit
        this._qualityLeave(zone, dwellMs, t)
        // 只是贴着边界抖动了一下（停留很短）就不算一次离开
        const minMs = Math.max(0, Number(zone.minDwellMs) || 600)
        if (zone.enterExit !== false && dwellMs >= minMs) {
          const cr = crossingEdge(rect, tr.history, foot, false)
          events.push({
            kind: 'exit',
            zoneId: zone.id,
            zoneName: zone.name || '区域',
            trackId: tr.id,
            at: t,
            box: { ...tr.box },
            dwellMs,
            // §5.224 身份随事件走；外推出的 exit 非 gone，不标 stale
            gid: faceGid(tr),
            // 走出的是「这一个人」
            people: 1,
            virtual: !!zone.virtual,
            // §5.218 仅流向区域：事件只喂流向引擎，不作为区域事件 / 计数
            flowOnly: isFlowOnlyZone(zone),
            // §5.232 四边：判边同样用跨界前脚点；判不出标 stale（含外推出场）
            edge: cr ? cr.edge : null,
            edgeName: cr ? edgeNameOf(zone, cr.edge) : '',
            edgeStale: !cr
          })
          if (this._countsFor(zone)) {
            const zs = this.zoneStats[zone.id] || (this.zoneStats[zone.id] = { totalIn: 0, totalOut: 0 })
            zs.totalOut += 1
            this._recountStats()
          }
        }
      }

      /* ---- 徘徊 ----（仅流向区域不产徘徊：流向引擎只消费 enter / exit） */
      if (inNow && zone.loiter && !isFlowOnlyZone(zone) && !st.loitered) {
        const needMs = Math.max(5000, (Number(zone.loiterSec) || 20) * 1000)
        if (t - st.since >= needMs) {
          const radius = Number(zone.loiterRadius) > 0 ? Number(zone.loiterRadius) : 0.08
          // 窗口内没怎么挪地方 → 判定为徘徊
          if (this._span(tr, t, needMs) <= radius) {
            st.loitered = true
            events.push({
              kind: 'loiter',
              zoneId: zone.id,
              zoneName: zone.name || '区域',
              trackId: tr.id,
              at: t,
              box: { ...tr.box },
              dwellMs: t - st.since,
              // 徘徊的是「这一个人」
              people: 1,
              radius
            })
          }
        }
      }
    }
  }
}

/**
 * 「这张脸属于这个人形框吗」——**唯一的几何判定**，前端 / 后端共用。
 * 规则与 attachFacesToTracks 相同（包含 + 头区 + 面积下限），详见其注释。
 * @returns {number} 0 = 不属于；>0 = 属于，数值为归属强度（人脸占框面积，封顶 1）
 */
export function faceBoxAffinity(face, box, opts = {}) {
  if (!face || !box || !box.w || !box.h) return 0
  const tolerance = Number.isFinite(opts.tolerance) ? opts.tolerance : 0.01
  const headZone = Number.isFinite(opts.headZone) ? opts.headZone : 0.6
  const minAreaRatio = Number.isFinite(opts.minAreaRatio) ? opts.minAreaRatio : 0.01
  const fx = face.x + face.w / 2
  const fy = face.y + face.h / 2
  // 1. 中心点在人形框内（含容差）
  if (fx < box.x - tolerance || fx > box.x + box.w + tolerance) return 0
  if (fy < box.y - tolerance || fy > box.y + box.h + tolerance) return 0
  // 2. 中心点在上部（头区）
  if (fy > box.y + box.h * headZone + tolerance) return 0
  // 3. 面积下限
  const areaRatio = (face.w * face.h) / Math.max(EPS, box.w * box.h)
  if (areaRatio < minAreaRatio) return 0
  return Math.min(1, areaRatio)
}

/**
 * 把检测框分配给人脸识别结果：为每张脸找「它属于哪个人」。
 *
 * 为什么不用 IoU：人脸长在人形框**内部**，两者 IoU ≈ 人脸面积 / 人形框面积。
 * 旧版门槛 IoU ≥ 0.1 等于要求「脸占到人形框的 10%」——只有贴脸近拍
 * （人形框被裁到胸以上）才过得了；门口 1.2m 的全身框只剩 6.7%，
 * 大厅 4m / 走廊 6m 只有 3.6%，这就是人脸采集率只有约 1/10 的直接原因。
 * 实测（/tmp/face-probe/gates.mjs）：近距胸以上 32.0% / 门口半身 11.1%
 * 通过，门口全身 6.7% / 大厅 3.7% / 走廊 3.6% 被丢。
 *
 * 新规则（纯几何，与人形框绝对大小无关，远近一视同仁）：
 *   1. 人脸中心点落在人形框内（容差 tolerance 容忍边缘抖动）
 *   2. 人脸中心位于人形框**上部**（headZone）——头长在身体上方，
 *      顺带挡掉衣服图案 / 身上反光造成的假脸
 *   3. 人脸面积 ≥ 人形框面积的 minAreaRatio——挡掉隔壁人的脸
 *   4. 多个候选都合法时取人形框**最小**的那个：框最紧 = 最可能是本人；
 *      两人被检测成一体的合并框必然更大，天然排后
 *
 * @param {Array} tracks 人形轨迹（带 box）
 * @param {Array} faces 人脸检测框
 * @param {object} [opts] 见 faceBoxAffinity
 * @returns {Array<{face:object, track:object}>}
 */
export function attachFacesToTracks(tracks, faces, opts = {}) {
  const result = []
  if (!tracks || !tracks.length || !faces || !faces.length) return result
  for (const face of faces) {
    let best = null
    for (const tr of tracks) {
      const aff = faceBoxAffinity(face, tr.box, opts)
      if (aff <= 0) continue
      const area = tr.box.w * tr.box.h
      // 归属强度相同（都封顶 1）时，框最紧的赢
      if (!best || area < best.area) best = { track: tr, area, affinity: aff }
    }
    if (best) result.push({ face, track: best.track })
  }
  return result
}

/**
 * 哪些轨迹值得做一次「新鲜」的人脸检测（去重窗口已到期、整帧检测又没覆盖到）。
 *
 * 这是头部裁剪补检的性能闸门，两端共用同一份——写两边必然漂移：
 *   - 窗口没到期的轨迹本来就要复用旧结果，检出来了也用不上，白跑一次推理；
 *   - 2fps × 10s 去重窗下，每轨迹最多 0.1 次/秒，相对整帧检测（2 次/秒）可忽略。
 *
 * ⚠️ 闸门只看 `faceSearchAt`（「发起补检」的时刻，检出与否都记），**不能看 `faceAt`**：
 *    faceAt 只在「检出脸、去提特征」时才写。漏检的人头（太远 / 背对 / 被 affinity 拒）
 *    永远进不了这一步 → 永远没被记过 → **每一帧都被判为到期**，640 全推理每帧一发，
 *    几个通道几个人头就把单线程服务的 HTTP / 静态资源全按住（表现为页面转圈、
 *    「后端事件轮询超时」）。补检那一步必须自己记时刻。
 *
 * @param {Array} live 本帧活动轨迹
 * @param {Set<string|number>} covered 整帧检测已经覆盖到的 trackId
 * @param {number} now 时间戳（毫秒）
 * @param {number} dedupeMs 去重窗口（毫秒）
 * @returns {Array} 需要补检的轨迹（保持原顺序）
 */
export function tracksDueForFace(live, covered, now, dedupeMs) {
  if (!live || !live.length) return []
  return live.filter(
    (tr) => !covered.has(tr.id) && (!tr.faceSearchAt || now - tr.faceSearchAt >= dedupeMs)
  )
}

/**
 * 提特征「失败后的短重试」节流窗口（毫秒）。
 *
 * ⚠️ 这是采集率第二暗坑的修正：以前 `faceAt` 在「尝试提特征之前」就记了，
 * 一旦对齐/提特征失败（翻正失败、模型瞬间没就绪、WASM 抖动），
 * 这条轨迹就被去重窗（默认 10s）关在外面——人明明站着，10 秒内再也不会被提特征，
 * 采集率直接掉一截。
 * 改成「成功才记 long 窗口、失败只记一个短窗口」：失败的人 0.7s 后就能再试，
 * 成功的人仍享 10s 复用。0.7s 在 2fps 下≈每帧都试一遍，代价只是几次
 * 对齐 + 一次 112×112 推理（几十 ms），远小于「漏掉一张脸」的代价。
 */
export const FACE_RETRY_MS = 700

/**
 * 复用闸门：上一次提特征成功且在去重窗内，就直接继承既有结果，别重提。
 * 只看 `faceOkAt`（成功的时刻），所以一次失败不会把人锁死一个去重窗。
 */
export function faceReuseFresh(tr, now, dedupeMs) {
  return !!(tr && tr.faceOkAt && now - tr.faceOkAt < dedupeMs)
}

/**
 * 重试闸门：上一次「尝试」还在节流窗内（不论成败），就先歇一会儿，别每帧都撞。
 * 配合 FACE_RETRY_MS 用——连续失败时才节流，模型就绪/翻正成功后立刻能提。
 */
export function faceRetryDue(tr, now, retryMs = FACE_RETRY_MS) {
  return !!(tr && tr.faceAt && now - tr.faceAt < retryMs)
}

/**
 * 采集调优旋钮的缺省值与上下限 —— **唯一判定**，前端 `useAiExtras` 与
 * 后端 `analyzer` 都走 `faceTuning()`，显示层与执行层不会各算一遍。
 *
 * 这三个旋钮以前是散落的代码常量（`FACE_RETRY_MS` / 硬编码 0.45 / `SLOT_SIZE.face = 640`），
 * 调一次得改代码重构建。现在收口在这里，设置页「采集调优」直接改。
 * 缺省值 = 原来的常量值，所以**不配置时行为与历史完全一致**。
 */
export const FACE_TUNING = {
  /** 提特征失败后的短重试节流窗（毫秒），见 FACE_RETRY_MS */
  retryMs: { def: FACE_RETRY_MS, min: 100, max: 5000 },
  /**
   * 同一个人的脸多少秒内不重复提特征（省算力）。
   * ⚠️ 这个键早就在配置里（默认 10），但两端 `faceConf` 各写了一个 `|| 6` 的兜底，
   *    与配置默认值并不一致 —— 收口到这里，杜绝「设置页显示 10、执行层实际按 6 算」。
   */
  dedupeSec: { def: 10, min: 2, max: 60 },
  /**
   * 头部补检的裁剪高度占人形框的比例。
   * 0.45 是三种构图的兼容上界：全身 12~18% / 半身 25~30% / 胸以上 45~55%。
   */
  headRatio: { def: 0.45, min: 0.2, max: 0.9 },
  /**
   * SCRFD 检测输入边长。**必须是 32 的倍数**（解码按 stride 8/16/32 铺 anchor）。
   * 640 是原值；调大能救更远的半张脸，代价是推理更慢。
   */
  detSize: { def: 640, min: 320, max: 1280 }
}

const tuningNum = (v, def) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : def
}
const tuningClamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

/**
 * 把 `options.face` 解析成一组可直接用的数字。
 * 缺字段 / 脏值 / 越界都兜得住 —— 老存档里没有这些键时自动回到缺省，绝不产出 NaN。
 * @param {object} face `options.face`
 * @returns {{retryMs:number, headRatio:number, detSize:number}}
 */
export function faceTuning(face) {
  const c = face || {}
  // 输入边长吸附到 32 的倍数：配置写 700 也会落到 704，不会把 anchor 网格铺错
  const raw = tuningNum(c.detSize, FACE_TUNING.detSize.def)
  const snapped = Math.round(raw / 32) * 32
  return {
    retryMs: Math.round(tuningClamp(tuningNum(c.retryMs, FACE_TUNING.retryMs.def), FACE_TUNING.retryMs.min, FACE_TUNING.retryMs.max)),
    dedupeSec: tuningClamp(tuningNum(c.dedupeSec, FACE_TUNING.dedupeSec.def), FACE_TUNING.dedupeSec.min, FACE_TUNING.dedupeSec.max),
    headRatio: tuningClamp(tuningNum(c.headRatio, FACE_TUNING.headRatio.def), FACE_TUNING.headRatio.min, FACE_TUNING.headRatio.max),
    detSize: tuningClamp(snapped, FACE_TUNING.detSize.min, FACE_TUNING.detSize.max)
  }
}

/**
 * 待录入队列「容量 / 满库阈值 / 预警线」的缺省值与上下限 —— **唯一判定**。
 *
 * 以前这两个数写死在两处：后端 `analyzer.PENDING_KEEP = 100`、前端 `useFaceLib.PENDING_MAX = 24`，
 * 想改只能改代码重构建。现在收口成 `options.face` 下的两个旋钮（设置页「采集调优」里可调）：
 *   - `pendingFullAt`  队列容量**同时**就是满库阈值（「满了」= 到了上限，文案才不自相矛盾）。
 *                      缺省 0 = **自动**：后端跟 `PENDING_KEEP`、前端跟 `PENDING_MAX`，
 *                      于是「不配置时行为与升级前逐字节一致」。
 *   - `pendingWarnRatio` 到容量的这个比例先预警一次。
 *
 * ⚠️ 「满」和「预警」是两级、各提醒一次：先到预警线（默认 80%）催一次，再到上限提醒一次；
 *    掉回预警线以下才算「处理过了」，下次再涨上来才会重新提醒（见 server/pending-full.mjs）。
 */
export const PENDING_FULL = {
  /** 队列容量 = 满库阈值；0 = 自动（跟随后端 PENDING_KEEP / 前端 PENDING_MAX） */
  fullAt: { def: 0, min: 0, max: 500 },
  /** 预警线 = 容量 × 该比例（0.5~0.99） */
  warnRatio: { def: 0.8, min: 0.5, max: 0.99 }
}

/**
 * 解析 `options.face` 里的待录入容量/预警旋钮。
 * @param {object} face `options.face`
 * @param {number} fallback 自动模式下的容量（后端传 PENDING_KEEP、前端传 PENDING_MAX）
 * @returns {{fullAt:number, warnAt:number, warnRatio:number, auto:boolean}}
 */
export function pendingFullConf(face, fallback) {
  const c = face || {}
  const fb = Math.max(1, Math.round(Number(fallback) || 100))
  const raw = Number(c.pendingFullAt)
  const auto = !Number.isFinite(raw) || raw <= 0
  const fullAt = auto
    ? fb
    : tuningClamp(Math.round(raw), PENDING_FULL.fullAt.min || 1, PENDING_FULL.fullAt.max)
  const rr = Number(c.pendingWarnRatio)
  const warnRatio = Number.isFinite(rr) && rr > 0
    ? tuningClamp(rr, PENDING_FULL.warnRatio.min, PENDING_FULL.warnRatio.max)
    : PENDING_FULL.warnRatio.def
  // 预警线至少 1；且严格小于容量（否则预警和满库同点，两级就退化成一级）
  const warnAt = Math.max(1, Math.min(fullAt - 1, Math.floor(fullAt * warnRatio)))
  return { fullAt, warnAt: warnAt < 1 ? 1 : warnAt, warnRatio, auto }
}

/**
 * 在若干张人脸里，挑出最可能属于这个人形框的那一张（补拍窗口用）。
 * 与 attachFacesToTracks 共用 faceBoxAffinity——「哪张脸属于哪个人」
 * 只允许有一个答案，不许两端各演算一遍。
 * 排序：归属强度 → 脸更大（像素更多，特征更稳）→ 检测置信度更高。
 * @returns {object|null} 人脸框，或 null（这个框里没有脸）
 */
export function pickFaceFor(faces, box, opts = {}) {
  if (!faces || !faces.length || !box) return null
  let best = null
  let bestAff = 0
  let bestArea = -1
  let bestScore = -1
  for (const f of faces) {
    const aff = faceBoxAffinity(f, box, opts)
    if (aff <= 0) continue
    const area = f.w * f.h
    const sc = Number(f.score) || 0
    if (
      !best ||
      aff > bestAff ||
      (aff === bestAff && (area > bestArea || (area === bestArea && sc > bestScore)))
    ) {
      best = f
      bestAff = aff
      bestArea = area
      bestScore = sc
    }
  }
  return best
}
