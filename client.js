/**
 * dsh-instance-launcher — Client 半身（左侧栏 + 实例面板）
 *
 * 挂载链路（照 dsh-powang/client.js 抄来，2026-12-03）：
 *   slots.inject('sidebar.panellist', () => slots.register(
 *     { name: 'sidebar.panellist', id: KEY, order: 70, label: '实例' },
 *     () => h(LauncherIcon),
 *   ))
 *   slots.inject('main', () => slots.register(
 *     { name: 'main', key: KEY },
 *     () => h(LauncherPage),
 *   ))
 *
 * ⚠️ client bundle 不是 ESM，是自注册脚本：window.__ModuleLoader__.load({ id, factory }).
 * ⚠️ id 必须等于 package.json 的 name。
 * ⚠️ sidebar.panellist 只是往图标列表加一项，不盖内置 UI。
 *
 * 数据全部来自 host 的 HTTP 路由：
 *   GET  /__instance/list
 *   POST /__instance/launch?name=xxx
 *   POST /__instance/stop?name=xxx[&force=1]
 *   POST /__instance/open?name=xxx        → 返回带 token 的地址（token 不落盘）
 *   POST /__instance/restart?name=xxx
 *   GET  /__instance/logs?name=xxx&which=err|out&lines=20
 */
window.__ModuleLoader__.load({
  id: 'dsh-instance-launcher',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const KEY = 'instance-launcher'
    const API_LIST = '/__instance/list'
    const API_LAUNCH = '/__instance/launch'
    const API_STOP = '/__instance/stop'
    const API_OPEN = '/__instance/open'
    const API_RESTART = '/__instance/restart'
    const API_LOGS = '/__instance/logs'

    // 安全（砚 2026-12-03 第 6 点）：DSH 自定义路由实测不走内置 token 鉴权。
    // host 每次启动随机生成一次性凭据，经 webServer.tapIndex 注入 boot HTML；
    // 页面本身受 DSH 会话保护（无 cookie 是 401），所以拿到凭据 = 已过会话认证。
    // 拿不到凭据时如实让请求失败（401 + 提示刷新），不伪造一个静态头糊过去。
    const clientToken = String(globalThis.__INSTANCE_LAUNCHER_TOKEN__ ?? '')
    const HEADERS = clientToken ? { 'x-instance-token': clientToken } : {}

    // host 重启后 token 会换一把，旧页面带着旧 token 请求必然 401。
    // 这时自动刷新一次，让页面重新从 index.html 拿当前 token（用户就不用记着按 F5）。
    // 防循环：60 秒内只自动刷一次；sessionStorage 不可用就不刷，保留原来的显式提示。
    // 弱耦合（砚 2026-12-03 提醒）：触发条件是「错误文本里含 client token」——
    // 依赖 host 侧的错误文案；哪天文案改了，自动刷新会静默失效、退回显式提示，不会炸。
    const STALE_TOKEN_KEY = 'dsh-instance-launcher:token-reload-at'
    const reloadOnceForStaleToken = (status, data) => {
      if (status !== 401) return false
      if (!String(data?.error ?? '').includes('client token')) return false
      // catch 只包 sessionStorage 本身：逻辑出错要抛出来，不能和「storage 不可用」混为一谈。
      let last = 0
      try {
        last = Number(sessionStorage.getItem(STALE_TOKEN_KEY) ?? 0)
      } catch {
        return false
      }
      if (last > 0 && Date.now() - last < 60000) return false
      try {
        sessionStorage.setItem(STALE_TOKEN_KEY, String(Date.now()))
      } catch {
        return false
      }
      setTimeout(() => {
        try {
          location.reload()
        } catch {
          /* 刷新失败就算了，下一次点击还会给出显式提示 */
        }
      }, 250)
      return true
    }

    const jget = async (url) => {
      try {
        const res = await fetch(url, { cache: 'no-store', headers: HEADERS })
        const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }))
        if (!res.ok && !data.error) data.error = 'HTTP ' + res.status
        if (reloadOnceForStaleToken(res.status, data)) return { ok: false, error: '凭据已更新，正在刷新页面…' }
        return data
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) }
      }
    }

    const jpost = async (url) => {
      try {
        const res = await fetch(url, { method: 'POST', cache: 'no-store', headers: HEADERS })
        const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }))
        if (!res.ok && !data.error) data.error = 'HTTP ' + res.status
        if (reloadOnceForStaleToken(res.status, data)) return { ok: false, error: '凭据已更新，正在刷新页面…' }
        return data
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) }
      }
    }

    // 左侧栏图标：两个叠起来的方块 + 一个加号（「起个新实例」）
    const LauncherIcon = () =>
      h(
        'svg',
        { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('rect', { x: 3, y: 7, width: 12, height: 12, rx: 2 }),
        h('path', { d: 'M7 3h10a2 2 0 0 1 2 2v10' }),
        h('path', { d: 'M9 13h6M12 10v6' }),
      )

    const fmtUptime = (sec) => {
      if (!Number.isFinite(sec) || sec < 0) return '—'
      const s = Math.floor(sec)
      const hh = Math.floor(s / 3600)
      const mm = Math.floor((s % 3600) / 60)
      if (hh > 0) return `${hh} 小时 ${mm} 分`
      if (mm > 0) return `${mm} 分 ${s % 60} 秒`
      return `${s} 秒`
    }

    const S = {
      wrap: { padding: '18px 20px 40px', maxWidth: '820px', margin: '0 auto', width: '100%', height: '100%', maxHeight: 'calc(100vh - 132px)', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      title: { fontSize: 20, fontWeight: 700 },
      btn: { padding: '9px 16px', borderRadius: 10, border: '1px solid currentColor', background: 'transparent', color: 'inherit', fontSize: 14, fontWeight: 600, cursor: 'pointer' },
      btnBusy: { opacity: 0.6, cursor: 'default' },
      hint: { marginTop: 8, fontSize: 12.5, opacity: 0.65, lineHeight: 1.6 },
      msg: { marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'rgba(120,170,255,0.12)', fontSize: 13, lineHeight: 1.5 },
      empty: { marginTop: 28, fontSize: 13.5, opacity: 0.6 },
      row: { marginTop: 14, padding: '14px 16px', borderRadius: 12, border: '1px solid rgba(128,128,128,0.25)' },
      rowHead: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      badge: (r) => ({
        fontSize: 11, padding: '2px 8px', borderRadius: 999,
        background: r.foreign ? 'rgba(255,170,60,0.18)' : r.status === 'running' ? 'rgba(80,200,120,0.18)' : r.status === 'failed' ? 'rgba(255,90,90,0.18)' : 'rgba(150,150,150,0.18)',
        color: r.foreign ? '#a86a10' : r.status === 'running' ? '#3c9a5f' : r.status === 'failed' ? '#c0392b' : 'inherit',
      }),
      name: { fontWeight: 700, fontSize: 14.5 },
      meta: { fontSize: 12, opacity: 0.62 },
      metaStrong: { fontSize: 12, opacity: 0.85 },
      err: { marginTop: 8, fontSize: 12.5, color: '#c0392b', wordBreak: 'break-all' },
      actions: { marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' },
      smallBtn: { padding: '5px 12px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit', fontSize: 12.5, cursor: 'pointer' },
      smallBtnWarn: { padding: '5px 12px', borderRadius: 8, border: '1px solid rgba(200,120,40,0.7)', background: 'rgba(255,170,60,0.12)', color: 'inherit', fontSize: 12.5, cursor: 'pointer' },
      logs: { marginTop: 10, padding: '10px 12px', borderRadius: 10, background: 'rgba(0,0,0,0.18)', color: 'inherit', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 220, overflow: 'auto' },
      logsHead: { marginTop: 10, display: 'flex', gap: 10, alignItems: 'center', fontSize: 12, opacity: 0.7 },
    }

    const LauncherPage = () => {
      const [rows, setRows] = useState([])
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const [logs, setLogs] = useState({}) // name -> { lines, which }
      const [confirmForce, setConfirmForce] = useState('')
      const [logWhich, setLogWhich] = useState({}) // name -> 'err' | 'out'

      const refresh = useCallback(async () => {
        const d = await jget(API_LIST)
        if (d.ok) {
          setRows(Array.isArray(d.rows) ? d.rows : [])
        }
      }, [])

      // 强制停止的「再点一次」状态：只在成功、切行或 60 秒后清，不能被 3 秒轮询冲掉
      useEffect(() => {
        if (!confirmForce) return undefined
        const t = setTimeout(() => setConfirmForce(''), 60000)
        return () => clearTimeout(t)
      }, [confirmForce])

      useEffect(() => {
        refresh()
        const t = setInterval(refresh, 3000)
        return () => clearInterval(t)
      }, [refresh])

      const launch = async () => {
        if (busy) return
        setBusy(true)
        setMsg('')
        const d = await jpost(API_LAUNCH)
        if (!d.ok) setMsg('启动失败：' + (d.error || '未知错误'))
        else setMsg('正在启动……拿到 token 后会自动出现在列表里（一般十几秒，最长约 2 分钟）')
        setBusy(false)
        refresh()
      }

      const stop = async (nm, force) => {
        if (force && confirmForce !== nm) {
          setConfirmForce(nm)
          setMsg(`「${nm}」是别的 DSH 宿主拉起的实例。再点一次「确认强制停止」才会杀它（只杀进程，不删目录）。`)
          return
        }
        const d = await jpost(API_STOP + '?name=' + encodeURIComponent(nm) + (force ? '&force=1' : ''))
        if (!d.ok) setMsg('停止失败：' + (d.error || '未知错误'))
        else if (d.foreign) setMsg('已强制停止（条目留给它的宿主自己清扫；目录没动）。')
        else setMsg('已停止；目录保留。要连目录一起删，请用 purge=true（工具）或 ?purge=1（HTTP）。')
        setConfirmForce('')
        refresh()
      }

      const open = async (nm) => {
        const d = await jpost(API_OPEN + '?name=' + encodeURIComponent(nm))
        if (!d.ok) {
          setMsg('打开失败：' + (d.error || '未知错误'))
          return
        }
        if (!d.openedInChrome && d.url) {
          window.open(d.url, '_blank', 'noopener')
          setMsg('浏览器没让 host 代开，地址已放在这里（可复制）：' + d.url)
          return
        }
        setMsg(d.openedInChrome ? '已在 Chrome 里打开。' : '已把地址交给浏览器。')
      }

      const restart = async (nm) => {
        const d = await jpost(API_RESTART + '?name=' + encodeURIComponent(nm))
        if (!d.ok) setMsg('重启失败：' + (d.error || '未知错误'))
        else setMsg(`正在重启「${nm}」……目录和数据都保留。`)
        refresh()
      }

      const toggleLogs = async (nm) => {
        if (logs[nm]) {
          setLogs((prev) => {
            const next = { ...prev }
            delete next[nm]
            return next
          })
          return
        }
        const which = logWhich[nm] || 'err'
        const d = await jget(API_LOGS + '?name=' + encodeURIComponent(nm) + '&which=' + which + '&lines=20')
        if (!d.ok) {
          setMsg('读日志失败：' + (d.error || '未知错误'))
          return
        }
        setLogs((prev) => ({ ...prev, [nm]: { lines: d.lines || [], which: d.which || which } }))
      }

      const running = rows.find((r) => r.alive && r.status === 'running')

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.head },
          h('div', { style: S.title }, 'DSH 实例启动器'),
          h(
            'button',
            { style: busy ? { ...S.btn, ...S.btnBusy } : S.btn, disabled: busy, onClick: launch },
            busy ? '处理中…' : running ? '打开已在跑的实例' : '＋ 拉起 DSH web 实例',
          ),
        ),
        h(
          'div',
          { style: S.hint },
          '只保留一个隔离的 DSH web 端：独立 DSH_HOME / DSH_SOMA_DIR / 端口，插件、会话、配置都跟主 DSH 分开。已经有在跑的时候，这个按钮只会打开它，不会新建。',
        ),
        msg ? h('div', { style: S.msg }, msg) : null,
        rows.length === 0
          ? h('div', { style: S.empty }, '还没有实例。点上面的按钮拉一个。')
          : h(
              'div',
              null,
              rows.map((r) => {
                const log = logs[r.name]
                return h(
                  'div',
                  { key: r.name, style: S.row },
                  h(
                    'div',
                    { style: S.rowHead },
                    h('span', { style: S.badge(r) }, r.foreign ? '非本宿主' : r.status || 'unknown'),
                    h('span', { style: S.name }, r.name),
                    h('span', { style: S.meta }, '端口 ' + (r.port ?? '—')),
                    h('span', { style: S.meta }, 'pid ' + (r.pid ?? '—')),
                    r.alive && r.uptimeSec != null ? h('span', { style: S.meta }, '已运行 ' + fmtUptime(r.uptimeSec)) : null,
                    r.alive && r.memMB != null ? h('span', { style: S.meta }, '内存 ' + r.memMB + ' MB') : null,
                    !r.alive ? h('span', { style: S.meta }, '进程不在了') : null,
                  ),
                  r.idle && r.status === 'running'
                    ? h('div', { style: S.meta }, `空闲 ${r.idle.idleMinutes} 分钟，${r.idle.autoStopIn} 分钟后自动关`)
                    : null,
                  r.error ? h('div', { style: S.err }, r.error) : null,
                  h(
                    'div',
                    { style: S.actions },
                    r.alive && r.status === 'running' ? h('button', { style: S.smallBtn, onClick: () => open(r.name) }, '打开') : null,
                    r.alive && !r.foreign ? h('button', { style: S.smallBtn, onClick: () => restart(r.name) }, '重启') : null,
                    r.foreign
                      ? h('button', { style: S.smallBtnWarn, onClick: () => stop(r.name, true) }, confirmForce === r.name ? '确认强制停止' : '强制停止')
                      : h('button', { style: S.smallBtn, onClick: () => stop(r.name, false) }, '停止'),
                    h('button', { style: S.smallBtn, onClick: () => toggleLogs(r.name) }, log ? '收起日志' : '日志'),
                  ),
                  log
                    ? h(
                        'div',
                        null,
                        h(
                          'div',
                          { style: S.logsHead },
                          h('span', null, (log.which === 'out' ? 'stdout' : 'stderr') + ' · 最后 20 行'),
                          h(
                            'button',
                            {
                              style: S.smallBtn,
                              onClick: () => {
                                const next = log.which === 'err' ? 'out' : 'err'
                                setLogWhich((prev) => ({ ...prev, [r.name]: next }))
                                setLogs((prev) => {
                                  const copy = { ...prev }
                                  delete copy[r.name]
                                  return copy
                                })
                              },
                            },
                            log.which === 'err' ? '看 stdout' : '看 stderr',
                          ),
                        ),
                        h('div', { style: S.logs }, log.lines.length ? log.lines.join('\n') : '（空）'),
                      )
                    : null,
                )
              }),
            ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('sidebar.panellist', () =>
          slots.register({ name: 'sidebar.panellist', id: KEY, order: 70, label: '实例' }, () => h(LauncherIcon)),
        )
        slots.inject('main', () =>
          slots.register({ name: 'main', key: KEY }, () => h(LauncherPage)),
        )
      },
    }
  },
})
