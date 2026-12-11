<!-- §5.236 区域设置页：一张画面快照 + 当前区域框 / 四边名示意（不实时刷新） -->
<template>
  <div class="zone-preview">
    <div class="zone-preview-head">
      <span class="zone-preview-time">{{ frameAtText }}</span>
      <button class="mini-btn zone-preview-refresh" :disabled="loading" @click.stop="$emit('refresh', camId)">
        {{ loading ? '取图中' : '刷新画面' }}
      </button>
    </div>
    <div class="zone-preview-frame">
      <img v-if="src" class="zone-preview-img" :src="src" alt="区域设置画面快照" />
      <div v-else class="zone-preview-empty">
        <span v-if="error">{{ error }}</span>
        <span v-else>等待画面快照…</span>
      </div>
      <canvas ref="canvasEl" class="zone-preview-canvas" title="点击区域框可高亮对应配置行" @click="onCanvasClick"></canvas>
    </div>
    <div class="zone-preview-legend">
      <span><i class="zone-legend-dot zone"></i>区域</span>
      <span><i class="zone-legend-dot edge"></i>边名</span>
      <span><i class="zone-legend-dot flow"></i>仅流向</span>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { drawZoneSnapshot } from '../../composables/zonePreview.js'

const props = defineProps({
  camId: { type: String, default: '' },
  zones: { type: Array, default: () => [] },
  activeZoneId: { type: String, default: '' },
  src: { type: String, default: '' },
  frameAt: { type: [String, Number], default: 0 },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' }
})
const emit = defineEmits(['pick', 'refresh'])

const canvasEl = ref(null)

const frameAtText = computed(() => {
  if (props.error) return '无快照'
  if (!props.frameAt) return props.src ? '已载入快照' : '等待快照'
  const ms = Number(props.frameAt)
  if (!Number.isFinite(ms) || ms <= 0) return String(props.frameAt)
  const d = new Date(ms)
  return Number.isNaN(d.getTime())
    ? String(props.frameAt)
    : `画面 ${d.toLocaleTimeString('zh-CN', { hour12: false })}`
})

function draw() {
  const c = canvasEl.value
  if (!c) return
  const box = c.getBoundingClientRect()
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = Math.max(1, Math.round(box.width * dpr))
  const h = Math.max(1, Math.round(box.height * dpr))
  if (c.width !== w || c.height !== h) {
    c.width = w
    c.height = h
  }
  const ctx = c.getContext('2d')
  if (!ctx) return
  drawZoneSnapshot(ctx, props.zones, {
    w,
    h,
    dpr,
    activeKey: props.activeZoneId,
    keyOf: (z) => `${props.camId}:${z.id}`
  })
}

function onCanvasClick(ev) {
  const c = canvasEl.value
  if (!c) return
  const box = c.getBoundingClientRect()
  const x = (ev.clientX - box.left) / Math.max(1, box.width)
  const y = (ev.clientY - box.top) / Math.max(1, box.height)
  const zones = Array.isArray(props.zones) ? props.zones : []
  for (let i = zones.length - 1; i >= 0; i--) {
    const z = zones[i]
    const r = z && z.rect
    if (!r) continue
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      emit('pick', { camId: props.camId, id: z.id })
      return
    }
  }
}

watch(() => [props.src, props.zones, props.activeZoneId], () => nextTick(draw))
onMounted(() => nextTick(draw))
onBeforeUnmount(() => { canvasEl.value = null })
</script>
