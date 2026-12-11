/**
 * §5.237 同一区域走入 / 走出短窗去重（纯逻辑，前后端共用）
 * ----------------------------------------------------------------------------
 * 场景：区域圈得比较小，一个人从这头走到那头，会先产 enter 再产 exit。
 * 如果「走入提醒」和「走出提醒」都开着，就会被连推两条。用户要的是
 * “3 秒内同一区域同时有走入走出，只播报首条”。
 *
 * 语义（只收窄**报警上抛**）：
 *   · 只对 enter / exit 生效，loiter / count / flow 一概不管；
 *   · 每个 key（一路内就是 zoneId）记住**最近一次真正上抛**的方向和时刻；
 *   · 窗口内出现**相反方向**事件 → 抑制，且不刷新窗口（仍锚在首条上）；
 *   · 同方向事件正常放行并刷新窗口（两个人先后走入，仍该各报一次）；
 *   · dedupSec <= 0 或非数字 → 整段逻辑直通（老配置默认关）。
 *
 * 事件产生 / 计数 / 人员流向完全不受影响：调用点只在报警 send/emit 之前。
 */
export function createZoneEventDedup({ now = Date.now } = {}) {
  /** key -> { kind, at } */
  const last = new Map()
  const clock = () => (typeof now === 'function' ? Number(now()) : Number(now)) || 0

  return {
    /** @returns {boolean} true = 这条报警要抑制 */
    suppressed(key, kind, dedupSec) {
      if (kind !== 'enter' && kind !== 'exit') return false
      const sec = Number(dedupSec)
      if (!Number.isFinite(sec) || sec <= 0) return false
      const t = clock()
      const prev = last.get(key)
      // 时间倒流（回放 / 改系统时钟）时不当作窗口内，照常放行
      if (prev && prev.kind !== kind && t - prev.at >= 0 && t - prev.at < sec * 1000) return true
      last.set(key, { kind, at: t })
      return false
    },
    reset() { last.clear() }
  }
}
