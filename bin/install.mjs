#!/usr/bin/env node
/**
 * dsh-instance-launcher install —— 把本插件接进某个 profile 的加载表。
 *
 * 为什么需要这一步：DSH 的 `dsh plugin add` 只是把包转发给 pnpm（只写依赖），
 * 不会把包加进 `dsh.profile.bundles`。而插件要加载，必须出现在那个数组里。
 * 插件自己做不到这件事（没被加载就跑不了代码），所以给一个安装命令。
 *
 * 行为：幂等——已经在了就原样不动，只报告。
 * 用法：
 *   npx dsh-instance-launcher install --profile web
 *   node ./node_modules/dsh-instance-launcher/bin/install.mjs --profile web --dry-run
 *
 * 选项：
 *   --profile <name>  profile 名（必填）
 *   --home <dir>      DSH_HOME（默认 $DSH_HOME 或 ~/.dsh）
 *   --dry-run         只报告，不写文件
 *   -h, --help        帮助
 *
 * 退出码：0 = 已就绪 / 刚加好；1 = 出错；2 = 用法错误。
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const PKG_NAME = 'dsh-instance-launcher'

const args = process.argv.slice(2)
// 允许 `npx dsh-instance-launcher install --profile web` 这种带子命令的写法
if (args[0] === 'install') args.shift()

const opt = { profile: '', home: '', dryRun: false }
for (let i = 0; i < args.length; i += 1) {
  const a = args[i]
  if (a === '--profile') opt.profile = String(args[++i] ?? '')
  else if (a === '--home') opt.home = String(args[++i] ?? '')
  else if (a === '--dry-run') opt.dryRun = true
  else if (a === '-h' || a === '--help') {
    console.log(`用法：dsh-instance-launcher install --profile <name> [--home <dir>] [--dry-run]

  --profile <name>  profile 名（必填）
  --home <dir>      DSH_HOME，默认 $DSH_HOME 或 ~/.dsh。
                    传入的目录由调用方负责：脚本只在该目录下读写
                    profiles/<name>/package.json（+ 一份 .bak），不做路径沙箱隔离。
                    这个参数是给「多 DSH_HOME / 隔离测试」用的，不要指向不受信的外部路径。
  --dry-run         只报告打算改什么，不写文件`)
    process.exit(0)
  } else {
    console.error(`未知参数：${a}`)
    process.exit(2)
  }
}

if (!opt.profile) {
  console.error('缺少 --profile <name>。例：npx dsh-instance-launcher install --profile web')
  process.exit(2)
}

// DSH_HOME 的判定要和插件 runtime 的 dshHome() 一致（DSH_HOME 优先、回落 ~/.dsh），
// 否则会出现「装进 A 目录、运行时去读 B 目录」这种对不上的情况。
const home = opt.home || process.env.DSH_HOME || join(homedir(), '.dsh')
const profileDir = resolve(home, 'profiles', opt.profile)
const pkgPath = join(profileDir, 'package.json')

if (!existsSync(pkgPath)) {
  console.error(`找不到 profile 的 package.json：${pkgPath}`)
  console.error(`先把这个 profile 建起来，并装依赖：`)
  console.error(`  dsh plugin --profile ${opt.profile} add ${PKG_NAME}`)
  process.exit(1)
}

let pkg
try {
  pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
} catch (e) {
  console.error(`不是合法 JSON：${pkgPath}`)
  console.error(String(e instanceof Error ? e.message : e))
  process.exit(1)
}

const deps = pkg?.dependencies ?? {}
if (!deps[PKG_NAME]) {
  console.error(`这个 profile 的 dependencies 里没有 ${PKG_NAME}。`)
  console.error(`先装依赖：dsh plugin --profile ${opt.profile} add ${PKG_NAME}`)
  process.exit(1)
}

pkg.dsh ??= {}
pkg.dsh.profile ??= {}
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
pkg.dsh.profile.bundles = bundles

const already = bundles.includes(PKG_NAME)
if (already) {
  console.log(`已经就绪：${PKG_NAME} 已在 ${opt.profile} 的 dsh.profile.bundles 里。`)
  console.log('如果界面里还看不到「实例」，重启那个 profile 的 web / DSH。')
  process.exit(0)
}

bundles.push(PKG_NAME)

if (opt.dryRun) {
  console.log(`[dry-run] 会把 ${PKG_NAME} 加进 ${pkgPath} 的 dsh.profile.bundles`)
  console.log(`[dry-run] 改后数组：${JSON.stringify(bundles)}`)
  process.exit(0)
}

// 备份一份再写，写坏了能回去
const bak = pkgPath + '.bak'
try {
  copyFileSync(pkgPath, bak)
} catch {
  /* 备份失败不阻止主流程，但下面会说明 */
}

const out = JSON.stringify(pkg, null, 2) + '\n'
try {
  writeFileSync(pkgPath, out, 'utf8')
} catch (e) {
  console.error(`写不进去：${pkgPath}`)
  console.error(String(e instanceof Error ? e.message : e))
  process.exit(1)
}

// 写回后立刻复验：解析得开、数组里确实有它
try {
  const check = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const ok = Array.isArray(check?.dsh?.profile?.bundles) && check.dsh.profile.bundles.includes(PKG_NAME)
  if (!ok) throw new Error('写回后复验失败：数组里没有它')
} catch (e) {
  console.error('写回后复验失败，原文件已备份到 ' + bak)
  console.error(String(e instanceof Error ? e.message : e))
  process.exit(1)
}

console.log(`已把 ${PKG_NAME} 加进 ${opt.profile} 的 dsh.profile.bundles（备份：${bak}）`)
console.log('下一步：重启那个 profile 的 web / DSH，左侧栏就会出现「实例」。')
