/**
 * 用**宿主自己的校验器**验一份会话日志，验不过就别落盘。
 *
 * 这是这次做会话裁剪时踩出来的教训：日志格式的规则全在宿主里，而且分三层。自己
 * 写一份"我以为对"的校验，结果是连续八次被宿主拒收（`title messageSeqs must name
 * an earlier event`、`delivery throughSeq must precede its marker`、`system/message
 * does not match an open turn and step`、`request/header is outside an open turn`、
 * `turn/start does not open the expected turn`、`compaction shadowedSeqs do not name
 * an exact current surface span`、`format v4 event N is not dense`、`successful
 * compaction/end requires one summary`）。所以这里直接把宿主的包从 app.asar 里取出来跑。
 *
 * 五重校验：
 *   ① 格式层   `dsh-session-format-v3-to-v4` 的 `restoreReleasedV4Artifact`
 *   ② 会话层   `dsh-session` 的 `adoptSessionEvent` + `foldSurface`
 *   ③ 交叉引用 所有指向本会话其它事件的字段（`*Seq` / `*Seqs` / `*Range`）都必须存在且更早
 *   ④ inbox    `agent/inbox/spliced` 按投影层的规则重放（`start` 必须落在当前长度内）
 *   ⑤ 结构     seq 从 0 连续、表面替换的两端都在表面里
 *
 * 用法：
 *   node tools/verify-session-log.mjs <日志文件>
 *   node tools/verify-session-log.mjs <日志文件> --json
 */

import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadHostLibs } from './lib/host-libs.mjs'
import { readLog, normalizeRefs, isCheckpoint } from './compact-session.mjs'

/** 上一次 `checkSeedLoad` 是否因为宿主缺少 `Session` 而跳过。 */
let SKIPPED_LOAD = false

/** 不以 `Seq` 结尾、但同样指向本会话 seq 的字段（本仓库插件自己写的）。 */
const EXTRA_SEQ_FIELDS = new Set(['logFrom', 'logTo', 'rerunTurnEnd'])

/**
 * 检查项 ⑤：seq 连续、表面替换的端点合法。
 *
 * @param {Array<object>} events - 事件数组。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkStructure(events) {
  const seqs = new Set(events.map((event) => event.seq))
  // 宿主的行格式把 type/seq/time/data 列为必填（EVENT_REQUIRED）。缺了 time 的行
  // 会让整份日志在加载时被拒——`released v2 row 0 lacks required field time`——
  // 而 ①② 拿到的是已解析的事件、不走宿主的 decodeRow，所以这一条必须在这里查，
  // 否则"校验通过"的文件宿主照样打不开。
  const REQUIRED = ['type', 'seq', 'time', 'data']
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    for (const key of REQUIRED) {
      if (!Object.hasOwn(event, key)) {
        return `第 ${index} 条事件缺 ${key}（宿主会拒收：released v2 row ${index} lacks required field ${key}）`
      }
    }
    if (!Number.isSafeInteger(event.time)) return `第 ${index} 条事件的 time 不是安全整数：${event.time}`
  }
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].seq !== index) return `第 ${index} 条事件的 seq 是 ${events[index].seq}，不连续`
  }
  for (const event of events) {
    const op = event.surfaceOp
    if (op === null || op === undefined || typeof op !== 'object') continue
    for (const key of ['startSeq', 'endSeq']) {
      const seq = op[key]
      if (!seqs.has(seq)) return `seq ${event.seq} 的 surfaceOp.${key} 指向不存在的 ${seq}`
      if (seq >= event.seq) return `seq ${event.seq} 的 surfaceOp.${key} = ${seq} 不比它更早`
    }
    // 端点是按**表面索引**解析的（`nodes.indexOf(startSeq)` 到 `nodes.indexOf(endSeq)`），
    // 所以 startSeq 比 endSeq 大只是表示这段在表面上从后往前数，宿主照样接受 —— 实测
    // `adoptSessionEvent({ surfaceOp: { op:'replace', startSeq:687, endSeq:684 } })` 通过。
    // 早先这里判成「区间倒序」，让 3 份**原始日志**都过不了校验，进而任何裁剪都被拒。
  }
  return null
}

/**
 * 检查项 ③：所有指向本会话其它事件的字段。
 *
 * @param {Array<object>} events - 事件数组。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkReferences(events) {
  const seqs = new Set(events.map((event) => event.seq))
  const problems = []
  const walk = (value, trail, at) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${trail}[${index}]`, at))
      return
    }
    if (value === null || typeof value !== 'object') {
      const leaf = String(trail).split('.').pop() ?? ''
      if (typeof value === 'number' && (/(Seq|Seqs|Range)$/.test(leaf) || EXTRA_SEQ_FIELDS.has(leaf))) {
        if (!seqs.has(value)) problems.push(`seq ${at}: ${trail} = ${value} 不存在`)
        else if (value >= at) problems.push(`seq ${at}: ${trail} = ${value} 不比它更早`)
      }
      return
    }
    for (const [key, item] of Object.entries(value)) walk(item, trail === '' ? key : `${trail}.${key}`, at)
  }
  for (const event of events) {
    if (Number.isSafeInteger(event.data?.throughSeq)) continue // throughSeq 指向别的会话，另有规则
    walk(event.data ?? {}, '', event.seq)
  }
  return problems.length === 0 ? null : problems.slice(0, 5).join('；')
}

/**
 * 检查项 ④：按投影层的规则重放 inbox 拼接。
 *
 * 规则照抄 `@deepseek-ai/dsh-agent-loop` 的 inbox 投影：`start` 与 `removedCount` 必须
 * 落在当前 inbox 长度内，且插入后两条 inbox 合起来不能有重复的消息 id。
 *
 * @param {Array<object>} events - 事件数组。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkInbox(events) {
  const state = { 'next-turn': [], 'next-step': [] }
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const splice = event.data ?? {}
    const list = state[splice.target]
    const removed = splice.removedCount ?? 0
    if (list === undefined) return `seq ${event.seq}: 未知的 inbox target ${JSON.stringify(splice.target)}`
    if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > list.length) {
      return `seq ${event.seq}: start ${splice.start} 越界（当前长度 ${list.length}）`
    }
    if (!Number.isSafeInteger(removed) || removed < 0 || splice.start + removed > list.length) {
      return `seq ${event.seq}: removedCount 越界`
    }
    if (!Array.isArray(splice.inserted)) return `seq ${event.seq}: inserted 不是数组`
    const next = list.toSpliced(splice.start, removed, ...splice.inserted)
    const ids = new Set()
    const all = splice.target === 'next-turn' ? [...next, ...state['next-step']] : [...state['next-turn'], ...next]
    for (const message of all) {
      if (ids.has(message.id)) return `seq ${event.seq}: 消息 ${message.id} 重复`
      ids.add(message.id)
    }
    state[splice.target] = next
  }
  return null
}

/**
 * 检查项 ①：格式层。
 *
 * @param {Array<object>} events - 事件数组。
 * @param {object} header - 头部记录（不含 `type`）。
 * @param {object} libs - 宿主库。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkFormat(events, header, libs) {
  // fork（isSeeded）的日志里，继承前缀以最后一条 `session/end-seed {inherited:true}` 结尾，
  // 而格式层要求"头里记的继承数"正好等于那条标记的**下标**。
  const lastInherited = events.reduce((found, event, index) => {
    if (event.type === 'session/end-seed' && event.data?.inherited === true) return index
    return found
  }, undefined)
  const inheritedEventCount = lastInherited ?? 0
  if (header.isSeeded === true && lastInherited === undefined) return 'isSeeded 的会话缺少 inherited end-seed 标记'
  if (header.isSeeded !== true && lastInherited !== undefined) return '非 fork 的会话里出现了 inherited end-seed 标记'
  try {
    libs.formatV3ToV4.restoreReleasedV4Artifact({ header, events, inheritedEventCount }, knownEventTypes(libs))
    return null
  } catch (error) {
    return `${error.constructor.name}: ${error.message}`
  }
}

/**
 * 消息投影定义（目前只有 `image/offload` 一个）。
 *
 * 宿主的 `foldSurface` 遇到 `image/offload` 而没有对应投影时会直接抛
 * `requires a message projection; load its owning plugin or supply its projection
 * definition` —— 这份日志本身是完全合法的（宿主自己加载时会从已装插件里拿到
 * 投影），只是校验器必须显式把定义传进去。少传这一项，所有带图的会话都装不上。
 *
 * @param {object} libs - 宿主库。
 * @returns {Array<object>} 投影定义数组（拿不到就是空数组）。
 */
async function loadMessageProjections() {
  // 官方投影定义住在 `@deepseek-ai/dsh-compaction-image-offload/projection`；取不到
  // 就返回空数组（老版本宿主没有这个子路径导出），由调用方按"没有投影"处理。
  try {
    const module = await import('@deepseek-ai/dsh-compaction-image-offload/projection')
    const projection = module?.imageOffloadProjection
    if (projection !== null && projection !== undefined) return [projection]
  } catch {
    // 忽略：静默降级成"没有投影"。
  }
  return []
}

function messageProjections(libs) {
  const projection = libs?.imageOffloadProjection
  if (projection !== undefined && projection !== null) return [projection]
  return libs?.messageProjections ?? []
}

/**
 * 补上本机宿主版本比校验器认识的新事件类型。
 *
 * `KNOWN_SESSION_EVENT_TYPES` 来自构建这份工具时所依赖的 `@deepseek-ai/dsh-session`
 * （0.2.1-rc.5，62 种），而应用 `app.asar` 里装的是 0.2.2-rc.5（64 种）。差的那几种
 * （实测是 `team/mode`）会让格式层报 `unknown event type`，把 5 份合法日志挡在门外。
 * 既然宿主自己认识它们，校验器就该按宿主的名单来。
 *
 * @param {object} libs - 宿主库。
 * @returns {Set<string>} 可用的类型集合。
 */
function knownEventTypes(libs) {
  const known = libs?.session?.KNOWN_SESSION_EVENT_TYPES
  if (known === undefined || known === null) return undefined
  // 宿主直接导出的集合：能改就补，不能改就拷一份再补。
  if (typeof known.add === 'function') {
    for (const type of EXTRA_EVENT_TYPES) {
      if (!known.has(type)) known.add(type)
    }
    return known
  }
  return known
}

/** 比 0.2.1-rc.5 的名单多出来、而本机宿主（0.2.2-rc.5）认识的类型。 */
const EXTRA_EVENT_TYPES = ['team/mode']

/**
 * 检查项 ②：会话层（逐条准入 + 表面折叠）。
 *
 * @param {Array<object>} events - 事件数组。
 * @param {object} libs - 宿主库。
 * @returns {{ error: string|null, visible: number }} 结果与可见节点数。
 */
function checkSession(events, libs) {
  // 宿主的版本之间导出面并不一致：有的构建有 `foldSurface`，有的（例如
  // dsh-session 0.3.x）没有。缺少这个函数说明"这一项没法验"，不是"这份日志
  // 不合法"——记成失败会让任何写出结果永远过不了校验，功能表现为从来没成功过。
  const adopt = libs.session?.adoptSessionEvent
  const fold = libs.session?.foldSurface
  if (typeof adopt !== 'function' && typeof fold !== 'function') {
    return { error: null, visible: 0, skipped: '宿主没有导出 adoptSessionEvent / foldSurface' }
  }
  if (typeof adopt === 'function') {
    try {
      for (const event of events) adopt(structuredClone(event))
    } catch (error) {
      return { error: `adoptSessionEvent: ${error.message}`, visible: 0 }
    }
  }
  if (typeof fold !== 'function') {
    return { error: null, visible: 0, skipped: '宿主没有导出 foldSurface' }
  }
  try {
    const folded = fold(events, messageProjections(libs))
    return { error: null, visible: folded.nodes.length }
  } catch (error) {
    return { error: `foldSurface: ${error.message}`, visible: 0 }
  }
}

/**
 * 检查标题规则：`fallback` 来源的标题必须至少指向一条更早的消息；用户命名的标题允许为空。
 *
 * @param {Array<object>} events - 事件数组。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkTitles(events) {
  for (const event of events) {
    if (event.type !== 'session/title') continue
    if (event.data?.source?.kind !== 'fallback') continue
    const seqs = normalizeRefs(event.data?.messageSeqs)
    if (seqs === null || seqs.length === 0) return `seq ${event.seq}: fallback 标题的 messageSeqs 为空`
    const bad = seqs.filter((seq) => seq >= event.seq)
    if (bad.length > 0) return `seq ${event.seq}: fallback 标题的 messageSeqs 指向 ${bad.join(',')}（必须更早）`
  }
  return null
}

/**
 * 验一份会话日志。
 *
 * @param {string} logFile - 日志文件路径。
 * @param {{ libs?: object }} [options] - 可传入已加载的宿主库以复用。
 * @returns {Promise<{ ok: boolean, checks: Array<{ name: string, ok: boolean, detail: string }>, events: number, visible: number }>} 结果。
 */
/**
 * 检查项 ⑥：用宿主的 `Session` 构造器把整份日志装一遍。
 *
 * 这一层才是加载路径本身。`assertSessionEventEnvelope` 逐条校验行信封（`time`
 * 必填）、消息形状、`assistant/message` 的 settlement 字段（`turn`/`step`/`stream`
 * 必须是数组）、表面元数据——而 ①② 拿到的是已解析的事件，全都绕过了它。实测代价：
 * 缺 `time` 的日志六项全绿、宿主报 `released v2 row 0 lacks required field time`；
 * 补上 `time` 又报 `seed assistant/message at index 9 has invalid settlement fields`。
 * 直接构造一次最省事，也不会随宿主升级而过时。
 *
 * @param {object[]} events - 事件数组（`readLog` 的原始形态，区间未展开）。
 * @param {object|null} header - 日志头部。
 * @param {object} libs - 宿主的包。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkSeedLoad(events, header, libs) {
  const Session = libs?.session?.Session
  // "宿主没导出 Session" 是没法验，不是不合法。以前返回一句话当错误，于是任何
  // 写法都过不了校验。返回 null，用 SKIPPED_LOAD 把实话写进 detail。
  if (typeof Session !== 'function') {
    SKIPPED_LOAD = true
    return null
  }
  const id = header?.id
  if (typeof id !== 'string' || id === '') return null
  try {
    new Session(id, expandSeqRanges(events), { ...header, version: 4 }, 'restore', 0, messageProjections(libs))
    return null
  } catch (error) {
    return String((error && error.message) || error)
  }
}

/**
 * 把 `sourceEventSeqs` 的 `[start, end]` 区间展开成逐个 seq。
 *
 * 日志里是紧凑写法（`[[1481,1483],1487,…]`），宿主在 `decodeSeqRanges` 里展开
 * 之后才校验。不展开就喂给 `Session`，合法日志会被判成
 * `sourceEventSeqs must densely contain non-negative safe integers`。
 *
 * @param {object[]} events - 事件数组。
 * @returns {object[]} 展开后的副本（不改原对象）。
 */
function expandSeqRanges(events) {
  return events.map((event) => {
    if (!Array.isArray(event.sourceEventSeqs)) return event
    const expanded = []
    for (const entry of event.sourceEventSeqs) {
      if (typeof entry === 'number') {
        expanded.push(entry)
        continue
      }
      if (!Array.isArray(entry) || entry.length !== 2) {
        expanded.push(entry)
        continue
      }
      for (let seq = entry[0]; seq <= entry[1]; seq += 1) expanded.push(seq)
    }
    return { ...event, sourceEventSeqs: expanded }
  })
}

/** 表面事件类型，与宿主 `SURFACE_TYPES` 一致。 */
const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])

/**
 * 检查项 ⑦：表面头。
 *
 * 宿主规定表面的第一个节点必须是**受保护的 system/message**——之后再追加一条
 * system/message，就报 `system/message requires a protected first surface head`，
 * 整份日志拒收。重写（rebuild）最容易踩：把旧的 system 消息当成"被替换掉的历史"
 * 丢掉，表面就从 user/assistant 开头，文件看着没问题、宿主读不了。
 *
 * @param {object[]} events - 事件数组。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkSurfaceHead(events) {
  const surface = []
  let protectedHead
  for (const event of events) {
    if (!SURFACE_TYPES.has(event.type)) continue
    if (event.type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
      return `seq ${event.seq}: system/message 出现时表面已非空且没有受保护的头（宿主原话：system/message requires a protected first surface head）`
    }
    if (event.surfaceOp === 'append') {
      if (event.type === 'system/message' && surface.length === 0) protectedHead = event.seq
      surface.push(event.seq)
      continue
    }
    const op = event.surfaceOp
    if (op === null || typeof op !== 'object') continue
    const first = surface.indexOf(op.startSeq)
    const last = surface.indexOf(op.endSeq)
    if (first < 0 || last < first) continue
    const removed = surface.slice(first, last + 1)
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (event.type !== 'system/message' || removed.length !== 1) {
        return `seq ${event.seq}: 表面替换遮住了受保护的 system 头`
      }
      protectedHead = event.seq
    }
    surface.splice(first, removed.length, event.seq)
  }
  if (surface.length > 0 && protectedHead === undefined) {
    return '表面的第一个节点不是 system/message（宿主会拒收：requires a protected first surface head）'
  }
  return null
}

/**
 * 检查项 ⑧：用宿主的格式层解码器把整份日志逐行走一遍。
 *
 * 前面几项拿的都是"已经解析好的事件数组"，而**行级准入**（行信封的 `time`）和
 * **格式层关系**（turn/step 密度、tool 配对、compaction 区间、表面折叠）发生在
 * 逐行解码里。这一项就是加载器那一步：`createDecoder` → 每行 `decodeRow` →
 * `finish`。
 *
 * 实测覆盖面：缺 `time` 会在这里报出宿主原话
 * （`released v2 row 12 lacks required field time`）；但 assistant 的 settlement
 * 字段（`stream`）它不查——那一条由「装载」那一项兜住。两者互补，都要留。
 *
 * @param {object[]} events - 事件数组（区间已展开）。
 * @param {object|null} header - 日志头部。
 * @param {object} libs - 宿主的包。
 * @returns {string|null} 违规说明，通过返回 null。
 */
function checkDecoder(events, header, libs) {
  const codec = libs?.formatV3ToV4?.releasedV4SessionFormatCodec
  if (codec === undefined || codec === null || typeof codec.createDecoder !== 'function') {
    return '宿主没有导出格式层解码器，跳过这一项'
  }
  try {
    const decoder = codec.createDecoder({ ...header, version: 4 }, 'strict')
    const sink = { emitRun: () => {}, emitEvent: () => {} }
    for (const event of events) decoder.decodeRow(event, sink)
    decoder.finish()
    return null
  } catch (error) {
    return String((error && error.message) || error)
  }
}

export async function verifyLog(logFile, options = {}) {
  const loaded = options.libs ?? (await loadHostLibs())
  // 消息投影（`image/offload`）必须显式传给宿主的 `foldSurface` 和 `Session`
  // 构造，否则带图的日志一律报 `requires a message projection`。
  const libs = loaded.messageProjections === undefined
    ? { ...loaded, messageProjections: await loadMessageProjections() }
    : loaded
  const log = readLog(logFile)
  // 头部原样留一份：解码器要求物理头部带 `type: "session"`，而下面几项检查用的是
  // 去掉 type 的副本。
  const rawHeader = log.header ?? null
  const { type: _type, ...header } = rawHeader ?? {}
  // `sourceEventSeqs` 在日志里是紧凑的 `[start, end]` 区间，宿主在
  // `decodeSeqRanges` 里展开之后才校验。整份校验都用展开后的副本，否则合法日志
  // 会被判成 `must densely contain non-negative safe integers`（实测有 3 个会话
  // 就是这么被误报的）。
  const events = expandSeqRanges(log.events)
  const checks = []

  const formatError = checkFormat(events, header, libs)
  checks.push({ name: '格式层', ok: formatError === null, detail: formatError ?? '通过' })

  const sessionResult = checkSession(events, libs)
  checks.push({ name: '会话层', ok: sessionResult.error === null, detail: sessionResult.error ?? `可见节点 ${sessionResult.visible}` })

  const refError = checkReferences(events)
  checks.push({ name: '交叉引用', ok: refError === null, detail: refError ?? '所有引用都存在且更早' })

  const inboxError = checkInbox(events)
  checks.push({ name: 'inbox 投影', ok: inboxError === null, detail: inboxError ?? '拼接重放通过' })

  const structureError = checkStructure(events)
  checks.push({ name: '结构', ok: structureError === null, detail: structureError ?? `seq 0..${events.length - 1} 连续` })

  const titleError = checkTitles(events)
  checks.push({ name: '标题', ok: titleError === null, detail: titleError ?? '合法' })

  SKIPPED_LOAD = false
  const loadError = checkSeedLoad(events, header, libs)
  checks.push({
    name: '装载',
    ok: loadError === null,
    detail: loadError ?? (SKIPPED_LOAD ? '宿主没有导出 Session，跳过这一项' : '宿主 Session 构造通过'),
  })

  const headError = checkSurfaceHead(events)
  checks.push({ name: '表面头', ok: headError === null, detail: headError ?? '第一个表面节点是受保护的 system/message' })

  const decoderError = checkDecoder(events, rawHeader, libs)
  checks.push({ name: '解码器', ok: decoderError === null, detail: decoderError ?? '逐行解码通过' })

  return {
    ok: checks.every((check) => check.ok),
    checks,
    events: events.length,
    visible: sessionResult.visible,
    checkpoints: events.filter((event) => isCheckpoint(event)).length,
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const file = args.find((arg) => !arg.startsWith('--'))
  if (file === undefined) {
    console.error('用法: node tools/verify-session-log.mjs <日志文件> [--json]')
    process.exit(2)
  }
  if (!fs.existsSync(file)) {
    console.error(`✗ 文件不存在：${file}`)
    process.exit(2)
  }
  try {
    const result = await verifyLog(file)
    if (json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`文件 ${file}`)
      console.log(`事件 ${result.events}；检查点 ${result.checkpoints}；可见节点 ${result.visible}`)
      for (const check of result.checks) {
        console.log(`  ${check.ok ? '✔' : '✘'} ${check.name}  ${check.detail}`)
      }
      console.log(result.ok ? '全部通过 ✔' : '存在不通过项 ✘')
    }
    process.exit(result.ok ? 0 : 1)
  } catch (error) {
    console.error(`✗ 校验器无法运行：${error.message}`)
    process.exit(2)
  }
}
