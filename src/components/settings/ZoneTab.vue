<!-- Zone 设置页：自 SettingsDrawer.vue 拆出，模板/逻辑零改动；状态·函数·emit 经父级 provide('sd') 注入 -->
<template>
  <section class="block">
    <div class="block-head">
      <h3>区域规则</h3>
      <span class="state-chip" :class="zoneAnyOn ? 'ready' : ''">
        {{ zoneAnyOn ? '已启用' : '未启用' }}
      </span>
    </div>
    <p class="hint">
      零额外模型：靠人形轨迹判断，几乎不增加算力。前提是「检测识别」页的
      <b>人形识别（AI）</b> 已开启；圈选区域请在画面上点「虚线框」按钮拖拽绘制。
      实测单次推理耗时：人脸检测 19ms、人脸特征 39ms、姿态 48ms（都走 WebGPU），
      没有 WebGPU 的设备会回退 WASM、慢 5~10 倍 —— 那种情况建议只开本页。
    </p>

    <label class="opt">
      <span>
        <strong>走入区域</strong>
        <em>有人进入圈定区域时记一条事件</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.enterAlarm }" @click="opts.zone.enterAlarm = !opts.zone.enterAlarm"></span>
    </label>

    <label class="opt">
      <span>
        <strong>走出区域</strong>
        <em>离开区域时记一条事件（默认关，避免门口反复进出刷屏）</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.exitAlarm }" @click="opts.zone.exitAlarm = !opts.zone.exitAlarm"></span>
    </label>

    <label class="opt">
      <span>
        <strong>区域徘徊</strong>
        <em>在区域内长时间停留且没怎么移动时报警</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.loiterAlarm }" @click="opts.zone.loiterAlarm = !opts.zone.loiterAlarm"></span>
    </label>

    <div class="opt" v-if="opts.zone.loiterAlarm">
      <span>
        <strong>徘徊判定时长</strong>
        <em>停留超过这么久才可能判定为徘徊</em>
      </span>
      <div class="test-row">
        <input class="field mini" type="number" min="5" max="600" v-model.number="opts.zone.loiterSec" />
        <span class="unit">秒</span>
      </div>
    </div>

    <div class="opt" v-if="opts.zone.loiterAlarm">
      <span>
        <strong>徘徊判定范围</strong>
        <em>这段时间内人的移动范围小于该值才算「原地徘徊」（占画面比例）</em>
      </span>
      <SelectField cls="mini" v-model.number="opts.zone.loiterRadius" :options="OPT_LOITER_RADIUS" />
    </div>

    <label class="opt">
      <span>
        <strong>人员计数</strong>
        <em>统计当前画面人数与累计经过人次</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.countEnabled }" @click="opts.zone.countEnabled = !opts.zone.countEnabled"></span>
    </label>

    <div class="opt" v-if="opts.zone.countEnabled">
      <span>
        <strong>计数口径</strong>
        <em>画面里显示哪一种</em>
      </span>
      <select class="field mini" v-model="opts.zone.countMode">
        <option value="current">当前人数</option>
        <option value="total">累计经过人次</option>
        <option value="both">两者都显示</option>
      </select>
    </div>

    <label class="opt" v-if="opts.zone.countEnabled">
      <span>
        <strong>画面显示人数</strong>
        <em>在画面右上角常显统计结果</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.showOnScreen }" @click="opts.zone.showOnScreen = !opts.zone.showOnScreen"></span>
    </label>

    <label class="opt" v-if="opts.zone.countEnabled">
      <span>
        <strong>定期推送人数</strong>
        <em>按下面的间隔往渠道推送一条统计（默认关，避免刷屏）</em>
      </span>
      <span class="switch" :class="{ on: opts.zone.countPush }" @click="opts.zone.countPush = !opts.zone.countPush"></span>
    </label>

    <div class="opt" v-if="opts.zone.countEnabled && opts.zone.countPush">
      <span>
        <strong>统计推送间隔</strong>
        <em>每隔多久推一条。这是「定时播报」不是报警 —— 间隔太密（旧版默认 60 秒）会把真正的报警淹没</em>
      </span>
      <select class="field mini" v-model.number="countIntervalPicked">
        <option v-for="o in countIntervalChoices" :key="o.value" :value="o.value">{{ o.label }}</option>
      </select>
    </div>

    <div class="opt col">
      <span>
        <strong>已圈定区域（{{ zoneRows.length }}）</strong>
        <em>在画面上点「更多操作 → 进出 / 徘徊区域」，拖拽即可新增；这里按通道看一张画面快照，改名 / 开关不会重取图</em>
      </span>
      <p class="hint tight">
        通道级「走入/走」总闸在各路画面的「更多操作 → 走入/走」里 —— 关掉它即整路不再捕获进出事件（这里的「进出」是逐区域细调）。
        推送分三级：上方「走入区域 / 走出区域」是全局总闸；每行「走入推 / 走出推」是逐区域细调；点「四边」展开后每条边还能单独关某方向的推送 —— 三级都开才会推。关掉细调只停提醒，人次统计照常。
        「仅流向」区域仍会产生进出供人员流向配对，但不再上报走入 / 走出 / 徘徊，也不计入人员计数与驻留统计。
        四边默认按画面方位叫「上边 / 下边 / 左边 / 右边」，可在「四边」里改成业务名（如「西门」）；推送文案会写成「从「西门」走入」。
        「启用中 / 已禁用」是保留划线的一键停用：禁用后这条区域不产事件、不计数、也不喂流向，细分设置原样留着，随时可恢复。
        「去重」用于走入 + 走出都开的情况：设为 3 秒时，同一区域 3 秒内先走入后走出（或相反）只播报首条，避免走完整条区域被反复提醒；事件记录和人员流向不受影响。
      </p>
      <div class="zone-groups" v-if="zoneRows.length">
        <section class="zone-group" v-for="g in zoneGroups" :key="g.camId">
          <div class="zone-group-head">
            <div class="zone-group-meta">
              <span class="zone-cam" :title="g.camName">{{ g.camName }}</span>
              <span class="hint tight">划线不变就沿用这张快照，不会自动刷新画面</span>
            </div>
            <ZonePreview
              :cam-id="g.camId"
              :zones="zonesOfGroup(g)"
              :active-zone-id="activeZoneId"
              :src="snapshotOf(g.camId).src"
              :frame-at="snapshotOf(g.camId).frameAt"
              :loading="snapshotOf(g.camId).loading"
              :error="snapshotOf(g.camId).error"
              @pick="onPreviewPick"
              @refresh="loadFrame($event, true)"
            />
          </div>
          <div class="zone-list">
            <template v-for="r in g.rows" :key="rowKey(r)">
            <div
              class="zone-row"
              :class="{ active: activeZoneId === rowKey(r), disabled: r.zone.enabled === false }"
              :ref="el => bindRowRef(el, r)"
              @mouseenter="setActive(r)"
              @mouseleave="clearActive(r)"
              @focusin="setActive(r)"
              @focusout="clearActive(r)"
            >
              <div class="zone-row-top">
                <input
                  class="field mini zone-name"
                  :value="r.zone.name"
                  @change="zoneUpdate(r.camId, r.zone.id, { name: $event.target.value })"
                />
                <button
                  class="tag zone-enable"
                  :class="{ on: r.zone.enabled !== false }"
                  :title="r.zone.enabled === false ? '这条区域已停用；点一下恢复（划线和细分设置都还在）' : '一键停用这条区域：不产事件、不计数、不喂流向；划线和细分设置都保留'"
                  @click="toggleZoneEnabled(r)"
                >
                  {{ r.zone.enabled === false ? '已禁用' : '启用中' }}
                </button>
                <span class="zone-dedup-label" title="走入 + 走出都开时，同区域短窗内相反方向事件只播报首条">去重</span>
                <select
                  class="field mini zone-dedup"
                  :value="dedupOf(r)"
                  title="同一区域在窗口内同时出现走入与走出时只播报首条；不影响事件记录与人员流向"
                  @change="setDedupSec(r, $event.target.value)"
                >
                  <option :value="0">关</option>
                  <option :value="1">1秒</option>
                  <option :value="2">2秒</option>
                  <option :value="3">3秒</option>
                  <option :value="5">5秒</option>
                  <option :value="10">10秒</option>
                </select>
                <button class="mini-btn danger" title="删除该区域" @click="zoneRemove(r.camId, r.zone.id)">删除</button>
              </div>
              <div class="zone-row-tags">
                <button
                  class="tag"
                  :class="{ on: r.zone.enterExit !== false || isFlowOnlyZone(r.zone) }"
                  :disabled="isFlowOnlyZone(r.zone)"
                  title="这一区域是否捕获进出事件（仅流向区域必须为开）；关掉整区域不再产进出，计数也停"
                  @click="zoneUpdate(r.camId, r.zone.id, { enterExit: r.zone.enterExit === false })"
                >
                  进出
                </button>
                <button
                  class="tag"
                  :class="{ on: r.zone.enterPush !== false && r.zone.enterExit !== false && !isFlowOnlyZone(r.zone) }"
                  :disabled="r.zone.enterExit === false || isFlowOnlyZone(r.zone)"
                  title="仅细调本区域的「走入提醒」推送；全局「走入区域」总闸仍需开启。关掉只停推送，不计入的人次照常统计"
                  @click="zoneUpdate(r.camId, r.zone.id, { enterPush: r.zone.enterPush === false })"
                >
                  走入推
                </button>
                <button
                  class="tag"
                  :class="{ on: r.zone.exitPush !== false && r.zone.enterExit !== false && !isFlowOnlyZone(r.zone) }"
                  :disabled="r.zone.enterExit === false || isFlowOnlyZone(r.zone)"
                  title="仅细调本区域的「走出提醒」推送；全局「走出区域」总闸仍需开启。关掉只停推送，不计入的人次照常统计"
                  @click="zoneUpdate(r.camId, r.zone.id, { exitPush: r.zone.exitPush === false })"
                >
                  走出推
                </button>
                <button
                  class="tag"
                  :class="{ on: r.zone.loiter !== false && !isFlowOnlyZone(r.zone) }"
                  :disabled="isFlowOnlyZone(r.zone)"
                  title="这一区域是否做徘徊检测（仅流向区域不做）"
                  @click="zoneUpdate(r.camId, r.zone.id, { loiter: r.zone.loiter === false })"
                >
                  徘徊
                </button>
                <button
                  class="tag"
                  :class="{ on: r.zone.countEnabled !== false && !isFlowOnlyZone(r.zone) }"
                  :disabled="isFlowOnlyZone(r.zone)"
                  title="这一区域是否计入「累计经过人次」（仅流向区域不计）"
                  @click="zoneUpdate(r.camId, r.zone.id, { countEnabled: r.zone.countEnabled === false })"
                >
                  计数
                </button>
                <button
                  class="tag"
                  :class="{ on: isEdgeExpanded(r) }"
                  title="展开 / 收起这条区域的四边命名与逐边推送开关"
                  @click="toggleEdges(r)"
                >
                  四边
                </button>
                <button
                  class="tag"
                  :class="{ on: isFlowOnlyZone(r.zone) }"
                  title="仅给人员流向当进出闸门：不产生区域事件、不计数；仍必须开启进出"
                  @click="toggleFlowOnly(r)"
                >
                  仅流向
                </button>
              </div>
              <div class="zone-edges" :class="{ active: activeZoneId === rowKey(r) }" v-if="isEdgeExpanded(r)">
                <div class="edge-row" v-for="e in EDGE_LABELS" :key="r.camId + ':' + r.zone.id + ':' + e.key">
                  <span class="edge-key">{{ e.label }}</span>
                  <input
                    class="field mini edge-name"
                    :value="edgeCfg(r.zone, e.key).name || ''"
                    :placeholder="e.fallback"
                    @change="setEdgeName(r, e.key, $event.target.value)"
                  />
                  <button
                    class="tag"
                    :class="{ on: edgeCfg(r.zone, e.key).enterPush !== false }"
                    :disabled="r.zone.enterExit === false || isFlowOnlyZone(r.zone)"
                    title="这条边的走入提醒；三级都开才推。关掉只停提醒，计数照常"
                    @click="toggleEdgePush(r, e.key, 'enterPush')"
                  >
                    走入推
                  </button>
                  <button
                    class="tag"
                    :class="{ on: edgeCfg(r.zone, e.key).exitPush !== false }"
                    :disabled="r.zone.enterExit === false || isFlowOnlyZone(r.zone)"
                    title="这条边的走出提醒；三级都开才推。关掉只停提醒，计数照常"
                    @click="toggleEdgePush(r, e.key, 'exitPush')"
                  >
                    走出推
                  </button>
                </div>
              </div>
            </div>
            </template>
          </div>
        </section>
      </div>
      <p class="hint tight" v-else>还没有圈定任何区域。区域规则加上去之后，进入 / 离开 / 徘徊才会有事件。</p>
    </div>

        
  </section>
</template>

<script setup>
import { computed, inject, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { isFlowOnlyZone, EDGE_KEYS, EDGE_FALLBACK } from '../../composables/useTracker'
import { zoneRectSignature, zoneRowKey } from '../../composables/zonePreview.js'
import ZonePreview from './ZonePreview.vue'

/* §5.232 四边：把几何 key 映射成「上边/下边/左边/右边」标签；显示名空时回落同一个词 */
const EDGE_LABELS = EDGE_KEYS.map((key) => ({ key, label: key === 'top' ? '上边' : key === 'bottom' ? '下边' : key === 'left' ? '左边' : '右边', fallback: EDGE_FALLBACK[key] }))
const edgeExpanded = reactive({})
const edgeKey = (r) => r.camId + ':' + r.zone.id
function isEdgeExpanded(r) { return !!edgeExpanded[edgeKey(r)] }
function toggleEdges(r) {
  edgeExpanded[edgeKey(r)] = !edgeExpanded[edgeKey(r)]
  if (edgeExpanded[edgeKey(r)]) setActive(r)
}
/** 取边的配置对象；老区域（normalize 之前）临时回落到缺省对象，保证 UI 不崩 */
function edgeCfg(zone, key) {
  const e = zone.edges && zone.edges[key]
  return e && typeof e === 'object' ? e : { name: '', enterPush: true, exitPush: true }
}
/** 改名：整份 edges 浅拷贝替换，避免原地改 props */
function setEdgeName(r, key, value) {
  const edges = { ...(r.zone.edges || {}) }
  edges[key] = { ...edgeCfg(r.zone, key), name: value }
  zoneUpdate(r.camId, r.zone.id, { edges })
}
/** 切换某边某方向的推送开关；三级都开才生效，关掉只停提醒 */
function toggleEdgePush(r, key, field) {
  const edges = { ...(r.zone.edges || {}) }
  const cur = edgeCfg(r.zone, key)
  edges[key] = { ...cur, [field]: cur[field] === false }
  zoneUpdate(r.camId, r.zone.id, { edges })
}

/* 设置抽屉上下文（父级 SettingsDrawer 用 provide('sd', …) 暴露全部状态 / 函数 / emit / props） */
const sd = inject('sd')
const { OPT_LOITER_RADIUS, SelectField, backendBase, countIntervalChoices, countIntervalPicked, emit, opts, props, zoneAnyOn, zoneRemove, zoneRows, zoneUpdate } = sd
const { cameras, options, hiddenIds, layouts, layoutKey, native, events, openTab, tempSilent } = props

/* ---------- §5.236 已圈定区域：按通道分组 + 一次性画面快照 ---------- */
const EMPTY_SNAP = Object.freeze({ src: '', frameAt: 0, loading: false, error: '' })
const snapshots = reactive({})
const sigByCam = reactive({})
const fetchSeq = Object.create(null)
const objectUrls = new Map()
const rowRefs = new Map()
const activeZoneId = ref('')

function rowKey(r) { return zoneRowKey(r.camId, r.zone.id) }
function zonesOfGroup(g) { return g.rows.map((r) => r.zone) }
function snapshotOf(camId) { return snapshots[camId] || EMPTY_SNAP }
function ensureSnap(camId) {
  if (!snapshots[camId]) snapshots[camId] = { ...EMPTY_SNAP }
  return snapshots[camId]
}

const zoneGroups = computed(() => {
  const groups = new Map()
  for (const r of zoneRows.value || []) {
    const id = r.camId || ''
    if (!groups.has(id)) groups.set(id, { camId: id, camName: r.camName || '未命名通道', rows: [] })
    groups.get(id).rows.push(r)
  }
  return Array.from(groups.values())
})

function setActive(r) { activeZoneId.value = rowKey(r) }
function clearActive(r) { if (activeZoneId.value === rowKey(r)) activeZoneId.value = '' }
function bindRowRef(el, r) {
  const key = rowKey(r)
  if (el) rowRefs.set(key, el)
  else rowRefs.delete(key)
}
async function onPreviewPick({ camId, id }) {
  const key = zoneRowKey(String(camId || ''), id)
  activeZoneId.value = key
  await nextTick()
  const el = rowRefs.get(key)
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}

/**
 * 取一张画面快照。只在两种情况发生：
 *   ① zone.rect 变了（划线变化）；② 用户手动点「刷新画面」。
 * 改名、切推送开关、hover 联动都不会走到这里，更不会开定时器轮询。
 */
async function loadFrame(camId, force = false) {
  const st = ensureSnap(camId)
  const base = typeof backendBase === 'function' ? backendBase() : ''
  if (!base) {
    Object.assign(st, { src: '', loading: false, error: '未启用后端检测服务，无法取画面快照' })
    return
  }
  const seq = (fetchSeq[camId] || 0) + 1
  fetchSeq[camId] = seq
  Object.assign(st, { loading: true, error: '' })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${base}/api/cam-frame?id=${encodeURIComponent(camId)}`, {
      cache: 'no-store',
      signal: ctrl.signal
    })
    if (!res.ok) throw new Error(res.status === 404 ? '该通道未在后端拉流' : `取帧失败 HTTP ${res.status}`)
    const blob = await res.blob()
    if (seq !== fetchSeq[camId]) return
    const url = URL.createObjectURL(blob)
    const old = objectUrls.get(camId)
    if (old) URL.revokeObjectURL(old)
    objectUrls.set(camId, url)
    const at = Number(res.headers.get('X-Frame-At') || 0)
    const unchanged = Number(res.headers.get('X-Frame-Unchanged-Ms') || 0)
    Object.assign(st, {
      src: url,
      frameAt: at,
      loading: false,
      error: unchanged >= 5000 ? `快照停滞 ${Math.round(unchanged / 1000)}s（仅作区域示意）` : ''
    })
  } catch (e) {
    if (seq !== fetchSeq[camId]) return
    Object.assign(st, { loading: false, error: e && e.name === 'AbortError' ? '取帧超时' : (e?.message || '取帧失败') })
  } finally {
    clearTimeout(timer)
  }
}

/* 只盯 rect 签名：签名不变时，哪怕行数据对象每次重算，也不会重新取图 */
watch(
  () => zoneGroups.value.map((g) => `${g.camId}#${zoneRectSignature(zonesOfGroup(g))}`).join('\u0001'),
  () => {
    const live = new Set(zoneGroups.value.map((g) => g.camId))
    for (const id of Object.keys(sigByCam)) {
      if (live.has(id)) continue
      delete sigByCam[id]
      delete snapshots[id]
      const old = objectUrls.get(id)
      if (old) URL.revokeObjectURL(old)
      objectUrls.delete(id)
    }
    for (const g of zoneGroups.value) {
      const sig = zoneRectSignature(zonesOfGroup(g))
      if (sigByCam[g.camId] === sig) continue
      sigByCam[g.camId] = sig
      loadFrame(g.camId)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url)
  objectUrls.clear()
})

/** §5.237 一键停用：只改 enabled，划线与所有细分开关原样保留，随时可恢复 */
function toggleZoneEnabled(r) {
  zoneUpdate(r.camId, r.zone.id, { enabled: r.zone.enabled === false })
}
/** 去重秒数：只认正数，0 = 关；老区域没这个字段时回落到 0 */
function dedupOf(r) {
  const n = Number(r.zone.dedupSec)
  return Number.isFinite(n) && n > 0 ? n : 0
}
function setDedupSec(r, value) {
  const n = Math.max(0, Math.min(600, Math.round(Number(value) || 0)))
  zoneUpdate(r.camId, r.zone.id, { dedupSec: n })
}

/** 仅流向是「用途」开关：开启时强制保住流向物理前提（进出），其余三项执行层自动忽略 */
function toggleFlowOnly(r) {
  const next = !isFlowOnlyZone(r.zone)
  zoneUpdate(r.camId, r.zone.id, {
    flowOnly: next,
    enterExit: next ? true : r.zone.enterExit
  })
}
</script>
