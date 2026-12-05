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
//   · token 从 <dir>/web-url.txt 读；文件被占时退到 web-out-<时间戳>.txt，
//     拿不到就报错并带上日志尾巴，不假装成功

import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes, createHash } from 'node:crypto'
import { openSync, closeSync, mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, rmSync, realpathSync, readdirSync, statSync } from 'node:fs'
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

/**
 * 这台 DSH 的身份：由 exe 路径派生。
 * 同一份安装重启后不变（旧实例还能认领回来）；多份安装（主 DSH / 测试版）互不相同，
 * 共用同一个 DSH_HOME 时也不会把对方的实例当成自己的。测试可用 DSH_INSTANCE_HOST_ID 覆盖。
 */
const HOST_ID = (() => {
  const forced = process.env.DSH_INSTANCE_HOST_ID
  if (forced) return String(forced).slice(0, 32)
  try {
    return createHash('sha256').update(String(process.execPath).toLowerCase()).digest('hex').slice(0, 12)
  } catch {
    return 'unknown'
  }
})()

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
  const score = (inst) => lastSeen.get(inst.name) ?? (Date.parse(inst.startedAt || '') || 0)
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
  const p = registryPath(config)
  registryReadFailed = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return normalizeRegistry(JSON.parse(readFileSync(p, 'utf8')))
    } catch (e) {
      if (!existsSync(p)) return {}
      // 存在但读不懂：可能是另一台宿主正在换写（或换写中断）。等 60ms 再读一次。
      if (attempt === 0) sleepSync(60)
    }
  }
  // 二次都失败：当空表继续会诱发「看不见活实例 → 再起一个 → 覆盖对方条目」，
  // 所以记下这次失败，写回时拒绝覆盖（见 writeRegistry）。
  registryReadFailed = true
  return {}
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 不支持就跳过等待 */
  }
}

let registryReadFailed = false

function writeRegistry(reg, config = {}) {
  const root = instancesRoot(config)
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  const target = registryPath(config)
  if (registryReadFailed && existsSync(target)) {
    throw new Error(`instances.json 解析失败，拒绝回写（防止覆盖另一台宿主的条目）：${target}`)
  }
  // 先写临时文件再 rename：另一台宿主读到的要么是旧整份、要么是新整份，不会读到半截。
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(reg, null, 2))
  try {
    renameSync(tmp, target)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清不掉临时文件不影响主流程 */
    }
    throw e
  }
}

/** 去掉 URL 里的 token：registry 不存凭据，打开时再从 web-url.txt 现读。 */
export function stripTokenFromUrl(u) {
  if (!u) return u
  const s = String(u)
  if (!/[?&]token=/i.test(s)) return s
  try {
    const parsed = new URL(s)
    parsed.searchParams.delete('token')
    return parsed.toString()
  } catch {
    // 不是合法 URL：退回正则，至少别把 token 留在里面
    return s.replace(/([?&])token=[^&\s]*/i, '').replace(/[?&]$/, '')
  }
}

/** registry 里旧条目可能带 token：读到就地剥掉，下一次写回就干净了。 */
function normalizeRegistry(reg) {
  for (const r of Object.values(reg || {})) {
    if (r && typeof r.url === 'string') r.url = stripTokenFromUrl(r.url)
  }
  return reg
}

/** 打开一个实例要用的带 token 地址：token 从实例目录里的 web-url.txt 现读。 */
function openUrlFor(r) {
  if (!r) return null
  const base = stripTokenFromUrl(r.url) || (r.port ? `http://127.0.0.1:${r.port}/` : '')
  if (!base) return null
  const candidates = [r.outFile, r.dir ? join(r.dir, 'web-url.txt') : null].filter(Boolean)
  for (const f of candidates) {
    try {
      const m = readFileSync(f, 'utf8').match(/token=([^&\s"'<>]+)/)
      if (m) return base + (base.includes('?') ? '&' : '?') + 'token=' + m[1]
    } catch {
      /* 换下一个候选 */
    }
  }
  return base
}

/** 读文件最后 n 行（日志尾巴）。 */
function tailLines(file, n = 20) {
  try {
    const text = readFileSync(file, 'utf8')
    return text.split(/\r?\n/).filter((x) => x !== '').slice(-n)
  } catch {
    return []
  }
}

function cliPathFor(exe) {
  return join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
}

/** 上次成功用的端口：下次优先试它，起得快一点。 */
function readLastPort(config = {}) {
  try {
    const n = Number(readFileSync(join(instancesRoot(config), 'last-port.txt'), 'utf8'))
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function writeLastPort(port, config = {}) {
  try {
    const root = instancesRoot(config)
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'last-port.txt'), String(port))
  } catch {
    /* 记不住不致命 */
  }
}

/** 在 19000-19999 里找一个能绑定的端口；优先上次的，其余随机起点，避免每次从 19000 顺序试。 */
function findFreePort(start = 19000, end = 19999, prefer = null) {
  return new Promise((resolve) => {
    const span = end - start + 1
    const seq = []
    if (Number.isInteger(prefer) && prefer >= start && prefer <= end) seq.push(prefer)
    const offset = Math.floor(Math.random() * span)
    for (let i = 0; i < span; i += 1) {
      const p = start + ((offset + i) % span)
      if (!seq.includes(p)) seq.push(p)
    }
    const tryAt = (i) => {
      if (i >= seq.length) return resolve(null)
      const p = seq[i]
      const srv = net.createServer()
      srv.once('error', () => {
        try {
          srv.close()
        } catch {
          /* 已经关了 */
        }
        tryAt(i + 1)
      })
      srv.listen(p, '127.0.0.1', () => {
        const port = srv.address()?.port ?? p
        srv.close(() => resolve(port))
      })
    }
    tryAt(0)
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
  } catch (e) {
    // EPERM/EACCES = 进程在，只是没权限发信号；ESRCH 才是真没了。
    return !!(e && (e.code === 'EPERM' || e.code === 'EACCES'))
  }
}

/**
 * 这个地址真的能服务吗：带 token 请求一次，2xx/3xx 才算。
 * 只证明「pid 存在」不够——Windows 上 pid 会被重用；只证明「端口在听」也不够——
 * 那个端口可能是别的进程。启动后、复用前都用它验一次。
 */
export async function tokenWorks(url, timeoutMs = 2500) {
  if (!url || typeof fetch !== 'function') return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'manual' })
    const ok = res.status >= 200 && res.status < 400
    try {
      await res.body?.cancel()
    } catch {
      /* 连接已经断了就算了 */
    }
    return ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 读文件尾巴（给错误信息用；不吞内容，只裁长度）。 */
function tailFile(file, max = 800) {
  try {
    const s = readFileSync(file, 'utf8').trim()
    return s.length > max ? s.slice(-max) : s
  } catch {
    return ''
  }
}

/** 失败时带上 err 的尾巴，而不是只丢一句「看 web-err.txt」。 */
function describeTail(file, max = 800) {
  const t = tailFile(file, max)
  return t ? `\n错误输出：\n${t}` : `\n错误日志：${file}`
}

/** 时间戳日志只留最近几对，别让实例目录堆满（砚 2026-12-05 提醒）。 */
function pruneRunLogs(dir, keep = 10) {
  try {
    for (const prefix of ['web-out-', 'web-err-']) {
      const files = readdirSync(dir)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.txt'))
        .map((f) => join(dir, f))
      if (files.length <= keep) continue
      files.sort((a, b) => {
        try {
          return statSync(b).mtimeMs - statSync(a).mtimeMs
        } catch {
          return 0
        }
      })
      for (const f of files.slice(keep)) {
        try {
          rmSync(f)
        } catch {
          /* 删不掉就算了，不耽误启动 */
        }
      }
    }
  } catch {
    /* 清不掉不影响启动 */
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
async function findLiveInstances(config = {}, { verify = false } = {}) {
  const registry = readRegistry(config)
  const live = []
  for (const [nm, r] of Object.entries(registry)) {
    if (!r || !r.pid || !r.url) continue
    if (r.hostId && r.hostId !== HOST_ID) continue
    if (!processAlive(r.pid)) continue
    if (r.port && !(await isPortListening(r.port))) continue
    // 复用前再确认一次页面真的能服务：pid 会被系统重用，端口也可能被别的进程占着。
    // 实例主线程忙（建索引/大文件）时单次请求可能超时，给两次机会，避免把活实例误判成死的。
    if (verify) {
      const checkUrl = openUrlFor(r)
      let ok = checkUrl ? await tokenWorks(checkUrl, 3500) : false
      if (!ok) {
        await sleep(700)
        ok = checkUrl ? await tokenWorks(checkUrl, 3500) : false
      }
      if (!ok) continue
    }
    live.push({
      name: nm,
      pid: r.pid,
      port: r.port,
      url: r.url,
      openUrl: openUrlFor(r),
      home: r.home,
      soma: r.soma,
      dir: r.dir,
      outFile: r.outFile,
      errFile: r.errFile,
      startedAt: r.startedAt,
    })
  }
  return live
}

/**
 * 进程在、端口在听、但页面没响应的实例：不能当死的直接再起一个（会变孤儿 + 双份内存），
 * 也不能当活的复用（页面大概率打不开）。让调用方先停下来确认。
 */
async function findUnresponsive(config = {}) {
  const registry = readRegistry(config)
  const out = []
  for (const [nm, r] of Object.entries(registry)) {
    if (!r || !r.pid || !r.url || r.status === 'failed') continue
    if (r.hostId && r.hostId !== HOST_ID) continue
    if (!processAlive(r.pid)) continue
    if (!(r.port && (await isPortListening(r.port)))) continue
    if (await tokenWorks(openUrlFor(r), 3500)) continue
    out.push({ name: nm, pid: r.pid, port: r.port, url: r.url })
  }
  return out
}

/**
 * 拉起一个隔离实例。
 * 导出以便在没有 DSH 宿主的情况下直接测试。
 * 会先把 registry 写成 starting，成功后改成 running；抛错时由调用方标 failed。
 *
 * 单实例上限：已经有一个活着的实例时直接复用它（opts.open !== false 就再打开一次），
 * 不再新建；历史遗留的多余实例会被顺手停掉。
 */
/** 同一时刻只允许一个 launch 在跑：面板连点 / 工具+面板同时触发时串行化。 */
let launchChain = Promise.resolve()
/** 排队上限：连点不再无限堆 120 秒的启动尝试。 */
const LAUNCH_QUEUE_MAX = 3
/** 失败后冷却：一次瞬时失败（端口竞争等）先歇 1.5 秒再试下一发。 */
const LAUNCH_FAIL_COOLDOWN_MS = 1500
let launchPending = 0
let cooldownUntil = 0
/** 同一个 name 的在飞 launch：连点共享同一个 promise。 */
const launchInflight = new Map()

export function launchInstance(opts = {}, config = {}) {
  const nmKey = String(opts.name ?? '').trim() || DEFAULT_INSTANCE_NAME
  // 同一个 name 连点：共享同一个 promise，不再排队 3 个 120 秒的尝试
  if (launchInflight.has(nmKey)) return launchInflight.get(nmKey)
  if (launchPending >= LAUNCH_QUEUE_MAX) {
    return Promise.reject(new Error(`启动队列已满（最多 ${LAUNCH_QUEUE_MAX} 个在排），稍后再试`))
  }
  launchPending += 1
  const run = launchChain.then(
    () => runQueuedLaunch(opts, config),
    () => runQueuedLaunch(opts, config),
  )
  launchChain = run.then(
    () => undefined,
    () => undefined,
  )
  launchInflight.set(nmKey, run)
  const cleanup = () => {
    if (launchInflight.get(nmKey) === run) launchInflight.delete(nmKey)
  }
  run.then(cleanup, cleanup)
  return run
}

async function runQueuedLaunch(opts, config) {
  try {
    const wait = cooldownUntil - Date.now()
    if (wait > 0) await sleep(wait)
    const res = await launchInstanceNow(opts, config)
    cooldownUntil = 0
    return res
  } catch (e) {
    cooldownUntil = Date.now() + LAUNCH_FAIL_COOLDOWN_MS
    throw e
  } finally {
    launchPending -= 1
  }
}

async function launchInstanceNow(opts = {}, config = {}) {
  const liveList = await findLiveInstances(config, { verify: true })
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
    const openedInChrome = opts.open === false ? false : openInChrome(keep.openUrl || openUrlFor(keep))
    return { ...keep, openedInChrome, reused: true }
  }

  // 有「进程在、端口在、页面不应答」的实例时，不再起第二个：先停再拉，避免孤儿进程。
  const stuck = await findUnresponsive(config)
  if (stuck.length > 0) {
    const s = stuck[0]
    throw new Error(
      `实例 ${s.name} 进程在（pid ${s.pid}, port ${s.port}）但页面没响应；先「停止」再拉起，避免出现两个实例（也可能是 token 文件缺失，可先在面板点「打开」试试）`,
    )
  }

  const nm = String(opts.name ?? '').trim() || DEFAULT_INSTANCE_NAME
  if (!INSTANCE_NAME_RE.test(nm)) {
    throw new Error('实例名只能使用字母、数字、下划线、连字符，长度 1-32')
  }

  // 同名条目属于另一台宿主时不要覆盖：两台 DSH 共用一个 DSH_HOME 时最常见的互踩
  const existingSameName = readRegistry(config)[nm]
  if (existingSameName && existingSameName.hostId && existingSameName.hostId !== HOST_ID) {
    throw new Error(`实例名 ${nm} 属于另一台 DSH 宿主；换一个 name 再拉起`)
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

  const port = Number(opts.port) || (await findFreePort(19000, 19999, readLastPort(config)))
  if (!port) throw new Error('19000-19999 里没有空闲端口')
  if (await isPortListening(port)) throw new Error(`端口 ${port} 已被占用`)

  const outFile = join(dir, 'web-url.txt')
  const errFile = join(dir, 'web-err.txt')

  // 先登记 starting，client 轮询能看到
  const startReg = readRegistry(config)
  startReg[nm] = {
    name: nm,
    hostId: HOST_ID,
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

  // 日志文件：固定名被占用/不可写时，退到带时间戳的文件名，不让 EBUSY 打断整个启动。
  pruneRunLogs(dir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let outPath = outFile
  let errPath = errFile
  let outFd = null
  let errFd = null
  for (const [o, e] of [
    [outFile, errFile],
    [join(dir, `web-out-${stamp}.txt`), join(dir, `web-err-${stamp}.txt`)],
  ]) {
    try {
      outFd = openSync(o, 'w')
      try {
        errFd = openSync(e, 'w')
      } catch (e2) {
        closeSync(outFd)
        outFd = null
        throw e2
      }
      outPath = o
      errPath = e
      break
    } catch (e) {
      moduleLog(`打开日志失败 ${o}：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (!outFd || !errFd) throw new Error('无法创建实例日志文件（被占用或不可写）：' + dir)

  const env = {
    ...process.env,
    // 2026-12-05 实测：不带这个变量，Electron 会当成桌面 GUI 启动（起窗口、不起 web 服务），
    // 然后插件白等 120 秒。dsh.cmd 里也是这么设的，这里必须显式补上。
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: home,
    DSH_SOMA_DIR: somaDir,
  }

  // spawn 同步失败抛异常；异步失败走 'error' 事件。没有监听器 = unhandled error，会带崩宿主。
  let spawnError = null
  let child = null
  try {
    child = spawn(
      exe,
      ['--expose-internals', cli, '--profile', 'web', '--port', String(port), '--no-open'],
      { env, detached: true, stdio: ['ignore', outFd, errFd], windowsHide: true },
    )
    child.on('error', (e) => {
      spawnError = e
    })
    child.unref()
  } catch (e) {
    spawnError = e
  } finally {
    closeSync(outFd)
    closeSync(errFd)
  }

  if (!child || !child.pid) {
    const msg = spawnError instanceof Error ? spawnError.message : 'spawn 没拿到 pid（检查 exe / cli 路径）'
    const failed = readRegistry(config)
    failed[nm] = {
      name: nm,
      hostId: HOST_ID,
      status: 'failed',
      pid: null,
      port,
      url: null,
      home,
      soma: somaDir,
      dir,
      startedAt: failed[nm]?.startedAt || new Date().toISOString(),
      outFile: outPath,
      errFile: errPath,
      error: '启动失败：' + msg + describeTail(errPath),
    }
    writeRegistry(failed, config)
    throw new Error(`实例 ${nm} 启动失败：` + msg + describeTail(errPath))
  }

  // 新进程可能复用了旧 pid：先清掉旧的内存缓存
  MEM_CACHE.delete(child.pid)

  // 等 token：最长 120 秒，每 0.5 秒看一次文件；子进程报错或退出就提前结束
  let url = null
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    await sleep(500)
    if (spawnError) break
    try {
      const m = readFileSync(outPath, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)
      if (m) {
        url = m[0]
        break
      }
    } catch {
      /* 文件还没写出来，继续等 */
    }
    if (!processAlive(child.pid)) break
  }

  // 有 token 不等于能服务：带 token 请求一次页面（端口被别人占着也能分辨出来），最多 15 秒
  if (url && !(await tokenWorks(url, 2500))) {
    const born = Date.now() + 15000
    while (Date.now() < born && !(await tokenWorks(url, 2500))) {
      if (!processAlive(child.pid)) break
      await sleep(500)
    }
    if (!(await tokenWorks(url, 2500))) {
      const why = processAlive(child.pid) ? '端口在但页面不应答' : '进程已退出'
      spawnError = spawnError || new Error(`token 已打印，但 ${port} ${why}`)
      url = null
    }
  }

  if (!url) {
    // 判失败前先把子进程收掉：别留一个「failed 但活着」的进程占端口
    try {
      process.kill(child.pid)
    } catch {
      /* 已经退了 */
    }
  }

  const registry = readRegistry(config)
  const publicUrl = url ? stripTokenFromUrl(url) : null
  registry[nm] = {
    name: nm,
    hostId: HOST_ID,
    status: url ? 'running' : 'failed',
    // failed 条目不再保留 pid：面板的「停止」不能拿一个可能被系统重用的 pid 去杀别人
    pid: url ? child.pid : null,
    failedPid: url ? undefined : child.pid,
    port,
    // registry 不存 token：只留 base URL，打开时从 outFile 现读（token 文件是 dsh 自己写的）
    url: publicUrl,
    home,
    soma: somaDir,
    dir,
    startedAt: registry[nm]?.startedAt || new Date().toISOString(),
    outFile: outPath,
    errFile: errPath,
    error: url
      ? undefined
      : '启动失败：' + (spawnError instanceof Error ? spawnError.message : '120 秒内没拿到 token') + describeTail(errPath),
  }
  try {
    writeRegistry(registry, config)
  } catch (e) {
    // 进程已经起来、token 也拿到了：写入失败不能悄悄吞，否则留下一个「看不见的孤儿」
    const detail = e instanceof Error ? e.message : String(e)
    if (!url) {
      throw new Error(`实例 ${nm} 启动失败（还没拿到 token，进程已收掉），而且 registry 写入也失败：${detail}`)
    }
    throw new Error(
      `实例 ${nm} 已经起来（pid ${child.pid}, port ${port}），但 registry 写入失败：` +
        `${detail}。先手动记下这组 pid/端口，修好 instances.json 再回来。`,
    )
  }

  if (!url) {
    throw new Error(
      `实例 ${nm} 启动失败：` +
        (spawnError instanceof Error ? spawnError.message : '120 秒内没拿到 token') +
        describeTail(errPath),
    )
  }

  writeLastPort(port, config)

  // 默认用 Chrome 打开（涵儿要的「一键拉起新 Chrome 的 DSH web 端」）
  const openedInChrome = opts.open === false ? false : openInChrome(url)

  return {
    name: nm,
    pid: child.pid,
    port,
    url: publicUrl,
    openUrl: url,
    home,
    soma: somaDir,
    dir,
    outFile: outPath,
    errFile: errPath,
    openedInChrome,
  }
}

/**
 * 清扫死实例：registry 里进程已经不在的条目，标成 failed（不删目录、不删记录）。
 * 启动时跑一次；不靠「用户点开面板才发现」。
 */
export async function sweepDead(config = {}, now = Date.now()) {
  const registry = readRegistry(config)
  let changed = 0
  for (const [, r] of Object.entries(registry)) {
    if (!r || !r.pid) continue
    if (r.status === 'failed') continue
    // 别的 DSH 宿主拉起的实例不归本宿主清扫
    if (r.hostId && r.hostId !== HOST_ID) continue
    if (processAlive(r.pid)) {
      // pid 可能被系统重用了：有端口的话再确认端口，端口不在听才判死
      if (!r.port) continue
      if (await isPortListening(r.port)) continue
    }
    r.status = 'failed'
    r.error = r.error || '进程已不在（pid ' + r.pid + '）'
    r.failedPid = r.pid
    r.pid = null
    r.diedAt = new Date(now).toISOString()
    changed += 1
  }
  if (changed) writeRegistry(registry, config)
  return changed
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
    const startedMs = Date.parse(String(r.startedAt || '')) || null
    rows.push({
      name: nm,
      status: r.status || 'unknown',
      pid: r.pid ?? null,
      port: r.port ?? null,
      url: r.url ?? null,
      alive: r.pid ? processAlive(r.pid) : false,
      hostId: r.hostId ?? null,
      foreign: Boolean(r.hostId && r.hostId !== HOST_ID),
      startedAt: r.startedAt,
      uptimeSec: startedMs ? Math.max(0, Math.round((Date.now() - startedMs) / 1000)) : null,
      tokenFile: r.outFile ?? (r.dir ? join(r.dir, 'web-url.txt') : null),
      outFile: r.outFile ?? null,
      errFile: r.errFile ?? null,
      error: r.error,
      idle: idleInfo(nm, idleMinutes),
      autoStopMinutes: idleMinutes,
    })
  }
  return rows
}

/** 进程常驻内存（MB，尽力而为）：Windows 用 tasklist，其它平台读 /proc。10 秒缓存，别每次刷新都拉。 */
const MEM_CACHE = new Map()
const MEM_TTL_MS = 10000
let memCacheHits = 0

/** 测试用：看缓存命中/大小（不暴露 Map 本身，避免外部乱改）。 */
export function __memCacheStats() {
  return { size: MEM_CACHE.size, hits: memCacheHits }
}

export async function processMemoryMB(pid) {
  if (!pid) return null
  const hit = MEM_CACHE.get(pid)
  if (hit && Date.now() - hit.at < MEM_TTL_MS) {
    memCacheHits += 1
    return hit.mb
  }
  let mb = null
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        timeout: 4000,
      })
      const m = String(stdout).match(/"[^"]*","\d+","[^"]*","\d+","([\d,.]+) K"/)
      if (m) mb = Math.round(Number(m[1].replace(/[,.]/g, '')) / 1024)
    } else {
      const raw = readFileSync(`/proc/${pid}/statm`, 'utf8').split(/\s+/)
      const pages = Number(raw[1])
      if (Number.isFinite(pages)) mb = Math.round((pages * 4096) / 1024 / 1024)
    }
  } catch {
    mb = null
  }
  // 只缓存有效读数：一次 tasklist 抖动不该把「无内存」钉住 10 秒
  if (mb !== null) {
    if (MEM_CACHE.size > 64) MEM_CACHE.clear()
    MEM_CACHE.set(pid, { at: Date.now(), mb })
  }
  return mb
}

/** 面板用：列表 + 内存（多一次 tasklist，只在刷新时跑）。 */
export async function listInstancesInfo(config = {}) {
  const rows = listInstances(config)
  return Promise.all(rows.map(async (row) => ({ ...row, memMB: row.alive ? await processMemoryMB(row.pid) : null })))
}

/** 打开一个实例：token 从实例目录现读，Chrome 打不开就把地址返回给调用方。dry=true 只取地址不打开。 */
export function openInstance(nm, config = {}, { dry = false } = {}) {
  const r = readRegistry(config)[nm]
  if (!r) throw new Error('没有这个实例：' + nm)
  const openUrl = openUrlFor(r)
  if (!openUrl) throw new Error(`实例 ${nm} 还没有可用的地址（可能没启动成功，或记录 token 的日志文件被删了（web-url.txt / web-out-*.txt）；重启实例可恢复）`)
  return { name: nm, url: openUrl, openedInChrome: dry ? false : openInChrome(openUrl) }
}

/** 重启：先停（保留目录），再按同名拉起；等子进程退干净一点再起，避免端口打架。 */
export async function restartInstance(nm, config = {}, opts = {}) {
  const row = listInstances(config).find((x) => x.name === nm)
  if (!row) throw new Error('没有这个实例：' + nm)
  if (row.alive) await stopInstance(nm, config, {})
  await sleep(700)
  return launchInstance({ name: nm, open: opts.open !== false }, config)
}

/** 面板用的日志尾巴：which=err|out，默认 err。 */
export function instanceLogTail(nm, config = {}, { which = 'err', lines = 20 } = {}) {
  const r = readRegistry(config)[nm]
  if (!r) throw new Error('没有这个实例：' + nm)
  const file = which === 'out' ? r.outFile : r.errFile
  const n = Math.max(1, Math.min(200, Number(lines) || 20))
  return { name: nm, which: which === 'out' ? 'out' : 'err', file: file ?? null, lines: file ? tailLines(file, n) : [] }
}

export async function stopInstance(nm, config = {}, opts = {}) {
  const registry = readRegistry(config)
  const r = registry[nm]
  if (!r) throw new Error('没有这个实例：' + nm)
  // 别的 DSH 宿主拉起的实例不归本宿主管；force:true 才允许「强制停止」（只杀 pid，不删目录）
  const foreign = Boolean(r.hostId && r.hostId !== HOST_ID)
  if (foreign && opts.force !== true) {
    throw new Error(`实例 ${nm} 属于另一台 DSH 宿主（hostId ${r.hostId}），本宿主不能停它；换目录更新后留下的旧实例可用强制停止`)
  }
  let killed = false
  try {
    const canKill = r.pid && (r.status !== 'failed' || foreign)
    if (canKill) {
      process.kill(r.pid)
      killed = true
    }
  } catch {
    killed = false
  }
  // pid 会重用：停掉之后清掉内存缓存，别把旧进程的数字挂到新进程头上
  if (r.pid) MEM_CACHE.delete(r.pid)

  // 默认保留目录；只有显式 purge:true（或行配置 purgeOnStop:true）才删。
  // 别的宿主的目录一律不删（force 也不行）：那是别人的数据。
  const purge = !foreign && (opts.purge === true || (opts.purge === undefined && config.purgeOnStop === true))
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

  if (foreign) {
    // 别的宿主的条目保留：force 只负责把进程收掉，登记交给它的宿主自己清扫。
    // 但 pid 必须抹掉：Windows 会重用 pid，留着它下次强停可能杀到无辜进程。
    const killedPid = r.pid
    try {
      r.pid = null
      r.status = 'failed'
      r.forceStoppedBy = HOST_ID
      r.forceStoppedAt = new Date().toISOString()
      r.error = r.error || `已被宿主 ${HOST_ID} 强制停止`
      registry[nm] = r
      writeRegistry(registry, config)
    } catch {
      /* 写不回不影响已经收掉的进程；pid 记在返回里 */
    }
    return { name: nm, pid: killedPid, killed, purged: false, purgeError, foreign: true }
  }
  delete registry[nm]
  writeRegistry(registry, config)
  return { name: nm, pid: r.pid, killed, purged, purgeError }
}

/** 启动时把 registry 里的旧 token 扫干净：readRegistry 已 normalize，与磁盘不同就写回。 */
export async function sweepTokens(config = {}) {
  const p = registryPath(config)
  if (!existsSync(p)) return 0
  let before = ''
  try {
    before = readFileSync(p, 'utf8')
  } catch {
    return 0
  }
  if (!/[?&]token=/i.test(before)) return 0
  const reg = readRegistry(config)
  if (registryReadFailed) return 0
  try {
    writeRegistry(reg, config)
    return 1
  } catch {
    return 0
  }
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
              `地址：${r.url}（不含 token；请在面板点「打开」，host 会现拼带 token 的地址）`,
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
            return send(res, { ok: true, rows: await listInstancesInfo(config) })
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
            const force = url.searchParams.get('force') === '1'
            const r = await stopInstance(nm, config, { purge, force })
            return send(res, { ok: true, ...r })
          } catch (e) {
            return deny(res, String(e?.message ?? e), 500)
          }
        },
      }),
    )

    ds.push(
      server.register({
        kind: 'exact',
        path: '/__instance/open',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'POST') return deny(res, 'method not allowed', 405)
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const nm = String(url.searchParams.get('name') ?? '').trim()
            const dry = url.searchParams.get('dry') === '1'
            return send(res, { ok: true, ...openInstance(nm, config, { dry }) })
          } catch (e) {
            return deny(res, String(e?.message ?? e), 500)
          }
        },
      }),
    )

    ds.push(
      server.register({
        kind: 'exact',
        path: '/__instance/restart',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'POST') return deny(res, 'method not allowed', 405)
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const nm = String(url.searchParams.get('name') ?? '').trim()
            if (!INSTANCE_NAME_RE.test(nm)) return deny(res, '实例名不合法', 400)
            send(res, { ok: true, name: nm, pending: true })
            void restartInstance(nm, config)
              .then(() => log(`实例 ${nm} 已重启`))
              .catch((e) => log(`实例 ${nm} 重启失败：${e instanceof Error ? e.message : String(e)}`))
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
        path: '/__instance/logs',
        handler: async (req, res) => {
          if (!clientGuard(req, res)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 'method not allowed', 405)
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const nm = String(url.searchParams.get('name') ?? '').trim()
            const which = url.searchParams.get('which') === 'out' ? 'out' : 'err'
            const lines = Number(url.searchParams.get('lines') ?? 20)
            return send(res, { ok: true, ...instanceLogTail(nm, config, { which, lines }) })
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
  // 清扫死实例：进程没了但 registry 还挂着 running 的，启动时标 failed。
  void sweepDead(config)
    .then((n) => {
      if (n) log(`清扫死实例：${n} 条标记为 failed`)
    })
    .catch((e) => log('清扫死实例失败：' + (e instanceof Error ? e.message : String(e))))

  // 旧版本写进 registry 的 token：启动时扫一遍写回，关掉「读到剥了但没来得及写」的窗口。
  void sweepTokens(config)
    .then((n) => {
      if (n) log('registry 里的旧 token 已清掉')
    })
    .catch((e) => log('清 token 失败：' + (e instanceof Error ? e.message : String(e))))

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
