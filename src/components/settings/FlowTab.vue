<!-- Flow 设置页：自 SettingsDrawer.vue 拆出，模板/逻辑零改动；状态·函数·emit 经父级 provide('sd') 注入 -->
<template>
  <section class="block">
    <div class="block-head">
      <h3>人员流向（跨摄像头走向）</h3>
      <span class="state-chip" :class="flowSummary.ok ? 'ready' : (flowSummary.enabled ? 'warn' : '')">{{ flowSummary.text }}</span>
    </div>
    <p class="hint">依次经过多个区域就记一条「走向」，推送谁从哪去了哪。<button type="button" class="sd-more">详情</button><span class="sd-more-body">支持多跳，点「加途经点」串更长。保存流向会自动开启相关摄像头的「区域监测」与区域的「进出检测」；手动关掉节点进出检测会标红「🔴 前提未满足」。节点可选「画面全区域」；想精确圈选又不污染日常事件，到「区域规则」把该区域标为<b>「仅流向」</b>。</span></p>

    <div class="opt col">
      <span>
        <strong>相反流向防抖</strong>
        <em>短时间内走完两条相反流向时，第二条不推（多为重复触发）</em>
        <button type="button" class="sd-more">详情</button><span class="sd-more-body">如先 A「走入」、几秒后 B「走出」，第二条多半是同一次进出的重复触发。选「关闭」则两条都推。</span>
      </span>
      <SelectField cls="mini" v-model.number="flowOppositeSec" :options="OPT_FLOW_OPPOSITE" />
    </div>

    <div class="flow-head">
      <strong>已配置流向（{{ (opts.flows || []).length }} 条）</strong>
      <button class="btn small primary" @click="addFlow">＋ 新增流向</button>
    </div>

    <p class="hint tight" v-if="!(opts.flows || []).length">还没有流向，点「新增流向」创建第一条。</p>

    <div class="flow-card" v-for="(flow, i) in (opts.flows || [])" :key="flow.id || i">
      <div class="flow-card-head">
        <input
          class="field flow-name"
          type="text"
          maxlength="20"
          v-model.trim="flow.name"
          placeholder="流向名称（如：门口→走廊）"
        />
        <label class="switch-wrap" title="启用该流向">
          <span class="switch" :class="{ on: flow.enabled }" @click="flow.enabled = !flow.enabled"></span>
        </label>
        <button class="icon-btn danger" title="删除该流向" @click="removeFlow(i)">🗑</button>
      </div>

      <div class="flow-route">
        <template v-for="(node, ni) in flow.path" :key="ni">
          <div class="flow-end">
            <div class="flow-end-label">
              <span>{{ ni === 0 ? '起点（从）' : (ni === flow.path.length - 1 ? '终点（到）' : '途经') }}</span>
              <button
                v-if="flow.path.length > 2"
                class="icon-btn danger xsm"
                title="删除该节点"
                @click="removeFlowNode(flow, ni)"
              >✕</button>
            </div>
            <SelectField
              cls="mini wide"
              v-model="node.cam"
              :options="camOptions"
              :placeholder="`第 ${ni + 1} 个节点摄像头`"
              @change="node.zone = ''"
            />
            <SelectField
              cls="mini wide"
              v-model="node.zone"
              :options="zoneOptions(node.cam)"
              :placeholder="`第 ${ni + 1} 个节点区域`"
            />
            <p class="hint tight" v-if="node.cam && !camHasZones(node.cam)">没圈区域可选<b>「画面全区域」</b>；精细节点去画面里圈选。<button type="button" class="sd-more">详情</button><span class="sd-more-body">到画面「更多操作 → 进出 / 徘徊区域」（▤）圈选，不是「圈选检测区域」（▢）。</span></p>
          </div>
          <div v-if="ni < flow.path.length - 1" class="flow-arrow">→</div>
        </template>
        <button
          v-if="flow.path.length < FLOW_MAX_NODES"
          class="btn small ghost"
          title="在末尾加一个途经点（支持 A→B→C 多跳走向）"
          @click="addFlowNode(flow)"
        >＋ 加途经点</button>
      </div>

      <div class="opt col">
        <span>
          <strong>匹配时间窗</strong>
          <em>出场后多久内入场才算同一次走向</em>
        </span>
        <SelectField cls="mini" v-model.number="flow.windowSec" :options="OPT_FLOW_WINDOW" />
      </div>

      <label class="opt">
        <span>
          <strong>要求人脸身份</strong>
          <em>开启须识别人脸；关闭用匿名兜底匹配</em>
          <button type="button" class="sd-more">详情</button><span class="sd-more-body">没识别到人脸时按「同一时刻一条匿名链路」匹配，单人走完整条路径即有效；多人同窗并行可能串链。</span>
        </span>
        <span class="switch" :class="{ on: flow.requireFace }" @click="flow.requireFace = !flow.requireFace"></span>
      </label>

      <label class="opt">
        <span>
          <strong>推送该流向</strong>
          <em>关闭则只记录不推送</em>
        </span>
        <span class="switch" :class="{ on: flow.push }" @click="flow.push = !flow.push"></span>
      </label>

      <label class="opt">
        <span>
          <strong>作为关键事件实时推送</strong>
          <em>开启：一旦匹配立刻单发（静默时段也推）；关闭：走普通推送 / 日常汇总</em>
        </span>
        <span class="switch" :class="{ on: flow.asCritical }" @click="flow.asCritical = !flow.asCritical"></span>
      </label>

      <p class="flow-errors" v-if="flowStateOf(flow).errors.length || flowStateOf(flow).prereq.issues.length">
        <span class="flow-err" v-for="(e, k) in flowStateOf(flow).errors" :key="'e' + k">⚠ {{ e }}</span>
        <span class="flow-err prereq" v-for="(p, k) in flowStateOf(flow).prereq.issues" :key="'p' + k">🔴 {{ p.text }}</span>
      </p>
      <p class="flow-ok" v-else-if="flow.enabled && flowStateOf(flow).prereq.met">✓ 配置有效，已生效</p>
    </div>
  </section>
</template>

<script setup>
import { inject } from 'vue'

/* 设置抽屉上下文（父级 SettingsDrawer 用 provide('sd', …) 暴露全部状态 / 函数 / emit / props） */
const sd = inject('sd')
const { FLOW_MAX_NODES, OPT_FLOW_WINDOW, OPT_FLOW_OPPOSITE, SelectField, addFlow, addFlowNode, camHasZones, camOptions, emit, flowOppositeSec, flowStateOf, flowSummary, opts, props, removeFlow, removeFlowNode, zoneOptions } = sd
const { cameras, options, hiddenIds, layouts, layoutKey, native, events, openTab, tempSilent } = props
</script>
