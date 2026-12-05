// dsh-instance-launcher 0.3.13 硬化测试
//
// 必须在 DSH 自己的 Electron 运行时里跑（process.execPath 要是 DSH 本体，
// 插件才能从 app.asar 里找到 cli.js）：
//   $env:ELECTRON_RUN_AS_NODE='1'
//   & 'D:\Deepseek Harness\DeepSeek Harness.exe' tests\launch-integration.mjs
//
// 覆盖：正常拉起 / 并发只起一个 / 复用 / 日志文件被占时退到时间戳文件 /
//       死实例清扫 / failed 条目的 pid 不被「停止」误杀。

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchInstance, stopInstance, sweepDead, tokenWorks } from '../index.js'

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
  check('1 正常拉起：拿到带 token 的地址', /token=[\w-]+/.test(a.url || ''))
  check('1 正常拉起：端口有效', Number(a.port) > 0, String(a.port))
  check('1 正常拉起：页面真的能服务', await tokenWorks(a.url))

  // 2) 并发：先停掉 t1，再同一时刻两次 launch，只应真起一个
  await stopInstance('t1', config)
  await sleep(900)
  const [b, c] = await Promise.all([
    launchInstance({ name: 't2', open: false }, config),
    launchInstance({ name: 't2', open: false }, config),
  ])
  check('2 并发：两次拿到同一个端口', b.port === c.port, `${b.port} vs ${c.port}`)
  check('2 并发：其中一次走复用', b.reused === true || c.reused === true)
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
  check('4 日志被占：仍然起来了', /token=[\w-]+/.test(e.url || ''))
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

  // 收尾
  for (const nm of ['t4', 't5']) {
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
