# dsh-instance-launcher

在 DSH 里一键拉起**完全隔离**的 DSH web 实例，并自动用 Chrome 打开它的 web 端。

## 定位：给已经有一个 DSH 的人

这个插件不是「实例管理器」，它只做一件事：**在你已有的 DSH 之外，再起一个不跟它打架的 web 端**。

- **不碰主 DSH**：新实例有自己的 `DSH_HOME`、`DSH_SOMA_DIR`、profile、端口、会话；插件装在它自己的 profile 里，两边互不可见。
- **两个实例装同一个插件也不混**：即使版本相同，各自的配置、数据、会话也各在各的目录下。
- **单实例上限**：点多少次也只有一个 web 进程；已经有在跑的时候，按钮只会打开它，不会新建、不会多占内存。
- **插件开发者的用法**：在主 DSH 里做插件、发 npm → 到新实例的插件页从 npm 装同一版本 → 试搭配、试升级、试冲突，坏了不影响主 DSH。
- **需要填一次 key**：新实例是全新 HOME，不继承主 DSH 的模型 key（隔离优先）；第一次打开在它自己的设置里填。

## 功能

- **左侧栏「实例」图标**：点开进入实例面板
- **「＋ 拉起 DSH web 实例」**：一键拉起隔离实例 + 自动用 Chrome 打开
- **实例列表**：状态、端口、pid、已运行时长、常驻内存；单实例上限，不会越点越多
- **每行操作**：打开 / 重启 / 停止 / 日志（stderr·stdout 最后 20 行）；别的宿主遗留的旧实例可「强制停止」（二次确认，只杀进程不删目录）
- **token 不落盘**：registry 只记端口/pid/目录，打开时才从实例目录的 `web-url.txt` 现读
- **工具**（会话里也可用）：`instance_launch` / `instance_list` / `instance_stop`

## 安装

```bash
dsh plugin --profile web add dsh-instance-launcher
npx dsh-instance-launcher install --profile web
```

第二条把本插件接进那个 profile 的加载表（往 `dsh.profile.bundles` 里加一行）。
`dsh plugin add` 只写依赖、不做这一步；漏了它页面就没有「实例」图标，`/__instance/*` 一律 404。

`install` 是幂等的：已经在了就原样不动，只报告。写前备份 `package.json.bak`，写完立刻重新解析复验。
加 `--dry-run` 可以先看它打算改什么。

**`--home` 的责任边界**：install 只在你给的目录下读写 `profiles/<profile>/package.json`（和一份 `.bak`），
**不做路径沙箱隔离**。这个参数是给「多 DSH_HOME / 隔离测试」用的，传入的路径由调用方负责——
别指向不受信的外部目录。

然后重启那个 profile 的 web / DSH。

## 单实例上限

这个插件只保留**一个** DSH web 端：

- 已经有活着的实例时，按钮/工具只打开它，不再新建——点几次都不会多出进程；
- 实例名固定 `default`；
- 想重来：面板里点「停止」默认**保留**实例目录；要删掉再点「停止」时显式传 `purge=true`（工具）或
  `/__instance/stop?purge=1`（HTTP）。删前会先解析 junction/symlink，只允许删 `<instancesRoot>/<name>`。
- 顺手把 registry 里历史遗留的多余实例停掉。

一个 web 实例约 200MB（纯服务端，不含 Chrome）。它 detach 出来，宿主退出也不会自己退。

## 空闲自动关（保底留一个）

目标：**同时只保留一个 DSH web 端，而且不把最后在用的那个关掉。**

两条规则：

1. **上限一个**：已经有活着的实例时，按钮只打开它，不新建；
2. **多出来才清**：万一出现两个以上（历史遗留、异常拉起），保留「最后在用的那个」，
   其余连续 **30 分钟** 没有连接才停掉。只剩一个的时候**绝不自动关**。

「在用」的判断：实例端口上还有没有 ESTABLISHED 连接——页面开着就有，关掉页面就没了。

`DSH_INSTANCE_IDLE_MIN` 可改这个分钟数（`0` 关闭自动清理）。

## 四层隔离

| 维度 | 做法 |
|---|---|
| `DSH_HOME` | `<instancesRoot>/<name>/home` |
| `DSH_SOMA_DIR` | `<instancesRoot>/<name>/soma` |
| 端口 | 19000-19999 自动找空闲 |
| 进程 | detached + unref；宿主重启/退出不影响已拉起的实例 |

实例根默认 `<DSH_HOME>/dsh-instances`——**每个 DSH 各自一份**，两个 DSH 不会共用实例表。

`DSH_INSTANCE_ROOT` 仍然可以覆盖它，但要理解它的语义：**设了它就绕过「跟随 DSH_HOME」的自动隔离**，
实例根变成你指定的那一个，多个 DSH 是否隔离由调用方自己保证（测试/特殊布置用，平时别设）。

## 配置（环境变量）

| 变量 | 作用 |
|---|---|
| `DSH_INSTANCE_ROOT` | 实例根目录（默认 `<DSH_HOME>/dsh-instances`） |
| `DSH_INSTANCE_IDLE_MIN` | 空闲自动关的分钟数（默认 30；设 `0` 关闭这个行为） |

行配置（`Config.listConfigs` 可见）：

| 字段 | 默认 | 作用 |
|---|---|---|
| `instancesRoot` | `''` | 留空 = `<DSH_HOME>/dsh-instances` |
| `idleMinutes` | `30` | 空闲自动关；`0` 关闭 |
| `purgeOnStop` | `false` | 停止时删除实例 `home/soma`；默认保留，显式 true 才删 |

## 安全

DSH 的自定义注册路由不经过内置 token 鉴权（实测：不带 cookie 访问自定义路由返回 200）。
因此本插件自己发一个**一次性客户端凭据**：

- 宿主每次启动用 `crypto.randomBytes(32)` 重新生成，不落盘、不跨重启复用；
- 通过 `webServer.tapIndex` 注入到 `index.html` 的 boot 全局 `__INSTANCE_LAUNCHER_TOKEN__`，
  而 `index.html` 本身受 DSH 会话保护（无 cookie 是 401）——所以能拿到凭据的只有已通过会话认证的页面；
- 三条接口校验 `x-instance-token`，缺/错一律 401。

**host 重启后页面会比它旧**（token 换了一把），这时 client 会**自动刷新一次**页面拿新凭据，
一分钟内只刷一次以防循环；`sessionStorage` 不可用时退回原来的「请刷新页面」提示。

此外：接口只由 DSH 的 webServer 暴露在 `127.0.0.1` 回环上；`exe` 固定为 DSH 自身入口
（不接受请求参数或环境变量传入自定义程序）；传给子进程的 CLI 参数是固定白名单数组。

这里没有防守「本机进程本来就能读 DSH_HOME / 改配置」这一类同权威胁——那不在插件能管的边界内。

## 使用

1. 重启 DSH 后，左侧栏出现「实例」图标
2. 点开 → 「＋ 用 Chrome 拉起新实例」
3. 等约 30 秒，Chrome 会打开新实例的 web 端
4. 面板里可查看状态、再次打开、停止

## 限制（诚实写出来）

- 写死 `~/.dsh` 的其它插件不认 `DSH_HOME`，本插件只能注入已知环境变量（如 soma 的 `DSH_SOMA_DIR`）。`dsh-yebian` 0.2.2 起已改为跟随 `DSH_HOME`。
- `stop` 只杀本插件记录过的 PID；默认保留实例目录；显式 `purge=true` 才删，删不掉会明确报 `purgeError`，不假装成功
- token 从实例目录下的 `web-url.txt` 读取（文件被占时实际用的是 `web-out-<时间戳>.txt`，具体路径记在 registry 的 `outFile`）；拿不到会报错并带上日志尾巴，不会假装成功
- 需要本机安装 Chrome（`Program Files` 或 `%LOCALAPPDATA%`）

## 更新记录

### 0.3.17（2026-12-05）

砚审 0.3.16 留下的三条 P3：

- **内存读数缓存 10 秒**：面板 3 秒刷新不再每次都拉 `tasklist`（Windows 一次几十到一百多毫秒）。
- **token 文件缺失的提示**：打不开实例时说明「也可能 web-url.txt 被删了，重启实例可恢复」；「先停止再拉起」后面也补了这句。
- **registry 写失败的措辞**：分「已经起来（带 pid/端口）」和「本来就没起来」两种，不再对着失败实例说「已经起来」。

### 0.3.16（2026-12-05）

体验与安全收口：

- **token 不落盘**：registry 不再存带 token 的 URL；`/__instance/open` 打开时从实例目录的 `web-url.txt` 现读。旧条目读到就剥掉，下次写回干净。
- **面板补运行信息**：已运行时长、常驻内存、stderr/stdout 最后 20 行、重启按钮。
- **换目录/孤儿实例收尾**：别的宿主（hostId 不同）的条目显示「非本宿主」，可强制停止（二次确认，只杀 pid、不删目录）。
- **同 name 去重**：连点共享同一个启动 promise，不再排 3 个 120 秒的队。
- **P3**：`running` 那次写 registry 失败时，报错带上 pid/端口，避免「看不见的孤儿」。

### 0.3.15（2026-12-05）

- 修复 0.3.14 的发布事故：`package.json` 被写入了 UTF-8 BOM，DSH 安装校验报 `SyntaxError: Unexpected token '﻿'`，装不上。本版去掉 BOM；npm 上的 0.3.14 已 deprecated。
- 功能与 0.3.14 相同：多宿主属主（hostId）、registry 原子写、启动队列上限 3、失败冷却 1.5s。

### 0.3.14（2026-12-05）

多宿主隔离 + 启动闸门：

- **属主标记（hostId）**：实例条目带本宿主的 hostId（由 exe 路径派生，重启不变，多份安装互不相同）。共用同一个 DSH_HOME 时，别的宿主拉起的实例：不复用、不停止、不清扫、不挡拉起；同名也不覆盖，直接报错。
- **registry 写入原子化**：先写 `instances.json.<pid>.tmp` 再 `rename`，另一台宿主读到的要么是旧整份、要么是新整份；解析失败时拒绝回写（不会拿空表覆盖对方条目）。
- **启动队列上限**：同时排队最多 3 个 launch，第 4 个立即被拒（连点不再堆 120 秒的等待）。
- **失败冷却**：一次启动失败后歇 1.5 秒再试下一发，避免瞬时端口竞争连败。
- 测试：launch-integration 18/18（新增「别的宿主不停/不清扫/不挡拉起」「队列上限」「队列清零」）。

### 0.3.13（2026-12-05）

稳定性收口，不加功能、不改工具/路由入参：

- **子进程 `error` 监听**：spawn 失败不再变成 unhandled error 把宿主带崩，registry 记 failed。
- **启动变量补全**：显式注入 `ELECTRON_RUN_AS_NODE=1`；缺它时 Electron 会当桌面 GUI 起（起窗口、没有 web 服务），插件只能白等 120 秒。
- **日志文件保护**：`web-url.txt` / `web-err.txt` 被占用时退到 `web-out-<时间戳>.txt` / `web-err-<时间戳>.txt`，不再让 EBUSY 打断启动。
- **token 之后验端口**：拿到 token 再确认端口在听（最多 15 秒），避免把连不上的地址记成 running。
- **复用前验服务**：`findLiveInstances(verify)` 会带 token 请求一次；pid 被系统重用、端口被别的进程占着都不会误判。
- **死实例清扫**：apply 启动时 `sweepDead()`，进程没了但 registry 还挂着 running 的条目标 failed。
- **端口选择**：优先上次成功的端口，其余随机起点，不再每次从 19000 顺序试。
- **失败信息**：错误里带 `web-err` 尾巴（最多 800 字符），不再只说「看日志」。
- **失败先收尸**：判 failed 前先 `process.kill` 子进程；failed 条目的 `pid` 置空，面板点「停止」不会误杀被系统重用的 pid。
- **verify 更稳**：复用前的存活检查 3.5 秒 + 重试一次；进程在、端口在、页面不应答时直接报「先停止再拉起」，不再起第二个（避免孤儿 + 双份内存）。
- **并发 launch 串行化**：面板连点 / 工具+面板同时触发时，第二个直接走复用。
- **日志不堆**：时间戳日志只留最近 10 对。
- 测试：`tests/launch-integration.mjs`（13 项，含并发只起一个、日志被占、死实例清扫、failed pid 不误杀）。

## License

MIT
