<!-- Cams 设置页：自 SettingsDrawer.vue 拆出，模板/逻辑零改动；状态·函数·emit 经父级 provide('sd') 注入 -->
<template>
  <section class="block">
    <div class="block-head">
      <h3>摄像头（{{ cams.length }} 路）</h3>
      <button class="btn small" @click="addCamera">+ 新增一路</button>
    </div>
    <div class="hint">
      拖动手柄排序；行首开关 = <b>停用这一路</b>，只想隐藏画面用「盲视」。
      <button type="button" class="sd-more">详情</button><span class="sd-more-body">停用后大屏不再显示，顶部记「已关闭 N 路」，点「恢复」一键开回。每行「人脸 / 姿态 / 区域」需在对应总开关页开启后才生效，关掉不看的通道最省算力；每路可单独选推送渠道（钉钉 / 企业微信 / Telegram），渠道凭据与限流在对应推送标签页配置。</span>
    </div>

    <div class="block-head digest-all-head">
      <h3>日常事件静默（总开关）</h3>
      <span
        class="switch"
        :class="{ on: allDigestOn, mid: someDigestOn && !allDigestOn }"
        @click="toggleAllCamDigest"
        title="一键开启 / 关闭所有通道的日常事件静默"
      ></span>
    </div>
    <div class="cs-row">
      <span class="cs-label">汇总间隔</span>
      <select
        class="field mini"
        :value="clampDigestMinutes(opts.digestIntervalMinutes)"
        @change="setMasterDigestInterval($event.target.value)"
      >
        <option v-for="m in DIGEST_INTERVAL_CHOICES" :key="'mdi-' + m" :value="m">
          {{ digestIntervalLabel(m) }}
        </option>
      </select>
      <span class="cs-state">总开关开启时，所有通道按此间隔汇总（每路仍可单独微调）</span>
    </div>
    <p class="hint">总开关一键开启，各路按各自间隔汇总非关键事件。<button type="button" class="sd-more">详情</button><span class="sd-more-body">默认每 30 分钟推一次；设备上下线与定时巡检也并入汇总。每路仍可单独微调，关总开关会一并关掉各路。</span></p>
    <p
      class="hint warn"
      v-if="allDigestOn && silentYieldSlots(opts.silent).length"
    >
      ⚠️ 与免打扰时段重叠（{{ silentYieldSlots(opts.silent).join('、') }}）时日常静默暂停，事件归「免打扰汇总」，不重复推。
    </p>

    <div class="cam-list" v-if="cams.length">
      <div
        v-for="(cam, i) in cams"
        :key="cam.id"
        class="cam-item"
        :class="{ off: hidden.includes(cam.id) }"
        :draggable="dragArmedIndex === i"
        @dragstart="onDragStart(i, $event)"
        @dragend="onDragEnd"
        @dragover.prevent="onDragOver(i)"
      >
        <div class="cam-head">
          <span class="row-handle" title="按住拖拽排序" @mousedown="armRowDrag(i)">
            <svg viewBox="0 0 24 24" width="15" height="15">
              <path fill="currentColor" d="M9 5.5h2v2H9zM13 5.5h2v2h-2zM9 11h2v2H9zM13 11h2v2h-2zM9 16.5h2v2H9zM13 16.5h2v2h-2z" />
            </svg>
          </span>
          <span class="index">{{ i + 1 }}</span>
          <input class="field name-input" v-model.trim="cam.name" placeholder="画面名称" />
          <span class="switch" :class="{ on: !hidden.includes(cam.id) }" @click="toggleVisible(cam.id)" title="停用 / 启用监控（停用后后端不拉流、不检测、不推送）"></span>
          <button class="icon-btn" title="上移" :disabled="i === 0" @click="move(i, -1)">
            <svg viewBox="0 0 24 24" width="15" height="15">
              <path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M6 14l6-6 6 6" />
            </svg>
          </button>
          <button class="icon-btn" title="下移" :disabled="i === cams.length - 1" @click="move(i, 1)">
            <svg viewBox="0 0 24 24" width="15" height="15">
              <path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" d="M6 10l6 6 6-6" />
            </svg>
          </button>
          <button class="icon-btn del" title="删除" @click="remove(i)">
            <svg viewBox="0 0 24 24" width="15" height="15">
              <path
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M5 7h14M10 7V5.5A1.5 1.5 0 0 1 11.5 4h1A1.5 1.5 0 0 1 14 5.5V7M7 7l1 12h8l1-12"
              />
            </svg>
          </button>
        </div>
        <textarea class="field url-input" v-model.trim="cam.url" rows="2" spellcheck="false" placeholder="ws:// 或 wss:// 流地址（主码流）"></textarea>
        <!--
          子码流（选填）：网格里多路同看时拉它，软解压力小一个量级；
          点开放大单路时自动切回上面的主码流。留空 = 永远拉主码流。
        -->
        <input
          class="field url-sub"
          v-model.trim="cam.urlSub"
          spellcheck="false"
          placeholder="子码流地址（选填）· 网格默认拉它，放大时自动切主码流"
        />
        <!--
          后端专用流地址（选填）：浏览器播 ws/wss-flv，后端则走 ffmpeg 原生协议。
          ws/wss-flv 留空时会自动推导成同平台的 HTTP-FLV（80 端口），绕开 Node TLS；
          也可手填 rtsp:// 或 https://…live.mp4。显式填过的值不会被覆盖。
        -->
        <div class="url-backend-row">
          <input
            class="field url-sub"
            v-model.trim="cam.urlBackend"
            spellcheck="false"
            placeholder="后端流地址（选填）· 自动改走 HTTP-FLV"
          />
          <button
            v-if="flvOf(cam) && cam.urlBackend !== flvOf(cam)"
            type="button"
            class="flv-pick"
            title="把推导出的 HTTP-FLV 地址填到后端专用地址"
            @click="cam.urlBackend = flvOf(cam)"
          >HTTP-FLV</button>
        </div>
        <div class="cam-tags">
          <button
            class="tag mini master"
            :class="{ on: cam.motion !== false }"
            title="这一路的画面变动检测总开关"
            @click="cam.motion = cam.motion === false"
          >
            <svg viewBox="0 0 24 24" width="12" height="12">
              <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M4 18a9 9 0 0 1 16 0M7.5 18a5.5 5.5 0 0 1 9 0" />
            </svg>
            画面变动
          </button>
          <button
            class="tag mini master"
            :class="{ on: !!cam.ai }"
            title="这一路的人形识别总开关"
            @click="cam.ai = !cam.ai"
          >
            <svg viewBox="0 0 24 24" width="12" height="12">
              <path
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                d="M12 4.5a3 3 0 0 0-3 3v.6A2.6 2.6 0 0 0 7 10.5v.6a2.6 2.6 0 0 0 1 2.1v1.3A2.5 2.5 0 0 0 10.5 17h.5M12 4.5a3 3 0 0 1 3 3v.6a2.6 2.6 0 0 1 2 2.4v.6a2.6 2.6 0 0 1-1 2.1v1.3A2.5 2.5 0 0 1 13.5 17H13M12 4.5V17"
              />
            </svg>
            人形识别
          </button>
          <span class="tag-sep"></span>
          <!--
            人形识别之上的附加能力（通道级分流开关）。
            与「人脸识别 / 人形姿态 / 区域规则」页的全局开关是两层：全局开 + 这里开 才真正生效。
            三项都建立在人形检测之上，所以本路人形识别关着时这里置灰不可点。
          -->
          <button
            v-for="e in EXT_ITEMS"
            :key="e.key"
            class="tag mini ext"
            :class="{
              on: camExtOn(cam, e.key) && extGlobalOn(e.key, cam),
              preset: camExtOn(cam, e.key) && !extGlobalOn(e.key, cam)
            }"
            :disabled="!cam.ai"
            :title="camExtTitle(cam, e)"
            @click="toggleCamExt(cam, e.key)"
          >
            {{ e.label }}
          </button>
          <span class="tag-text" v-if="cam.roi">已设置检测区域</span>
          <button class="tag ghost" v-if="cam.roi" @click="cam.roi = null">清除区域</button>
        </div>

        <!-- 这一路推送到哪些渠道（通道级，总开关在下面） -->
        <div class="cam-push">
          <button
            class="tag mini master"
            :class="{ on: cam.push !== false }"
            title="这一路的推送总开关"
            @click="togglePushCam(cam)"
          >
            <svg viewBox="0 0 24 24" width="12" height="12">
              <path
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M4 11l16-7-6.5 16-2.6-6.4zM10.9 13.6L20 4"
              />
            </svg>
            推送
          </button>
          <span class="cp-sep"></span>
          <button
            v-for="ch in CAM_CHANNELS"
            :key="ch.key"
            class="tag mini ch"
            :class="{ on: cam.push !== false && channelOn(cam, ch.key) }"
            :disabled="cam.push === false"
            :title="`这一路是否推送到${ch.label}`"
            @click="toggleCamChannel(cam, ch.key)"
          >
            {{ ch.label }}
          </button>
          <span class="cp-hint">（推送关闭时三个渠道都不推）</span>
        </div>

        <!--
          通道静默：只让**这一路**在指定时段对指定渠道不推送。
          与上面「免打扰（静默推送）」是并集关系（任一命中就静默该渠道），
          但范围只限这一路 —— 那一份是所有通道一起静默。
        -->
        <div class="cam-silent" :class="{ on: camSilActive(cam) }">
          <div class="cs-row">
            <button
              class="tag mini"
              :class="{ on: camSilCfg(cam).enabled }"
              title="开启这一路的定时静默（配合下面的时段生效）"
              @click="toggleCamSilent(cam)"
            >
              <svg viewBox="0 0 24 24" width="12" height="12">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"
                />
              </svg>
              通道静默
            </button>
            <span class="live-tag" v-if="camSilActive(cam)">
              静默中 · {{ camSilInfo(cam).rangeLabel }}
            </span>
            <span class="cs-state" v-else-if="camSilCfg(cam).enabled">
              已开启（当前不在时段内）
            </span>
            <span class="cs-state off" v-else>未开启</span>
            <span class="cs-flex"></span>
            <span class="cs-label">静默渠道</span>
            <button
              v-for="ch in CAM_CHANNELS"
              :key="'csz-' + ch.key"
              class="tag mini ch"
              :class="{ on: camSilChannels(cam).includes(ch.key) }"
              :title="`这一路的通道静默是否覆盖${ch.label}`"
              @click="toggleCamSilChannel(cam, ch.key)"
            >
              {{ ch.label }}
            </button>
          </div>

          <template v-if="camSilCfg(cam).enabled">
            <div class="slot-list">
              <SilentSlotRow
                v-for="(s, si) in camSilCfg(cam).slots"
                :key="'csl-' + si"
                :slot="s"
                :index="si"
                :can-remove="true"
                @remove="removeCamSilSlot(cam, si)"
              />
            </div>
            <div class="slot-actions">
              <button class="btn tiny" @click="addCamSilSlot(cam)">+ 添加时段</button>
              <span class="cs-state">结束时间早于开始时间 = 跨零点（如 19:00 ~ 08:00）</span>
            </div>
          </template>
          <p class="hint tight">这一路命中时段时改为收存，结束后单独推汇总。<button type="button" class="sd-more">详情</button><span class="sd-more-body">与「免打扰」是并集，任一命中就静默该渠道，两处同时命中不重复；没事件就不打扰。临时静默可发 <code>/csilent {{ cam.name || cam.id }} 2</code>。</span></p>
        </div>

        <!--
          日常事件静默：非关键事件不再逐条推，改为按所选间隔合并成一条汇总。
          ⚠️ 只在**非静默时段**工作 —— 只要有静默窗口在生效就让位（否则同一条事件
          会同时进「静默汇总」和「日常汇总」两份）。已攒下的那批不丢，恢复后补发。
        -->
        <div class="cam-silent cam-digest" :class="{ on: camDigestInfo(cam).active }">
          <div class="cs-row">
            <button
              class="tag mini"
              :class="{ on: camDigestCfg(cam).enabled }"
              title="把这一路的日常事件攒起来，按间隔合并推送"
              @click="toggleCamDigest(cam)"
            >
              <svg viewBox="0 0 24 24" width="12" height="12">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M4 6.5h16M4 12h11M4 17.5h14"
                />
              </svg>
              日常事件静默
            </button>
            <span class="live-tag" v-if="camDigestInfo(cam).active">
              汇总中 · 每 {{ digestIntervalLabel(camDigestCfg(cam).intervalMinutes) }}一条
            </span>
            <span class="cs-state" v-else-if="camDigestInfo(cam).pausedBySilent">
              已开启（静默时段中 · 暂不汇总）
            </span>
            <span class="cs-state" v-else-if="camDigestCfg(cam).enabled">已开启（未选渠道，暂不生效）</span>
            <span class="cs-state off" v-else>未开启</span>
            <span class="cs-flex"></span>
            <span class="cs-label">汇总渠道</span>
            <button
              v-for="ch in CAM_CHANNELS"
              :key="'cdg-' + ch.key"
              class="tag mini ch"
              :class="{ on: camDigestCfg(cam).channels.includes(ch.key) }"
              :title="`这一路的日常汇总推送到${ch.label}`"
              @click="toggleCamDigestChannel(cam, ch.key)"
            >
              {{ ch.label }}
            </button>
          </div>

          <div class="cs-row" v-if="camDigestCfg(cam).enabled">
            <span class="cs-label">汇总间隔</span>
            <select
              class="field mini"
              :value="camDigestCfg(cam).intervalMinutes"
              @change="setCamDigestInterval(cam, $event.target.value)"
            >
              <option v-for="m in DIGEST_INTERVAL_CHOICES" :key="'cdi-' + m" :value="m">
                {{ digestIntervalLabel(m) }}
              </option>
            </select>
            <span class="cs-state">
              每 {{ digestIntervalLabel(camDigestCfg(cam).intervalMinutes) }}最多一条汇总；期间没有事件就不打扰
            </span>
          </div>

          <div class="hint tight">
            这一路日常事件合并推，<b>关键事件照常</b>；间隔 {{ DIGEST_INTERVAL_MIN }} ~ {{ DIGEST_INTERVAL_MAX }} 分。
            <button type="button" class="sd-more">详情</button><span class="sd-more-body">只管移动 / 人形 / 计数等日常事件，原样该推的人脸命中、静默提醒、满库提醒不受影响。与「通道静默」「免打扰」是让位关系：静默窗口生效时暂停吸收，事件归静默汇总不重复；窗口结束后恢复，已攒下的立刻补发。</span>
          </div>
        </div>
      </div>
    </div>
    <div class="empty-tip" v-else>
      还没有任何画面。点右上角「+ 新增一路」开始添加，或者到「配置方案」页载入一份本地配置文件。
    </div>
  </section>
</template>

<script setup>
import { inject } from 'vue'
import { deriveBackendUrl } from '../../config/defaults.js'

const flvOf = (cam) => deriveBackendUrl(cam && cam.url)

/* 设置抽屉上下文（父级 SettingsDrawer 用 provide('sd', …) 暴露全部状态 / 函数 / emit / props） */
const sd = inject('sd')
const { CAM_CHANNELS, DIGEST_INTERVAL_CHOICES, DIGEST_INTERVAL_MAX, DIGEST_INTERVAL_MIN, EXT_ITEMS, SilentSlotRow, addCamSilSlot, addCamera, allDigestOn, armRowDrag, camDigestCfg, camDigestInfo, camExtOn, camExtTitle, camSilActive, camSilCfg, camSilChannels, camSilInfo, cams, channelOn, clampDigestMinutes, digestIntervalLabel, dragArmedIndex, emit, extGlobalOn, hidden, move, onDragEnd, onDragOver, onDragStart, opts, props, remove, removeCamSilSlot, setCamDigestInterval, setMasterDigestInterval, silentYieldSlots, someDigestOn, toggleAllCamDigest, toggleCamChannel, toggleCamDigest, toggleCamDigestChannel, toggleCamExt, toggleCamSilChannel, toggleCamSilent, togglePushCam, toggleVisible } = sd
const { cameras, options, hiddenIds, layouts, layoutKey, native, events, openTab, tempSilent } = props
</script>
