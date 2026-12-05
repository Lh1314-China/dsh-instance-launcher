// dsh-instance-launcher 0.3.14 硬化测试
//
// 必须在 DSH 自己的 Electron 运行时里跑（process.execPath 要是 DSH 本体，
// 插件才能从 app.asar 里找到 cli.js）：
//   $env:ELECTRON_RUN_AS_NODE='1'
//   & 'D:\Deepseek Harness\DeepSeek Harness.exe' tests\launch-integration.mjs
//
// 覆盖：正常拉起 / 并发只起一个 / 复用 / 日志文件被占时退到时间戳文件 /
//       死实例清扫 / failed 条目的 pid 不被「停止」误杀 /
//       跨宿主属主（别人的实例不停、不清扫、不挡拉起）/ 启动队列上限 / 队列清零。

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { launchInstance, stopInstance, sweepDead, tokenWorks, openInstance, instanceLogTail, listInstances, stripTokenFromUrl, sweepTokens, processMemoryMB, __memCacheStats } from '../index.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-inst-013-'))
process.env.DSH_INSTANCE_ROOT = join(root, 'instances')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
}
function readRegistry() {
  try {
    return JSON.parse(readFileSync(join(root, 'instances', 'instances.json'), 'utf8'))
  } catch {
    return {}
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const config = {}
let failed = 0

try {
  // 1) 正常拉起
  const a = await launchInstance({ name: 't1', open: false }, config)
  check('1 正常拉起：拿到带 token 的地址', /token=[\w-]+/.test(a.openUrl || ''))
  check('1 registry 不存 token', !/token=/.test(a.url || ''), String(a.url))
  check('1 正常拉起：端口有效', Number(a.port) > 0, String(a.port))
  check('1 正常拉起：页面真的能服务', await tokenWorks(a.openUrl))

  // 2) 并发：先停掉 t1，再同一时刻两次 launch，只应真起一个
  await stopInstance('t1', config)
  await sleep(900)
  const [b, c] = await Promise.all([
    launchInstance({ name: 't2', open: false }, config),
    launchInstance({ name: 't2', open: false }, config),
  ])
  check('2 并发：两次拿到同一个端口', b.port === c.port, `${b.port} vs ${c.port}`)
  check('2 并发：两次调用共享同一个结果', b === c)
  check('2 并发：只真起了一个进程', b.pid === c.pid, `${b.pid} vs ${c.pid}`)

  // 3) 复用：已有活实例时直接复用
  const d = await launchInstance({ name: 't3', open: false }, config)
  check('3 复用：reused=true', d.reused === true)
  check('3 复用：同一个地址', d.url === b.url || d.url === c.url)

  // 4) 日志文件被占（用同名目录模拟 EBUSY/EISDIR）→ 退到时间戳文件，仍能起
  await stopInstance('t2', config)
  await sleep(900)
  const dir4 = join(root, 'instances', 't4')
  mkdirSync(dir4, { recursive: true })
  mkdirSync(join(dir4, 'web-url.txt'))
  const e = await launchInstance({ name: 't4', open: false }, config)
  check('4 日志被占：仍然起来了', /token=[\w-]+/.test(e.openUrl || ''))
  check('4 日志被占：退到时间戳文件', /web-out-.*\.txt$/.test(e.outFile || ''), e.outFile)

  // 5) 死实例清扫：先停掉 t4（单实例上限，不停就会被 t5 复用），再拉起 t5、kill、sweepDead
  await stopInstance('t4', config)
  await sleep(900)
  const f = await launchInstance({ name: 't5', open: false }, config)
  try {
    process.kill(f.pid)
  } catch {
    /* 已经没了也算 */
  }
  await sleep(1500)
  await sweepDead(config)
  const reg = readRegistry()
  check('5 死实例清扫：状态变 failed', reg.t5?.status === 'failed', String(reg.t5?.status))
  check('5 死实例清扫：pid 已清空', reg.t5?.pid === null, String(reg.t5?.pid))

  // 6) failed 条目的 pid 不许被「停止」误杀：把 ghost 的 pid 指成测试进程自己
  const reg2 = readRegistry()
  reg2.ghost = { name: 'ghost', status: 'failed', pid: process.pid, port: 0, url: null, dir: join(root, 'instances', 'ghost') }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg2))
  const stopped = await stopInstance('ghost', config)
  check('6 failed 条目：停止不误杀 pid', stopped.killed === false, 'killed=' + String(stopped.killed))

  // 7) 属主：别的宿主（hostId 不同）的实例，本宿主不能停
  const reg3 = readRegistry()
  reg3.foreign = { name: 'foreign', hostId: 'other-host', status: 'running', pid: process.pid, port: 0, url: 'http://127.0.0.1:1/?token=x', dir: join(root, 'instances', 'foreign') }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg3))
  let foreignErr = ''
  try { await stopInstance('foreign', config) } catch (e) { foreignErr = String(e instanceof Error ? e.message : e) }
  check('7 属主：别的宿主的实例拒绝停止', /另一台 DSH 宿主/.test(foreignErr), foreignErr)

  // 8) 属主：sweepDead 不清扫别的宿主的死条目
  reg3.foreign.pid = 999999
  reg3.foreign.status = 'running'
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg3))
  await sweepDead(config)
  const reg4 = readRegistry()
  check('8 属主：sweepDead 不动别的宿主的条目', reg4.foreign?.status === 'running' && reg4.foreign?.pid === 999999, String(reg4.foreign?.status))

  // 9) 队列上限：同时 4 个不同 name，第 4 发应被拒（最多 3 个在排）
  const q = await Promise.allSettled([
    launchInstance({ name: 'q1', open: false }, config),
    launchInstance({ name: 'q2', open: false }, config),
    launchInstance({ name: 'q3', open: false }, config),
    launchInstance({ name: 'q4', open: false }, config),
  ])
  const rejected = q.filter((x) => x.status === 'rejected' && /队列已满/.test(String(x.reason?.message || '')))
  check('9 队列上限：第 4 发被拒', rejected.length === 1, 'rejected=' + rejected.length)

  // 10) 别的宿主的「进程在、端口在、页面不应答」不该挡本宿主拉起
  await stopInstance('q1', config)
  await sleep(900)
  const net = await import('node:net')
  const dumb = net.createServer((s) => { /* 只接连接，不回 HTTP */ })
  await new Promise((res) => dumb.listen(0, '127.0.0.1', res))
  const dumbPort = dumb.address().port
  const reg5 = readRegistry()
  reg5.stuckOther = { name: 'stuckOther', hostId: 'other-host', status: 'running', pid: process.pid, port: dumbPort, url: `http://127.0.0.1:${dumbPort}/?token=x` }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg5))
  let t10ok = true
  let t10err = ''
  try {
    await launchInstance({ name: 't10', open: false }, config)
  } catch (e) {
    t10ok = false
    t10err = String(e instanceof Error ? e.message : e)
  }
  check('10 属主：别的宿主的僵实例不挡本宿主拉起', t10ok, t10err)
  try { dumb.close() } catch { /* ignore */ }

  // 11) 队列清零：上一轮拒绝之后，pending 必须回到 0，再 launch 一次不能又被拒
  let t11ok = true
  let t11err = ''
  try {
    const again = await launchInstance({ name: 't10', open: false }, config)
    if (!/token=/.test(again.openUrl || '')) { t11ok = false; t11err = 'no token: ' + String(again.openUrl) }
  } catch (e) {
    t11ok = false
    t11err = String(e instanceof Error ? e.message : e)
  }
  check('11 队列清零：再 launch 一次必须成功', t11ok, t11err)

  // 12) token 不落盘：打开时才拼；registry 里只有 base
  const opened = openInstance('t10', config)
  check('12 打开时拼出 token', /token=/.test(opened.url || ''))
  const rowT10 = listInstances(config).find((x) => x.name === 't10')
  check('12 registry 行里没有 token', !/token=/.test(String(rowT10?.url || '')), String(rowT10?.url))

  // 13) 老条目里带 token：读到就地剥掉
  const reg6 = readRegistry()
  reg6.legacy = { name: 'legacy', status: 'failed', pid: null, port: 0, url: 'http://127.0.0.1:1/?token=abc', dir: join(root, 'instances', 'legacy') }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg6))
  const rowLegacy = listInstances(config).find((x) => x.name === 'legacy')
  check('13 老条目剥 token', rowLegacy?.url === 'http://127.0.0.1:1/', String(rowLegacy?.url))

  // 14) 日志尾巴
  const logTail = instanceLogTail('t10', config, { which: 'err', lines: 5 })
  check('14 日志尾巴可读', Array.isArray(logTail.lines), 'lines=' + String(logTail.lines?.length))

  // 15) 强制停止别的宿主的实例：只杀 pid，条目保留
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await sleep(500)
  const reg7 = readRegistry()
  reg7.other2 = { name: 'other2', hostId: 'other-host', status: 'running', pid: dummy.pid, port: 0, url: null, dir: join(root, 'instances', 'other2') }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg7))
  const forced = await stopInstance('other2', config, { force: true })
  check('15 强停别的宿主：killed=true', forced.killed === true, 'killed=' + String(forced.killed))
  const foreignAfter = readRegistry().other2
  check('15 强停别的宿主：pid 已抹掉', foreignAfter?.pid === null && foreignAfter?.status === 'failed', String(foreignAfter?.status))
  check('15 强停别的宿主：留了 forceStoppedBy', Boolean(foreignAfter?.forceStoppedBy), 'hostId=' + String(foreignAfter?.forceStoppedBy))

  // 16) 同一个 name 连点：共享同一个 promise
  const p1 = launchInstance({ name: 't16', open: false }, config)
  const p2 = launchInstance({ name: 't16', open: false }, config)
  check('16 同 name 去重：promise 同一个', p1 === p2)
  const r16 = await p1
  check('16 同 name 去重：拿到同一个端口', Number(r16.port) > 0, String(r16?.port))

  // 17) stripTokenFromUrl 边角：token 是第一个参数、后面还有别的参数
  const stripped = stripTokenFromUrl('http://h:8080/base?token=x&a=1')
  check('17 stripToken 边角', stripped === 'http://h:8080/base?a=1', stripped)

  // 18) sweepTokens：磁盘上的旧 token 启动时被清掉
  const reg8 = readRegistry()
  reg8.old = { name: 'old', status: 'failed', pid: null, port: 0, url: 'http://127.0.0.1:2/?token=zzz', dir: join(root, 'instances', 'old') }
  writeFileSync(join(root, 'instances', 'instances.json'), JSON.stringify(reg8, null, 2))
  const swept = await sweepTokens(config)
  const rawReg = readFileSync(join(root, 'instances', 'instances.json'), 'utf8')
  check('18 sweepTokens：写回后没有 token', swept === 1 && !/token=/.test(rawReg), 'swept=' + swept + ' hasToken=' + /token=/.test(rawReg))

  // 19) 内存读数有缓存：第二次必须命中（命中计数 +1），否则这条测试证明不了缓存
  const mem1 = await processMemoryMB(process.pid)
  const afterFirst = __memCacheStats()
  const mem2 = await processMemoryMB(process.pid)
  const afterSecond = __memCacheStats()
  check(
    '19 内存缓存命中',
    mem1 === mem2 && afterSecond.hits === afterFirst.hits + 1,
    `hits ${afterFirst.hits}->${afterSecond.hits} size=${afterSecond.size} m1=${mem1} m2=${mem2}`,
  )

  // 收尾
  for (const nm of ['t4', 't5', 'q1', 't10', 't16']) {
    try {
      await stopInstance(nm, config)
    } catch {
      /* 没有就算了 */
    }
  }
} catch (err) {
  check('未捕获异常', false, err instanceof Error ? err.message : String(err))
  console.log(err)
} finally {
  failed = results.filter((r) => !r.ok).length
  await sleep(500)
  for (let i = 0; i < 5; i += 1) {
    try {
      if (existsSync(root)) rmSync(root, { recursive: true, force: true })
      break
    } catch {
      await sleep(400)
    }
  }
  console.log(`\n结果：${results.length - failed}/${results.length} 通过`)
  process.exit(failed === 0 ? 0 : 1)
}
