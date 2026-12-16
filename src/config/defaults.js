/**
 * 配置只有**一套**源码默认值，且必须是「空白」的：
 *
 *   1. 初始化配置（DEFAULT_*）——打开就是一块空大屏：没有任何通道、没有推送凭据、
 *      AI 附加能力全关，一切都由用户自己配。「恢复初始化」就是回到这一份。
 *
 *   2. 完整的那一份配置（真实通道 / 推送凭据 / 摆放坐标）**不在源码里**。
 *      它是一份普通的 .json 文件，由用户在「配置方案 → 载入本地配置文件」时
 *      自己从本机选进来（读取与归一化见 src/config/configFile.js）。
 *
 * 为什么不再内置：内置的那份（历史代号 HIDDEN_OPTIONS）会被原样打进前端产物，
 * 等于把 7 路真实拉流地址、三个渠道的机器人凭据、白名单 id 一起分发出去 ——
 * 谁拿到 dist 谁就有。现在源码里只有空白默认值，凭据只存在于用户自己保存的
 * 配置文件与运行期存档里。
 *
 * ⚠️ 相对 import 必须带 `.js`：这个文件后端 headless 也会直接 import
 *    （见 server/headless-monitor.mjs），Vite 能省略扩展名，Node 不能 ——
 *    省了就会 ERR_MODULE_NOT_FOUND。
 */

import { SECRET_SCOPE } from './auth.js'
import { secretDigest } from '../composables/sha256.js'
/*
 * 采集调优的缺省值从「唯一判定」处取（useTracker 零依赖，Node 侧也安全）。
 * 不在这里另写一份字面量，免得设置页显示的值与执行层真正用的值悄悄漂开。
 */
import { FACE_TUNING, PENDING_FULL } from '../composables/useTracker.js'
import { PENDING_DEDUPE, BLOCK_MERGE, blockMergeThreshold, blockMergeTarget, HIT_MARGIN, hitMarginThreshold } from '../composables/vecMatch.js'
import { ZONE_DEDUP_DEFAULT_SEC } from '../composables/zoneEventDedup.js'

/**
 * 计数**统计采样**的节奏（毫秒）：每 60 秒一条，带 `countStatOnly`。
 * 这条只喂统计（统计页 / 图表的分通道数据），不落库、不推送、不进日志-事件。
 * 事件落库另走下面的 `countLogSlot()`（按用户配的统计推送间隔）。
 * 前后端共用这一个值（analyzer.mjs / useAiExtras.js 都 import 它）。
 */
export const COUNT_STAT_INTERVAL_MS = 60 * 1000

/**
 * §5.176 计数**落库**槽位：按 `zone.countIntervalSec`（统计推送间隔）以本地
 * 00:00 为锚点均分一天。6 小时 → 一天 4 槽，8 小时 → 3 槽，10 分钟 → 144 槽。
 * 用绝对时间算而不是进程内计时器：服务重启 / 改间隔都不会重新起算；判重只需
 * 记住槽位号（后端 kv、前端 localStorage）。0 人不占槽，当前人数非 0 才落。
 *
 * @param {number} now 当前时间戳（ms）
 * @param {number} intervalSec 统计推送间隔（秒），非法值回落 21600（6 小时，UI 默认）
 * @param {number} [tzOffsetMin] 本地时区偏移（分钟，getTimezoneOffset 的相反数）
 * @returns {{slot:number, dayKey:string, startedAt:number}}
 */
export function countLogSlot(now, intervalSec, tzOffsetMin) {
  const t = Number(now) || Date.now()
  let sec = Math.floor(Number(intervalSec))
  if (!Number.isFinite(sec) || sec < 10 || sec > 86400) sec = 21600
  const ms = sec * 1000
  const offMin = Number.isFinite(tzOffsetMin)
    ? Number(tzOffsetMin)
    : -new Date(t).getTimezoneOffset()
  const offMs = offMin * 60 * 1000
  const local = t + offMs
  const dayStartLocal = Math.floor(local / 86400000) * 86400000
  const dayKeyDate = new Date(dayStartLocal)
  const yyyy = dayKeyDate.getUTCFullYear()
  const mm = String(dayKeyDate.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dayKeyDate.getUTCDate()).padStart(2, '0')
  const slot = Math.max(0, Math.min(Math.floor(86400 / sec) - 1, Math.floor((local - dayStartLocal) / ms)))
  return {
    slot,
    dayKey: `${yyyy}-${mm}-${dd}`,
    startedAt: dayStartLocal + slot * ms - offMs
  }
}

/**
 * §5.174 计数文案的唯一拼装口径（后端 analyzer / 前端 useAiExtras / 画面叠加层共用）。
 *
 * 「累计经过」来自 Tracker 的真实区域 enter 事件：没圈过真实区域（或通道
 * 「走入/走出」总闸关着）时它恒为 0，显示出来只会让人以为计数坏了。此时
 * 只显示当前人数；`mode:'total'` 也回落到当前人数，不让事件只剩一个 0。
 * `hasZone` 由跟踪器当前 zones 判定 —— 流向用的「画面全区域」是 virtual，
 * 不计 totalIn，因此不算有效区域。
 *
 * §5.201：跨过本地 00:00 后累计人次从 0 起算，但已经在区域内的人当天没有
 * 新的跨入边沿，于是会出现「当前 1 人 · 累计经过 0 人次」这种自相矛盾的
 * 文案。展示时把当日累计的下界钉到当前人数（跨零点驻留的人也算进来）；
 * 底层 totalIn 仍是真实的跨入边沿计数，统计存档语义不动。
 *
 * @param {string} mode 计数展示模式：current / total / both
 * @param {{current:number,totalIn:number}} c 计数快照
 * @param {{hasZone?:boolean, short?:boolean}} [opts]
 *        hasZone 缺省 true（老调用方保持原样）；short 用于画面叠加层的短文案
 */
export function countText(mode, c, opts) {
  const cur = Math.max(0, Number(c && c.current) || 0)
  const realTotal = Math.max(0, Number(c && c.totalIn) || 0)
  const hasZone = !opts || opts.hasZone !== false
  const short = !!(opts && opts.short)
  // 只改展示，不改落库：跨零点仍在区内的人不可能有今天的跨入边沿，
  // 但「当前 1 人累计 0 人次」看着就是坏的，故下界取当前人数。
  const total = hasZone ? Math.max(realTotal, cur) : realTotal
  if (mode === 'total' && hasZone) return short ? `累计 ${total} 人次` : `累计经过 ${total} 人次`
  if (mode === 'both' && hasZone) {
    return short ? `${cur} 人 · 累计 ${total}` : `当前 ${cur} 人 · 累计经过 ${total} 人次`
  }
  return short ? `${cur} 人` : `当前画面 ${cur} 人`
}

/**
 * 通道静默的默认渠道：三端全静默。
 * 用户主动为某一路配静默，本意就是"这一路别吵我"，所以默认三端都静。
 *
 * ⚠️ 定义放在文件顶部（而不是它语义上所属的「通道级静默」那一节），只为让它
 * 与同在顶部的 defaultCamSilent / defaultCamDigest 排在一起；详细说明见
 * 文件下方「通道级静默」一节。
 */
export const DEFAULT_CAM_SILENT_CHANNELS = ['ding', 'wecom', 'tg']

/**
 * 一路通道的静默配置默认值（新建通道 / 载入配置文件都用它）。
 * 默认**关闭**：没配过的通道不参与通道静默，行为与老版本完全一致。
 */
export function defaultCamSilent() {
  return {
    enabled: false,
    slots: [],
    channels: [...DEFAULT_CAM_SILENT_CHANNELS],
    tempUntil: 0,
    tempSince: 0,
    tempChannels: [],
    tempLabel: ''
  }
}

/**
 * 一路通道「日常事件静默」的默认渠道：三端全静默。
 *
 * ⚠️ 与 DEFAULT_CAM_SILENT_CHANNELS **刻意各留一份**（哪怕当前值相同）：
 * 两者语义不同 —— 一个是"指定时段静默"，一个是"平时按间隔汇总"，
 * 将来各自调整默认值时不该互相牵连。顺序即展示顺序（钉钉 → 企微 → TG）。
 */
export const DEFAULT_CAM_DIGEST_CHANNELS = ['ding', 'wecom', 'tg']

/** 间隔夹紧范围（分钟）。上限 4 小时：再长就不该叫"日常"了，直接关掉更合适 */
export const DIGEST_INTERVAL_MIN = 1
export const DIGEST_INTERVAL_MAX = 240
/** 间隔默认值（分钟） */
export const DIGEST_INTERVAL_DEFAULT = 30
/**
 * 界面下拉里的可选间隔（分钟）。只是**给界面用**的一组档位，
 * 不是合法性判据 —— 真正落地的合法性判据在 digestIntervalMs() 的夹紧里，
 * 所以用户导入一份手改的配置写了 7 分钟也能正常工作，不会变成"配置有值但不生效"。
 */
export const DIGEST_INTERVAL_CHOICES = [1, 3, 5, 10, 15, 30, 60, 120, 180, 240]

/**
 * 一路通道「日常事件静默」的默认值（新建通道 / 载入配置文件都用它）。
 * 默认**关闭**：没配过的通道行为与老版本完全一致。
 */
export function defaultCamDigest() {
  return {
    enabled: false,
    intervalMinutes: DIGEST_INTERVAL_DEFAULT,
    channels: [...DEFAULT_CAM_DIGEST_CHANNELS]
  }
}

/**
 * 初始默认通道：**空的**。
 * 初始化配置是空白的 —— 打开就是一块空大屏，通道全部由用户自己「+ 新增一路」添加。
 * 完整的那份（真实名称 / 拉流地址 / 摆放坐标）不在这里，也不在源码里：
 * 它是一份本地 .json 文件，靠用户在「配置方案」页自己选进来。
 */
export const DEFAULT_CAMERAS = []

/** 播放器解码器路径（相对页面地址，decoder.wasm 必须与它同目录） */
export const DECODER_PATH = './js/decoder.js'

/**
 * 后端检测服务（headless）的默认地址 —— **空**。
 *
 * 以前这里写死着某台机器的局域网地址，那是部署信息、不该随产物分发：
 * 拿到 dist 的人一眼就知道内网里哪台机器在跑服务。现在留空，
 * 由用户自己在「后端检测」里填（或从载入的配置文件里带过来）。
 * 地址为空时后端相关功能照旧不可用 —— 与"没配"完全等价。
 */
export const DEFAULT_BACKEND_URL = ''

/** 布局预设 */
export const LAYOUTS = [
  { key: 'auto', label: '自动铺满', cols: 'auto' },
  { key: '1', label: '单画面', cols: 1 },
  { key: '2', label: '2 × 2', cols: 2 },
  { key: '3', label: '3 × 3', cols: 3 },
  { key: '4', label: '4 × 4', cols: 4 },
  { key: 'focus', label: '1 大 + N 小' },
  { key: 'free', label: '自定义摆放' }
]

/**
 * 远程静默指令（`/silent`、`/until`）默认静默哪些渠道。
 *
 * 为什么默认**不含 TG**：TG 是控制通道 —— 你就是通过它下发这条指令的。
 * 把它一起静默，等于「远程把自己的回执也关了」：静默开没开、还剩多久、
 * 期间攒了多少报警，全都看不到，只能跑去翻机器。所以要静默 TG 得显式勾。
 *
 * 顺序即展示顺序（钉钉 → 企微 → TG），别改：设置页的勾选、指令回执、
 * /status 都是照这个顺序读的，改了会让同一份配置在两处看起来不一样。
 *
 * ⚠️ 「空数组」不等于「用这个默认值」：
 *   字段缺失 / 不是数组 → 用这份默认；
 *   用户显式清空成 []  → **拒绝开启并回提示**（见 server/headless-monitor.mjs
 *                       的 resolveSilentChannels）。原因见那边注释。
 */
export const DEFAULT_SILENT_CHANNELS = ['ding', 'wecom']

/** 渠道 id → 显示名。与 useAlertPush 的 CHANNEL_DEFS.name 保持一致，改要一起改 */
export const CHANNEL_LABELS = { ding: '钉钉', wecom: '企微', tg: 'TG' }

/** 渠道 id → 指令里可用的别名（小写比对）。远程指令的渠道参数靠它解析 */
export const CHANNEL_ALIASES = {
  ding: ['ding', 'dingtalk', 'dd', '钉钉'],
  wecom: ['wecom', 'weixin', 'qywx', 'wx', '企微', '企业微信'],
  tg: ['tg', 'telegram', 'tele', '电报']
}

/**
 * 命中确认（「见到在库人脸要重复出现 N 次才报警」）的缺省值与上下限。
 * ----------------------------------------------------------------------------
 * 为什么默认关：命中推送是这套系统的核心价值，"见到在库人脸就推"是既有行为，
 * 升级前后必须逐字节一致。开关打开后才受这套参数约束。
 *
 * ⚠️ 窗口是**滑窗**（每次见到都刷新窗口起点）：一个人每 20 秒路过一次、
 *    窗口 60 秒、要 3 次 —— 第 3 次照样算数；若是"从第一次算死的窗口"，
 *    间隔稍长就永远数不满，确认就成了摆设。
 */
export const HIT_CONFIRM = {
  /** 开关：false = 见到在库人脸就推（历史行为） */
  enabled: { def: false },
  /** 确认窗口（秒） */
  sec: { def: 120, min: 10, max: 3600 },
  /** 窗口内要重复出现几次（≥2 才有"确认"的意义） */
  times: { def: 2, min: 2, max: 20 }
}

/**
 * 解析 `options.face` 里的命中确认旋钮（纯函数，前后端共用）。
 * 「没配」与「配错」都回落默认值；开关本身只认显式真值。
 * @returns {{enabled:boolean, sec:number, times:number}}
 */
export function hitConfirmConf(face) {
  const c = face || {}
  const rawSec = Number(c.hitConfirmSec)
  const sec = Number.isFinite(rawSec) && rawSec > 0
    ? Math.max(HIT_CONFIRM.sec.min, Math.min(HIT_CONFIRM.sec.max, Math.round(rawSec)))
    : HIT_CONFIRM.sec.def
  const rawTimes = Number(c.hitConfirmTimes)
  const times = Number.isFinite(rawTimes) && rawTimes > 0
    ? Math.max(HIT_CONFIRM.times.min, Math.min(HIT_CONFIRM.times.max, Math.round(rawTimes)))
    : HIT_CONFIRM.times.def
  return { enabled: !!c.hitConfirm, sec, times }
}

/**
 * 命中「质量门槛」（前后端共用单一来源）。
 * ----------------------------------------------------------------------------
 * 酒店等高流动场景里，监控画面里很多脸是"远处的、侧着的、糊的、被挡的"——
 * 这类脸提出来的特征不可靠，最容易把陌生人误认成熟人。质量门槛在"判命中"之前
 * 先卡一道：检测置信度太低 / 脸在画面里太小 / 侧脸转太多，就不许它认成库内某人
 * （落入未录入流程，而不是报一个不可信的"识别到 X"）。
 *
 * ⚠️ 这是"判命中"的门槛，不是"检测"门槛：检测照常进行，只是低质量脸不认人。
 * ⚠️ 没有专门的模糊/遮挡模型，模糊与遮挡主要表现为"检测分下降 + 侧脸偏航"，
 *    所以门槛用三个可量化的代理信号：检测分、框占比、侧脸偏航（见 faceQualityPassed）。
 *
 * 配置：options.face.quality = { enabled, minScore, minBoxRatio, maxYaw }。
 *   - enabled 默认 false（历史行为不变：任何过了检测分的脸都参与识别）；
 *   - minScore：识别用的最低检测置信（应高于检测阈值 face.score）；
 *   - minBoxRatio：人脸框面积 / 画面面积下限（"脸太小"）；
 *   - maxYaw：侧脸偏航代理上限（0 = 不卡侧脸）。
 */
export const FACE_QUALITY = {
  enabled: { def: false },
  minScore: { def: 0.7, min: 0.3, max: 1.0 },
  minBoxRatio: { def: 0.01, min: 0.001, max: 0.3 },
  maxYaw: { def: 0.4, min: 0.1, max: 1.5 }
}

/**
 * 每帧识别人数上限（多人识别 + 性能保护，前后端共用单一来源）。
 * ----------------------------------------------------------------------------
 * 画面里出现多个人时，按"框面积"降序取最显眼的前 N 张做提特征 + 比对，
 * 其余只画框、不识别。这是"每帧"上限，不是"总人数"上限 —— 靠轨迹去重，
 * 同一个人整窗只提一次，多个人会跨帧陆续被认出。
 *
 * 配置：options.face.maxFaces。
 *   - 没配 / 配错 → 默认 2（兼顾性能与"能分辨多个人"）；
 *   - 1 = 每帧只认最显眼的一张；
 *   - 上限 12（再大每帧算力失控）。
 */
export const FACE_MAX_FACES = { def: 2, min: 1, max: 12 }

/** 解析每帧识别人数上限（与 blockMergeThreshold 同一"没配回落默认、越界钳住"约定） */
export function faceMaxFaces(c) {
  const n = Number(c && c.maxFaces)
  if (!Number.isFinite(n) || n <= 0) return FACE_MAX_FACES.def
  return Math.max(FACE_MAX_FACES.min, Math.min(FACE_MAX_FACES.max, Math.round(n)))
}

/**
 * 解析人脸「属性模型」的两个开关（纯函数，前后端共用）。
 * ----------------------------------------------------------------------------
 * 性别/年龄（genderage）与 口罩/眼镜（face_attrib_net）是**两个独立模型、两笔开销**，
 * 必须能分别关掉：
 *   - genderage：1.3MB，很快，想要人口画像就留着；
 *   - face_attrib_net：43MB 外部权重 + 每帧一次 128×128 推理，是最贵的一项，
 *     不看口罩/眼镜的现场关掉它（省一次推理，也省掉那份权重的加载失败风险）。
 *
 * ⚠️ 「没配」一律当**开**（= 1.6.x 的行为：装上模型就一直在算），只有显式 false 才关。
 *   反过来（没配当关）会让升级后的存量用户莫名丢属性，且设置页两个开关看起来
 *   都是关的，和实际行为不符。
 *
 * @param {object} face options.face
 * @returns {{genderAge:boolean, attrib:boolean}}
 */
export function faceAttrConf(face) {
  const c = face || {}
  const thr = Number(c.attribThreshold)
  return {
    genderAge: c.genderAge !== false,
    attrib: c.attrib !== false,
    /** 属性标签阈值（概率百分比），默认 50%。低于它的判定不显示，避免抖动 */
    attribThreshold: Number.isFinite(thr) && thr > 0 && thr <= 100 ? thr : 50
  }
}

/**
 * 解析「命中质量门槛」旋钮（纯函数，前后端共用）。
 * 「没配」回落默认值；开关本身只认显式真值；数值越界钳住。
 * @returns {{enabled:boolean, minScore:number, minBoxRatio:number, maxYaw:number}}
 */
export function faceQualityConf(face) {
  const c = face || {}
  const num = (v, fb) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : fb
  }
  return {
    enabled: !!c.quality && !!c.quality.enabled,
    minScore: Math.max(FACE_QUALITY.minScore.min, Math.min(FACE_QUALITY.minScore.max, num(c.quality && c.quality.minScore, FACE_QUALITY.minScore.def))),
    minBoxRatio: Math.max(FACE_QUALITY.minBoxRatio.min, Math.min(FACE_QUALITY.minBoxRatio.max, num(c.quality && c.quality.minBoxRatio, FACE_QUALITY.minBoxRatio.def))),
    maxYaw: Math.max(FACE_QUALITY.maxYaw.min, Math.min(FACE_QUALITY.maxYaw.max, num(c.quality && c.quality.maxYaw, FACE_QUALITY.maxYaw.def)))
  }
}

/**
 * 从 5 点关键点估算侧脸偏航（纯函数，前后端共用）。
 * ----------------------------------------------------------------------------
 * 5 点顺序 = [眼1, 眼2, 鼻尖, 嘴1, 嘴2]（与 alignFace 用的 ARC_DST 一致）。
 * 偏航（绕竖直轴左右转头）表现为：鼻尖相对"两眼中点"沿眼连线方向偏移。
 * 正脸时鼻尖在眼中点正下方、沿眼连线方向几乎无偏移 → ≈0；
 * 侧脸时偏移增大。返回归一化偏移（除以眼间距），无关键点时回 null。
 */
export function yawFromKps(kps) {
  if (!Array.isArray(kps) || kps.length < 3) return null
  const e1 = kps[0]
  const e2 = kps[1]
  const nose = kps[2]
  if (!e1 || !e2 || !nose) return null
  const e1x = Number(e1.x)
  const e1y = Number(e1.y)
  const e2x = Number(e2.x)
  const e2y = Number(e2.y)
  const dx = e1x - e2x
  const dy = e1y - e2y
  const eyeDist = Math.hypot(dx, dy)
  if (!(eyeDist > 0)) return null
  const nx = Number(nose.x)
  const ny = Number(nose.y)
  const mx = (e1x + e2x) / 2
  const my = (e1y + e2y) / 2
  // 鼻尖相对眼中点的向量，在"眼连线方向"上的投影（归一化）
  const proj = ((nx - mx) * dx + (ny - my) * dy) / eyeDist
  return proj / eyeDist
}

/**
 * 一张检测脸是否过了质量门槛（纯函数，前后端共用）—— **全项目唯一判定**。
 * @param {{score?:number,w?:number,h?:number,kps?:Array}} face 检测脸（含 score/框/5点）
 * @param {number} frameW 画面宽
 * @param {number} frameH 画面高
 * @param {{enabled:boolean,minScore:number,minBoxRatio:number,maxYaw:number}} conf faceQualityConf 返回值
 * @returns {boolean} true = 质量过关，允许参与"判命中"
 */
export function faceQualityPassed(face, frameW, frameH, conf) {
  const c = conf && conf.enabled ? conf : null
  if (!c) return true
  if (!face) return false
  // ① 检测置信度太低
  const sc = Number(face.score)
  if (Number.isFinite(sc) && c.minScore > 0 && sc < c.minScore) return false
  // ② 脸在画面里太小（框占比）
  const bw = Number(face.w)
  const bh = Number(face.h)
  if (c.minBoxRatio > 0 && bw > 0 && bh > 0) {
    // 检测框是归一化坐标（[0,1]，mapCropBack 的产出）时，w*h 本身就是面积占画面比例；
    // 是像素坐标时才需要除以画面面积。两种坐标都兼容，避免"小脸被误判成达标"。
    let areaRatio
    if (bw <= 1 && bh <= 1) {
      areaRatio = bw * bh
    } else {
      const fw = Number(frameW)
      const fh = Number(frameH)
      areaRatio = fw > 0 && fh > 0 ? (bw * bh) / (fw * fh) : 0
    }
    if (areaRatio < c.minBoxRatio) return false
  }
  // ③ 侧脸偏航太大
  if (c.maxYaw > 0) {
    const yaw = yawFromKps(face.kps)
    if (yaw !== null && Math.abs(yaw) > c.maxYaw) return false
  }
  return true
}

/**
 * 命中确认状态机（纯函数，前后端共用）—— **全项目唯一判定**。
 * ----------------------------------------------------------------------------
 * 位置很关键：必须放在**事件冷却之前**。若放在冷却之后，重复出现会被冷却
 * 吞掉（key 相同 → 直接 continue），计数永远涨不上去，功能静默失效。
 *
 * @param {Map<string,{n:number,at:number}>} state 每摄像头一份的计数表
 *        （前端 useAiExtras / 后端 analyzer 各自持一份，key 用命中人的身份）
 * @param {string} key 身份键（命中人的 face id 或分组名）；空 = 不敢拦，直接放行
 * @param {number} now 当前 ms 时间戳（可注入，便于测试）
 * @param {{enabled:boolean,sec:number,times:number}} conf hitConfirmConf 的返回值
 * @returns {{fire:boolean, count:number, confirmed:boolean}}
 *          fire=true 才允许往下走冷却与 emit；false = 这次只计数不报警
 */
export function hitConfirmStep(state, key, now, conf) {
  // ⚠️ 不能写 Number(now) || Date.now()：0 是合法时间戳（测试注入），会被 || 当成缺失
  const n0 = Number(now)
  const t = Number.isFinite(n0) ? n0 : Date.now()
  const c = conf && conf.enabled ? conf : null
  // 关闭态：直接放行，并顺手清掉残留计数（用户中途关开关不该留下"差一次就报"的旧账）
  if (!c || !key) {
    if (state && typeof state.delete === 'function') state.delete(key)
    return { fire: true, count: 1, confirmed: true }
  }
  const prev = state.get(key)
  const fresh = !!prev && (t - prev.at) <= c.sec * 1000
  const n = fresh ? prev.n + 1 : 1
  if (n >= c.times) {
    // 报完就清零：下一轮重新数，否则同一个人会一直"满计数"秒推
    state.delete(key)
    return { fire: true, count: n, confirmed: true }
  }
  state.set(key, { n, at: t })
  return { fire: false, count: n, confirmed: false }
}

/**
 * 陌生人反例（「不是本人」标记）的「保留期限」：超过 N 天自动过期（按 at 时间戳）。
 * ----------------------------------------------------------------------------
 * 酒店这类高流动场景里，一个路人被误认成库里某人（点了「认错」）后，可能再也不来。
 * 那条反例若永远留着，既占 200 条容量，又会在很久以后「拦下」长相偶尔相似的真正
 * 陌生人（人本身在变，几个月前的特征不该一直生效）。所以加了「保留期限」：
 * 超过 N 天没被再次认错的反例，下次归一化/清理时自动丢弃。
 *
 * ⚠️ 与 BLOCK_KEEP（按 at 留最新的 200 条）是两套独立口径：
 *    BLOCK_KEEP 是"容量上限"，blockMaxAgeDays 是"时间上限"，两者都过才留。
 * ⚠️ 默认 0 = 不按天过期（只受 BLOCK_KEEP 约束，历史行为）。
 */
export const BLOCK_MAX_AGE = { def: 0, min: 1, max: 365 }

/**
 * 解析反例保留期限（天）。与 pendingDedupeSec / blockMergeThreshold 同一约定：
 * 「没配」或「≤0」回落 0（不按天过期），越界钳住 [1, 365]。
 */
export function blockMaxAgeDays(c) {
  const raw = c && c.blockMaxAgeDays
  if (raw === undefined || raw === null || raw === '') return BLOCK_MAX_AGE.def
  const n = Math.round(Number(raw))
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.max(BLOCK_MAX_AGE.min, Math.min(BLOCK_MAX_AGE.max, n))
}

/*
 * 相反流向防抖窗口（秒）默认值 / 上限 / 归一化。
 *
 * 场景：同时配了两条方向相反的流向（A「门外→门内」走入、B「门内→门外」走出）时，
 * 同一个人可能在几秒内接连走完两条 —— 大概率是同一次进出的重复触发
 * （检测抖动、在门口犹豫、人脸身份在两条 flow 间跳变），第二条再推一条就是纯噪音。
 * 防抖窗口内「刚走完一条流向、又走完它的反向流向」时，第二条不再推送。
 *
 * 0 = 关闭（老行为：两条都推）。上限 600s 与时间窗上限对齐。
 * 判定在 useFlowMatch 引擎里（前后端共用同一份），配置在 options.flow.oppositeSec。
 * ⚠️ 必须声明在 BASE_OPTIONS 之前：那里的 flow 块直接引用这个常量（TDZ）。
 */
export const FLOW_OPPOSITE_DEFAULT = 60
export const FLOW_OPPOSITE_MAX = 600

/** 相反流向防抖窗口归一化：undefined/非数字 → 默认值；≤0 → 0（关闭）；其余夹到上限 */
export function clampFlowOppositeSec(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return FLOW_OPPOSITE_DEFAULT
  if (n <= 0) return 0
  return Math.min(FLOW_OPPOSITE_MAX, Math.round(n))
}

/**
 * 产品级基线配置 —— **全部是中性的产品参数，不许出现任何部署信息**。
 *
 * 这里曾经是那份「完整隐藏配置」：7 路真实拉流地址、三个渠道的机器人 webhook /
 * 加签密钥 / Bot Token、TG 白名单用户 id、某台机器的内网 IP，全写在这儿，
 * 然后被原样打进前端产物分发出去。现在源码里只保留产品级的默认值，
 * 所有「这一家的东西」都挪到了用户自己的配置文件里。
 *
 * 改这里的判据：一句话能不能公开写在说明书里。能 → 放这里；不能 → 那是配置，
 * 不是默认值（去 config.example.json 里加一行，由用户自己填）。
 */
const BASE_OPTIONS = {
  /** 是否解码音频（枪机一般无音轨，关闭可降低 CPU 占用） */
  hasAudio: false,
  /** 优先使用 MSE / WebCodecs 硬件解码（仅 H.264 有效，H.265 会自动回退 wasm） */
  useHardDecode: false,
  /** 是否在画面上显示码率 / 帧率 */
  showStats: true,

  /* ---------------- 性能保护 ---------------- */
  /**
   * 同时解码的路数上限。H.265 走 WASM 软解非常吃 CPU，
   * 3200×1800 主码流同时解 7 路会把 CPU 打满导致页面卡死。
   * 超出上限的画面进入「省流模式」（显示占位，点击可加载）。
   * 设为 0 表示不限制（机器配置好可关闭）。
   */
  maxDecode: 3,
  /**
   * 打开页面时自动解码的路数（按画面顺序取前 N 路）。
   * 0 = 全部手动点击播放；1 = 只自动播放第一路（默认）。
   * 其余画面显示「省流模式 · 点击播放」。
   */
  autoPlayCount: 1,
  /**
   * 自定义「同时播放通道」：手动指定哪几路开机即播。
   * 非空时优先于 autoPlayCount（只播列在这里的通道，仍受 maxDecode 上限约束）；
   * 留空则按「打开时自动播放」的前 N 路规则。数组顺序 = 播放优先级。
   * 基线里留空（还没有通道）；要固定开机播哪几路，在设置里勾，或由配置文件带过来。
   */
  autoPlayIds: [],
  /**
   * 点播互斥：点击某一路播放时，自动关闭其它正在播放的画面。
   * 关闭后则按「同时解码路数上限」最多并行播放。
   */
  exclusivePlay: false,
  /** 互斥点播时保留钉钉监听通道（推荐，避免监听/推送中断） */
  keepWatchedOnPlay: true,

  /* ---------------- 屏幕常亮 ----------------
   * 值守大屏的核心诉求：人不去碰键鼠时，系统默认几分钟就自动息屏，
   * 画面直接黑掉。默认**开**，开关抛在设置「播放性能」页由用户手动控制。
   *
   * 三端落地方式不同（自动挑选，见 src/composables/useWakeLock.js）：
   *   Electron → 主进程 powerSaveBlocker('prevent-display-sleep')，最小化也有效
   *   iOS 壳  → 原生插件 UIApplication.isIdleTimerDisabled
   *   Web/H5  → navigator.wakeLock('screen')，页面隐藏会被浏览器强制释放、回前台自动重申请
   */
  keepAwake: true,

  /* ---------------- 界面布局偏好 ---------------- */
  /** 界面微调：通知卡片位置等（item 117） */
  ui: {
    /**
     * 报警通知卡片（弹入式、带缩略图、10 秒自动消失）停靠在哪个角：
     *   tl = 左上（默认）、tr = 右上、bl = 左下、br = 右下
     * 靠上的位置会自动让开顶栏，不会压住品牌栏。
     *
     * 注：右下角那个**可点开的常驻事件面板**位置固定为右下角，不在这里配置 ——
     * 它是历史查阅入口，位置固定才不会和用户拖动的画面抢地方。
     */
    notifyPos: 'tl',
    /** 通知卡片与屏幕边缘的间距（px） */
    notifyGap: 14
  },

  /* ---------------- 智能分析 ---------------- */
  /** 运动检测总开关 */
  analysisEnabled: true,
  /** 灵敏度 1~10（越大越容易触发） */
  sensitivity: 5,
  /**
   * 画面变动「档次」：变动面积占画面的比例达到该百分比，才算一次有效异常
   * （低于它的抖动直接忽略，不发通知也不推送）。与灵敏度取「较大者」生效。
   *   0.3 极轻微 / 1 轻微 / 2.5 一般 / 5 明显 / 10 剧烈
   *
   * ⚠️ 降开销的关键旋钮：门槛提高 = 触发次数下降。
   * 每触发一次报警都要走「原图截图 → 补拍完整人形 → 多渠道路推送」这条重链路，
   * 所以把水桶线从「轻微」抬到「一般」是性价比最高的一刀——省的是整条链路，不是单点。
   * 灵敏度 5 换算出来是 1.92%，低于这里的 2.5%，因此实际以本档位为准。
   */
  motionMinPercent: 2.5,
  /**
   * 每路每秒采样分析的帧数（画面变动是持续开销，降一档整体省约三分之一）。
   * 值守时定在 **3 帧/秒**：2 帧偶尔会漏掉一闪而过的人，5 帧又太费 CPU
   * （多路同看时软解已经很紧张），3 是「不漏」和「跑得动」之间的平衡点。
   */
  sampleFps: 3,
  /** 同一通道两次报警的最小间隔（秒）：翻倍可直接砍掉一半的报警链路 */
  cooldownSec: 20,
  /** 需要连续多少帧判定为移动才报警（抗噪） */
  confirmFrames: 3,
  /** 报警时声音提示 */
  alarmSound: false,
  /** 在画面上常显检测区域框 */
  showRoi: false,
  /** 人形识别总开关（模型已在项目本地，无需联网下载） */
  aiEnabled: true,
  /**
   * 人形识别模型（本地 /ai/models/*.onnx）：
   * yolo11n 最快最省 / yolo11s 均衡（默认）/ yolo11m 最准
   */
  aiModel: 'yolo11s',
  /** 人形识别用的采样帧宽度（越大越准，也越吃性能，640 与模型输入匹配） */
  aiInputSize: 640,
  /** 人形置信度阈值 */
  aiScore: 0.4,
  /** 人形识别间隔（毫秒） */
  aiIntervalMs: 5000,
  /**
   * 是否允许用 WebGPU（显卡）加速推理，默认开。
   * ⚠️ 个别 Windows 显卡 / 驱动组合会让 WebGPU 后端抛
   * `Uncaught RuntimeError: memory access out of bounds`（WebAssembly trap，
   * 一旦发生整个推理线程死掉、人形框全没了）。出现这种就关掉，走 CPU 推理。
   * Worker 侧还有「trap → 自动降级 WASM」的兜底，但这里关掉更彻底。
   */
  aiGpu: true,

  /* ---------------- AI 扩展分析 ----------------
   * ⚠️ 这里是「总闸」。打开之后还要看通道级的分流开关（每个通道的 cam.aiExt）：
   *    全局开 + 该通道 aiExt 不是 false → 这一路才真的跑。
   *    只盯 1~2 路时，把其余通道的附加能力关掉，省下的算力非常可观。
   *
   * 内置（隐藏）配置里的取法：人脸开、区域进出与徘徊开、人员计数开（只统计不推送）、姿态关。
   * 姿态（YOLOv8n-pose）是这几项里最贵的，而且落到 WASM 回退时会吃满单核，所以留关。
   * 初始化配置里这些会被「洗」成全关（见下面的 DEFAULT_OPTIONS）。
   */
  /**
   * 人脸识别。
   * 成本：SCRFD 人脸检测 19ms（WebGPU）/ 76ms（WASM），
   *       MobileFaceNet 特征提取 39ms —— 后者在 WebGPU 下建不了会话，只能跑 WASM。
   * 优化：只在检出人形的帧上跑；同一个人的脸 6 秒内只提一次特征（靠轨迹去重）。
   */
  face: {
    enabled: true,
    /**
     * ---------------- 属性模型（两个独立开关） ----------------
     * 认到脸之后要不要顺带识别「性别/年龄」和「口罩/眼镜/墨镜/闭眼」。
     * 以前没有开关：模型装上就无条件跑，43MB 的 face_attrib_net 每帧一次推理，
     * 用户既关不了、也看不出它在算。现在能分别关，关掉的那一项：
     *   ① 不再加载模型（省内存/省启动时间）；② 事件与统计里该字段为 null。
     * 缺省都开（= 升级前的行为）；显式 false 才关。解析收口在 faceAttrConf。
     */
    genderAge: true,
    attrib: true,
    /**
     * 属性标签阈值（概率百分比，0~100）：口罩 / 眼镜 / 墨镜 / 闭眼这些标签，
     * 模型给的概率高于它才判定"有"。默认 50%（半数把握）。可在设置页调整。
     * 收口在 faceAttr.js（运行时经 setAttrOnSource 注入，前后端共用）。
     */
    attribThreshold: 50,
    /** 人脸检测置信度阈值 */
    score: 0.4,
    /** 判定为同一个人的余弦相似度阈值（越高越严格） */
    matchThreshold: 0.38,
    /** 人脸库容量上限 */
    libMax: 50,
    /** 同一个人的两次人脸事件最小间隔（秒） */
    cooldownSec: 30,
    /** 同一个人的脸多少秒内不重复提特征（省算力） */
    dedupeSec: FACE_TUNING.dedupeSec.def,
    /** 识别到已录入的人 → 记事件并推送 */
    eventOnKnown: true,
    /** 检测到未录入的人脸 → 也记事件（默认开；按摄像头每 cooldownSec 秒聚合一条，避免刷屏） */
    eventOnUnknown: true,
    /** 把没录入的人脸暂存起来，方便在设置里一键录入 */
    collectUnknown: true,
    /** 画面上画人脸框 */
    drawBox: true,
    /**
     * 每帧最多对多少张脸提特征 + 比对（多人识别上限，性能保护）。
     * 画面里出现多个人时，按"框面积"降序取最显眼的前 N 张做识别，其余只画框不识别。
     * ⚠️ 这是"每帧"上限，不是"总人数"上限：靠轨迹去重，同一个人整窗只提一次，
     *    所以多个人会跨帧陆续被认出；调大可以一次认更多人，代价是每帧算力更高。
     * 默认 2（兼顾性能与"能分辨多个人"）；1 = 每帧只认最显眼的一张；上限 12。
     */
    maxFaces: 2,
    /*
     * ---------------- 采集调优（设置页「采集调优」折叠组） ----------------
     * 三个旋钮原本是散落的代码常量，调一次要改代码重构建。缺省值 = 原常量值，
     * 所以不配置时行为与历史完全一致。上下限与解析收口在 useTracker.FACE_TUNING。
     */
    /** 提特征失败后多久允许再试（毫秒）——越小越能抓住「人站着但那一帧没提成功」 */
    retryMs: FACE_TUNING.retryMs.def,
    /** 头部补检裁剪占人形框高度的比例（只影响整帧漏检的远处人脸） */
    headRatio: FACE_TUNING.headRatio.def,
    /** SCRFD 检测输入边长（必须是 32 的倍数；调大救更远的脸，代价是更慢） */
    detSize: FACE_TUNING.detSize.def,
    /**
     * 待录入队列容量（**同时**是满库阈值）。0 = 自动：后端跟 PENDING_KEEP(100)、
     * 前端跟 PENDING_MAX(24)。设成一个正数则两端都用它（超容量滚动删最旧）。
     * 解析与上下限收口在 useTracker.PENDING_FULL / pendingFullConf。
     */
    pendingFullAt: PENDING_FULL.fullAt.def,
    /** 到容量的这个比例先预警一次（默认 0.8 = 80%） */
    pendingWarnRatio: PENDING_FULL.warnRatio.def,
    /**
     * 待录入的「重复捕获合并间隔」（秒）。同一个人在间隔内被反复采到，
     * 只刷新已有那条（不新增）；窗外再来才给一条新鲜样本。0 = 关闭去重。
     * 解析收口在 vecMatch.pendingDedupeSec，匹配判定在 vecMatch.pendingDedupeTarget
     * （前后端共用，避免"前端合并了、后端又插一条"）。
     */
    pendingDedupeSec: PENDING_DEDUPE.sec.def,
    /**
     * 「陌生人反例（认错标记）同一个人合并」的余弦阈值。酒店这类高流动场景里
     * 同一个路人被误认 N 次就该只留一条（count+1），否则反例库按点击次数膨胀。
     * 没配 → 0.6；配 0 → 关闭合并，每点一次都单独存。
     * 解析收口在 vecMatch.blockMergeThreshold，匹配判定在 vecMatch.blockMergeTarget。
     */
    blockMergeThreshold: BLOCK_MERGE.th.def,
    /**
     * 命中确认：见到在库人脸不立刻报警，要求「在窗口内重复出现 N 次」才推。
     * 默认关 = 见到在库人脸就推（历史行为，升级前后逐字节一致）。
     * 解析与状态机收口在 defaults.hitConfirmConf / hitConfirmStep（前后端共用）。
     */
    hitConfirm: HIT_CONFIRM.enabled.def,
    /** 确认窗口（秒）：从窗口内第一次见到这个人开始算，滑窗 */
    hitConfirmSec: HIT_CONFIRM.sec.def,
    /** 窗口内需要重复出现几次才报警（≥2 才有"确认"的意义） */
    hitConfirmTimes: HIT_CONFIRM.times.def,
    /**
     * 命中「分差」门槛（余弦差）。最像的人必须比第二像的人高出这么多才敢确认命中，
     * 否则当未录入处理 —— 酒店等长相相似度高的场景防止「长得像就乱认」的误命中。
     * 没配 → 0.08；配 0 → 关闭（回到只看 top1 ≥ matchThreshold 的历史行为）。
     * 解析收口在 vecMatch.hitMarginThreshold，判定在 vecMatch.hitMarginPassed
     * （前后端共用，避免"前端认了、后端没认"的漂移）。
     */
    hitMargin: HIT_MARGIN.th.def,
    /**
     * 命中「质量门槛」：检测置信度太低 / 脸太小 / 侧脸转太多，就不许认成库内某人
     * （落入未录入流程）。默认关（enabled:false）= 历史行为：任何过了检测分的脸都参与识别。
     * 解析与判定收口在 defaults.faceQualityConf / faceQualityPassed / yawFromKps
     * （前后端共用，避免"前端卡了、后端没卡"的漂移）。
     */
    quality: {
      enabled: FACE_QUALITY.enabled.def,
      minScore: FACE_QUALITY.minScore.def,
      minBoxRatio: FACE_QUALITY.minBoxRatio.def,
      maxYaw: FACE_QUALITY.maxYaw.def
    },
    /**
     * 陌生人反例（「认错」标记）的保留期限（天）。超过 N 天没被再次认错的反例
     * 自动过期（按 at 时间戳）。默认 0 = 不按天过期（只受 BLOCK_KEEP 容量约束）。
     * 解析与判定收口在 defaults.blockMaxAgeDays，归一化口径在 normalizeFaceBlocks
     * （前后端共用，避免"前端留着、后端删了"的漂移）。
     */
    blockMaxAgeDays: BLOCK_MAX_AGE.def,
    /**
     * ---------------- 人脸静默 ----------------
     * 选中的人脸组在指定时段内命中时**不做推送**（事件照记、统计照算）。
     *   enabled 关（默认）；groups 选中的在库人名；slots 静默时段（HH:MM，支持跨零点）。
     * 归一化收口在 normalizeFaceSilent，推送判定在 faceSilentBlockPush（都在本文件，
     * 前后端共用一条判定 —— 推送走同一条 useAlertPush 链路）。
     */
    silent: { enabled: false, groups: [], slots: [] }
  },
  /**
   * 人形姿态（YOLOv8n-pose，17 关键点）。
   * 成本：48ms（WebGPU）/ 365ms（WASM），每帧最多处理 maxPersons 个人。
   * ⚠️ WASM 回退下非常吃 CPU，iOS 上建议保持关闭。
   */
  pose: {
    enabled: false,
    score: 0.4,
    /**
     * 每帧最多对几个人做姿态（面积大的优先）。
     * 姿态是「一人一次前向」，1 个人和 2 个人就是两倍开销 —— 默认只算最靠近镜头的那一个。
     */
    maxPersons: 1,
    /** 要上报的基础动作（没勾的动作仍然会算，只是不产生事件） */
    actions: { fall: true, handUp: false, crouch: false, stand: false }
  },
  /**
   * 区域规则：走出 / 走入区域、徘徊、人员计数。
   * 这三项都不需要额外模型，靠人形检测 + 轻量跟踪（零成本）实现，
   * 所以即使不开人脸 / 姿态也能用。
   * 区域本身画在每个通道的 zones 上（默认空 = 不启用区域规则）。
   */
  zone: {
    /** 上报「走入区域」 */
    enterAlarm: true,
    /** 上报「走出区域」 */
    exitAlarm: false,
    /**
     * §5.251 走入 / 走出短窗去重窗口（秒）：窗口内同一区域相反方向只播报首条。
     * 全局默认，逐区域可用自己的 dedupSec 覆盖（见 effectiveDedupSec）。
     */
    dedupSec: ZONE_DEDUP_DEFAULT_SEC,
    /** 上报「徘徊」 */
    loiterAlarm: true,
    /** 徘徊判定时长（秒）：在区域内停留超过它才可能判定为徘徊 */
    loiterSec: 20,
    /** 徘徊判定范围（归一化）：这段时间内脚点移动范围小于它才算「原地徘徊」 */
    loiterRadius: 0.08,
    /** 人员计数：统计 + 在画面上显示 + 定期推送（用户要求默认就要推） */
    countEnabled: true,
    /** current 当前人数 / total 累计人次 / both 两者 */
    countMode: 'current',
    /**
     * 计数是否定期推送到渠道。
     *
     * ⚠️ 这是**第一层**开关；第二层在各渠道的「推送哪些事件 → 人员计数」。
     * 两层都开才会真的推，任一层关掉都只是"统计但不推"。
     * 曾经默认关（怕刷屏），用户明确要求打开 —— 想静音时改这里或渠道分组即可。
     */
    countPush: true,
    /**
     * 计数推送间隔（秒）。默认 **6 小时**（21600）。
     *
     * 为什么从 60 秒改成按小时播报：这是一条**定时播报**而不是"报警" ——
     * 画面里 0 个人它也会照推（历史行为），60 秒一条意味着一夜之间几百条
     * 「人员计数 · 大门外」推送，用户根本没法把真正的报警从里面捞出来。
     * 6 小时一次把它还原成"定时汇报"的本意；设置里有 6 / 8 小时等档位
     * （10 分钟 ~ 24 小时可选）。已装的老配置会在启动时一次性迁移（见 App.vue）。
     */
    countIntervalSec: 21600,
    /** 在画面上显示当前人数 */
    showOnScreen: true
  },

  /* ---------------- 后端检测服务（headless，手动开关，默认关） ---------------- */
  /**
   * 开启后：各通道停止本地 AI 人形检测（省解码/推理算力），改为轮询
   * server/headless-monitor.mjs 提供的 HTTP API 拉事件并合入事件流。
   * 关闭后：一切回到原来的纯前端链路，两边互不影响。
   */
  backend: {
    /**
     * 开关默认**关** —— 默认还是纯前端链路（检测与推送都在这个页面里跑）。
     * 需要值守时再打开，打开的瞬间会自动填入下面这个地址。
     */
    enabled: false,
    /** 常驻设备的局域网地址：开启后端模式时若地址为空，自动填它 */
    url: DEFAULT_BACKEND_URL,
    /** 轮询间隔（毫秒） */
    pollMs: 4000,
    /**
     * 后端 ffmpeg 可执行文件路径（可空 = 用 npm 自带的 ffmpeg-static）。
     * ⚠️ 自带的是 6.0，**解不了 H.265 的「增强型 FLV」**（codecId=0 + FourCC hvc1），
     * 表现为各通道一直「拉流失败」；需要 7 以上（实测 9 正常）。
     * 走 options 一起同步过去，后端重启后生效。
     */
    ffmpegPath: ''
  },

  /* ---------------- 报警记录 ---------------- */
  /**
   * 报警记录最多保留多少条（含截图），超出后循环删除最旧的。
   * 记录与截图存在 IndexedDB 里，几百 MB 配额，200 条原图毫无压力。
   */
  maxEvents: 200,

  /* ---------------- 监控状态异常推送（全局，三个渠道共用调度） ---------------- */
  statusAlerts: {
    /** 被监听的通道出现异常（拉流失败 / 停止重试）时推送 */
    enabled: true,
    /**
     * 恢复正常时也推送一条。
     *
     * 默认**关**：值守现场的网络本来就在抖，通道会「异常 → 正常 → 异常」来回翻，
     * 每次恢复都推一条，刷屏比不推还烦。异常那一条仍然照推（那才是要处理的信息），
     * 恢复只在需要确认"问题已解决"时才值得单独看 —— 交给「定时巡检」去汇报即可。
     */
    notifyRecover: false,
    /**
     * 持续异常时的重复提醒间隔（分钟），0 = 每次故障只提醒一次。
     *
     * 基线给 **30**：网络抖动时同一路通道在半小时内反复掉线又恢复，
     * 30 分钟内只提醒一次，不再随抖动反复播报。
     * ⚠️ 这个窗口会**跨"恢复"延续**（见 watchdog.notifyUp）：
     *    以前一恢复就把节流戳清掉，导致每次掉线都立刻再报一条，等于没有节流。
     */
    repeatMinutes: 30
  },

  /* ---------------- 定时状态巡检（全局，三个渠道共用调度） ---------------- */
  patrol: {
    enabled: true,
    /** 巡检推送间隔（分钟） */
    intervalMinutes: 60,
    /** 只在存在异常时才推送 */
    onlyWhenAbnormal: true,
    /** 报告里是否包含非监听通道 */
    includeAll: true
  },

  /* ---------------- 静默时段（免打扰推送） ----------------
   * 全局「夜间免打扰」：在设定的时段内，被选中的渠道**不再实时逐条推送**，
   * 而是把这段时间里的所有报警先收存起来，等时段结束（截止时刻）一次性
   * 发一条**汇总消息**——既不被半夜的消息吵到，第二天早上也能一眼看全夜间发生了什么。
   *
   * 与每个渠道各自「静默时段」的区别：
   *   - 渠道级 quiet 只是「这一个渠道在那段时间不推」，没有汇总；
   *   - 这里的 silent 是**全局**的，跨三端统一收口，并且在结束时补一条详尽汇总。
   *   两者可以同时开，但 silent 优先级更高（被 silent 收存的渠道不会再走渠道级 quiet）。
   *
   * 默认开启：晚上 7 点 ~ 次日早上 8 点；三端（钉钉 / 企微 / TG）默认全部参与。
   * 汇总消息内容见 useDingTalk.buildSilentSummary：报警总数、按通道、按类型、
   * 人员识别（已识别人数）、累计到访人次、峰值同时在线等，全部列清。
   *
   * 时段可以配**多个**（slots）：夜里一场、午休再一场，各自在结束时发一条汇总。
   * 单个时段写法：{ start: '19:00', end: '08:00' }（end 小于 start 视为跨零点）。
   */
  silent: {
    /** 是否开启静默时段（默认开） */
    enabled: true,
    /**
     * 静默时段列表（item 114）。每一项是 { start, end }，支持跨零点。
     * 空数组 = 没有定时静默（但临时静默仍然可用）。
     *
     * 基线的两个时段：夜里 20:00 ~ 次日 08:00 + 午休 12:00 ~ 13:30。
     * （真实部署的时段以用户载入的配置文件为准，这里只是新装时的起点。）
     */
    slots: [
      { start: '20:00', end: '08:00' },
      { start: '12:00', end: '13:30' }
    ],
    /**
     * 免打扰「开始 / 结束」是否都推一条提醒（默认开）。
     *
     * 开始那条告诉：本次免打扰的时长、期间仍持续统计但不实时推送、结束时间，
     * 以及结束后会推送结束提醒 + 汇总本时段内捕获的全部报警；
     * 结束那条告诉：本时段结束了、期间收存了多少条报警（没有就说没有），
     * 并附上详尽汇总 —— **即使一条报警都没捕获到，结束提醒也照发**，
     * 否则用户会以为静默卡住了。
     *
     * ⚠️ 提醒发给**已配置好的三端**（钉钉 / 企微 / TG），
     * 不受下面 channels（静默期间暂停实时推送的渠道）勾选影响。
     * 关掉这个开关只保留「有报警才发的汇总」，开始 / 结束都不再通知。
     */
    preNotify: true,
    /**
     * @deprecated 老版本的单时段字段。读取时会自动并入 slots（见 useAlertPush.readSlots），
     * 保留仅为了兼容用户已保存的旧配置，新代码不要再直接用 start/end。
     */
    start: '20:00',
    end: '08:00',
    /**
     * 静默时段内暂停**实时逐条推送**的渠道（注意：不是「提醒发去哪」）。
     * 空数组 = 不暂停任何渠道（等于没开）。默认三端都参与。
     */
    channels: ['ding', 'wecom', 'tg'],

    /* ---- 临时静默（item 112）：手动「接下来 N 小时别吵我」 ----
     * 与上面的定时静默并存，且**优先级更高**：
     *   - tempUntil    截止时间戳（毫秒），0 / 缺省 = 未开启
     *   - tempSince    本次静默的**开始时刻**（毫秒）。只用于「静默查岗」（远程 /check duty）
     *                  划查询区间：第一次查岗要看的就是「静默开始 → 现在」。参与静默判定
     *                  的仍是 tempUntil，这个字段丢了不影响静默本身。
     *   - tempChannels 覆盖的渠道；空数组则沿用上面的 channels
     *   - tempLabel    用途备注（会出现在状态文案里，便于回头看当时为什么静默）
     * 用于会议、演示、临时排查这类"这段时间别给我发消息"的场景。 */
    tempUntil: 0,
    tempSince: 0,
    tempChannels: [],
    tempLabel: ''
  },

  /* ---------------- 工作日历（决定「工作日 / 放假日」，供静默时段按日类型分流） ----------------
   * 用户诉求：免打扰希望「工作日」和「放假日」用不同的时段。
   * 例如工作日夜里 22:00~08:00 静默，周末 / 法定假日白天也静默。
   *
   * 实现收口在 defaults.js 的 `dayTypeOf(date, cal)`：给定一天，返回它是
   * workday 还是 restday，以及原因（weekday / weekend / holiday / makeup）。
   * 静默时段（全局 silent.slots 与通道 cam.silent.slots）的每一项可带 `scope`：
   *   · 省略 / 'all'   —— 每天生效
   *   · 'workdays'     —— 仅工作日（周一~周五，但法定假日 / 调休会让某些周六日变工作、某些周中日变休息）
   *   · 'restdays'     —— 仅放假日（周末 + 法定假日；调休补班日不算放假日）
   *
   * 周模式（weekMode）：
   *   · double   双休（周六周日休息）
   *   · single   单休（仅周日休息）
   *   · alternate 大小周：单双周交替，大周双休、小周单休（锚点 alternateAnchor 那一周为大周）
   *   · custom   自定义：customRestDays 里列出的星期几休息（0=周日 … 6=周六）
   *
   * 法定节假日（holidays）/ 调休补班（makeups）：都是 ISO 日期字符串数组。
   * holidays 里的日期一律算放假日；makeups 里的日期一律算工作日（覆盖周末）。
   * 两者都是**用户可编辑**的 —— 国务院每年 11 月左右才公布下一年安排，
   * 这里内置一份 2026 年作为出厂默认，换年就改这两个数组即可（或直接在设置页增删）。
   * 离线环境（无头后端）无法联网拉取，所以走「内置 + 可编辑」而不是在线 API。
   */
  calendar: {
    weekMode: 'double',
    /** custom 模式下的休息星期（0=周日 … 6=周六） */
    customRestDays: [0, 6],
    /** 大小周锚点：这一周（含该周一）为大周（双休）。默认 2026-01-05 是周一 */
    alternateAnchor: '2026-01-05',
    /** 2026 年法定放假日（含调休凑出的连休；周末重复列出无害） */
    holidays: [
      '2026-01-01', '2026-01-02', '2026-01-03',
      '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
      '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
      '2026-04-04', '2026-04-05', '2026-04-06',
      '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
      '2026-06-19', '2026-06-20', '2026-06-21',
      '2026-09-25', '2026-09-26', '2026-09-27',
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
      '2026-10-05', '2026-10-06', '2026-10-07'
    ],
    /** 2026 年调休补班日（周末上班，算工作日） */
    makeups: ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10']
  },

  /* ---------------- 日常事件静默（总开关默认间隔） ----------------
   * 「监控通道」页顶部的「日常事件静默」**总开关**一键开启时，所有通道都按这个间隔
   * 把非关键事件摊平成定期播报（每路仍可在各自卡片里单独微调）。它同时也是
   * 新建通道时这一路 digest 间隔的初始默认。与 per-cam 的 cam.digest.intervalMinutes
   * 是两层：这里给一个全局默认，各路在「日常事件静默」卡片里还能逐个改。
   */
  digestIntervalMinutes: DIGEST_INTERVAL_DEFAULT,

  /* ---------------- 流自愈（持续异常自动恢复） ----------------
   * 某路监控在「解码中断 / 网络断连」后，后端本身会无限退避重试（源级自愈）；
   * 但若是较顽固的故障（如 TLS 握手卡死、后端进程卡住），单纯重连可能一直起不来。
   * 这里提供「升级方案」：被监控的通道持续异常超过阈值分钟后，
   * 直接触发一次「系统重启」来彻底恢复（见 autoRestart）——对应告警示例里
   * "持续异常 · 解码中断：ws: Client network socket disconnected..." 这类问题。
   */
  streamRecovery: {
    /** 是否启用：持续异常达到阈值后升级为系统重启 */
    enabled: true,
    /** 持续异常多少分钟（被监控通道）后触发系统重启恢复，默认 30 分钟 */
    restartSystemAfterMin: 30
  },

  /* ---------------- 自动重启系统 ----------------
   * 7x24 值守的监控大屏，长时间运行容易积累内存泄漏 / 解码器卡死 /
   * 某路流僵死等「重启一下就好」的状态。这里支持按「天 + 小时」设置间隔，
   * 到点在后端进程里自愈式重启（重新拉起所有流与前端服务）。
   * 重启前会先推一条「系统即将重启」通知。
   */
  autoRestart: {
    /** 是否启用定时重启（默认关，按需开启） */
    enabled: false,
    /** 每隔多少天触发一次（0 = 不按天计） */
    days: 1,
    /** 每隔多少小时触发一次（与 days 叠加，例如 1 天 0 小时 = 每天一次） */
    hours: 0
  },

  /* ---------------- 系统级硬重启（最后手段，默认关） ----------------
   * ⚠️ 注意：这不是「重启 BossMonitor 进程」，而是重启**整台机器**。
   *    - 机器会下线几分钟；
   *    - 重启后 BossMonitor **不会自己回来**，除非另外配了开机自启
   *      （Windows 任务计划程序 / NSSM 服务、macOS launchd、Linux systemd）；
   *    - 需要管理员 / root 权限（Windows 的 shutdown、Linux 的 systemctl；
   *      macOS 走 osascript 需要给本进程授予「辅助功能」权限）。
   *
   * 它的定位是「自愈重启这条正常路子确实走不通了」时的兜底：
   * 只有 enabled 打开、且 onFailure 也打开时，才会在
   * 「拉起新进程失败 + 回滚也失败」的情况下自动执行。
   */
  systemReboot: {
    /** 是否允许执行系统级硬重启（默认关） */
    enabled: false,
    /** 允许在自愈重启与回滚都失败时自动执行，作为兜底（默认关） */
    onFailure: false
  },

  /* ---------------- 报警提醒方式 ---------------- */
  alert: {
    /** 左上角弹出的简要通知卡片（10 秒自动消失） */
    topNotify: true,
    /**
     * 事件截图留档宽度（像素）。
     * 直接从播放器原生分辨率的画布截取（例如 3200 宽），所以细节清晰；
     * 列表里的小缩略图另外单独生成，不受这里影响。
     * 0 = 原图（视频原始分辨率，最清晰，推荐）。
     */
    shotWidth: 0,
    /** 浏览器桌面通知（需要授权，切到别的窗口也能看到） */
    desktopNotify: true,
    /** 报警时闪烁页面标题（标签栏一眼可见） */
    flashTitle: true,
    /** 报警时自动把该画面放大到全屏铺满，方便立刻看清是谁 */
    autoZoom: false,
    /** 人形报警声音与移动报警区分开 */
    distinctSound: true,
    /**
     * 报警后补拍并补推一张「完整人形」原图：
     * 先按最快检测到的结果立刻推报警，再在几秒内挑一张人形最完整的高清帧补推，
     * 并把事件记录里的截图换成这张（详情/大图也是完整人形）。需该通道开启人形识别。
     */
    extraPersonShot: true
  },

  /* ---------------- 隐私遮罩 ---------------- */
  mask: {
    /**
     * 解锁密码的**摘要**（sha256，见 config/auth.js 的 SECRET_SCOPE.MASK）。
     * 留空表示点击屏幕即可恢复。
     *
     * ⚠️ 这里存的是摘要不是密码本身，所以：
     *   - 界面上**不回显**已设的密码（只显示"已设密码/免密码"），想换就直接输新的；
     *   - 老存档里的 `mask.password`（明文）会在载入时被
     *     migrateSecretFields() 换算成摘要并删掉明文字段。
     * 别把这里改回 `password` 再去比明文 —— 那正是这次要修掉的东西。
     */
    passwordHash: '',
    /** 无操作多少分钟后自动遮罩（0 = 关闭自动遮罩） */
    autoMaskMinutes: 0,
    /** 遮罩期间是否保持播放（关闭可省资源，但恢复需要重新拉流） */
    keepPlaying: true
  },

  /* ---------------- 钉钉报警推送 ---------------- */
  dingtalk: {
    /** 是否启用推送 */
    enabled: true,
    /** 群机器人 Webhook（完整地址）—— 属于凭据，源码里只留空，由设置页或配置文件填 */
    webhook: '',
    /** 加签密钥（安全设置=加签时填写，留空表示使用关键词或 IP 白名单）—— 同上，源码里不留 */
    secret: '',
    /** 走本地代理（推荐，规避浏览器跨域限制） */
    useProxy: true,
    /**
     * 自定义代理基地址，留空 = 自动判断：
     *   浏览器/桌面端 → /dingtalk-robot（同源代理）
     *   iOS/Android 原生壳 → https://oapi.dingtalk.com（走原生网络栈）
     * 部署到服务器且没配反向代理时，可以填自建的云函数地址，例如
     *   https://your-domain.com/api/dingtalk
     */
    proxyBase: '',

    /**
     * 「需要推送的通道」—— 由「监控通道」页的推送开关派生（见 syncChannelCameras），
     * 不要当成第二个独立开关来理解/编辑。
     * 基线里是空的（还没有任何通道）；载入配置文件后由 syncChannelCameras 按
     * 「监控通道」页的推送开关重算，别在这里手写通道 id。
     */
    cameras: [],

    /** 勾选要推送的事件类型（人脸 / 区域 / 姿态一并推送，计数不推） */
    events: { motion: true, person: true, face: true, zone: true, pose: true, count: true },
    /** 画面移动的变动幅度低于该百分比时不推送（0 = 不限制） */
    minRatioPercent: 0,

    /* ---- 频率限制（钉钉机器人硬限制 20 条/分钟） ---- */
    /** 同一通道两次推送的最小间隔（秒） */
    minIntervalSec: 30,
    /** 全局两次推送的最小间隔（秒） */
    globalMinIntervalSec: 3,
    /** 每分钟最多推送条数（上限 20） */
    rateLimitPerMin: 18,
    /** 超过每分钟上限时：merge 合并成一条汇总 / drop 直接丢弃 */
    overflowMode: 'merge',

    /* ---- 静默时段 ---- */
    quietEnabled: false,
    quietStart: '22:00',
    quietEnd: '07:00',

    /* ---- 消息内容 ---- */
    /** markdown 或 text */
    msgType: 'markdown',
    /** 消息标题前缀（同时可作为钉钉「自定义关键词」） */
    titlePrefix: '【监控报警】',
    /** 推送内容包含哪些字段 */
    fields: {
      camera: true,
      cameraId: false,
      time: true,
      type: true,
      ratio: true,
      confidence: true,
      resolution: true,
      bitrate: true,
      url: false,
      roi: true,
      seq: true,
      screenshot: true
    },

    /* ---- 事件原图 ----
     * 默认不传图片，而是在消息末尾附一条 Telegram 原图链接（点开去 TG 看原图）。
     * 需要钉钉里直接看到图时，才改成上传图床 / 自建接口：
     *   tg        只带 Telegram 原图链接（推荐：零额外开销，不传图）
     *             —— 优先指到本次那条 TG 消息；本次没推 TG 则退回群链接
     *   litterbox 上传到零配置图床后直接嵌图，国内可直连（最长 72 小时有效）
     *   upload    上传到自建接口后嵌图（需接口返回公网 URL）
     *   none      既不带图也不带链接（截图仍保存在本地事件面板）
     */
    screenshotMode: 'tg',
    /** litterbox 图床的文件有效期：1h / 12h / 24h / 72h */
    imageHostTtl: '72h',
    uploadUrl: '',
    uploadField: 'file',

    /* ---- 监控状态异常推送 ---- */
    statusAlerts: {
      /** 被监听的通道出现异常（拉流失败 / 停止重试）时推送 */
      enabled: true,
      /** 恢复正常时也推送一条 */
      notifyRecover: true,
      /** 持续异常时的重复提醒间隔（分钟），0 = 只提醒一次 */
      repeatMinutes: 10
    },

    /* ---- 定时状态巡检 ---- */
    patrol: {
      enabled: true,
      /** 巡检推送间隔（分钟） */
      intervalMinutes: 30,
      /** 只在存在异常时才推送 */
      onlyWhenAbnormal: false,
      /** 报告里是否包含非监听通道 */
      includeAll: true
    },

    /* ---- @ 设置 ---- */
    atAll: false,
    /** 手机号，多个用英文逗号分隔 */
    atMobiles: '',

    /* ---- 关键事件独立推送（单独的机器人，与「日常推送」完全分离） ----
     * 用户诉求：日常推送（上面的 webhook/secret）和关键事件推送**不能是同一个机器人**，
     * 否则静默 / 刷屏时关键事件照样收不到。所以这里是一个**独立**的 webhook + 加签密钥，
     * 指向另一个钉钉机器人（另一个群 / 另一个加签）。
     * 凭据与日常推送互不相干：日常推送改了、关了，都不影响关键事件这条线。
     */
    critical: {
      /** 是否启用关键事件独立推送（默认关：不配好独立机器人之前不要悄悄多发消息） */
      enabled: false,
      /** 关键事件专用机器人 Webhook（必须 ≠ 上面的日常推送 webhook！） */
      webhook: '',
      /** 加签密钥（与日常推送不同！安全设置=加签时填写，留空=关键词 / IP 白名单） */
      secret: '',
      /** 走本地代理（同日常推送） */
      useProxy: true,
      /** 自定义代理基地址，留空 = 自动判断 */
      proxyBase: '',
      /** 消息类型：markdown / text（@人时企微会自动转 text，见 useAlertPush） */
      msgType: 'markdown',
      /** 标题前缀（兼作机器人自定义关键词） */
      titlePrefix: '【监控报警】',
      /**
       * 哪几类关键事件要单独推。判据与 directPush.events 同语义（缺省即开），
       * 老配置缺这个字段时按五类全开。
       */
      events: { silence: true, summary: true, face: true, pending: true, flow: true },
      /**
       * 静默时段也允许推送（缺省 / 显式 true = 允许）。
       *
       * 语义：**静默时段（全局免打扰 ∨ 该通道的通道静默）里，这道关键事件也照样
       * 立即单独推**，而不是等静默结束的汇总。默认**开**、与老版本行为完全一致 ——
       * 关键事件存在的理由本来就是"静默了也想第一时间知道"，所以这一条一直是硬编码
       * 放行的；本开关把它变成**可关**：关掉后，静默时段内这一类关键事件不再单独推。
       * ⚠️ 对 kind='silence'（静默开始提醒）而言，它就是"静默开始时要不要单独推一条"。
       */
      throughSilence: true,
      /**
       * 「结算汇总只走关键事件」（缺省 false = 两条都发，与老版本一致）。
       *
       * 场景：关键事件机器人与日常推送是两个机器人，免打扰结束后两边各推一条
       * **内容相同**的结算汇总（用户原话："两个机器人会各推一条结算汇总，
       * 但内容其实是一样的"）。打开后，这一端的日常推送不再发结算汇总，
       * 只由这个关键事件机器人单独发（它本来就有一条；"免打扰已结束"短提醒
       * 内容不同、不算重复，仍照发）。
       * ⚠️ 只有这个关键事件机器人确实发得出去才让位（启用 + 勾了「静默汇总」
       *    + Webhook 已配 + 静默期放行），否则日常推送照发 —— 开关开着而
       *    机器人没配好时，这条汇总不能谁都收不到。
       */
      summaryOnly: false,
      /* ---- @ 设置（同样全功能） ---- */
      atAll: false,
      /** 手机号，多个用英文逗号分隔 */
      atMobiles: '',
      /** 截图模式：none=不带图（默认）/ litterbox=上传图床后嵌图 / upload=自建上传接口嵌图 */
      screenshotMode: 'none'
    }
  },

  /* ---------------- Telegram 推送（图片走这里） ---------------- */
  telegram: {
    /**
     * 是否启用 Telegram 推送。
     * 钉钉自定义机器人的 markdown 图片必须是公网可访问的 http(s) 地址，
     * 而 Telegram Bot 支持直接上传文件（multipart），所以报警截图统一由 Telegram 发送。
     * 钉钉与 Telegram 可同时开启，事件会同时推送到两边。
     */
    enabled: true,
    /** 机器人 Token（@BotFather 里获取，形如 123456789:AA....）—— 凭据，源码里留空 */
    token: '',
    /**
     * 目标会话 ID：群组 / 频道 / 私聊。
     * 超级群与频道的 id 必须带 -100 前缀（例如 123456789 → -100123456789）。
     */
    chatId: '',
    /**
     * 群 / 频道的公开用户名（就是 t.me 链接里那一段，例如 my_monitor_group）。
     * 填了它才能生成 https://t.me/my_monitor_group/<消息ID> 这种手机点开就能跳转的链接；
     * 留空则退回 t.me/c/<内部ID>/<消息ID>（这种只有装过 TG 且已入群才能打开）。
     */
    groupUsername: '',
    /** 图片发送方式：photo = 聊天里直接预览（TG 会压缩）；document = 原始文件，不压缩 */
    sendMode: 'photo',
    /** 事件有截图时一并发送图片 */
    withPhoto: true,
    /** 静默发送（收到但不响铃、不弹通知） */
    silent: false,
    /** 报警截图是否也作为文件再发一份原图（想看无损原图时开启） */
    alsoSendOriginal: false,

    /* ---- 需要推送的通道 id 列表（由通道级推送开关派生，见 syncChannelCameras） ---- */
    cameras: [],
    /** 勾选要推送的事件类型（人脸 / 区域 / 姿态一并推送，计数不推） */
    events: { motion: true, person: true, face: true, zone: true, pose: true, count: true },

    /* ---- 这个渠道是否接收「监控异常」与「定时巡检」通知 ---- */
    statusAlerts: { enabled: true },
    patrol: { enabled: true },

    /* ---- 远程控制（方案 C：TG 私聊指令控制后端） ----------------
     * 不需要公网入口：后端用 Bot API 的 getUpdates 长轮询取指令，
     * 你在手机上私聊机器人发 /silent 2h 就能控制这台机器。
     *
     * ⚠️ 安全边界（改之前务必读完）：
     *   1. **只认私聊** —— chat.type 必须是 'private'，群里任何人发都直接忽略；
     *   2. **只认白名单用户** —— allowUserIds 之外的 id 一律不回不回、不执行；
     *   3. 远程能重启机器，所以**默认关闭**，要显式打开 remote.enabled 才会监听指令。
     */
    remote: {
      /** 是否接受 TG 指令（安全起见默认关闭） */
      enabled: false,
      /**
       * 允许发指令的 Telegram 用户 id（数字）。
       * 空数组 = 谁都不能控制；多个 id 用逗号分隔。
       * ⚠️ 这是**唯一的身份判据**，不要为了图省事填群 id。
       * ⚠️ 源码里必须是空的：白名单是一份**人**的名单，只该活在用户自己的配置里。
       */
      allowUserIds: [],
      /** 长轮询间隔（毫秒）。Telegram 建议 ≤50s；调大省流量但响应变慢 */
      pollMs: 3000,
      /**
       * 是否允许 /reboot（重启系统）。
       * 危险动作单独一档开关：调试远程功能时先关掉，确认无误再开。
       */
      allowReboot: false,
      /**
       * 静默查岗（/check duty）单次最多推几张截图。
       * 0 = 不限（只受代码里 200 张的防呆上限约束）—— 默认就是这个，因为用户要的是
       * 「图片全部推送过来」。觉得刷屏就调小，超出的部分可在事件面板里回看。
       */
      dutyMaxImages: 0,
      /**
       * 静默查岗：两张截图之间的间隔（毫秒）。
       * Telegram 对同一会话的连续 sendPhoto 有频率限制，并发发图大概率被 429 拒掉，
       * 所以刻意串行 + 留间隔。网络差 / 图大时可以调大到 1200~2000。
       */
      dutyImageGapMs: 700,
      /**
       * 远程静默（/silent、/until）**默认静默哪些渠道**。
       *
       * 放在 remote 这一块而不是 silent 里，是因为它管的是「远程指令的行为」：
       * 夜间定时静默（silent.channels）是另一档设置，两者互不影响 ——
       * 定时静默该怎么静还怎么静，这里只决定**从手机上下指令**时默认静默谁。
       *
       * 默认钉钉 + 企微（不含 TG：TG 是控制通道，静默它就看不到回执了）。
       * 手机上也不必迁就这个默认：`/silent 2 wecom`、`/silent 2 ding,tg` 可以临时指定。
       * ⚠️ 清空 = 拒绝开启（不是「静默全部」），详见 DEFAULT_SILENT_CHANNELS 的说明。
       */
      silentChannels: [...DEFAULT_SILENT_CHANNELS]
    },

    /* ---- 关键事件单独提醒（私聊推送） --------------------------------
     * 场景：群 / 频道里消息多，半夜静默了更是什么都收不到；但「静默开没开」
     * 「静默期间到底怎么了」「库内的人来了」这几件事，哪怕在静默里也想第一时间知道。
     * 打开后，这几类关键事件会**除了走正常渠道**之外，再由机器人私聊推给你指定的人。
     *
     * ⚠️ Telegram 的硬限制：机器人**不能主动**给「从没跟它对话过」的用户发消息
     * （会返回 chat not found / 403）。所以接收人必须先在 TG 里私聊机器人发一条
     * 任意消息，把会话打开，之后才收得到。这一点在设置页也提示了。
     *
     * 接收人 = 「远程控制 → 授权用户」名单（他们本来就是私聊过机器人的自己人）
     *        + 这里的 chatIds（额外补充，一般是别人的用户 id）。
     * 主会话（telegram.chatId）自动排除，避免同一条消息发两遍。
     */
    directPush: {
      /** 总开关，默认关：不配好接收人之前不要悄悄多发消息 */
      enabled: false,
      /**
       * 哪几类关键事件要单独提醒。
       * 判据统一是「!== false」，即缺省视为开 —— 与渠道事件的勾选语义一致，
       * 老配置里没有这个字段时也能按默认的五类生效。
       * ⚠️ 必须与钉钉 / 企微 `critical.events` 的五个键（silence/summary/face/pending/flow）
       *    严格一致，否则三端"关键事件"会对不齐（曾漏掉 pending）。
       */
      events: { silence: true, summary: true, face: true, pending: true, flow: true },
      /**
       * 静默时段也允许推送（缺省 / 显式 true = 允许）。语义与钉钉 / 企微
       * critical.throughSilence **完全一致**（见那边的说明），缺省同样为开。
       */
      throughSilence: true,
      /**
       * 「结算汇总只走关键事件」（缺省 false = 两条都发）。语义与钉钉
       * critical.summaryOnly 完全一致：免打扰结束后这一端的日常推送不再发
       * 结算汇总，只由这个关键事件机器人单独发；没配好时日常推送仍兜底。
       */
      summaryOnly: false,
      /** 额外接收人（Telegram 用户 id，纯数字） */
      chatIds: []
    }
  },

  /* ---------------- 企业微信推送（群机器人 Webhook） ---------------- */
  wecom: {
    /** 是否启用企业微信推送（可和钉钉 / Telegram 同时开启） */
    enabled: true,
    /**
     * 群机器人 Webhook 完整地址，形如
     *   https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa
     * 只填 key 那一串也行，代码会自动补全前缀。
     * ⚠️ 源码里留空：key 就是凭据，拿到它就能往你的群里发消息。
     */
    webhook: '',
    /**
     * 自定义代理基地址，留空 = 自动判断（与钉钉同理）：
     *   浏览器/桌面端 → /wecom-bot（同源代理）
     *   iOS/Android 原生壳 → https://qyapi.weixin.qq.com（原生网络栈）
     */
    proxyBase: '',

    /** 需要推送的通道 id 列表（由通道级推送开关派生，见 syncChannelCameras） */
    cameras: [],
    /** 勾选要推送的事件类型（人脸 / 区域 / 姿态一并推送，计数不推） */
    events: { motion: true, person: true, face: true, zone: true, pose: true, count: true },
    /** 画面移动的变动幅度低于该百分比时不推送（0 = 不限制） */
    minRatioPercent: 0,

    /* ---- 频率限制（企业微信群机器人同样是 20 条/分钟） ---- */
    minIntervalSec: 30,
    globalMinIntervalSec: 3,
    rateLimitPerMin: 18,
    overflowMode: 'merge',

    /* ---- 静默时段 ---- */
    quietEnabled: false,
    quietStart: '22:00',
    quietEnd: '07:00',

    /* ---- 消息内容 ---- */
    /** text 或 markdown */
    msgType: 'markdown',
    /** 消息标题前缀（可兼作企业微信机器人的关键词过滤） */
    titlePrefix: '【监控报警】',
    /** 推送内容包含哪些字段 */
    fields: {
      camera: true,
      cameraId: false,
      time: true,
      type: true,
      ratio: true,
      confidence: true,
      resolution: true,
      bitrate: true,
      url: false,
      roi: true,
      seq: true,
      screenshot: true
    },

    /* ---- 报警截图 ----
     * 企业微信的 image 消息直接收 base64 + md5，不需要公网图床，是最省事的方式。
     *   image      随报警消息直接发一张截图（最大 2MB，超限自动压缩）—— 推荐
     *   tg         文字消息里附一条 Telegram 原图链接（本次没推 TG 则给群链接）
     *   litterbox  上传到零配置图床后在文字消息里附链接（国内可直连）
     *   none       既不带图也不带链接
     */
    screenshotMode: 'image',
    /** litterbox 图床的文件有效期：1h / 12h / 24h / 72h */
    imageHostTtl: '72h',

    /* ---- 这个渠道是否接收「监控异常」与「定时巡检」通知 ---- */
    statusAlerts: { enabled: true },
    patrol: { enabled: true },

    /* ---- 提醒（企业微信 text 消息的 mentioned_list） ---- */
    atAll: false,
    /** 成员手机号，多个用英文逗号分隔 */
    atMobiles: '',

    /* ---- 关键事件独立推送（单独的机器人，与「日常推送」完全分离） ----
     * 与钉钉同理：日常推送（上面的 webhook）和关键事件推送**不能是同一个机器人**。
     * 注意：企业微信机器人没有「加签密钥」这种独立字段 —— 它的「加密密钥」就是
     * webhook 地址里 `?key=xxxx` 那一串。所以这里只需要再配一个**不同的 webhook**
     * （指向另一个企业微信机器人，即另一个群 / 另一个 key）即可。
     */
    critical: {
      /** 是否启用关键事件独立推送（默认关） */
      enabled: false,
      /** 关键事件专用机器人 Webhook（必须 ≠ 上面的日常推送 webhook！完整地址含 key） */
      webhook: '',
      /** 自定义代理基地址，留空 = 自动判断 */
      proxyBase: '',
      /** 消息类型：markdown / text（@人时必须用 text，见 useAlertPush） */
      msgType: 'markdown',
      /** 标题前缀（兼作机器人自定义关键词） */
      titlePrefix: '【监控报警】',
      /** 哪几类关键事件要单独推（缺省即开） */
      events: { silence: true, summary: true, face: true, pending: true, flow: true },
      /** 静默时段也允许推送（缺省/显式 true = 允许）。语义与钉钉 critical.throughSilence 一致 */
      throughSilence: true,
      /**
       * 「结算汇总只走关键事件」（缺省 false = 两条都发）。语义与钉钉
       * critical.summaryOnly 完全一致：免打扰结束后这一端的日常推送不再发
       * 结算汇总，只由这个关键事件机器人单独发；没配好时日常推送仍兜底。
       */
      summaryOnly: false,
      /* ---- @ 设置（同样全功能） ---- */
      atAll: false,
      /** 成员手机号，多个用英文逗号分隔 */
      atMobiles: '',
      /** 截图模式：image=直接发 base64 截图（推荐）/ litterbox=上传图床后在文字里附链接 / none=不带图 */
      screenshotMode: 'image'
    }
  },

  /* ---------------- 人员走向（跨摄像头） ----------------
   * 把两个摄像头的「出口区 / 入口区」绑成一条「走廊」，检测同一个人在时间窗内
   * 从 A 走向 B（离散相遇 + 身份关联，非实时轨迹画线、非跨摄像头连续追踪）。
   * 默认空 = 不启用任何走向（用户需在「人员流向」tab 里手动添加）。
   * 配置语义见 useFlowMatch.js；UI 在设置页「人员流向」tab。
   */
  flows: [],

  /* 人员流向的**全局**设置（与 flows 数组里的单条规则分开）：
   * oppositeSec = 相反流向防抖窗口（秒）。同一个人在窗口内接连走完两条方向
   * 相反的流向时，第二条不再推送（默认 60 秒，0 = 关闭）。见 clampFlowOppositeSec。 */
  flow: { oppositeSec: FLOW_OPPOSITE_DEFAULT }
}

/**
 * 初始化默认配置：在**产品级基线**上「洗」出一份空白配置。
 *
 * 基线（BASE_OPTIONS）本身已经是中性的产品参数了，所以这一层洗白现在是
 * **第二道保险**（历史遗留，但值得留着）：万一有人往基线里又写了凭据 / 白名单，
 * 空白配置这边也不会把它带出去 —— 「恢复初始化」永远回到"什么都没有"。
 *
 * ⚠️ 通道列表不在这里 —— 走 DEFAULT_CAMERAS（空数组）。
 */

export const DEFAULT_OPTIONS = (() => {
  const o = JSON.parse(JSON.stringify(BASE_OPTIONS))

  /* ---- 外观主题：liquid = 液态风格（玻璃质感）；dark / light / auto 见设置「外观」 ---- */
  o.theme = 'liquid'

  /* ---- 巡检 / 异常推送：初始化的空白配置里全部默认关闭，别一上来就打扰用户 ---- */
  o.statusAlerts.enabled = false
  o.statusAlerts.notifyRecover = false
  o.patrol.enabled = false

  /*
   * 后端检测服务：初始化配置是「什么都不知道」的空白状态，默认保持关闭
   * （默认链路 = 纯前端）。地址仍然预填着 —— 用户一打开开关就能连上，
   * 不需要先去把 IP 抄一遍。
   */
  o.backend.enabled = false

  /* ---- 播放策略：回到中立默认（初始化没有通道，开机不自动播任何画面） ---- */
  o.maxDecode = 4
  o.autoPlayCount = 1
  o.autoPlayIds = []
  o.exclusivePlay = true
  /*
   * 后台时暂停画面：默认**关**。
   * 监控大屏的核心价值是「人不在屏幕前也在记录」—— 暂停解码等于连运动检测、
   * AI 识别、报警推送一起停了。这个开关是给笔记本 / 手机等在意耗电的
   * 场景准备的，由用户自己在「播放性能」里决定开不开。
   */
  o.pauseWhenHidden = false

  /*
   * 屏幕常亮：初始化配置里也保持**开**。
   * 它不属于"个人化数据"，而是监控大屏的产品级默认 ——
   * 刚装好、还没配通道时，用户第一件事就是盯着屏幕调试，
   * 这时候屏幕自己黑掉非常影响体验。用户在设置里可以随时关掉。
   */
  o.keepAwake = true

  /* ---- AI 附加能力：总闸全关，用不用由用户自己决定 ---- */
  /*
   * aiEnabled 是「人形检测」总闸。基线里它是开的，而这里只洗了 face / pose / zone
   * —— 结果「恢复初始化」之后首屏照样去拉默认模型（yolo11n 10MB，选 large 则 36MB）。
   * 空白配置就该是克制的：没配摄像头、没开推送，自然也不该先替用户下模型。
   */
  o.aiEnabled = false
  o.face.enabled = false
  o.pose.enabled = false
  o.zone.countEnabled = false
  /*
   * 「定期推送人数」也归零。
   * 设置页那句说明写的就是「默认关，避免刷屏」，但默认值一直是 true ——
   * 文案和行为对不上。初始化既然是"什么都没有"，这条定时播报也不该预先打开；
   * 用户真想定时收到人数播报时，自己在「检测识别 → 区域」里打开即可。
   */
  o.zone.countPush = false

  /* ---- 三个推送渠道：关闭 + 凭据清空 + 解绑通道 ---- */
  const wipe = (ch, keys) => {
    ch.enabled = false
    keys.forEach((k) => (ch[k] = ''))
    ch.cameras = []
    /*
     * 渠道级的「异常通知 / 巡检报告」子开关也一并归零。
     * 不归零会留下一个刺眼的不一致：全局 statusAlerts / patrol 已经关掉了（见上），
     * 但三个渠道的对应子开关还是 true —— 界面上就会出现
     * 「正文写着未启用、页签徽标却亮着 on」的自相矛盾。
     * 空白配置就该是彻底关干净的。
     */
    if (ch.statusAlerts) ch.statusAlerts.enabled = false
    if (ch.patrol) ch.patrol.enabled = false
  }
  wipe(o.dingtalk, ['webhook', 'secret'])
  wipe(o.telegram, ['token', 'chatId', 'groupUsername'])
  wipe(o.wecom, ['webhook'])

  /*
   * 关键事件独立机器人的凭据同样属于个人化数据，初始化必须清空。
   * 否则「恢复初始化」之后，旧的关键事件机器人还会继续往另一个群推报警。
   */
  if (o.dingtalk.critical) {
    o.dingtalk.critical.enabled = false
    o.dingtalk.critical.webhook = ''
    o.dingtalk.critical.secret = ''
  }
  if (o.wecom.critical) {
    o.wecom.critical.enabled = false
    o.wecom.critical.webhook = ''
  }

  /*
   * 远程控制的白名单 id 属于「某个人」的授权，不许进默认配置。
   * 初始化配置里把它清空（没人能下发指令）；要恢复就载入自己的配置文件。
   * 否则「恢复初始化」之后白名单还在，等于把授权 id 写死进了空白配置。
   */
  if (o.telegram.remote) o.telegram.remote.allowUserIds = []
  /*
   * 「关键事件单独提醒」同理：接收人是一份**人**的名单，属于个人化数据。
   * 空白配置里既不开这个开关，也不留任何接收 id —— 否则恢复初始化后
   * 机器人还会主动私聊一个已经不该再收到消息的人。
   */
  if (o.telegram.directPush) {
    o.telegram.directPush.enabled = false
    o.telegram.directPush.chatIds = []
  }

  return o
})()

/**
 * 把所有「本地校验型口令」的存量明文换算成摘要（幂等，可反复调用）。
 * ----------------------------------------------------------------------------
 * 只有一处需要迁移：`options.mask.password`（老版本直接存明文、直接比明文）。
 * 隐藏配置那个口令是代码常量，已经换掉了，没有存量数据要迁。
 *
 * 为什么必须做这一步而不是"向后兼容继续比明文"：
 *   只要还留着一条"明文也能过"的分支，攻击面就等于没缩小 ——
 *   老存档里躺着的那份明文会一直是可用的口令副本。所以这里**删掉明文字段**，
 *   而不是留着它做兼容。
 *
 * 调用点（两处都要，缺一就会出现"配置里的明文没人管"）：
 *   - 前端 App.vue 载入存档时（紧跟着 writeStorage，否则纠正结果只活在内存里）
 *   - 后端 headless-monitor 的 syncPushMirror（覆盖"手改过 config.json"的情况）
 *
 * @param {object} opts options 配置对象，**原地修改**
 * @returns {boolean} 是否真的动了它（便于调用方决定要不要落盘）
 */
export function migrateSecretFields(opts) {
  if (!opts || typeof opts !== 'object') return false
  const m = opts.mask
  if (!m || typeof m !== 'object') return false
  // 已经是新格式（没有明文字段）→ 什么都不做
  if (typeof m.password !== 'string') return false

  const plain = m.password
  delete m.password
  /*
   * 仅在"还没有摘要"时才派生，避免用陈旧的明文字段覆盖用户后来设的新密码。
   * 用 `!m.passwordHash` 而不是 `=== undefined`：fillMissingOptions 会先用默认值
   * 把 passwordHash 补成空串，空串也是"没有摘要"，一样要派生。
   */
  if (plain && !m.passwordHash) {
    m.passwordHash = secretDigest(SECRET_SCOPE.MASK, plain)
  } else if (typeof m.passwordHash !== 'string') {
    /*
     * 明文是空的（= 从没设过密码）→ 显式补一个空摘要。
     * 这一步是为了让本函数**不依赖调用方先跑过 fillMissingOptions**：
     * 后端那份配置就不走前端那套补默认值的流程，少了这一句，
     * 删掉 password 之后 passwordHash 会是 undefined，
     * 而不是一个清楚表达"没设密码"的空串。
     */
    m.passwordHash = ''
  }
  return true
}

/**
 * 用默认值补齐一份 options（两层嵌套）。
 * ----------------------------------------------------------------------------
 * 覆盖两条来路：① 老版本存档里没有的新增字段；② 用户载入的配置文件只写了
 * 一部分字段。缺什么补什么，**已有的值一律不动**（哪怕是空串 / false）。
 *
 * 单点定义在这里，是因为它有两个调用方，而两边判据必须一致：
 *   - App.vue 载入存档时（saved.options 可能来自几个版本前）
 *   - config/configFile.js 载入本地配置文件时
 *
 * ⚠️ 只做两层：options 的嵌套深度就是两层（dingtalk.critical、telegram.remote…），
 *   第三层（critical.events）由各自的 normalize* 处理，这里不越界。
 *
 * @param {object} opts 目标配置对象，**原地修改**
 * @returns {object} 同一个对象（便于链式调用）
 */
export function fillMissingOptions(opts) {
  const fresh = cloneDefaultOptions()
  Object.keys(fresh).forEach((k) => {
    const def = fresh[k]
    const isPlainObj = def && typeof def === 'object' && !Array.isArray(def)
    if (!isPlainObj) {
      if (opts[k] === undefined) opts[k] = def
      return
    }
    if (!opts[k] || typeof opts[k] !== 'object') {
      opts[k] = def
      return
    }
    Object.keys(def).forEach((ik) => {
      const idef = def[ik]
      const isNested = idef && typeof idef === 'object' && !Array.isArray(idef)
      if (isNested) {
        opts[k][ik] = { ...idef, ...(opts[k][ik] || {}) }
      } else if (opts[k][ik] === undefined) {
        opts[k][ik] = idef
      }
    })
  })
  /* 人脸静默块：补默认之后把时段/名单归一化一遍（幂等；只在载入/保存路径上调，不在渲染期） */
  if (opts.face) normalizeFaceSilent(opts.face)
  return opts
}

/**
 * 深拷贝一份「初始化配置」——空白的那个。
 * 「恢复初始化」用的就是它：0 路通道 + 空白 options + 无隐藏记录。
 */
export function cloneInitConfig() {
  return {
    cameras: cloneDefaultCameras(),
    options: cloneDefaultOptions(),
    hiddenIds: []
  }
}

/** 品牌信息（顶栏 / 关于页 / 桌面端 / 移动端共用） */
export const BRAND = {
  name: 'XiaoMao',
  fullName: 'BossMonitor',
  slogan: '多通道实时预览 · AI 人形识别 · 多端推送',
  logo: './logo/logo.png',
  /**
   * 版本号（唯一权威来源）。
   * ⚠️ 三处必须同步改：这里、package.json、package-lock.json 根字段 ——
   *    三处不一致时 `npm ci` 会告警、桌面端「关于」与包内版本会对不上。
   *    规则见根目录 CHANGELOG.md（语义化版本：加功能 +0.1.0，修 bug +0.0.1）。
   */
  version: '1.9.40'
}

export const STORAGE_KEY = 'monitor-wall-config-v1'

/**
 * 与「对象键插入顺序」无关的序列化（配置指纹用）。
 *
 * 为什么不能直接 JSON.stringify(options)：从后端拉回配置时是「先删光所有键、
 * 再按拉回来的顺序铺一遍」，同一个配置会因为键序不同得到两个字符串 ——
 * 指纹一变就触发一次无意义的回推（rev 空涨一格）。
 */
export function stableJson(v) {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
      .join(',')}}`
  }
  const s = JSON.stringify(v)
  return s === undefined ? 'null' : s
}

/**
 * 后端生效配置的指纹 = **整份 options**，不是手写的字段清单。
 * ----------------------------------------------------------------------------
 * §5.133 真机事故：设置页把「持续异常多少分钟后触发系统重启恢复」从 185 改成
 * 320，大屏显示 320、托盘拉起的服务却仍按 185 执行。根因是 App.vue 的
 * backendSyncSignature 逐字段手写了一份「后端关心的 options」清单，
 * 漏掉 streamRecovery / autoRestart / systemReboot —— 改这三个块指纹不变，
 * 既不触发自动推送，连「立即同步」也会被 pushPayload() 的指纹短路给 skip 掉，
 * 于是 320 永远只活在浏览器 localStorage 里，config.json 一直是 185。
 *
 * 「手写字段清单」是本项目复发率最高的一类 bug（设置抽屉字段清单也是这么漏的）：
 * 每加一个后端生效的配置块，就得记得回来补一行，忘了就静默失效。
 * 这里改成整份 options：只要配置变了就一定会重推，新字段天然覆盖。
 * options 里确实混着一些纯前端的播放/外观项，跟着推一次只是多一发 POST，
 * 后端存的就是同一份配置，不会造成两边不一致；比漏推一个阈值安全得多。
 */
export function backendOptionsSignature(options) {
  return stableJson(options || {})
}

/** 深拷贝一份默认配置，避免多处共享同一个对象引用 */
export function cloneDefaultOptions() {
  return JSON.parse(JSON.stringify(DEFAULT_OPTIONS))
}

/** 深拷贝一份默认摄像头列表 */
export function cloneDefaultCameras() {
  return DEFAULT_CAMERAS.map((c) => ({
    ...c,
    roi: c.roi ? { ...c.roi } : null,
    rect: c.rect ? { ...c.rect } : null,
    channels: { ...c.channels },
    aiExt: { ...c.aiExt },
    zones: (c.zones || []).map((z) => ({ ...z, rect: { ...z.rect } })),
    silent: defaultCamSilent(),
    digest: defaultCamDigest()
  }))
}

/**
 * 三个推送渠道：`id` = 通道级 channels 的字段名，`cfgKey` = options 里的配置块名。
 * 顺序 = 界面上展示的顺序。
 */
export const PUSH_CHANNEL_KEYS = [
  { id: 'ding', cfgKey: 'dingtalk', label: '钉钉' },
  { id: 'wecom', cfgKey: 'wecom', label: '企微' },
  { id: 'tg', cfgKey: 'telegram', label: 'TG' }
]

/** 取渠道对应的配置块 */
function channelCfg(options, id) {
  const o = options || {}
  if (id === 'ding') return o.dingtalk
  if (id === 'wecom') return o.wecom
  if (id === 'tg') return o.telegram
  return null
}

/**
 * 渠道总开关是否打开。
 *
 * ⚠️ 三端缺省语义**不一样**，别统一成 `!!cfg.enabled`：
 *   - Telegram：`enabled` 缺省即视为开（normalizeTelegram 会把 undefined 补成 true）；
 *   - 钉钉 / 企微：显式开关，缺省视为关。
 */
export function channelGlobalOn(options, id) {
  const cfg = channelCfg(options, id)
  if (!cfg || typeof cfg !== 'object') return false
  return id === 'tg' ? cfg.enabled !== false : !!cfg.enabled
}

/**
 * 渠道凭据是否配齐（只看凭据，不含 enabled —— 见 channelUsable）。
 *
 * ⚠️ 这里**故意不 normalize 配置**：normalizeDingTalk / normalizeTelegram 会就地改配置，
 *    在渲染期调用等于边渲染边写响应式状态。好在三个渠道的凭据字段
 *    normalize 只补默认值、不做格式转换，所以直接读原始字段与规范化后完全等价。
 */
export function channelCredReady(options, id) {
  const cfg = channelCfg(options, id)
  if (!cfg || typeof cfg !== 'object') return false
  const has = (v) => !!String(v === undefined || v === null ? '' : v).trim()
  if (id === 'ding') return has(cfg.webhook)
  if (id === 'wecom') return has(cfg.webhook)
  if (id === 'tg') return has(cfg.token) && has(cfg.chatId)
  return false
}

/**
 * 渠道「既启用、凭据又齐」—— 才谈得上能推出去。
 *
 * 与推送调度器 useAlertPush.checkChannel 的前两道判据**同一口径**（那里是
 * `!c.enabled` → 未启用；`!def.ready(c)` → 凭据未配置完整）。
 * 抽出来是为了让**展示层**（通道盲视面板等）也能如实说"这个渠道到底行不行"，
 * 而不是各自再写一份凭据判断 —— 两份判断迟早会在某个字段上漂移，
 * 表现成「面板说能推、实际一条都推不出去」。
 *
 * ⚠️ 不含 Telegram 那条「钉钉/企微开着就强制带上 TG」的运行时兜底
 *    （那是推送层的自救，不是用户的配置）。展示层按用户**实际配置**如实显示，
 *    与设置页三个渠道的「已启用 / 未启用」芯片保持同源。
 */
export function channelUsable(options, id) {
  return channelGlobalOn(options, id) && channelCredReady(options, id)
}

/**
 * 这条事件算不算「人脸命中」。
 * ----------------------------------------------------------------------------
 * 定义只有一句：**命中了人脸库里已录入的人**，也就是记录上带着姓名（faceName）。
 *
 * 判据为什么只看 faceName、不看事件类型：
 *   后端分析器只在真的比中底库那一次才写 faceName（analyzer.mjs 里
 *   `faceName: hit.face.name`，没比中就是空串），所以「有名字」本身就是
 *   命中的充分必要条件。反过来拿 `type === 'face'` 当判据会漏 ——
 *   人形事件上也可能带上命中的姓名。
 *
 * ⚠️ 这个判定有三处消费方（推送调度、TG 关键事件直推、远程指令 /hits 查询），
 *    以前各自写了一遍 `type === 'face' && faceName` 之类的表达式。
 *    必须共用这一份：否则"什么人算命中"会随地方漂，出现
 *    「面板说 3 次、TG 只推了 2 条」这种对不上的账。
 *
 * @param {object} rec 事件记录（前端 record / 后端事件行都适用，只要有 faceName）
 */
export function isFaceHit(rec) {
  return !!(rec && rec.faceName)
}

/**
 * 把用户**手动输入**的时间文本归一化成 "HH:MM"。
 * ----------------------------------------------------------------------------
 * 背景：时间输入已从原生 `type="time"` 弹层改为手动输入（见 §5.104），
 * 用户可能敲 "9:30" / "09:30" / "0930" / "09：30"（全角冒号），都要能落成
 * 规范的 "09:30"。解析不出就返回 fallback（调用方用它回填输入框），
 * 绝不悄悄把非法值写进配置。
 *
 * 纯函数：前后端共用（后端 config.json 手改的值同样要过它，见 normalizeFaceSilent）。
 *
 * @param {string} v        用户输入
 * @param {string} fallback 解析失败时返回的值
 * @returns {string} "HH:MM" 或 fallback
 */
export function normalizeTimeText(v, fallback = '') {
  const s = String(v == null ? '' : v).trim().replace('：', ':')
  const m = s.match(/^(?:([0-9])|([01][0-9]|2[0-3]))[:h]?([0-5][0-9])$/)
  if (!m) return fallback
  const hh = m[1] != null ? `0${m[1]}` : m[2]
  return `${hh}:${m[3]}`
}

/**
 * 把手动输入的「日期时间」文本解析成本地时间戳。
 * ----------------------------------------------------------------------------
 * 「临时静默 → 静默到几点」原来用原生 `datetime-local`，现改为手动输入。
 * 为了不逼用户敲完整串，按长度降级接受三种写法（年份缺省用当年）：
 *
 *   `2026-11-06 08:00`   完整写法（也接受 2026/11/6 8:00、2026-11-06T08:00）
 *   `11-06 08:00`        省年份（当年）
 *   `08:00`              只给时刻 —— 当天这个点；已过则顺延到明天
 *
 * 解析不出 / 字段越界返回 0，由调用方提示（绝不猜一个"差不多"的时刻）。
 *
 * @param {string} v   用户输入
 * @param {Date}  [now] 当前时刻（默认取系统时间；测试可注入）
 * @returns {number} 本地时间戳；解析失败返回 0
 */
export function parseLocalDateTimeText(v, now = new Date()) {
  const s = String(v == null ? '' : v)
    .trim()
    .replace(/[／]/g, '/')
    .replace('：', ':')
    // ISO 风格的 T 分隔（2026-11-07T08:00）当成空格，与「YYYY-MM-DD HH:MM」同一条路
    .replace(/(\d)[Tt](\d)/, '$1 $2')
  if (!s) return 0
  const num = (x) => Number(x)
  const daysIn = (y, m) => new Date(y, m, 0).getDate()
  // 拆日期与时刻两段（时刻必填；日期可缺省）
  const parts = s.split(/\s+/)
  const timeM = (parts[parts.length - 1] || '').match(/^([0-9]{1,2})[:.]([0-9]{2})$/)
  if (!timeM) return 0
  const hh = num(timeM[1])
  const mm = num(timeM[2])
  if (hh > 23 || mm > 59) return 0

  const d = new Date(now)
  if (parts.length === 1) {
    // 只有时刻：当天；已过则明天（"静默到 8 点"在晚上说，指的是明早 8 点）
    d.setHours(hh, mm, 0, 0)
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  const dateM = parts[0].match(/^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})$/)
  if (!dateM) return 0
  const year = dateM[1] != null ? num(dateM[1]) : d.getFullYear()
  const month = num(dateM[2])
  const day = num(dateM[3])
  if (month < 1 || month > 12) return 0
  if (day < 1 || day > daysIn(year, month)) return 0
  const out = new Date(year, month - 1, day, hh, mm, 0, 0)
  return out.getTime()
}

/**
 * 「人脸静默」配置的归一化（幂等，纯函数）。
 * ----------------------------------------------------------------------------
 * 需求：给在库人脸配「静默时段 + 人脸组（多选）」，生效期间选中组的人脸命中
 * **不做推送**（事件照记、统计照算，只是不推三端）。配置长在
 * `options.face.silent`：`{ enabled, groups: [人名], slots: [{ start, end }] }`。
 *
 * 缺字段补默认、类型不对纠正 —— 与 normalizeCameraSilent 同一套规矩。
 * 消费方：useAlertPush.handleAlarm（前后端共用一条推送链路，判定在 faceSilentBlockPush）。
 *
 * @param {object} face options.face（就地修改）
 * @returns {object} 归一化后的 face
 */
export function normalizeFaceSilent(face) {
  if (!face || typeof face !== 'object') return face
  const raw = face.silent && typeof face.silent === 'object' && !Array.isArray(face.silent) ? face.silent : {}
  const groups = Array.isArray(raw.groups)
    ? [...new Set(raw.groups.map((g) => String(g || '').trim()).filter(Boolean))].slice(0, 200)
    : []
  const slots = Array.isArray(raw.slots)
    ? raw.slots
        .map((s) => {
          const o = s && typeof s === 'object' ? s : {}
          const start = normalizeTimeText(o.start, '')
          let end = normalizeTimeText(o.end, '')
          if (!start || !end) return null
          if (start === end) end = start // 起止相同交给判定函数当"永不命中"处理
          return { start, end }
        })
        .filter(Boolean)
        .slice(0, 20)
    : []
  face.silent = {
    enabled: raw.enabled === true,
    groups,
    slots
  }
  return face
}

/**
 * 这个人脸命中此刻要不要被「人脸静默」挡下（不推送）。
 * ----------------------------------------------------------------------------
 * 判据三条**同时**满足才挡：
 *   ① face.silent.enabled === true；
 *   ② faceName 在选中的 groups 里（groups 空 = 一个组都没选，什么都不挡）；
 *   ③ 当前时刻落在任一 slots 时段内（支持跨零点；slots 空 = 永不生效）。
 *
 * 陌生人脸（无 faceName）不在任何组里，永远不受影响 —— 需求只针对「选中的人脸组」。
 *
 * @param {object} face     options.face（已过 normalizeFaceSilent；未过也会被这里兜底）
 * @param {string} faceName 命中的人名（record.faceName）
 * @param {number} [now]    当前时间戳（默认系统时间）
 * @returns {boolean}
 */
/**
 * 「人脸静默」命中时写进推送状态（pushError）的标准文案。
 * ----------------------------------------------------------------------------
 * 为什么抽成常量：后端 onState 依它**精确比对**来落 `face_silent` 标记
 * （headless-monitor 的 onState 回调），托盘桌面通知与大屏本地提醒靠这个标记
 * 一起安静。改成别的字（哪怕只改一个标点）判定就断 —— 要改就连消费方一起改。
 */
export const FACE_SILENT_NOTE = '人脸静默时段内，该人脸组的命中不推送'

export function faceSilentBlockPush(face, faceName, now = Date.now()) {
  const cfg = face && face.silent
  if (!cfg || cfg.enabled !== true) return false
  const groups = Array.isArray(cfg.groups) ? cfg.groups : []
  const name = String(faceName || '').trim()
  if (!name || !groups.includes(name)) return false
  const slots = Array.isArray(cfg.slots) ? cfg.slots : []
  if (!slots.length) return false
  const d = new Date(now)
  const cur = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return slots.some(({ start, end }) => {
    if (!start || !end || start === end) return false
    // end < start = 跨零点（如 19:00~08:00）：cur >= start 或 cur < end 都算在内
    return start < end ? cur >= start && cur < end : cur >= start || cur < end
  })
}

/**
 * 人员走向（跨摄像头）事件判定。
 * ----------------------------------------------------------------------------
 * 与 isFaceHit 同理：事件「是不是一条走向事件」必须由这一份纯函数判定，
 * 推送路由层（useAlertPush.handleAlarm）与事件面板/卡片展示层共用，
 * 否则会出现「面板显示了走向、TG 却没推」或反过来「推了但面板没归到走向类」。
 *
 * 走向事件由 useAiExtras 经 emit('alarm') 复用现有报警管道，
 * 在 record 上打 source:'flow' 标识，零改推送/面板/卡片的渲染分支
 * （它们按 type/faceName 等既有字段工作，走向事件没有 faceName、type==='flow'）。
 *
 * @param {object} rec 事件记录（前端在途事件带 source:'flow'；后端落库记录无 source 列，靠 type:'flow' 识别）
 */
export function isFlowEvent(rec) {
  if (!rec) return false
  // 双判定：在途事件（source）与落库记录（type）都要认，否则后端库里的走向事件会被漏判
  return rec.source === 'flow' || rec.type === 'flow'
}

/**
 * 人脸库「手动拆分」声明的归一化（纯函数，前后端共用）。
 * ----------------------------------------------------------------------------
 * 背景：groupFaces 按「同名 ∨ 相似度≥阈值」归类，两个长得像的不同人名下样本会被并成
 * 一张卡，推送也各按各的名字 —— 用户需要一条**显式**的「这两个不是同一人」。
 *
 * 一条声明记录两个「侧」：(aId,aName) 与 (bId,bName)。两侧都记 id + 名字：
 *   · id 对   —— 改名（黎→老黎）后依然生效，不会因为改了名字就失效；
 *   · 名字对 —— 之后新录入的同名样本也自动受保护（id 对覆盖不到新样本）。
 * 改名时由 renameFaces 负责同步更新记录里的名字（两侧同名了 = 用户已统一，记录自动退休）。
 *
 * @param {Array<{aId?,bId?,aName?,bName?}|{nameA?,nameB?}>} list 原始声明（容忍单名字写法）
 * @returns {Array<{aId:number,bId:number,aName:string,bName:string}>} 归一化后的声明
 *   - id 缺省记 0（纯名字对）；名字 trim 后为空记 ''；两侧完全相同的重复声明去掉
 */
export function normalizeFaceSplits(list) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue
    const aId = Math.max(0, Number(raw.aId) || 0)
    const bId = Math.max(0, Number(raw.bId) || 0)
    const aName = String(raw.aName != null ? raw.aName : raw.nameA != null ? raw.nameA : '').trim()
    const bName = String(raw.bName != null ? raw.bName : raw.nameB != null ? raw.nameB : '').trim()
    // 什么都没提供的声明没有意义
    if (!aId && !bId && !aName && !bName) continue
    const key = `${aId}|${bId}|${aName}|${bName}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ aId, bId, aName, bName })
  }
  return out
}

/**
 * 陌生人反例（「不是本人」标记）容量上限：滚动清理时按 at 留最新这么多条。
 * 与拆分声明不同，反例带 512 维向量、还会进配置同步载荷，200 条 ≈ 400KB 量级，
 * 再大就把每次配置推送/落盘都拖慢了（匹配只是内存里多扫一遍，很便宜）。
 */
export const BLOCK_KEEP = 200

/**
 * 陌生人反例（「不是本人」标记）的归一化（纯函数，前后端共用）。
 * ----------------------------------------------------------------------------
 * 背景：陌生人被误认成库里某人（脸撞了阈值）时，「忽略」只删样本不治本——
 * 库内样本与这张陌生脸的余弦依然过高，下次照认。反例把这张脸的向量存下来，
 * 匹配时同时算「库内最像分」与「反例最像分」，仅当反例分 ≥ 阈值且 ≥ 库内最像分
 * 才判未录入（blocked），保证库里真人本人不受影响（真人对己样本 ~0.9 > 对陌生人 ~0.4）。
 *
 * 一条反例记录：{ id, vector, name, at, thumb, count }
 *   · vector —— 这张陌生脸的 512 维特征（判据本体，空向量整条作废）；
 *   · name   —— 当初被误认成的库内人名（展示用「曾被认成：小刘」，可空）；
 *   · at     —— 标记时间 ms（滚动清理按它留新；合并时刷新为最近一次）；
 *   · id     —— IndexedDB 自增 id（单条解除用；0 = 纯配置来源无 id）；
 *   · thumb  —— 最近一次那张脸的缩略图；
 *   · count  —— 合并次数（同一个陌生人被"认错"了多少次；1 = 首次标记）。
 *               只为展示「×N」，不参与任何判定 —— 库里存 200 条的意义是
 *               "撞过脸的陌生人有多少个"，而不是"被点了几次认错"。
 *
 * 与 normalizeFaceSplits 同一套规格：容忍缺省形状、去重、跳过空向量、
 * 钳上限 BLOCK_KEEP（按 at 新者优先；同 at 保持原相对顺序）。
 *
 * @param {Array<{id?,vector?,name?,at?,thumb?,count?}>} list 原始反例
 * @param {number} [maxAgeDays] 保留期限（天）；<=0 表示不按天过期（只受 BLOCK_KEEP 约束）
 * @returns {Array<{id:number,vector:number[],name:string,at:number,thumb:string,count:number}>}
 */
export function normalizeFaceBlocks(list, maxAgeDays = 0) {
  const maxAgeMs = Number(maxAgeDays) > 0 ? Number(maxAgeDays) * 86400000 : 0
  const now = Date.now()
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue
    const vec = Array.isArray(raw.vector) ? raw.vector : null
    // 空向量 / 含非数值的向量没有判据意义（长度不符的由匹配端自然跳过）
    if (!vec || !vec.length || !vec.every((n) => Number.isFinite(n))) continue
    const id = Math.max(0, Math.round(Number(raw.id)) || 0)
    const name = String(raw.name != null ? raw.name : '').trim()
    const at = Math.max(0, Math.round(Number(raw.at)) || 0)
    const thumb = String(raw.thumb != null ? raw.thumb : '')
    // 合并计数：缺失 / 非法都当 1（老存档没有这个字段，等于"没合并过"）
    const rawCount = Math.round(Number(raw.count))
    const count = Number.isFinite(rawCount) && rawCount >= 1 ? rawCount : 1
    // 保留期限：超过 N 天没被再次认错的反例直接丢弃（不进库、不拦截）
    if (maxAgeMs > 0 && at > 0 && now - at > maxAgeMs) continue
    // 有 id 按 id 去重；无 id（配置来源）按「名字+时间+向量指纹」去重
    const key = id > 0
      ? `i${id}`
      : `v${name}|${at}|${vec.length}|${vec[0]}|${vec[vec.length - 1]}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id, vector: vec.slice(), name, at, thumb, count })
  }
  if (out.length <= BLOCK_KEEP) return out
  // 超上限：按 at 新者优先截断，保留者在输出里维持原相对顺序（稳定）
  const order = out.map((_, i) => i)
  order.sort((a, b) => (out[b].at - out[a].at) || (a - b))
  const keep = new Set(order.slice(0, BLOCK_KEEP))
  return out.filter((_, i) => keep.has(i))
}

/**
 * 把「同一个人」的多条反例折叠成一条（纯函数，前后端共用）。
 * ----------------------------------------------------------------------------
 * 为什么需要：本机点「认错」时 addFaceBlock 会合并，但远程 `/hitblock` 走的是
 * 另一条路（id=0、纯配置来源，由 face-lib.setBlocks 归一化后落盘）。
 * 同一个人在本机标过一次、又被远程标过一次时，拉取配置就会拿到两份 ——
 * 不折叠的话库照样按「点击次数」而不是「不同陌生人」膨胀，合并就白做了。
 *
 * 折叠策略（保留者在原位，顺序稳定）：
 *   · count 相加（这个人历史上一共被认错了多少次，展示用 ×N）；
 *   · at / thumb 取更新的一方（要能看到最近那张脸）；
 *   · name 取更新的一方（「曾被认成」反映最近一次误认）；
 *   · id 优先留**有 id** 的那条 —— 本机记录才能在设置页单条解除，
 *     纯配置来源的 id=0 记录只是远端快照，被吸收掉不损失功能。
 *
 * @param {Array<{id,vector,name,at,thumb,count}>} list normalizeFaceBlocks 的产物
 * @param {number} [threshold] 合并阈值；<=0 关闭折叠（原样返回）
 * @returns {Array} 折叠后的新数组（不改入参）
 */
export function foldFaceBlocks(list, threshold) {
  if (!Array.isArray(list) || list.length < 2) return Array.isArray(list) ? list.slice() : []
  const th = blockMergeThreshold({ blockMergeThreshold: threshold })
  if (th <= 0) return list.slice()
  const kept = []
  for (const b of list) {
    if (!b || !b.vector) continue
    const hit = blockMergeTarget(kept, b, th)
    if (!hit) {
      kept.push({ ...b })
      continue
    }
    hit.count = (Number(hit.count) || 1) + (Number(b.count) || 1)
    hit.at = Math.max(Number(hit.at) || 0, Number(b.at) || 0)
    if (b.thumb) hit.thumb = b.thumb
    if (b.name) hit.name = b.name
    if (!(hit.id > 0) && b.id > 0) hit.id = b.id
  }
  return kept
}

/**
 * 走向事件是否按「关键事件」实时急推（类比在库人脸命中，不被静默/日常汇总吸收）。
 * ----------------------------------------------------------------------------
 * 唯一判据 = source==='flow' 且 record.asCritical 为真。
 * asCritical 由配置 flow.asCritical 经 useAiExtras.emitFlowEvent 透传：
 *   真 → 一旦匹配到走向，立刻实时单发（关键事件），静默时段也推（见 criticalSilentBlocked）；
 *   假 → 完全按普通事件走：实时发送 + 静默/日常汇总吸收。
 * ⚠️ **缺省为 false**（defaultFlow / normalizeFlow 都是）：每条流向要在设置里
 *    手动打开「作为关键事件实时推送」才急推。这里曾经写着"缺省 true"，
 *    与实现相反 —— 用户照着打开开关却发现不收推送，就是被这句话误导的。
 *    宁可改注释，不改缺省值：默认急推会让"只是看看人流向"的用户被每一条
 *    走向私聊轰炸，那比漏推更难收拾。
 */
export function isFlowCritical(rec) {
  return isFlowEvent(rec) && !!(rec && rec.asCritical)
}

/* ----------------------------------------------------------------------------
 * 关键事件三端（钉钉 critical / 企微 critical / TG directPush）的共用判定
 * ----------------------------------------------------------------------------
 * 「哪几类关键事件发不发」这件事在三个地方各写一遍就会漂：执行层三处发送前置
 * 检查、设置页开关态、免打扰结束的「结算汇总接管」。全部收口到这两个纯函数。
 */

/**
 * 关键事件某一端「这类事件配置层面放不放行」—— 全项目唯一判定。
 *
 * 与 useTelegram.directPushEventOn 逐字同语义（enabled + events[kind] !== false），
 * 再加上三端共有的 throughSilence：静默时段且该端显式关掉 → 不放行。
 *
 * ⚠️ 放行不代表发得出去：钉钉 / 企微还要 Webhook 非空，TG 还要机器人配好 +
 *    私聊接收人非空。那些是传输层就绪度，由调用方算好传进来（见 ends.sends）。
 *
 * @param {object} blk 关键事件配置块（dingtalk.critical / wecom.critical / telegram.directPush）
 * @param {string} kind 'silence' | 'summary' | 'face' | 'pending' | 'flow'
 * @param {{silentBlocked?:boolean}} [ctx] 此刻是否处于静默时段（全局 ∨ 该通道）
 * @returns {boolean}
 */
export function criticalEndSends(blk, kind, { silentBlocked = false } = {}) {
  if (!blk || blk.enabled !== true) return false
  const ev = blk.events || {}
  if (ev[kind] === false) return false
  if (silentBlocked && blk.throughSilence === false) return false
  return true
}

/**
 * 免打扰结束「结算汇总」的日常渠道接管表（"结算汇总只走关键事件"开关）。
 *
 * 用户诉求：关键事件与日常推送是两个机器人，免打扰结束后各推一条**内容相同**
 * 的结算汇总。开关打开后这一端的日常推送不再发，由关键事件机器人单独发
 * （它本来就有一条）；缺省关 = 老行为两条都发。
 *
 * ⚠️ 只有关键事件这一端确实发得出去（ends[id].sends，由引擎算好凭据/接收人
 *    就绪度后传入）才接管 —— 开关开着而机器人没配好时，日常推送必须照发，
 *    否则这条汇总谁都收不到（"空白不许覆盖非空"的同一规矩）。
 *
 * @param {string[]} ids 日常推送本轮目标渠道（restrictIds 的结果，如 ['ding','tg']）
 * @param {Object<string,{blk:object, sends:boolean}>} ends 各端关键事件状态
 * @returns {Set<string>} 被接管（日常推送不再发）的渠道 id 集合
 */
export function takenOverSummaryChannels(ids, ends) {
  const taken = new Set()
  for (const id of Array.isArray(ids) ? ids : []) {
    const e = (ends || {})[id]
    if (!e || !e.sends) continue
    if (!e.blk || e.blk.summaryOnly !== true) continue
    taken.add(id)
  }
  return taken
}

/**
 * 由「通道级推送配置」派生各渠道的「需要监听的监控」名单（渠道配置里的 cameras）。
 * ----------------------------------------------------------------------------
 * 唯一权威是「监控通道」页那一份：cam.push（总开关）+ cam.channels[渠道]。
 * 渠道配置里的 cameras 只是它的**镜像**，服务两类消费方：
 *   - 后端 watchdog 判断「哪几路掉线要提醒」（isWatchedCamera）
 *   - 后端 headless-monitor 判断「哪几路要保活拉流」、状态页展示
 *
 * ⚠️ 历史坑：这份镜像以前是**独立可编辑**的第二道闸，而 checkChannel 把
 * 「通道级」和「渠道级」做 AND —— 于是渠道配置里默认只有第一个通道（cam-1）时，
 * 「监控通道」页把门口/电梯/大厅 三路推送都打开也没用，只有门口能推出来。
 * 现在镜像由通道级单向派生，两边不可能再打架。
 *
 * ⚠️ 只在内容真的变了才赋值：调用方（App.vue）会把它挂在 options 的深度监听上，
 * 无条件赋新数组会「写 → 触发监听 → 再写」造成死循环。
 *
 * @param {Array}  cameras 当前通道列表
 * @param {object} opts    options 配置对象（会原地更新 dingtalk/wecom/telegram.cameras）
 */
export function syncChannelCameras(cameras, opts) {
  if (!opts || typeof opts !== 'object') return
  const list = Array.isArray(cameras) ? cameras : []
  PUSH_CHANNEL_KEYS.forEach(({ id, cfgKey }) => {
    const cfg = opts[cfgKey]
    if (!cfg || typeof cfg !== 'object') return
    const want = list
      .filter((cam) => cam && cam.push !== false && !(cam.channels && cam.channels[id] === false))
      .map((cam) => cam.id)
    const cur = Array.isArray(cfg.cameras) ? cfg.cameras : null
    // 内容一致就一个字节都不动（幂等）
    if (cur && cur.length === want.length && cur.every((x, i) => x === want[i])) return
    cfg.cameras = want
  })
}

/**
 * §5.252 把浏览器用的 ws/wss-flv 地址推导成后端直拉用的 HTTP-FLV 地址。
 *
 * 背景：大屏由浏览器直连 wss，Node 后端却要先开一个 WebSocket 把字节流灌给
 * ffmpeg。某台机器对外 HTTPS/TLS 出网整体异常时，浏览器没事、后端却一直在
 * `secure TLS connection` 握手处断连，重启进程无效。该平台同一路流明确提供
 * `http://host:80/rtp/<stream>.live.flv?...`，ffmpeg 原生支持，完全绕开
 * Node 的 TLS WebSocket。
 *
 * 只认 ws/wss 且路径以 .flv 结尾的地址；其它协议一律返回空串，避免把
 * rtsp / https mp4 之类的配置误改掉。
 */
export function deriveBackendUrl(url) {
  const s = String(url == null ? '' : url).trim()
  const m = /^(wss?):\/\/([^/?#]+)(\/[^?#]*\.flv)(\?[^#]*)?$/i.exec(s)
  if (!m) return ''
  const [, scheme, authority, pathname, query = ''] = m
  let host = authority
  if (/:443$/.test(host)) host = host.replace(/:443$/, ':80')
  else if (!/:\d+$/.test(host)) host = `${host}:80`
  // ws://host:8080 → http://host:8080，端口照旧，只换协议
  return `http://${host}${pathname}${query}`
}

/** 补齐历史配置里缺失的通道级推送开关，避免旧存档读进来是 undefined */
export function normalizeCameraChannels(cam) {
  if (!cam || typeof cam !== 'object') return cam
  const src = cam.channels && typeof cam.channels === 'object' ? cam.channels : {}
  cam.channels = { ding: src.ding !== false, wecom: src.wecom !== false, tg: src.tg !== false }
  if (cam.push === undefined) cam.push = true
  // 子码流是后加的字段，老存档里没有 → 补成空串（= 永远拉主码流，行为不变）
  if (typeof cam.urlSub !== 'string') cam.urlSub = ''
  // 后端专用流地址同样是后加的，老存档补空串
  if (typeof cam.urlBackend !== 'string') cam.urlBackend = ''
  /*
   * §5.252 空值 = 自动推导，不再一律「与页面共用同一个地址」：
   * 页面是 ws/wss-flv 时，后端改用同平台 HTTP-FLV（80 端口）直拉，
   * 绕开 Node 侧 TLS WebSocket；其它协议（rtsp / https mp4 等）保持原样。
   * 用户显式填过的地址一律不覆盖。
   */
  if (!cam.urlBackend) {
    const derived = deriveBackendUrl(cam.url)
    if (derived) cam.urlBackend = derived
  }
  // 区域规则是后加的字段，老存档里没有
  if (!Array.isArray(cam.zones)) cam.zones = []
  // §5.231 逐区域进/出推送细调：老存档没有这两项 → 补成 true（= 跟随全局总闸，行为不变）。
  // 只在 undefined 时补，不覆盖用户显式关掉的 false；消费端按 === false 判关。
  for (const z of cam.zones) {
    if (!z || typeof z !== 'object') continue
    // §5.237 一键停用：老存档没有 → 视为启用（行为不变）；显式 false 不覆盖。
    // dedupSec 是新加的走入/走出短窗去重秒数：0 = 关，老存档默认关。
    if (z.enabled === undefined) z.enabled = true
    if (z.dedupSec === undefined) z.dedupSec = 0
    else if (!Number.isFinite(Number(z.dedupSec)) || Number(z.dedupSec) < 0) z.dedupSec = 0
    if (z.enterPush === undefined) z.enterPush = true
    if (z.exitPush === undefined) z.exitPush = true
    // §5.232 四边命名 / 边级推送：老存档没有 edges → 补四条空名 + 开关全开（行为不变）。
    // only undefined 补，不覆盖用户自定义名与显式关掉的 false。
    if (!z.edges || typeof z.edges !== 'object' || Array.isArray(z.edges)) z.edges = {}
    for (const k of ['top', 'bottom', 'left', 'right']) {
      const e = z.edges[k]
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        z.edges[k] = { name: '', enterPush: true, exitPush: true }
      } else {
        if (typeof e.name !== 'string') e.name = ''
        if (e.enterPush === undefined) e.enterPush = true
        if (e.exitPush === undefined) e.exitPush = true
      }
    }
  }
  // 附加能力（人脸 / 姿态 / 区域）也是后加的字段，老存档里没有 → 默认全部参与
  const ext = cam.aiExt && typeof cam.aiExt === 'object' ? cam.aiExt : {}
  cam.aiExt = {
    face: ext.face !== false,
    pose: ext.pose !== false,
    zone: ext.zone !== false,
    // 走入/走」通道级总闸：旧存档没有这一项 → 视为开启（向后兼容）
    enterExit: ext.enterExit !== false,
    // 历史残留字段 aiExt.hit：原样保留（已不参与推送收窄），避免旧存档迁移丢失
    hit: ext.hit === true
  }
  return cam
}

/* ==================== 工作日历（工作日 / 放假日判定） ====================
 * 静默时段需要「按日类型分流」（工作日一套时段、放假日另一套）时，先把"今天算
 * 工作日还是放假日"收敛到这一个纯函数，前后端（设置页 / useAlertPush / 通道静默）
 * 全部共用，避免三处各算一遍对不上。
 *
 * 判定优先级（后者覆盖前者）：
 *   1) 调休补班日（makeups）→ 工作日（哪怕当天是周六日）
 *   2) 周模式算出的基础休息日：
 *        double    周六周日休息
 *        single    仅周日休息
 *        alternate 大小周：大周双休、小周单休（锚点周为大周）
 *        custom    customRestDays 里列出的星期休息
 *   3) 法定假日（holidays）→ 放假日（覆盖基础工作日的周中部分；周末重复列出无害）
 *   4) 其余 → 工作日
 */

/** 周模式选项（设置页单选用，文案与 dayTypeOf 的口径必须一致） */
export const WEEK_MODES = [
  { id: 'double', label: '双休（周六周日休息）' },
  { id: 'single', label: '单休（仅周日休息）' },
  { id: 'alternate', label: '大小周（单双周交替）' },
  { id: 'custom', label: '自定义（自选休息日）' }
]

/** 静默时段作用域选项（设置页下拉用） */
export const SLOT_SCOPES = [
  { id: 'all', label: '每天' },
  { id: 'workdays', label: '仅工作日' },
  { id: 'restdays', label: '仅放假日' }
]

const _DEFAULT_CALENDAR = {
  weekMode: 'double',
  customRestDays: [0, 6],
  alternateAnchor: '2026-01-05',
  holidays: [],
  makeups: []
}

/** 把任意来源（配置 / undefined）收口成结构完整的日历配置，缺字段用默认 */
export function normalizeCalendar(cal) {
  const c = cal && typeof cal === 'object' ? cal : {}
  const rest = Array.isArray(c.customRestDays)
    ? c.customRestDays.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    : null
  return {
    weekMode: WEEK_MODES.some((w) => w.id === c.weekMode) ? c.weekMode : 'double',
    customRestDays: rest && rest.length ? rest : [0, 6],
    alternateAnchor: typeof c.alternateAnchor === 'string' && c.alternateAnchor ? c.alternateAnchor : '2026-01-05',
    holidays: Array.isArray(c.holidays) ? c.holidays.filter((s) => typeof s === 'string') : [],
    makeups: Array.isArray(c.makeups) ? c.makeups.filter((s) => typeof s === 'string') : []
  }
}

function _pad2(n) {
  return String(n).padStart(2, '0')
}

/** Date → 'YYYY-MM-DD'（本地时区，避免 toISOString 的 UTC 偏移把跨午夜算错日） */
function _isoDate(d) {
  return `${d.getFullYear()}-${_pad2(d.getMonth() + 1)}-${_pad2(d.getDate())}`
}

/** 取某天所在周的周一（本地时区，零点的 Date） */
function _mondayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const off = (x.getDay() + 6) % 7
  x.setDate(x.getDate() - off)
  return x
}

/** 大小周：以锚点的那一周为大周（双休），之后每两周交替。返回 true=大周 */
function _isBigWeek(date, anchor) {
  const a = new Date(anchor)
  if (isNaN(a.getTime())) return true
  const diffDays = Math.round((_mondayOf(date).getTime() - _mondayOf(a).getTime()) / 86400000)
  // 偶数周（含第 0 周）为大周
  return ((diffDays % 14) + 14) % 14 < 7
}

/** 周模式 → 当天的"基础休息星期"集合（不含法定假日覆盖） */
function _restDows(cal, date) {
  switch (cal.weekMode) {
    case 'single':
      return [0]
    case 'custom':
      return cal.customRestDays.slice()
    case 'alternate':
      return _isBigWeek(date, cal.alternateAnchor) ? [0, 6] : [0]
    case 'double':
    default:
      return [0, 6]
  }
}

/**
 * 给定一天，返回它是工作日还是放假日，以及原因。
 * @param {Date|number|string} date
 * @param {object} [cal] 日历配置（options.calendar）；缺省用内置默认
 * @returns {{type:'workday'|'restday', reason:'weekday'|'weekend'|'holiday'|'makeup', iso:string, dow:number}}
 */
export function dayTypeOf(date, cal) {
  const d = date instanceof Date ? date : new Date(date == null ? Date.now() : date)
  const c = normalizeCalendar(cal)
  const iso = _isoDate(d)
  const dow = d.getDay()
  if (c.makeups.includes(iso)) return { type: 'workday', reason: 'makeup', iso, dow }
  const rest = _restDows(c, d)
  if (c.holidays.includes(iso)) return { type: 'restday', reason: 'holiday', iso, dow }
  if (rest.includes(dow)) return { type: 'restday', reason: 'weekend', iso, dow }
  return { type: 'workday', reason: 'weekday', iso, dow }
}

/**
 * 给一个时段作用域判定"此刻这个时段该不该生效"。
 * @param {string} scope 'all' | 'workdays' | 'restdays'（其它值一律当 'all'）
 * @param {{type:string}} dayType dayTypeOf 的结果
 * @returns {boolean} true=生效
 */
export function scopeMatches(scope, dayType) {
  if (!scope || scope === 'all') return true
  if (!dayType) return true
  if (scope === 'workdays') return dayType.type === 'workday'
  if (scope === 'restdays') return dayType.type === 'restday'
  return true
}

/**
 * 运行期把"配置从哪读"注入进来（前后端各注入一次）：
 *   · 浏览器：useAlertPush 工厂里 setCalendarSource(() => options.calendar)
 *   · 无头后端：headless-monitor 启动处注入
 * 不注入时 dayTypeOf 退化为"只认周模式、无节假日"（等价于旧行为），
 * matchSilentSlotAt 也只在 scope 存在且能拿到日类型时才过滤，向后兼容。
 */
let _calendarGetter = null
export function setCalendarSource(getter) {
  _calendarGetter = typeof getter === 'function' ? getter : null
}
function calendarSource() {
  if (_calendarGetter) {
    try {
      const c = _calendarGetter()
      if (c && typeof c === 'object') return c
    } catch (_) {
      /* 忽略 */
    }
  }
  return null
}

/* ==================== 静默时段匹配（全局静默与通道静默共用） ====================
 * ⚠️ 这几个函数原本长在 useAlertPush 内部、只服务全局静默。通道静默（对某一路
 * 监控在指定时段静默指定渠道）需要**同一套时段语义** —— 跨零点怎么算、命中多个
 * 时段取哪个、非法项怎么滤。各写一份，迟早会出现「全局静默 22-2 跨零点、通道静默
 * 却不跨」这种对不上的行为。所以整套提到这里，两边共用同一份。
 */

/** '20:00' / '8:00' / 1200 → 当天第几分钟；认不出返回 null */
export function hmToMinutes(hm) {
  if (typeof hm === 'number' && Number.isFinite(hm)) return ((Math.round(hm) % 1440) + 1440) % 1440
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm === undefined || hm === null ? '' : hm).trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/**
 * 把一处静默配置读成 [{start:分钟, end:分钟}]。
 *
 * 兼容老配置：有 slots 就用 slots；没有但有 start/end 就当成单个时段
 * （用户升级后原有的夜间时段不会丢，也不用写迁移脚本）。
 * 非法项（认不出、start === end 的 0 长度窗口）直接过滤掉。
 */
export function parseSilentSlots(cfg) {
  const c = cfg || {}
  const out = []
  const push = (s, e, scope) => {
    const a = hmToMinutes(s)
    const b = hmToMinutes(e)
    if (a === null || b === null || a === b) return
    const sc = scope === 'workdays' || scope === 'restdays' ? scope : 'all'
    out.push({ start: a, end: b, scope: sc })
  }
  if (Array.isArray(c.slots) && c.slots.length) {
    c.slots.forEach((it) => {
      if (it && it.start !== undefined && it.end !== undefined) push(it.start, it.end, it.scope)
    })
  } else if (c.start !== undefined && c.end !== undefined) {
    push(c.start, c.end, 'all')
  }
  return out
}

/**
 * 「今天零点 + 距天分钟数」→ 时间戳；dayOff 用于跨天（-1 昨天 / 1 明天）。
 *
 * ⚠️ 导出是为了让**不在时段内**的场景（设置页「试发一条结束提醒」要造一个
 * 像样的窗口）也能用同一份跨天规则。别在外面另写一遍 —— 提走
 * matchSilentSlotAt 时漏改了那个调用点，静默结束提醒直接 ReferenceError
 * （运行时才炸，只有跑回归才看得见）。
 */
export function slotBoundaryAt(now, min, dayOff) {
  const d = new Date(now)
  d.setFullYear(d.getFullYear(), d.getMonth(), d.getDate() + (dayOff || 0))
  d.setHours(0, 0, 0, 0)
  return d.getTime() + min * 60000
}

/**
 * 在 slots 上匹配「此刻命中的那个时段」，并算出起止时间戳。
 * 多个时段重叠时取**结束最晚**的那个（免打扰当然按最宽的窗口算）。
 * @returns {{start:number,end:number,startMs:number,endMs:number,crossDay:boolean}|null}
 */
export function matchSilentSlotAt(slots, now, cal) {
  const d = new Date(now)
  const m = d.getHours() * 60 + d.getMinutes()
  const today = d.getDate()
  // cal 没传时回退到运行期注入的全局日历源（设置页 / 通道静默都能据此过滤 scope）
  const calNow = cal || calendarSource()
  const dt = calNow ? dayTypeOf(now, calNow) : null
  let best = null
  ;(Array.isArray(slots) ? slots : []).forEach((s) => {
    const hit = s.start < s.end ? m >= s.start && m < s.end : m >= s.start || m < s.end
    if (!hit) return
    // 时段作用域：'workdays' 仅工作日、'restdays' 仅放假日；无日历源时一律放行（向后兼容）
    const scope = s.scope === 'workdays' || s.scope === 'restdays' ? s.scope : 'all'
    if (!scopeMatches(scope, dt)) return
    let startMs
    let endMs
    if (s.start < s.end) {
      startMs = slotBoundaryAt(now, s.start, 0)
      endMs = slotBoundaryAt(now, s.end, 0)
    } else if (m >= s.start) {
      // 跨零点：现在处于「开始之后」那半段 → 结束在明天
      startMs = slotBoundaryAt(now, s.start, 0)
      endMs = slotBoundaryAt(now, s.end, 1)
    } else {
      // 跨零点：现在处于「结束之前」那半段 → 开始在昨天
      startMs = slotBoundaryAt(now, s.start, -1)
      endMs = slotBoundaryAt(now, s.end, 0)
    }
    if (!best || endMs > best.endMs) best = { start: s.start, end: s.end, startMs, endMs }
  })
  if (best) best.crossDay = new Date(best.endMs).getDate() !== today
  return best
}

/* ==================== 通道级静默 ====================
 * 对「指定的监控通道」在指定时段静默指定渠道。
 *
 * 与全局静默（options.silent）是**并集**关系：对某渠道而言，只要全局静默或
 * 该通道的通道静默任一命中，它就被静默。通道静默是全局静默的**补充**
 * —— 全局静默覆盖「全通道」，通道静默覆盖「指定的那几路」。
 *
 * 配置挂在每路通道上（cam.silent），字段与 options.silent 对齐：
 *   enabled       是否开启该通道的**定时**静默
 *   slots         每日时段，可多个，支持跨零点
 *   channels      定时时段内静默哪些渠道
 *   tempUntil / tempSince / tempChannels / tempLabel   远程指令下发的临时静默
 *
 * ⚠️ 为什么挂在 cam 上而不是另开一张表：通道会被增删、拖拽排序（设置页）。
 * 另开一张 `_camSilent: { 'cam-1': … }` 就得自己维护「通道删了要清、重命名要跟」，
 * 迟早留下指向不存在通道的僵尸配置。挂在 cam 上则随通道一起生灭。
 */

/* 默认渠道常量 DEFAULT_CAM_SILENT_CHANNELS 与 defaultCamSilent() 定义在**文件顶部**
 * （makeCamera 在模块初始化时就要用它，放这里会撞 const 的 TDZ），见那里的说明。 */

/**
 * 归一化一路通道的静默配置（老存档补字段）。
 * ⚠️ 与 normalizeCameraChannels 一样是**就地改**，只在载入 / 保存路径上调用，
 * 别在渲染期调（渲染期读配置就改配置，会让响应式状态在渲染中突变）。
 */
export function normalizeCameraSilent(cam) {
  if (!cam || typeof cam !== 'object') return cam
  const s = cam.silent && typeof cam.silent === 'object' ? cam.silent : (cam.silent = {})
  if (s.enabled === undefined) s.enabled = false
  if (!Array.isArray(s.slots)) s.slots = []
  if (!Array.isArray(s.channels)) s.channels = [...DEFAULT_CAM_SILENT_CHANNELS]
  s.tempUntil = Number(s.tempUntil) || 0
  s.tempSince = Number(s.tempSince) || 0
  if (!Array.isArray(s.tempChannels)) s.tempChannels = []
  if (typeof s.tempLabel !== 'string') s.tempLabel = ''
  return cam
}

/**
 * 某一路通道此刻的静默状态（定时时段 ∨ 临时静默），临时优先。
 * 语义与全局静默的 silentState 对齐：两者并存时取更晚的结束时刻、临时静默优先级更高。
 *
 * @returns {{active:false}
 *          |{active:true, temp:boolean, startMs:number, endMs:number,
 *            channels:string[], rangeLabel:string, endLabel:string, reason?:string}}
 */
export function camSilentState(cam, now = Date.now(), cal) {
  const s = (cam && cam.silent) || null
  if (!s) return { active: false }

  // 临时静默优先（与全局静默同序）
  const until = Number(s.tempUntil) || 0
  if (until > now) {
    const chans = Array.isArray(s.tempChannels) && s.tempChannels.length ? s.tempChannels : (s.channels || [])
    if (chans.length) {
      const p2 = (n) => String(n).padStart(2, '0')
      const e = new Date(until)
      const since = Number(s.tempSince) > 0 && Number(s.tempSince) <= now ? Number(s.tempSince) : now
      return {
        active: true,
        temp: true,
        startMs: since,
        endMs: until,
        channels: chans.slice(),
        reason: String(s.tempLabel || '').trim(),
        rangeLabel: `临时静默（至 ${p2(e.getHours())}:${p2(e.getMinutes())}）`,
        endLabel: `${p2(e.getHours())}:${p2(e.getMinutes())}`
      }
    }
  }

  if (!s.enabled) return { active: false }
  const chans = Array.isArray(s.channels) ? s.channels : []
  if (!chans.length) return { active: false }
  const hit = matchSilentSlotAt(parseSilentSlots(s), now, cal || calendarSource())
  if (!hit) return { active: false }
  const p2 = (n) => String(n).padStart(2, '0')
  const fmt = (ms) => {
    const x = new Date(ms)
    return `${p2(x.getHours())}:${p2(x.getMinutes())}`
  }
  const endDay = hit.crossDay ? '次日 ' : ''
  return {
    active: true,
    temp: false,
    startMs: hit.startMs,
    endMs: hit.endMs,
    channels: chans.slice(),
    rangeLabel: `${fmt(hit.startMs)} ~ ${endDay}${fmt(hit.endMs)}`,
    endLabel: `${endDay}${fmt(hit.endMs)}`
  }
}

/**
 * 按「id / 名称 / 序号」找一路通道 —— 远程指令用。
 *
 * 用户在手机上只记得「门口」这个名字，不会去查 cam-1；也可能图快直接发个序号 1。
 * 匹配优先级：id 精确 > 名称精确 > 名称包含（唯一才认）> 序号（从 1 开始）。
 * ⚠️ 名称包含命中多个时**报歧义**而不是挑第一个：静默错了通道，用户会以为
 * 配置没生效，比直接回一句"有多个候选"糟得多。
 *
 * @returns {{cam:object}|{error:string, candidates?:string[]}}
 */
export function findCamera(cameras, token) {
  const list = Array.isArray(cameras) ? cameras.filter((c) => c && c.id) : []
  const t = String(token === undefined || token === null ? '' : token).trim()
  if (!t) return { error: '没有给出通道' }
  const lower = t.toLowerCase()
  let hit = list.find((c) => String(c.id).toLowerCase() === lower)
  if (hit) return { cam: hit }
  hit = list.find((c) => String(c.name || '').trim().toLowerCase() === lower)
  if (hit) return { cam: hit }
  const partial = list.filter((c) => String(c.name || '').toLowerCase().includes(lower))
  if (partial.length === 1) return { cam: partial[0] }
  if (partial.length > 1) {
    return { error: `「${t}」对应了多个通道`, candidates: partial.map((c) => c.name).filter(Boolean) }
  }
  if (/^\d+$/.test(t)) {
    const i = Number(t) - 1
    if (i >= 0 && i < list.length) return { cam: list[i] }
  }
  return { error: `没有找到通道「${t}」`, candidates: list.map((c) => c.name).filter(Boolean) }
}

/**
 * 通道静默状态一览（设置页 / `/cams` 指令共用）。
 *
 * 只回「够用且不敏感」的字段 —— 这个函数的结果最终会进 `/cams` 回执，
 * 别把流地址之类塞进来（那是内网地址，回给聊天窗口不合适）。
 */
export function camSilentOverview(cameras, now = Date.now(), cal) {
  const list = Array.isArray(cameras) ? cameras : []
  return list
    .filter((c) => c && c.id)
    .map((c) => {
      const st = camSilentState(c, now, cal || calendarSource())
      const cfg = c.silent || {}
      return {
        id: c.id,
        name: c.name || c.id,
        active: !!st.active,
        temp: !!st.temp,
        /** 生效中覆盖的渠道 */
        channels: st.active ? st.channels : [],
        rangeLabel: st.active ? st.rangeLabel : '',
        endLabel: st.active ? st.endLabel : '',
        endMs: st.active ? st.endMs : 0,
        /** 是否配了通道静默（定时开关开 或 有临时静默） */
        configured: !!cfg.enabled || Number(cfg.tempUntil) > 0,
        /** 定时时段条数 */
        slotCount: parseSilentSlots(cfg).length,
        /** 定时静默的渠道（未生效时也能看到"配的是哪几端"） */
        slotChannels: Array.isArray(cfg.channels) ? cfg.channels.slice() : [],
        /* ---- 日常事件静默（cam.digest）：按间隔汇总，与上面的时段静默并列 ---- */
        digestEnabled: !!digestCfgOf(c).enabled,
        digestMinutes: digestCfgOf(c).intervalMinutes,
        digestChannels: digestCfgOf(c).channels
      }
    })
}

/* ==================== 通道级「日常事件静默」（按间隔汇总） ====================
 * 对「指定的监控通道」，在**非静默时段**下按一个固定**间隔**收存**非关键事件**，
 * 每个间隔结束只推一条汇总消息 —— 也就是"把零碎提醒摊平成定期播报"。
 *
 * 与另外两套静默的关系（三套互不替代，边界必须写清）：
 *   · 全局静默（options.silent）   —— 按**时段**静默，覆盖全通道，结束发整体汇总；
 *   · 通道静默（cam.silent）       —— 按**时段**静默，只覆盖这一路，结束发本路汇总；
 *   · 日常事件静默（cam.digest）   —— 按**间隔**静默，只覆盖这一路，到点发本路汇总。
 *
 * 三条铁律：
 *   1) **只在非静默时段工作**。此刻只要有任一静默窗口生效（全局的或这一路的），
 *      日常静默就**让位**（不再吸收新事件）—— 否则同一条事件会同时进两个汇总。
 *      已经收存进 digest 缓冲的那批**不丢**：窗口期间不发，窗口一结束立刻补发。
 *   2) **关键事件不吸收**。判据是 `isFaceHit`（在库的人脸命中），与推送收窄 /
 *      TG 直推 / `/hits` / 统计四处**共用同一份**。待录入满库走独立的关键事件通道
 *      （`pushDirectToUsers`，根本不走 sendDirect），也不受影响。
 *   3) **没有事件就不发**。与通道静默一致：为"这段时间什么都没发生"补一条通知，
 *      等于把刚省下的打扰又还回去。
 *
 * 系统通知的口径（用户 2026 确认）：状态异常/恢复（设备离线/上线，`sendDirect`
 * 的 `kind:'status'`）与**定时**巡检（`kind:'patrol'` 且非手动）也收入日常汇总，
 * 不再实时推送；手动 `/patrol` 仍立即推。这两类不是"某一路的报警"，而是跨通道系统
 * 通知，因此单独成一份缓冲（`useAlertPush` 的 digestSystemBuf），在首个活跃 digest
 * 通道的间隔到点时作为「系统日常汇总」发出；没有任何通道处于日常静默生效态时回退实时推。
 *
 * 配置挂在每路通道上（cam.digest），与 cam.silent 同理随通道生灭 ——
 * 另开一张 `_camDigest: { 'cam-1': … }` 就得自己维护增删改名，迟早留下僵尸配置。
 */

/**
 * 归一化一路通道的日常静默配置（老存档补字段）。
 * ⚠️ 与 normalizeCameraSilent 一样是**就地改**，只在载入 / 保存路径上调用，
 * 别在渲染期调（渲染期读配置就改配置，会让响应式状态在渲染中突变）。
 */
export function normalizeCameraDigest(cam) {
  if (!cam || typeof cam !== 'object') return cam
  const d = cam.digest && typeof cam.digest === 'object' ? cam.digest : (cam.digest = {})
  if (d.enabled === undefined) d.enabled = false
  d.intervalMinutes = clampDigestMinutes(d.intervalMinutes)
  if (!Array.isArray(d.channels)) d.channels = [...DEFAULT_CAM_DIGEST_CHANNELS]
  return cam
}

/**
 * 把间隔夹到 [DIGEST_INTERVAL_MIN, DIGEST_INTERVAL_MAX]。
 *
 * ⚠️「没配」与「配成 0」必须分开，不能都丢给 `Number()`：
 *   · null / undefined / '' / [] / {} / true → 视为**没配**，落回默认 30；
 *   · 数字 0（含 "0"、0.4）是**真的配了个数**，按规则夹到下限 1。
 * 不分开的话，老存档里一个 `intervalMinutes: null` 会被 `Number(null)` 化成 0、
 * 再夹成 1 —— 变成"每分钟一条汇总"，比默认激进得多，而且看起来完全合法、
 * 不报任何错（这正是本项目反复踩过的那类"静默走错口径"）。
 */
export function clampDigestMinutes(v) {
  if (v === null || v === undefined || typeof v === 'object' || typeof v === 'boolean') {
    return DIGEST_INTERVAL_DEFAULT
  }
  if (typeof v === 'string' && !v.trim()) return DIGEST_INTERVAL_DEFAULT
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return DIGEST_INTERVAL_DEFAULT
  return Math.min(DIGEST_INTERVAL_MAX, Math.max(DIGEST_INTERVAL_MIN, n))
}

/** 间隔的展示文案（"30 分钟" / "2 小时"）。界面与汇总正文**共用这一份** */
export function digestIntervalLabel(v) {
  const n = clampDigestMinutes(v)
  return n >= 60 && n % 60 === 0 ? `${n / 60} 小时` : `${n} 分钟`
}

/**
 * 读这一路的日常静默配置（**只读、不 mutate**）。
 * 渲染期取配置一律走它 —— 缺字段时返回兜底值而不是往 cam 上补字段。
 */
export function digestCfgOf(cam) {
  const d = cam && cam.digest && typeof cam.digest === 'object' ? cam.digest : null
  if (!d) {
    return {
      enabled: false,
      intervalMinutes: DIGEST_INTERVAL_DEFAULT,
      channels: [...DEFAULT_CAM_DIGEST_CHANNELS]
    }
  }
  return {
    enabled: d.enabled === true,
    intervalMinutes: clampDigestMinutes(d.intervalMinutes),
    channels: Array.isArray(d.channels) ? d.channels.slice() : [...DEFAULT_CAM_DIGEST_CHANNELS]
  }
}

/** 这一路的日常静默间隔（毫秒） */
export function digestIntervalMs(cfg) {
  return clampDigestMinutes(cfg && cfg.intervalMinutes) * 60000
}

/**
 * 间隔是否走「墙钟对齐」汇总：整数小时（60/120/240…）或 30 分钟（30）这类
 * 30 的整数倍间隔，把汇总触发点对齐到 :00 / :30 这类墙钟网格，而不是「开启时刻 + N 分钟」。
 * 其余间隔（1/3/5/10/15）保持原有「since + 间隔」行为，不强制对齐。
 */
export function isWallAlignedInterval(min) {
  const n = clampDigestMinutes(min)
  return n >= 30 && n % 30 === 0
}

/**
 * 这一路此刻是否在「日常事件静默」—— **全项目唯一判定**（引擎与展示层共用）。
 *
 * @param {object} cam   通道配置
 * @param {object} opts  { silentActive } 此刻是否有静默窗口生效（全局免打扰 ∨ 这一路的通道静默）
 * @returns {{active:boolean, intervalMs:number, intervalMinutes:number,
 *            channels:string[], pausedBySilent:boolean}}
 *   active        现在是否吸收非关键事件进日常缓冲
 *   pausedBySilent 配了、间隔也在，只是被静默窗口挡住了（界面文案要能区分这两种"没生效"）
 */
export function camDigestState(cam, opts = {}) {
  const cfg = digestCfgOf(cam)
  const intervalMs = digestIntervalMs(cfg)
  const base = { intervalMs, intervalMinutes: cfg.intervalMinutes, channels: cfg.channels }
  if (!cfg.enabled || !cfg.channels.length) {
    return { active: false, pausedBySilent: false, ...base }
  }
  // 让位于静默窗口：窗口期间不吸收新事件（已收存的那批由引擎在窗口结束后补发）
  if (opts.silentActive) return { active: false, pausedBySilent: true, ...base }
  return { active: true, pausedBySilent: false, ...base }
}

/**
 * 是否**所有通道**都开了日常事件静默（即设置页「总开关」全开）。
 * 引擎据此决定是否把各路缓冲合并成**一条**汇总推送（见 useAlertPush 的 merged digest）。
 * 只要有一路没开，就退回「每路各自汇总」的原有行为 —— 合并只发生在总开关全开时。
 */
export function allDigestEnabled(cameras) {
  const list = Array.isArray(cameras) ? cameras : []
  if (!list.length) return false
  return list.every((c) => {
    const d = digestCfgOf(c)
    return d.enabled && d.channels.length > 0
  })
}

/**
 * 日常静默每天会让位给免打扰的时段文案（来自 options.silent 的 slots）。
 * 用于设置页 / /cams / /status 提示「日常静默与免打扰存在交集」。
 * 没开免打扰或没有时段则返回空数组。
 */
export function silentYieldSlots(silentCfg) {
  const c = silentCfg || {}
  if (!c.enabled) return []
  const slots = parseSilentSlots(c)
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  return slots.map((s) =>
    s.start < s.end ? `${fmt(s.start)}~${fmt(s.end)}` : `${fmt(s.start)}~次日${fmt(s.end)}`
  )
}

/**
 * 计算 [startMs, endMs] 内与免打扰时段的重叠段（毫秒区间），用于汇总正文里提示
 * 「本汇总时段与免打扰重叠，重叠期间的事件由免打扰汇总覆盖、未计入本汇总」。
 * 只覆盖**定时** slots（不含临时静默 —— 临时静默是瞬时操作，不在配置里）。
 */
export function silentOverlapSegments(silentCfg, startMs, endMs) {
  const c = silentCfg || {}
  const slots = parseSilentSlots(c)
  if (!slots.length || !(Number(startMs) > 0) || !(Number(endMs) > startMs)) return []
  const segs = []
  const dayStart = new Date(startMs)
  dayStart.setHours(0, 0, 0, 0)
  const dayEnd = new Date(endMs)
  dayEnd.setHours(0, 0, 0, 0)
  for (let t = dayStart.getTime(); t <= dayEnd.getTime(); t += 86400000) {
    slots.forEach((s) => {
      const a = slotBoundaryAt(t, s.start, 0)
      const b = s.start < s.end ? slotBoundaryAt(t, s.end, 0) : slotBoundaryAt(t, s.end, 1)
      const from = Math.max(a, startMs)
      const to = Math.min(b, endMs)
      if (from < to) segs.push({ from, to })
    })
  }
  // 合并相邻/重叠段（跨天切出的相邻段会在这里并成一段）
  segs.sort((x, y) => x.from - y.from)
  const merged = []
  for (const s of segs) {
    const last = merged[merged.length - 1]
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to)
    else merged.push({ from: s.from, to: s.to })
  }
  return merged
}

/* ============================================================================
 * 人员走向（跨摄像头）配置层
 * ----------------------------------------------------------------------------
 * 单一判据集中在 defaults.js，展示层（设置页「人员流向」tab）与执行层
 * （useFlowMatch.js 匹配引擎）共用，避免「界面说能推、实际一条推不出去」的假绿。
 * ========================================================================== */

/** 时间窗（秒）下限 / 上限：上限 600s 防「两小时前的出场」和「现在的入场」被强行配对 */
export const FLOW_WINDOW_MIN = 1
export const FLOW_WINDOW_MAX = 600
/** 默认时间窗（秒） */
export const FLOW_WINDOW_DEFAULT = 120
/** 单条走向最多支持几个节点（即 A→B→C… 串长上限） */
export const FLOW_MAX_NODES = 8

/**
 * 流向节点的「画面全区域」虚拟区域 id。
 *
 * 为什么需要它：区域事件本来只能由**圈选过的区域**产生，没圈区域的摄像头
 * 永远产不出进出事件 —— 用户只想「这人离开了门口这幅画面」时，被迫先圈一个
 * 区域，多一步且容易圈歪。选了这一项后，跟踪器会注入一个铺满全画面的虚拟
 * 区域（rect = 0,0,1,1）：轨迹**出现**即 enter、**消失**即 exit（gone），
 * 语义正好是「进入 / 离开这幅画面」。
 *
 * ⚠️ 虚拟区域**只喂人员流向引擎，不当报警**（不进事件面板、不推送、不计入
 *    人员计数统计）—— 见 useTracker 的 virtual 标记与 useAiExtras / analyzer 的过滤。
 * ⚠️ id 用 '*'：真实区域 id 是 `zone-...` 形态，永不撞车。
 */
export const FLOW_FULL_ZONE = '*'
/** 该选项的统一展示名（UI 下拉 / 状态回执 / 事件文案共用一份） */
export const FLOW_FULL_ZONE_NAME = '全区域'

/** 某节点区域是否为「画面全区域」 */
export function isFlowFullZone(zoneId) {
  return zoneId === FLOW_FULL_ZONE
}

/**
 * 节点区域展示名：全区域 / 已绘制区域名 / 空。
 *  UI、/status 回执、flow 事件文案都从这里取，避免同一区域三个叫法。
 */
export function flowZoneName(cam, zoneId) {
  if (isFlowFullZone(zoneId)) return FLOW_FULL_ZONE_NAME
  if (!zoneId) return ''
  const z = cam && Array.isArray(cam.zones) ? cam.zones.find((zz) => zz && zz.id === zoneId) : null
  return z ? z.name || zoneId : zoneId
}

/**
 * 配置里的走向规则 → 可直接展示的 `[{ id, name, route, enabled }]`（只列已启用的）。
 *
 * **为什么需要这个**：汇总消息要「按走向配置几条」逐条统计 —— 一条规则哪怕
 * 本时段一次都没触发，也要单独占一行（写「0 条」）。这才是用户想看的：
 * 死规则和没配好的规则正是要一眼发现的东西。而库里的事件只带 `flowName`，
 * 没法反推出「配置了但没发生」的那些，所以必须在展示层把配置本身也带上。
 *
 * 名字口径与 emitFlowEvent 一致：`f.name || 路线文本`（见 useAiExtras）。
 * 没起名的规则，名字就是那串「A·区 → B·区」，与事件里的 flowName 能对上。
 *
 * @param {Array<{id?:string,name?:string,enabled?:boolean,path?:Array<{cam:string,zone:string}>}>} flows
 * @param {Array<{id:string,name?:string,zones?:Array<{id:string,name?:string}>}>} cameras
 * @returns {{id:string,name:string,route:string}[]}
 */
export function flowRuleLabels(flows, cameras) {
  const list = Array.isArray(cameras) ? cameras : []
  const camOf = (id) => list.find((c) => c && c.id === id)
  const nodeText = (node) => {
    const cam = camOf(node && node.cam)
    // 摄像头名缺失时写「?」，别把空串拼成「·区」这种读不懂的东西
    const camName = cam ? cam.name || cam.id || '?' : '?'
    return `${camName}·${flowZoneName(cam, node && node.zone) || '?'}`
  }
  return (Array.isArray(flows) ? flows : [])
    .filter((f) => f && f.enabled)
    .map((f) => {
      const path = Array.isArray(f.path) ? f.path : []
      const route = path.map(nodeText).join(' → ')
      return {
        id: String(f.id || route || ''),
        name: String(f.name || '').trim() || route || '未命名走向',
        route
      }
    })
}

/**
 * 造一个铺满全画面的虚拟区域（跟踪器用）。
 * `virtual: true` 是硬约定：Tracker 据此跳过计数统计，useAiExtras / analyzer
 * 据此跳过报警上抛 —— 它只服务人员流向。
 */
export function fullFrameZone() {
  return {
    id: FLOW_FULL_ZONE,
    name: FLOW_FULL_ZONE_NAME,
    rect: { x: 0, y: 0, w: 1, h: 1 },
    enterExit: true,
    minDwellMs: 0,
    virtual: true
  }
}

/**
 * 把时间窗夹到 [FLOW_WINDOW_MIN, FLOW_WINDOW_MAX]。
 * 「没配」与「配成 0」分开：null/undefined/''/[]/{} 视为没配落回默认；
 * 显式 0 或负数按规则夹到下限 1（与 clampDigestMinutes 同思路）。
 */
export function clampFlowWindowSec(v) {
  if (v === null || v === undefined || typeof v === 'object' || typeof v === 'boolean') {
    return FLOW_WINDOW_DEFAULT
  }
  if (typeof v === 'string' && !v.trim()) return FLOW_WINDOW_DEFAULT
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return FLOW_WINDOW_DEFAULT
  return Math.min(FLOW_WINDOW_MAX, Math.max(FLOW_WINDOW_MIN, n))
}

/** 生成一条走向规则的默认（空）配置 */
/**
 * 生成一条走向规则的默认（空）配置。
 * path 是**有序节点数组**：[起点, 途经…, 终点]，至少 2 个节点；
 * 支持 A→B→C 这种多跳（串长）走向。旧格式（from/to）会自动迁移成 path。
 */
export function defaultFlow(over = {}) {
  const id = over.id || `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  let path
  if (Array.isArray(over.path) && over.path.length >= 2) {
    path = over.path.map((n) => ({
      cam: (n && n.cam) || '',
      zone: (n && n.zone) || ''
    }))
  } else if (over.from && over.to) {
    // 旧格式兼容：from/to → path[起点, 终点]
    path = [
      { cam: (over.from && over.from.cam) || '', zone: (over.from && over.from.zone) || '' },
      { cam: (over.to && over.to.cam) || '', zone: (over.to && over.to.zone) || '' }
    ]
  } else {
    path = [
      { cam: '', zone: '' },
      { cam: '', zone: '' }
    ]
  }
  return {
    id,
    enabled: !!over.enabled,
    name: over.name || '',
    path,
    windowSec: clampFlowWindowSec(over.windowSec),
    requireFace: over.requireFace !== false,
    push: over.push !== false,
    asCritical: !!over.asCritical
  }
}

/** 归一化单条走向规则（就地改，只在载入 / 保存路径调用） */
export function normalizeFlow(flow) {
  if (!flow || typeof flow !== 'object') return flow
  if (typeof flow.id !== 'string' || !flow.id) {
    flow.id = `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  }
  if (typeof flow.enabled !== 'boolean') flow.enabled = false
  if (typeof flow.name !== 'string') flow.name = ''
  // 旧格式 from/to → path（保证向后兼容已保存的配置）
  if (!Array.isArray(flow.path) || flow.path.length < 2) {
    if (flow.from && flow.to) {
      flow.path = [
        { cam: (flow.from && flow.from.cam) || '', zone: (flow.from && flow.from.zone) || '' },
        { cam: (flow.to && flow.to.cam) || '', zone: (flow.to && flow.to.zone) || '' }
      ]
    } else {
      flow.path = [
        { cam: '', zone: '' },
        { cam: '', zone: '' }
      ]
    }
  }
  flow.path = flow.path.map((n) => ({
    cam: (n && n.cam) || '',
    zone: (n && n.zone) || ''
  }))
  // 旧字段清理，避免下游误用 from/to
  delete flow.from
  delete flow.to
  flow.windowSec = clampFlowWindowSec(flow.windowSec)
  if (typeof flow.requireFace !== 'boolean') flow.requireFace = true
  if (typeof flow.push !== 'boolean') flow.push = true
  if (typeof flow.asCritical !== 'boolean') flow.asCritical = false
  return flow
}

/** 归一化整个 flows 数组（就地改） */
export function normalizeFlows(opts) {
  if (!opts || typeof opts !== 'object') return opts
  if (!Array.isArray(opts.flows)) opts.flows = []
  opts.flows = opts.flows.filter((f) => f && typeof f === 'object').map(normalizeFlow)
  /*
   * 顺带归一化流向的**全局**块（相反流向防抖窗口）。老存档没有这个块，
   * 这里补上默认值 —— 少了它，引擎会走自己的兜底默认（也是 60），但设置页
   * 的下拉会显示不出当前值，用户以为没配。
   */
  if (!opts.flow || typeof opts.flow !== 'object') opts.flow = {}
  opts.flow.oppositeSec = clampFlowOppositeSec(opts.flow.oppositeSec)
  /* §5.251 走入 / 走出短窗去重的**全局**窗口：老存档没有 → 补默认 3 秒；
   * 显式 0 = 关，正数秒数原样保留（上限 600 秒），非法值回落到默认。 */
  if (!opts.zone || typeof opts.zone !== 'object') opts.zone = {}
  if (opts.zone.dedupSec === undefined || opts.zone.dedupSec === null || opts.zone.dedupSec === '') {
    opts.zone.dedupSec = ZONE_DEDUP_DEFAULT_SEC
  } else {
    const zd = Number(opts.zone.dedupSec)
    opts.zone.dedupSec = Number.isFinite(zd) && zd >= 0 ? Math.min(600, Math.round(zd)) : ZONE_DEDUP_DEFAULT_SEC
  }
  return opts
}

/**
 * 走向规则此刻是否**有效可派发**（全项目唯一判定，UI 与引擎共用）。
 * 校验两类东西：
 *   ① 配置完整性 + 通道 / 区域存在性（errors）
 *   ② 检测前提（prereq）：路径上每个节点所在的摄像头必须「参与区域分析」，
 *      且该区域必须「开启进出检测」—— 否则 tracker 根本不会产生 enter/exit 事件，
 *      流向引擎拿不到原料，会静默失效。
 * path 支持多跳：每个节点都要有摄像头 + 在该摄像头绘制的区域，且相邻节点不能相同。
 * 例外：区域选「画面全区域」（FLOW_FULL_ZONE）时不要求圈选 —— 虚拟区域铺满全画面，
 * 轨迹出现即入场、消失即出场；前提只要求该摄像头参与区域分析。
 *
 * ⚠️ `valid` 同时包含 ① 与 ②：前提不满足时同样算「未生效」，
 *    这样既不会被 hasActiveFlows 误判为"在跑"，也能在 UI / /status 明确报出。
 *    （前提由 enforceFlowZonePrerequisites 在保存流向时自动保活，见下。）
 *
 * @returns {{
 *   enabled:boolean, valid:boolean, errors:string[], nodeErrors:string[],
 *   prereq:{met:boolean, issues:Array<{nodeIndex:number,cam:string,zone:string,type:string,text:string}>},
 *   pathCount:number
 * }}
 */
export function flowValid(flow, cameras) {
  const list = Array.isArray(cameras) ? cameras : []
  const camOf = (id) => list.find((c) => c && c.id === id)
  const zoneOf = (cam, zid) =>
    cam && Array.isArray(cam.zones) ? cam.zones.find((z) => z && z.id === zid) : undefined
  const errors = []
  const emptyPrereq = { met: true, issues: [] }
  if (!flow || !flow.enabled) {
    return {
      enabled: false,
      valid: false,
      errors,
      nodeErrors: [],
      prereq: emptyPrereq,
      pathCount: Array.isArray(flow && flow.path) ? flow.path.length : 0
    }
  }
  const path = Array.isArray(flow.path) ? flow.path : []
  if (path.length < 2) {
    errors.push('至少需要 2 个节点（起点与终点）')
    return { enabled: true, valid: false, errors, nodeErrors: [], prereq: emptyPrereq, pathCount: path.length }
  }
  const nodeErrors = []
  const prereqIssues = []
  for (let i = 0; i < path.length; i++) {
    const node = path[i]
    const cam = camOf(node.cam)
    if (!cam) {
      errors.push(`第 ${i + 1} 个节点：摄像头不存在`)
      nodeErrors.push('摄像头不存在')
      continue
    }
    // 「画面全区域」是虚拟区域：不要求圈选，只要求这一路参与区域分析（跟踪器才跑区域判定）
    const full = isFlowFullZone(node.zone)
    const z = full ? null : zoneOf(cam, node.zone)
    if (!full && !z) {
      errors.push(`第 ${i + 1} 个节点：区域未在该摄像头绘制`)
      nodeErrors.push('区域未绘制')
      continue
    }
    nodeErrors.push('')
    // 检测前提：摄像头必须参与区域分析（虚拟区域没有「进出检测」开关，永远开着）
    if (cam.aiExt && cam.aiExt.zone === false) {
      prereqIssues.push({
        nodeIndex: i,
        cam: node.cam,
        zone: node.zone,
        type: 'cam-zone-off',
        text: `第 ${i + 1} 个节点：摄像头「${cam.name || cam.id}」未开启区域监测`
      })
    } else if (cam.aiExt && cam.aiExt.enterExit === false) {
      prereqIssues.push({
        nodeIndex: i,
        cam: node.cam,
        zone: node.zone,
        type: 'cam-enterExit-off',
        text: `第 ${i + 1} 个节点：摄像头「${cam.name || cam.id}」未开启「走入/走出」捕获（更多操作 → 走入/走出）`
      })
    } else if (z && z.enabled === false) {
      // §5.237 显式停用是用户意图，不自动恢复；只在这里提示流向会失效
      prereqIssues.push({
        nodeIndex: i,
        cam: node.cam,
        zone: node.zone,
        type: 'zone-disabled',
        text: `第 ${i + 1} 个节点：区域「${z.name || z.id}」已停用（区域设置里点「启用」）`
      })
    } else if (z && z.enterExit === false) {
      prereqIssues.push({
        nodeIndex: i,
        cam: node.cam,
        zone: node.zone,
        type: 'zone-enterExit-off',
        text: `第 ${i + 1} 个节点：区域「${z.name || z.id}」未开启进出检测`
      })
    }
  }
  // 相邻节点不能完全相同（否则「从 A 走到 A」没有意义，也配不出有效走向）
  for (let i = 1; i < path.length; i++) {
    if (path[i].cam === path[i - 1].cam && path[i].zone === path[i - 1].zone) {
      errors.push(`第 ${i} 与第 ${i + 1} 个节点不能相同`)
    }
  }
  const prereq = { met: prereqIssues.length === 0, issues: prereqIssues }
  return {
    enabled: true,
    valid: errors.length === 0 && prereq.met,
    errors,
    nodeErrors,
    prereq,
    pathCount: path.length
  }
}

/**
 * 让「已启用的流向」自动保活其检测前提（解耦的补强）：
 * 路径上每个节点的摄像头必须参与区域分析（aiExt.zone 不为 false），
 * 且通道级「走入/走」捕获（aiExt.enterExit 不为 false），
 * 且节点所在区域必须开启「进出」（enterExit 不为 false）。
 * 否则该流向会因拿不到 enter/exit 事件而静默失效。
 *
 * ⚠️ 与报警开关（options.zone.enterAlarm / exitAlarm）互不干扰：
 *    这里只保证"区域检测在跑"，报警要不要上抛仍由那两个开关独立控制。
 *    即使用户在区域规则里把「走出区域」报警关了，这里仍保活进出检测，流向照常工作。
 *
 * 原地改 cameras（只动已存在且确为 false 的摄像头 / 区域，绝不凭空造区域），
 * 返回本次实际发生的改动清单（便于日志 / 回执）。
 * 区域为「画面全区域」的节点只保活摄像头级开关（虚拟区域没有自己的进出开关）。
 *
 * @param {Array} flows  options.flows
 * @param {Array} cameras  摄像头列表（会被原地修改）
 * @returns {Array<{cam:string, zone:string, type:string}>}
 */
export function enforceFlowZonePrerequisites(flows, cameras) {
  const list = Array.isArray(cameras) ? cameras : []
  const fl = Array.isArray(flows) ? flows : []
  const changes = []
  for (const f of fl) {
    if (!f || !f.enabled) continue
    const path = Array.isArray(f.path) ? f.path : []
    for (const node of path) {
      if (!node || !node.cam || !node.zone) continue
      const cam = list.find((c) => c && c.id === node.cam)
      if (!cam) continue
      // 摄像头未参与区域分析 → 强制参与
      if (cam.aiExt && cam.aiExt.zone === false) {
        cam.aiExt = { ...(cam.aiExt || {}), zone: true }
        changes.push({ cam: node.cam, zone: node.zone, type: 'cam-zone-on' })
      }
      // 摄像头未开启「走入/走」捕获 → 强制开启（否则流向拿不到进出事件，静默失效）
      if (cam.aiExt && cam.aiExt.enterExit === false) {
        cam.aiExt = { ...(cam.aiExt || {}), enterExit: true }
        changes.push({ cam: node.cam, zone: node.zone, type: 'cam-enterExit-on' })
      }
      // 区域未开启进出 → 强制开启
      const zone = Array.isArray(cam.zones) ? cam.zones.find((z) => z && z.id === node.zone) : null
      if (zone && zone.enterExit === false) {
        zone.enterExit = true
        changes.push({ cam: node.cam, zone: node.zone, type: 'zone-enterExit-on' })
      }
    }
  }
  return changes
}
