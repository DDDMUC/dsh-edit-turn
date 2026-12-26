/**
 * 从 DSH 应用的 `app.asar` 里取出宿主的真实校验器，供本工具"先验后写"使用。
 *
 * 为什么不能自己写一份校验：日志格式的规则是宿主定的，而且分了层——格式层
 * （`dsh-session-format-v3-to-v4`）、会话层（`dsh-session`）、投影层
 * （`dsh-agent-loop` 的 inbox 拼接）。自己实现一份只会得到"我以为对"的结果，
 * 实测代价是连续八次被宿主拒收。所以直接把宿主的代码取出来跑。
 *
 * 取出来的包缓存在 `~/.cache/dsh-edit-turn/host-libs/<版本>/`，只在首次或版本变化时
 * 解包。缓存目录里放一个 `loader.mjs`，由它 `import` 那些包再转出去——裸包名是按
 * "引用它的文件所在目录"解析的，所以那个 loader 必须待在缓存目录里。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** 需要取出的包（含它们的依赖，缺一个都会加载失败）。 */
export const HOST_PACKAGES = [
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-format',
  '@deepseek-ai/dsh-session-format-v0-to-v1',
  '@deepseek-ai/dsh-session-format-v1-to-v2',
  '@deepseek-ai/dsh-session-format-v2-to-v3',
  '@deepseek-ai/dsh-session-format-v3-to-v4',
  '@deepseek-ai/dsh-session-format-catalog',
  '@deepseek-ai/dsh-util-values',
  '@deepseek-ai/dsh-util-time',
  '@js-temporal/polyfill',
  '@deepseek-ai/dsh-brand',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-util-crypto',
  '@deepseek-ai/dsh-timeout',
  '@deepseek-ai/dsh-typert-protocol',
  '@deepseek-ai/dsh-compaction-image-offload',
  '@deepseek-ai/cordis',
  '@deepseek-ai/cosmokit',
  '@deepseek-ai/schemastery',
]

/** 默认的 asar 位置（可用 `DSH_ASAR` 覆盖）。 */
export const DEFAULT_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'

/**
 * 找到可用的 asar。
 *
 * @returns {string|null} 路径，找不到返回 null。
 */
export function findAsar() {
  const candidates = [process.env.DSH_ASAR, DEFAULT_ASAR].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 读出 asar 的文件表。
 *
 * 注意头部偏移：asar 的记录是 `[8 字节 pickle 头][JSON][对齐填充]`，而 JSON 里的
 * 文件偏移是相对**数据段起点**的，数据段起点 = `8 + headerSize`。这里曾经写成
 * `16 + headerSize`，于是每个文件都错位 8 字节，解出来的 JS 全部截断不可解析 ——
 * 那正是之前"没法用宿主自己的校验器"的原因。
 *
 * @param {string} asar - asar 路径。
 * @returns {{ buffer: Buffer, files: Map<string, { offset: number, size: number }> }} 文件表。
 */
export function readAsar(asar) {
  const buffer = fs.readFileSync(asar)
  const headerSize = buffer.readUInt32LE(4)
  const jsonSize = buffer.readUInt32LE(12)
  const header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8'))
  const base = 8 + headerSize
  const files = new Map()
  const walk = (node, prefix) => {
    for (const [name, meta] of Object.entries(node.files ?? {})) {
      const full = `${prefix}/${name}`
      if (meta.files !== undefined) walk(meta, full)
      else if (meta.offset !== undefined) files.set(full, { offset: Number(meta.offset), size: Number(meta.size) })
    }
  }
  walk(header, '')
  return { buffer, files, base }
}

/**
 * 确保宿主库已解包，返回可 `import` 的 loader 地址。
 *
 * @param {{ asar?: string, force?: boolean }} [options] - 选项。
 * @returns {Promise<{ url: string, cache: string, asar: string }>} loader 信息。
 */
export async function ensureHostLibs(options = {}) {
  const asar = options.asar ?? findAsar()
  if (asar === null) throw new Error(`找不到 app.asar（可用 DSH_ASAR 指定）`)
  const stamp = `${fs.statSync(asar).size}-${fs.statSync(asar).mtimeMs}`
  const cache = path.join(os.homedir(), '.cache', 'dsh-edit-turn', 'host-libs', stamp.replace(/[^0-9-]/g, '_'))
  const loader = path.join(cache, 'loader.mjs')
  const done = path.join(cache, '.done')
  if (fs.existsSync(done) && fs.existsSync(loader) && options.force !== true) {
    return { url: pathToFileURL(loader).href, cache, asar }
  }

  const { buffer, files, base } = readAsar(asar)

  // 从种子清单出发，顺着每个包的 dependencies / peerDependencies 求闭包再提取。
  //
  // 为什么要这样：清单是手工列的，宿主每改一次依赖树就会漏掉一个包，漏掉的那次
  // 提取会在加载校验器时炸在 "Cannot find package X" 上 —— 而那条错误出现在
  // 「验完才写」的那一步，于是功能永远跑不成功，看起来像"阈值没到"。
  // 求闭包之后，清单只需要列种子，不再需要人工跟着宿主更新。
  const extracted = new Set()
  const queue = HOST_PACKAGES.map((name) => ({ name, required: true }))
  const missing = []
  while (queue.length > 0) {
    const item = queue.shift()
    const pkg = typeof item === 'string' ? item : item.name
    const required = typeof item === 'string' ? true : item.required !== false
    if (extracted.has(pkg)) continue
    extracted.add(pkg)
    const prefix = `/dsh/node_modules/${pkg}/`
    const entries = [...files.entries()].filter(([name]) => name.startsWith(prefix))
    if (entries.length === 0) {
      if (required) missing.push(pkg)
      continue
    }
    let manifest = null
    for (const [name, meta] of entries) {
      const relative = name.slice(prefix.length)
      if (relative === '' || relative.endsWith('/')) continue
      const bytes = buffer.subarray(base + meta.offset, base + meta.offset + meta.size)
      const target = path.join(cache, 'node_modules', pkg, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes)
      if (relative === 'package.json') {
        try {
          manifest = JSON.parse(bytes.toString('utf8'))
        } catch {
          manifest = null
        }
      }
    }
    if (manifest === null) continue
    // `dependencies` / `peerDependencies` 缺了就是真缺（加载一定会炸）；
    // `optionalDependencies` 里大半是别的平台的原生二进制（linux / win32 / 各种 arch），
    // 这台机器的 asar 里本来就没有，缺了不算问题 —— 一视同仁地报错会把整次提取废掉。
    for (const [field, required] of [
      ['dependencies', true],
      ['peerDependencies', true],
      ['optionalDependencies', false],
    ]) {
      const deps = manifest[field]
      if (deps === null || typeof deps !== 'object') continue
      for (const name of Object.keys(deps)) {
        if (!extracted.has(name)) queue.push({ name, required })
      }
    }
  }
  if (missing.length > 0) throw new Error(`asar 里缺少这些包：${missing.join(', ')}`)

  fs.writeFileSync(
    loader,
    [
      `export * as session from '@deepseek-ai/dsh-session'`,
      `export * as formatV3ToV4 from '@deepseek-ai/dsh-session-format-v3-to-v4'`,
      `export * as formatCatalog from '@deepseek-ai/dsh-session-format-catalog'`,
      '',
    ].join('\n'),
  )
  fs.writeFileSync(done, `${new Date().toISOString()}\n`)
  return { url: pathToFileURL(loader).href, cache, asar }
}

/**
 * 加载宿主库（首次会解包）。
 *
 * @param {{ asar?: string, force?: boolean }} [options] - 选项。
 * @returns {Promise<{ session: object, formatV3ToV4: object, formatCatalog: object, cache: string, asar: string }>} 宿主库。
 */
export async function loadHostLibs(options = {}) {
  // A link: plugin resolves through its checkout, where development dependencies
  // can be older than the host. Prefer the running installation and do not fall
  // through to another version if an installed validator cannot be loaded.
  const desktop = process.resourcesPath && path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
  const install = process.env.DSH_INSTALL_DIR || (desktop && fs.existsSync(desktop) ? desktop : null)
  if (install && !options.asar) {
    if (!process.versions.electron && /\.asar[\\/]/.test(install)) {
      throw new Error('普通 Node 无法访问 ASAR 内的宿主校验器；请用 Desktop 的 Electron Node 运行时')
    }
    const fromHost = createRequire(path.join(install, 'package.json'))
    const session = fromHost('@deepseek-ai/dsh-session')
    const sessionStore = fromHost('@deepseek-ai/dsh-session-store')
    const formatV3ToV4 = fromHost('@deepseek-ai/dsh-session-format-v3-to-v4')
    const { imageOffloadProjection } = fromHost('@deepseek-ai/dsh-compaction-image-offload/projection')
    if (!imageOffloadProjection) throw new Error('宿主没有导出 imageOffloadProjection')
    return { session, sessionStore, formatV3ToV4, messageProjections: [imageOffloadProjection],
      cache: null, asar: null, source: `host:${install}` }
  }
  // Inside the host the platform packages are simply there: the app's own
  // node_modules is resolvable, so importing them is both faster and the only
  // thing that works - a running app takes `app.asar` over with its asar shim,
  // and reading the archive as a FILE from inside it fails with ENOENT (that is
  // exactly how the compaction plugin's verifier first failed).
  // Anchors to resolve the platform packages from. The plain specifier only works
  // when this file sits inside a tree that has them; a plugin installed as a LINK
  // to its source tree is resolved by Node through its REAL path, where the
  // platform packages do not exist at all. So the anchors cover the places that do
  // have them: the host's cwd, the app's own tree, and the desktop profile.
  const anchors = [
    null,
    process.cwd(),
    path.join(os.homedir(), '.dsh', 'profiles', 'desktop'),
    path.dirname(process.execPath),
  ]
  for (const anchor of anchors) {
    try {
      const resolveFrom = anchor === null ? import.meta.url : pathToFileURL(path.join(anchor, 'package.json')).href
      const requireFrom = createRequire(resolveFrom)
      const sessionPath = requireFrom.resolve('@deepseek-ai/dsh-session')
      const formatPath = requireFrom.resolve('@deepseek-ai/dsh-session-format-v3-to-v4')
      const session = await import(pathToFileURL(sessionPath).href)
      const formatV3ToV4 = await import(pathToFileURL(formatPath).href)
      if (typeof session.foldSurface === 'function' && typeof formatV3ToV4.restoreReleasedV4Artifact === 'function') {
        return { session, formatV3ToV4, formatCatalog: {}, cache: null, asar: null, source: `import:${anchor ?? 'self'}` }
      }
    } catch {
      // Try the next anchor.
    }
  }
  const { url, cache, asar } = await ensureHostLibs(options)
  const libs = await import(url)
  return { ...libs, cache, asar, source: 'asar' }
}
