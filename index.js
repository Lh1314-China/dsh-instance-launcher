// dsh-instance-launcher · 一键拉起隔离的 DSH web 实例
//
// 设计目标（涵儿 2026-12-03）：
//   1. 左侧栏面板 + 一键拉起按钮（client.js），从 DSH 里直接拉起一个 web 子实例
//   2. 和用户原本的 DSH 之间做好隔离：独立 DSH_HOME、独立 DSH_SOMA_DIR、独立端口
//   3. 自动注入环境变量（DSH_HOME / DSH_SOMA_DIR），两个 DSH 之间不串
//   4. 服务进程脱离宿主：宿主重启/退出不影响已拉起的实例
//
// 四层隔离：
//   · DSH_HOME     → <instancesRoot>/<name>/home
//   · DSH_SOMA_DIR → <instancesRoot>/<name>/soma （soma 这类不认 DSH_HOME 的插件不串）
//   · 端口          → 19000-19999 自动找空闲
//   · 进程          → detached + unref，stdout/stderr 落文件
//
// 路由（client.js 用）：
//   GET  /__instance/list              → { ok, rows }
//   POST /__instance/launch?name=xxx   → { ok, name, pending: true }（异步启动）
//   POST /__instance/stop?name=xxx     → { ok, name, killed }
//
// 诚实边界：
//   · 插件侧写死 ~/.dsh 的其它插件（如果有）不认 DSH_HOME，本插件只能覆盖已知变量
//   · 实例的 exe 固定为当前运行的这个 DSH（process.execPath），不接受外部传入自定义程序
//   · token 从 <dir>/web-url.txt 读；拿不到就报错并指向 web-err.txt，不假装成功

import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { openSync, closeSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import net from 'node:net'

export const name = 'dsh-instance-launcher'
export const inject = ['tools']

let Schema = null
try {
  const mod = await import('@deepseek-ai/schemastery')
  Schema = mod.default ?? mod
} catch {
  Schema = null
}

/**
 * 行配置（可投影到设置页/Config.listConfigs）。
 * 注意：不是实例自己的配置；实例内部的 DSH_HOME 仍由 launcher 注入。
 */
export const Config = Schema ? Schema.object({
  instancesRoot: Schema.string().default('').description('实例根目录；留空 = <DSH_HOME>/dsh-instances'),
  idleMinutes: Schema.natural().default(30).description('空闲多少分钟自动停止多余实例；0 关闭'),
  purgeOnStop: Schema.boolean().default(false).description('停止时删除实例 home/soma；默认 false，显式开启才删'),
}) : undefined

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

const INSTANCE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/

// 单实例上限（涵儿 2026-12-03 定）：这个插件只保留「一个」DSH web 端。
// 已有活着的实例时，按钮只会打开它，不再新建——避免多点几下就多出几个 195MB 的进程。
const DEFAULT_INSTANCE_NAME = 'default'

/** 模块级日志：导出的函数（launchInstance 等）没有 ctx.logger，用这个，别引用 apply 里的 log。 */
function moduleLog(m) {
  try {
    console.warn('[dsh-instance-launcher] ' + m)
  } catch {
    /* 没有 console 就算了 */
  }
}

// ── 空闲自动关（涵儿 2026-12-03 定：没用就自动关，别白占内存）──────────────
// 判断「有人在用」的方式：那个实例端口上还有没有 ESTABLISHED 连接。
// 页面开着 → 浏览器和 DSH web 之间一直有连接；页面关了 → 连接断开、计数回 0。
// 连续 IDLE_MINUTES 分钟 0 连接就停掉它（只杀 registry 里记录过的 PID）。
const IDLE_MINUTES = (() => {
  const raw = Number(process.env.DSH_INSTANCE_IDLE_MIN)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 30
})()

/** 实例名 → 本轮「开始空闲」的时间戳（毫秒）。有连接就删掉。 */
const idleSince = new Map()
/** 实例名 → 最后一次看到它有连接的时间（用来决定保哪个）。 */
const lastSeen = new Map()

const execFileAsync = promisify(execFile)

/** 数一下这个端口上还有几条 ESTABLISHED；探测失败返回 -1（不拿失败当空闲）。 */
export async function countEstablished(port) {
  try {
    const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 8000 })
    let n = 0
    for (const line of String(stdout).split(/\r?\n/)) {
      if (!line.includes('ESTABLISHED')) continue
      const cols = line.trim().split(/\s+/)
      const local = cols[1] || ''
      if (local.endsWith(':' + port)) n += 1
    }
    return n
  } catch {
    return -1
  }
}

/**
 * 扫一遍：把「多出来的」实例按空闲时间清掉，**保底留一个**。
 *
 * 规则（涵儿 2026-12-03 定：只保留一个，至少保留最后在用的那个，别全关）：
 *   · 只有 0 或 1 个活实例 → 什么都不做（绝不把唯一在用的关掉）
 *   · 有多个 → 保留「最近有连接」的那个（没有就留最后启动的），其余连续 idleMinutes 分钟
 *     没有连接才停掉
 * 导出便于测试；正常由 apply 里的定时器调用。
 */
export async function sweepIdle(config = {}, idleMinutes = IDLE_MINUTES, now = Date.now()) {
  const stopped = []
  const live = await findLiveInstances(config)
  const liveNames = new Set(live.map((i) => i.name))
  for (const nm of [...idleSince.keys()]) if (!liveNames.has(nm)) idleSince.delete(nm)
  for (const nm of [...lastSeen.keys()]) if (!liveNames.has(nm)) lastSeen.delete(nm)

  // 保底：剩一个（或没有）就不动它
  if (live.length <= 1) return stopped

  const probe = []
  for (const inst of live) probe.push({ inst, conns: await countEstablished(inst.port) })

  // 有连接的都算「还在用」：刷新最后活跃时间
  for (const { inst, conns } of probe) {
    if (conns > 0) {
      lastSeen.set(inst.name, now)
      idleSince.delete(inst.name)
    }
  }

  // 保住「最后在用的那个」：先看最后有连接的时间，再看启动时间
  const score = (inst) => lastSeen.get(inst.name) ?? Date.parse(inst.startedAt || '') ?? 0
  let keep = probe[0].inst
  for (const { inst } of probe) if (score(inst) >= score(keep)) keep = inst

  for (const { inst, conns } of probe) {
    if (inst.name === keep.name) continue
    if (conns > 0) continue // 还有连接：不算空闲
    if (!idleSince.has(inst.name)) {
      idleSince.set(inst.name, now)
      continue
    }
    if (now - idleSince.get(inst.name) >= idleMinutes * 60000) {
      try {
        await stopInstance(inst.name, config)
        idleSince.delete(inst.name)
        lastSeen.delete(inst.name)
        stopped.push(inst.name)
        moduleLog(`多余实例 ${inst.name} 已空闲 ${idleMinutes} 分钟，自动停掉（保留 ${keep.name}）`)
      } catch (e) {
        moduleLog(`自动停止 ${inst.name} 失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  return stopped
}

/** 给面板/工具看的空闲信息。 */
function idleInfo(name, idleMinutes) {
  if (!idleMinutes || !idleSince.has(name)) return null
  const mins = Math.floor((Date.now() - idleSince.get(name)) / 60000)
  return { idleMinutes: mins, autoStopIn: Math.max(0, idleMinutes - mins) }
}

// 会话期内的一次性客户端凭据：每次宿主启动重新生成，注入到 boot HTML，
// 由本插件的 client 读出后随请求发送（详见 mountRoutes 里的 clientGuard）。
const CLIENT_TOKEN = randomBytes(32).toString('hex')

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export function instancesRoot(config = {}) {
  return process.env.DSH_INSTANCE_ROOT || config.instancesRoot || join(dshHome(), 'dsh-instances')
}

/**
 * 当前这个 DSH 的家目录。
 * 实例根挂在它下面，而不是写死 ~/dsh-instances —— 否则两个 DSH（不同 DSH_HOME）
 * 会共用同一个 instances.json，互相看见、甚至互相停掉对方的实例。
 * 显式设 DSH_INSTANCE_ROOT 仍可覆盖（测试/特殊布置用）。
 */
function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function registryPath(config = {}) {
  return join(instancesRoot(config), 'instances.json')
}

function readRegistry(config = {}) {
  try {
    return JSON.parse(readFileSync(registryPath(config), 'utf8'))
  } catch {
    return {}
  }
}

function writeRegistry(reg, config = {}) {
  const root = instancesRoot(config)
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(registryPath(config), JSON.stringify(reg, null, 2))
}

function cliPathFor(exe) {
  return join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
}

/** 在 19000-19999 里找一个能绑定的端口 */
function findFreePort(start = 19000, end = 19999) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      if (p > end) return resolve(null)
      const srv = net.createServer()
      srv.once('error', () => tryPort(p + 1))
      srv.listen(p, '127.0.0.1', () => {
        const port = srv.address()?.port ?? p
        srv.close(() => resolve(port))
      })
    }
    tryPort(start)
  })
}

/** 端口是否还在听（用来判断实例是不是还活着） */
function isPortListening(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(true)) // EADDRINUSE = 有人占着 = 活着
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(false)))
  })
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 找 Chrome（Program Files 优先，再试用户目录） */
function chromePath() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]
  for (const c of candidates) {
    try {
      if (c && existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return null
}

/**
 * 用 Chrome 打开一个 URL（detached：不随宿主退出）。
 * 找不到 Chrome 时返回 false，调用方决定怎么提示。
 */
function openInChrome(url) {
  const chrome = chromePath()
  if (!chrome || !url) return false
  try {
    const child = spawn(chrome, ['--no-first-run', '--no-default-browser-check', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * 找出所有「真的活着」的实例：进程在 + 端口在听 + 有 url。
 * 单实例上限下，正常情况下最多一个；历史遗留可能多于一个，由调用方清掉多余的。
 */
async function findLiveInstances(config = {}) {
  const registry = readRegistry(config)
  const live = []
  for (const [nm, r] of Object.entries(registry)) {
    if (!r || !r.pid || !r.url) continue
    if (!processAlive(r.pid)) continue
    if (r.port && !(await isPortListening(r.port))) continue
    live.push({
      name: nm,
      pid: r.pid,
      port: r.port,
      url: r.url,
      home: r.home,
      soma: r.soma,
      dir: r.dir,
      startedAt: r.startedAt,
    })
  }
  return live
}

/**
 * 拉起一个隔离实例。
 * 导出以便在没有 DSH 宿主的情况下直接测试。
 * 会先把 registry 写成 starting，成功后改成 running；抛错时由调用方标 failed。
 *
 * 单实例上限：已经有一个活着的实例时直接复用它（opts.open !== false 就再打开一次），
 * 不再新建；历史遗留的多余实例会被顺手停掉。
 */
export async function launchInstance(opts = {}, config = {}) {
  const liveList = await findLiveInstances(config)
  if (liveList.length > 0) {
    const keep = liveList[0]
    for (const extra of liveList.slice(1)) {
      try {
        await stopInstance(extra.name, config)
        moduleLog(`单实例上限：停掉多余的实例 ${extra.name}`)
      } catch (e) {
        moduleLog(`单实例上限：停不掉 ${extra.name}：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const openedInChrome = opts.open === false ? false : openInChrome(keep.url)
    return { ...keep, openedInChrome, reused: true }
  }

  const nm = String(opts.name ?? '').trim() || DEFAULT_INSTANCE_NAME
  if (!INSTANCE_NAME_RE.test(nm)) {
    throw new Error('实例名只能使用字母、数字、下划线、连字符，长度 1-32')
  }

  const root = instancesRoot(config)
  const dir = join(root, nm)
  const home = join(dir, 'home')
  const somaDir = join(dir, 'soma')
  mkdirSync(home, { recursive: true })
  mkdirSync(somaDir, { recursive: true })

  // 安全（砚 2026-12-03）：exe 固定为 DSH 自身入口，不接受请求参数或环境变量传入
  // 自定义可执行文件路径；传给子进程的 CLI 参数是固定白名单数组，不做原始参数直通。
  const exe = process.execPath
  if (!existsSync(exe)) throw new Error('找不到 DSH 可执行文件：' + exe)
  // 注意：cli.js 在 app.asar 里，纯 node 的 existsSync 看不到、但 exe 自己能读。
  const cli = cliPathFor(exe)

  const port = Number(opts.port) || (await findFreePort())
  if (!port) throw new Error('19000-19999 里没有空闲端口')
  if (await isPortListening(port)) throw new Error(`端口 ${port} 已被占用`)

  const outFile = join(dir, 'web-url.txt')
  const errFile = join(dir, 'web-err.txt')

  // 先登记 starting，client 轮询能看到
  const startReg = readRegistry(config)
  startReg[nm] = {
    name: nm,
    status: 'starting',
    pid: null,
    port,
    url: null,
    home,
    soma: somaDir,
    dir,
    startedAt: new Date().toISOString(),
  }
  writeRegistry(startReg, config)

  const outFd = openSync(outFile, 'w')
  const errFd = openSync(errFile, 'w')

  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_SOMA_DIR: somaDir,
  }

  const child = spawn(
    exe,
    ['--expose-internals', cli, '--profile', 'web', '--port', String(port), '--no-open'],
    { env, detached: true, stdio: ['ignore', outFd, errFd], windowsHide: true },
  )
  child.unref()
  closeSync(outFd)
  closeSync(errFd)
  if (!child.pid) {
    throw new Error('启动失败：spawn 没拿到 pid（检查 exe / cli 路径）；错误日志：' + errFile)
  }

  // 等 token：最长 120 秒，每 1.5 秒看一次文件
  let url = null
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    await sleep(1500)
    try {
      const m = readFileSync(outFile, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)
      if (m) {
        url = m[0]
        break
      }
    } catch {
      /* 文件还没写出来，继续等 */
    }
    if (!processAlive(child.pid)) break
  }

  const registry = readRegistry(config)
  registry[nm] = {
    name: nm,
    status: url ? 'running' : 'failed',
    pid: child.pid,
    port,
    url,
    home,
    soma: somaDir,
    dir,
    startedAt: registry[nm]?.startedAt || new Date().toISOString(),
    error: url ? undefined : '120 秒内没拿到 token，看 ' + errFile,
  }
  writeRegistry(registry, config)

  if (!url) {
    if (!processAlive(child.pid)) {
      throw new Error(`实例 ${nm} 启动失败（进程已退出），看错误日志：${errFile}`)
    }
    throw new Error(`实例 ${nm} 进程在（pid ${child.pid}, port ${port}），但 120 秒内没拿到 token；看 ${errFile} 和 ${outFile}`)
  }

  // 默认用 Chrome 打开（涵儿要的「一键拉起新 Chrome 的 DSH web 端」）
  const openedInChrome = opts.open === false ? false : openInChrome(url)

  return { name: nm, pid: child.pid, port, url, home, soma: somaDir, dir, openedInChrome }
}

/** 行配置优先，环境变量 DSH_INSTANCE_IDLE_MIN 仍可压过它（0 = 关闭）。 */
function idleMinutesFor(config = {}) {
  const envRaw = process.env.DSH_INSTANCE_IDLE_MIN
  if (envRaw !== undefined && envRaw !== '') return IDLE_MINUTES
  const v = Number(config.idleMinutes)
  return Number.isFinite(v) && v >= 0 ? v : IDLE_MINUTES
}

export function listInstances(config = {}) {
  const registry = readRegistry(config)
  const idleMinutes = idleMinutesFor(config)
  const rows = []
  for (const [nm, r] of Object.entries(registry)) {
    rows.push({
      name: nm,
      status: r.status || 'unknown',
      pid: r.pid ?? null,
      port: r.port ?? null,
      url: r.url ?? null,
      alive: r.pid ? processAlive(r.pid) : false,
      startedAt: r.startedAt,
      error: r.error,
      idle: idleInfo(nm, idleMinutes),
      autoStopMinutes: idleMinutes,
    })
  }
  return rows
}

export async function stopInstance(nm, config = {}, opts = {}) {
  const registry = readRegistry(config)
  const r = registry[nm]
  if (!r) throw new Error('没有这个实例：' + nm)
  let killed = false
  try {
    if (r.pid) {
      process.kill(r.pid)
      killed = true
    }
  } catch {
    killed = false
  }

  // 默认保留目录；只有显式 purge:true（或行配置 purgeOnStop:true）才删。
  const purge = opts.purge === true || (opts.purge === undefined && config.purgeOnStop === true)
  let purged = false
  let purgeError = ''
  if (purge) {
    const rootAbs = resolve(instancesRoot(config))
    const dirAbs = resolve(String(r.dir || ''))
    let rootReal = rootAbs
    let dirReal = dirAbs
    try { rootReal = realpathSync.native(rootAbs) } catch { /* root 可能还没建 */ }
    try { dirReal = realpathSync.native(dirAbs) } catch { /* 目录可能已不在 */ }
    const expectedReal = (() => {
      try { return realpathSync.native(join(rootAbs, nm)) } catch { return join(rootAbs, nm) }
    })()
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
    const rootN = norm(rootReal)
    const dirN = norm(dirReal)
    const expectedN = norm(expectedReal)
    // 先解析 junction/symlink，再比真实路径；同时要求就是 <root>/<name>，不接受 registry 里塞别的目录。
    const inside = dirN.startsWith(rootN + sep) && dirN !== rootN
    const exact = dirN === expectedN
    if (!inside || !exact) {
      purgeError = '拒绝删除：实例目录解析后不在 <instancesRoot>/<name>（' + dirReal + '）'
    } else {
      // Windows 上子进程可能还握着文件；短重试，不静默吞掉失败。
      for (let i = 0; i < 5; i += 1) {
        try {
          rmSync(dirReal, { recursive: true, force: true })
          purged = true
          purgeError = ''
          break
        } catch (e) {
          purgeError = e instanceof Error ? e.message : String(e)
          await sleep(250)
        }
      }
    }
  }

  delete registry[nm]
  writeRegistry(registry, config)
  return { name: nm, pid: r.pid, killed, purged, purgeError }
}

export function apply(ctx, config = {}) {
  const log = (m) => {
    try {
      ctx.logger?.info?.(`[instance-launcher] ${m}`)
    } catch {
      /* 日志失败不许拖垮 */
    }
  }

  const disposers = []

  const tools = [
    {
      name: 'instance_launch',
      description:
        '拉起（或复用）那一个隔离的 DSH web 实例：独立 DSH_HOME、独立 DSH_SOMA_DIR、自动分配 19000+ 端口，返回带 token 的地址。单实例上限——已有活着的实例时直接复用并打开它，不再新建。服务进程脱离宿主，宿主重启不影响它。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '实例名（默认 default）；单实例上限下，已有活实例时这个参数会被忽略' },
          port: { type: 'number', description: '指定端口（默认 19000-19999 自动找空闲）' },
        },
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const r = await launchInstance(args, config)
          log(`实例 ${r.name} ${r.reused ? '已在运行，复用' : '已启动'} pid=${r.pid} port=${r.port}`)
          return {
            text: [
              r.reused ? `实例已在运行，直接复用：${r.name}` : `实例已启动：${r.name}`,
              `地址：${r.url}`,
              `DSH_HOME：${r.home}`,
              `DSH_SOMA_DIR：${r.soma}`,
              `进程：${r.pid}（脱离宿主，宿主重启不影响）`,
            ].join('\n'),
          }
        } catch (e) {
          return { text: '启动失败：' + (e instanceof Error ? e.message : String(e)) }
        }
      },
      presentCall: () => ({ card: 'generic', title: 'DSH 实例', kind: 'other' }),
    },
    {
      name: 'instance_list',
      description: '列出由本插件拉起的所有 DSH web 实例（名称、端口、地址、状态）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute() {
        try {
          const rows = listInstances(config)
          if (!rows.length) return { text: '还没有拉起过实例。' }
          return {
            text: rows
              .map(
                (r) =>
                  `${r.alive ? '●' : '○'} ${r.name} · ${r.status} · 端口 ${r.port} · pid ${r.pid}${r.error ? '\n  错误：' + r.error : ''}\n  ${r.url || '（无地址）'}`,
              )
              .join('\n'),
          }
        } catch (e) {
          return { text: '读取失败：' + (e instanceof Error ? e.message : String(e)) }
        }
      },
      presentCall: () => ({ card: 'generic', title: 'DSH 实例列表', kind: 'other' }),
    },
    {
      name: 'instance_stop',
      description: '停止一个由本插件拉起的 DSH web 实例（只杀自己记录过的进程）。默认保留实例目录；只有 purge=true 才删除。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '实例名' },
          purge: { type: 'boolean', description: '删除实例目录（默认 false = 保留）' },
        },
        required: ['name'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const r = await stopInstance(String(args.name ?? ''), config, { purge: args.purge === true })
          const tail = r.purged ? '，目录已删除' : (r.purgeError ? '，目录未删：' + r.purgeError : '，目录保留')
          return { text: `已停止 ${r.name}（pid ${r.pid}${r.killed ? '' : '，进程本来就不在了'}）${tail}` }
        } catch (e) {
          return { text: '停止失败：' + (e instanceof Error ? e.message : String(e)) }
        }
      },
      presentCall: () => ({ card: 'generic', title: 'DSH 实例', kind: 'other' }),
    },
  ]

  // 照破妄的写法：webServer 常常还没上桌，先 ctx.get，拿不到就 ctx.inject 等它。
  const send = (res, data, status = 200) => {
    try {
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(data))
    } catch {
      /* 连接已断就算了 */
    }
  }
  const deny = (res, msg, status) => send(res, { ok: false, error: msg }, status)

  const mountRoutes = (server) => {
    const ds = []
    if (typeof server?.register !== 'function') return ds

    // 安全（砚 2026-12-03 第 6 点）：DSH 的自定义注册路由实测不走内置 token 鉴权
    // （无 cookie 访问也 200）。所以这里自己发一个会话期内随机的一次性凭据：
    //   · 每次宿主进程启动重新生成（32 字节随机，无法预测、无法复用旧值）
    //   · 通过 webServer.tapIndex 注入到 index.html 的 boot 全局里
    //     —— 而 index.html 本身受 DSH 会话保护（无 cookie 是 401），
    //        所以能拿到凭据的只有「已通过 DSH 会话认证的页面」。
    //   · 三条路由校验该凭据，缺/错 → 401（curl、盲扫脚本、回环内其他程序默认拿不到）
    //   · 路由只由 DSH 的 webServer 暴露在 127.0.0.1 回环上
    //   · 名字白名单、exe 不可传、CLI 参数固定白名单（不做原始参数直通）
    const clientGuard = (req, res) => {
      const got = String(req?.headers?.['x-instance-token'] ?? '')
      // 定长比较，避免长度/前缀差异被用来逐字节猜
      const want = CLIENT_TOKEN
      if (got.length !== want.length) {
        deny(res, 'missing or stale client token: reload the page', 401)
        return false
      }
      let diff = 0
      for (let i = 0; i < want.length; i += 1) diff |= got.charCodeAt(i) ^ want.charCodeAt(i)
      if (diff !== 0) {
        deny(res, 'missing or stale client token: reload the page', 401)
        return false
      }
      return true
    }

    // 把凭据注入 boot HTML。tapIndex 是 webServer 的公开扩展点；
    // 拿不到（版本差异/被别家 fallback 接管）就只保留「回环 + 白名单」这层，
    // 并在日志里明说，不静默降级。
    if (typeof server.tapIndex === 'function') {
      const boot = `<script>globalThis.__INSTANCE_LAUNCHER_TOKEN__=${JSON.stringify(CLIENT_TOKEN)}<\/script>`
      const tap = (html) => {
        const at = html.search(/<\/head>/i)
        return at === -1 ? boot + html : html.slice(0, at) + boot + html.slice(at)
      }
      const disposeTap = server.tapIndex(tap)
      if (typeof disposeTap === 'function') ds.push(disposeTap)
    } else {
      log('webserver 没有 tapIndex：客户端凭据无法注入，接口将拒绝所有请求（不静默降级）')
    }

    ds.push(
      server.register({
        kind: 'exact',
        path: '/__instance/list',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 'method not allowed', 405)
          try {
            return send(res, { ok: true, rows: listInstances(config) })
          } catch (e) {
            return deny(res, String(e?.message ?? e), 500)
          }
        },
      }),
    )

    ds.push(
      server.register({
        kind: 'exact',
        path: '/__instance/launch',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'POST') return deny(res, 'method not allowed', 405)
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const nm = String(url.searchParams.get('name') ?? '').trim() || 'inst-' + Date.now().toString(36)
            if (!INSTANCE_NAME_RE.test(nm)) {
              return deny(res, '实例名只能使用字母、数字、下划线、连字符，长度 1-32', 400)
            }
            // 先响应，再后台启动；client 轮询 list 看状态
            send(res, { ok: true, name: nm, pending: true })
            void launchInstance({ name: nm }, config)
              .then(() => log(`实例 ${nm} 已启动`))
              .catch((e) => {
                log(`实例 ${nm} 启动失败：${e instanceof Error ? e.message : String(e)}`)
                const r = readRegistry(config)
                if (r[nm]) {
                  r[nm].status = 'failed'
                  r[nm].error = String(e instanceof Error ? e.message : e)
                  writeRegistry(r, config)
                }
              })
            return
          } catch (e) {
            return deny(res, String(e?.message ?? e), 500)
          }
        },
      }),
    )

    ds.push(
      server.register({
        kind: 'exact',
        path: '/__instance/stop',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'POST') return deny(res, 'method not allowed', 405)
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const nm = String(url.searchParams.get('name') ?? '').trim()
            const purge = url.searchParams.get('purge') === '1'
            const r = await stopInstance(nm, config, { purge })
            return send(res, { ok: true, ...r })
          } catch (e) {
            return deny(res, String(e?.message ?? e), 500)
          }
        },
      }),
    )

    return ds
  }

  // 空闲自动关（涵儿 2026-12-03 定：没用就自动关，别白占内存）。
  // 每 60 秒扫一次：实例端口上连续 IDLE_MINUTES 分钟没有 ESTABLISHED 连接 → 停掉。
  // 设 DSH_INSTANCE_IDLE_MIN=0 可关掉这个行为。
  const idleMinutes = idleMinutesFor(config)
  if (idleMinutes > 0) {
    const idleTimer = setInterval(() => {
      void sweepIdle(config, idleMinutes).catch((e) =>
        log('空闲扫描失败：' + (e instanceof Error ? e.message : String(e))),
      )
    }, 60000)
    idleTimer.unref?.()
    ctx.effect(() => () => clearInterval(idleTimer))
    log(`空闲自动关已启用：${idleMinutes} 分钟没有连接就停掉实例`)
  }

  // 升级提示（砚 2026-12-03 建议）：0.3.8 起实例根不再用旧的写死路径。
  // 旧目录里的实例本来就不再受管，这里明说一句，别让人以为它们“消失了”。
  try {
    const legacy = join(homedir(), 'dsh-instances')
    const now = instancesRoot(config)
    if (!process.env.DSH_INSTANCE_ROOT && legacy !== now && existsSync(legacy)) {
      log(`Notice: 实例根已改为 ${now}；旧的 ${legacy} 不再使用，遗留实例不受本插件管理，需要的话手动清理`)
    }
  } catch {
    /* 提示失败不影响主流程 */
  }

  ctx.effect(() => {
    for (const t of tools) {
      const dispose = ctx.tools.register(t)
      if (typeof dispose === 'function') disposers.push(dispose)
    }

    const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (early) {
      for (const d of mountRoutes(early)) if (typeof d === 'function') disposers.push(d)
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx) => {
        const late = typeof webCtx.get === 'function' ? webCtx.get('webServer') : webCtx.webServer
        if (late) {
          for (const d of mountRoutes(late)) if (typeof d === 'function') disposers.push(d)
        }
      })
    }

    return () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* ignore */
        }
      }
    }
  })
}
