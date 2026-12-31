window.__ModuleLoader__.load({
  id: 'dsh-kairos',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function KairosIcon({ size = 18, active = false }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2 : 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 12, cy: 12, r: 8.5 }),
        h('path', { d: 'M12 7.5v4.8l3.1 1.8' }),
        h('path', { d: 'M7.4 4.9 6 3.5M16.6 4.9 18 3.5' }),
      )
    }

    function Panel() {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState(false)
      React.useEffect(() => {
        let disposed = false, timer
        async function refresh() {
          try {
            const response = await fetch('/kairos/api/overview', { cache: 'no-store', signal: AbortSignal.timeout(6000) })
            if (!response.ok) throw new Error()
            const value = await response.json()
            if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new Error()
            if (!disposed) { setData(value); setError(false) }
          } catch {
            if (!disposed) setError(true)
          } finally {
            if (!disposed) timer = setTimeout(refresh, 5000)
          }
        }
        refresh()
        return () => { disposed = true; clearTimeout(timer) }
      }, [])

      const pane = { padding: '28px', overflow: 'auto', height: '100%', color: 'var(--dsw-alias-label-primary)' }
      if (!data || error) return h('section', { style: pane, role: 'status' },
        error ? '未连接 Kairos。请在本机启动全双工 Host，再打开对应 DSH 页面。' : '正在读取 Kairos 状态…')
      const local = 'http://127.0.0.1:' + data.port
      const border = '1px solid var(--dsw-alias-border-l1)'
      const secondary = 'var(--dsw-alias-label-secondary)'
      const section = { border, borderRadius: 14, padding: 18, background: 'var(--dsw-alias-bg-layer-1)' }
      const cards = [
        ['设备', data.connected ? '在线' : '等待连接'],
        ['实时语音', data.voice ? '已就绪' : '未连接'],
        ['DSH Router', data.router ? '已就绪' : '等待会话'],
        ['正在进行', data.runs + ' 场'],
        ['待命服务', data.services + ' 项'],
        ['可读长期记忆', data.memories + ' 条'],
      ]
      const links = [
        ['实时工作台', local + '/', '查看全双工状态、现场活动和主动服务，管理设备授权。'],
        ['全局记忆', local + '/memory', '查看和管理当前绑定的长期记忆，浏览本机 Memo-RSI 图谱。'],
        ...(data.home ? [['Kairos App', 'http://127.0.0.1:' + (data.homePort || 3195) + '/', '连接已启动的家庭应用。首次使用需要配对。']] : []),
        ['架构演示', local + '/architecture', '查看前台对话和后台任务的处理流程。'],
      ]
      return h('section', { style: pane }, h('div', { style: { maxWidth: 900, margin: 'auto' } },
        h('h1', { style: { margin: 0, fontSize: 26 } }, 'Kairos'),
        h('p', { style: { color: secondary } }, data.active ? '当前设备已授权' : '请先在工作台授权设备'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 12 } },
          cards.map(([label, value]) => h('div', { key: label, style: section },
            h('div', { style: { color: secondary, fontSize: 13 } }, label),
            h('strong', { style: { display: 'block', marginTop: 6, fontSize: 18 } }, value)))),
        h('h2', { style: { marginTop: 28, fontSize: 17 } }, '本机入口'),
        links.map(([label, href, hint]) => h('a', { key: href, href, target: '_blank', rel: 'noopener noreferrer',
          style: { ...section, color: 'inherit', display: 'block', marginBottom: 10, textDecoration: 'none' } },
          h('strong', null, label + ' ↗'), h('div', { style: { color: secondary, marginTop: 6 } }, hint)))))
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: 'kairos', order: 40, label: 'Kairos' }, KairosIcon))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'kairos' }, Panel))
    }
    return { inject: ['slots'], apply }
  },
})
