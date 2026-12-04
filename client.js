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
 *   POST /__instance/stop?name=xxx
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

    const S = {
      wrap: { padding: '18px 20px 40px', maxWidth: '820px', margin: '0 auto', width: '100%', height: '100%', maxHeight: 'calc(100vh - 132px)', overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      title: { fontSize: 20, fontWeight: 700 },
      btn: { padding: '9px 16px', borderRadius: 10, border: '1px solid currentColor', background: 'transparent', color: 'inherit', fontSize: 14, fontWeight: 600, cursor: 'pointer' },
      hint: { marginTop: 8, fontSize: 12.5, opacity: 0.65, lineHeight: 1.5 },
      msg: { marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'rgba(120,170,255,0.12)', fontSize: 13 },
      empty: { marginTop: 28, fontSize: 13.5, opacity: 0.6 },
      row: { marginTop: 14, padding: '14px 16px', borderRadius: 12, border: '1px solid rgba(128,128,128,0.25)' },
      rowHead: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      badge: (r) => ({
        fontSize: 11, padding: '2px 8px', borderRadius: 999,
        background: r.status === 'running' ? 'rgba(80,200,120,0.18)' : r.status === 'failed' ? 'rgba(255,90,90,0.18)' : 'rgba(150,150,150,0.18)',
        color: r.status === 'running' ? '#3c9a5f' : r.status === 'failed' ? '#c0392b' : 'inherit',
      }),
      name: { fontWeight: 700, fontSize: 14.5 },
      meta: { fontSize: 12, opacity: 0.6 },
      url: { marginTop: 8, fontSize: 12.5, wordBreak: 'break-all' },
      link: { color: '#4a86e8', textDecoration: 'none' },
      err: { marginTop: 8, fontSize: 12.5, color: '#c0392b', wordBreak: 'break-all' },
      actions: { marginTop: 10, display: 'flex', gap: 8 },
      smallBtn: { padding: '5px 12px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit', fontSize: 12.5, cursor: 'pointer' },
    }

    const LauncherPage = () => {
      const [rows, setRows] = useState([])
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)

      const refresh = useCallback(async () => {
        const d = await jget(API_LIST)
        if (d.ok) setRows(Array.isArray(d.rows) ? d.rows : [])
      }, [])

      useEffect(() => {
        refresh()
        const t = setInterval(refresh, 3000)
        return () => clearInterval(t)
      }, [refresh])

      const launch = async () => {
        setBusy(true)
        setMsg('')
        const d = await jpost(API_LAUNCH)
        if (!d.ok) setMsg('启动失败：' + (d.error || '未知错误'))
        else if (d.reused) setMsg('已经有一个在跑，直接打开它——没有新建，不会多占内存。')
        else setMsg('正在启动……拿到 token 后会自动出现在列表里（最长约 2 分钟）')
        setBusy(false)
        refresh()
      }

      const stop = async (nm) => {
        const d = await jpost(API_STOP + '?name=' + encodeURIComponent(nm))
        if (!d.ok) setMsg('停止失败：' + (d.error || '未知错误'))
        else setMsg('已停止；目录保留。要连目录一起删，请用 purge=true（工具）或 ?purge=1（HTTP）。')
        refresh()
      }

      const open = (url) => {
        if (url) window.open(url, '_blank', 'noopener')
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
            { style: S.btn, disabled: busy, onClick: launch },
            busy ? '处理中…' : running ? '打开已在跑的实例' : '＋ 拉起 DSH web 实例',
          ),
        ),
        h('div', { style: S.hint }, '单实例上限：只保留一个 DSH web 端（独立 DSH_HOME / DSH_SOMA_DIR / 端口 19000+）。已经有在跑的时候，这个按钮只会打开它，不会新建——所以不会越点越占内存。'),
        msg ? h('div', { style: S.msg }, msg) : null,
        rows.length === 0
          ? h('div', { style: S.empty }, '还没有实例。点上面的按钮拉一个。')
          : h(
              'div',
              null,
              rows.map((r) =>
                h(
                  'div',
                  { key: r.name, style: S.row },
                  h(
                    'div',
                    { style: S.rowHead },
                    h('span', { style: S.badge(r) }, r.status || 'unknown'),
                    h('span', { style: S.name }, r.name),
                    h('span', { style: S.meta }, '端口 ' + r.port),
                    h('span', { style: S.meta }, r.alive ? '运行中' : '进程不在了'),
                    r.idle
                      ? h('span', { style: S.meta }, `空闲 ${r.idle.idleMinutes} 分钟，${r.idle.autoStopIn} 分钟后自动关`)
                      : null,
                  ),
                  r.url ? h('div', { style: S.url }, h('a', { href: r.url, target: '_blank', rel: 'noopener', style: S.link }, r.url)) : null,
                  r.error ? h('div', { style: S.err }, r.error) : null,
                  h(
                    'div',
                    { style: S.actions },
                    r.url ? h('button', { style: S.smallBtn, onClick: () => open(r.url) }, '打开') : null,
                    h('button', { style: S.smallBtn, onClick: () => stop(r.name) }, '停止'),
                  ),
                ),
              ),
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
