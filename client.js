window.__ModuleLoader__.load({
  id: 'dsh-kairos',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const COLORS = {
      bg: 'var(--dsw-alias-bg-base)',
      panel: 'var(--dsw-alias-bg-layer-1)',
      soft: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      borderStrong: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warning: 'var(--dsw-alias-state-warn-primary)',
      danger: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }

    const STATUS = {
      due: { label: '已到期', color: COLORS.danger, order: 0 },
      waiting: { label: '等待到期', color: COLORS.warning, order: 1 },
      stored: { label: '长期记忆', color: COLORS.brand, order: 2 },
      done: { label: '已完成', color: COLORS.success, order: 3 },
      cancelled: { label: '已取消', color: COLORS.idle, order: 4 },
    }

    function formatTime(value) {
      if (!value) return '未设置时间'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    }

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

    function StatusPill({ status }) {
      const meta = STATUS[status] || STATUS.stored
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '3px 9px',
            borderRadius: '999px',
            border: '1px solid ' + COLORS.border,
            background: COLORS.soft,
            color: meta.color,
            fontSize: '12px',
            lineHeight: '18px',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          style: { width: '6px', height: '6px', borderRadius: '50%', background: meta.color },
        }),
        meta.label,
      )
    }

    function CountCard({ label, value, accent }) {
      return h(
        'div',
        {
          style: {
            flex: '1 1 120px',
            minWidth: '120px',
            padding: '14px 16px',
            borderRadius: '12px',
            background: COLORS.panel,
            border: '1px solid ' + COLORS.border,
          },
        },
        h('div', { style: { color: COLORS.secondary, fontSize: '12px', marginBottom: '6px' } }, label),
        h('div', { style: { color: accent || COLORS.primary, fontSize: '24px', fontWeight: 650, lineHeight: '30px' } }, String(value || 0)),
      )
    }

    function TicketChip({ ticket }) {
      return h(
        'span',
        {
          title: ticket.title || ticket.id,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            maxWidth: '100%',
            padding: '4px 9px',
            borderRadius: '7px',
            border: '1px solid ' + COLORS.border,
            background: COLORS.soft,
            color: COLORS.secondary,
            fontSize: '12px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          },
        },
        h('span', { style: { color: COLORS.primary } }, ticket.title || ticket.id),
        ticket.state ? h('span', null, ticket.state) : null,
      )
    }

    function FactCard({ fact }) {
      const meta = STATUS[fact.status] || STATUS.stored
      const hasEvidence = Boolean(fact.evidence)
      return h(
        'article',
        {
          style: {
            padding: '15px 16px',
            borderRadius: '12px',
            background: COLORS.panel,
            border: '1px solid ' + COLORS.border,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: '12px', justifyContent: 'space-between' } },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { style: { fontSize: '15px', fontWeight: 600, color: COLORS.primary, lineHeight: '22px' } }, fact.subject),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '6px', color: COLORS.secondary, fontSize: '12px' } },
              h('span', null, fact.kind || 'fact'),
              h('span', null, formatTime(fact.dueAt)),
              h('span', null, fact.delivery === 'notify' ? '纯提醒' : '需要交付物'),
              fact.status === 'stored' ? h('span', null, fact.reviewed ? '议程已审视' : '等待议程审视') : null,
            ),
          ),
          h(StatusPill, { status: fact.status }),
        ),
        fact.text
          ? h('p', { style: { margin: '10px 0 0', color: COLORS.secondary, fontSize: '13px', lineHeight: '20px', whiteSpace: 'pre-wrap' } }, fact.text)
          : null,
        fact.tickets && fact.tickets.length
          ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '10px' } }, fact.tickets.map((ticket) => h(TicketChip, { key: ticket.id, ticket })))
          : null,
        hasEvidence
          ? h(
              'details',
              { style: { marginTop: '10px', color: COLORS.secondary, fontSize: '12px' } },
              h('summary', { style: { cursor: 'pointer', color: meta.color } }, '证据与来源'),
              h('div', { style: { marginTop: '8px', whiteSpace: 'pre-wrap', lineHeight: '19px' } }, fact.evidence),
            )
          : null,
      )
    }

    function Section({ title, hint, facts }) {
      return h(
        'section',
        { style: { marginTop: '24px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px', marginBottom: '10px' } },
          h('h2', { style: { margin: 0, fontSize: '15px', fontWeight: 650, color: COLORS.primary } }, title),
          hint ? h('span', { style: { color: COLORS.secondary, fontSize: '12px' } }, hint) : null,
        ),
        facts.length
          ? h('div', { style: { display: 'grid', gap: '10px' } }, facts.map((fact) => h(FactCard, { key: fact.id, fact })))
          : h(
              'div',
              {
                style: {
                  padding: '24px',
                  borderRadius: '12px',
                  border: '1px dashed ' + COLORS.borderStrong,
                  color: COLORS.secondary,
                  fontSize: '13px',
                  textAlign: 'center',
                },
              },
              '暂无记录',
            ),
      )
    }

    function AvailabilitySection({ availability }) {
      const data = availability || { busy: false, nextAvailableAt: '', items: [] }
      const items = Array.isArray(data.items) ? data.items : []
      return h(
        'section',
        { style: { marginTop: '24px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px', marginBottom: '10px' } },
          h('h2', { style: { margin: 0, fontSize: '15px', fontWeight: 650, color: COLORS.primary } }, '忙碌时段'),
          h('span', { style: { color: COLORS.secondary, fontSize: '12px' } }, '全局可用性，与单个事件无关'),
        ),
        h(
          'div',
          {
            style: {
              padding: '15px 16px',
              borderRadius: '12px',
              background: COLORS.panel,
              border: '1px solid ' + COLORS.border,
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' } },
            h(
              'span',
              {
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '3px 9px',
                  borderRadius: '999px',
                  border: '1px solid ' + COLORS.border,
                  background: COLORS.soft,
                  color: data.busy ? COLORS.warning : COLORS.success,
                  fontSize: '12px',
                  lineHeight: '18px',
                },
              },
              h('span', {
                style: {
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: data.busy ? COLORS.warning : COLORS.success,
                },
              }),
              data.busy ? '当前忙碌' : '当前空闲',
            ),
            h(
              'span',
              { style: { color: COLORS.secondary, fontSize: '12px' } },
              data.busy && data.nextAvailableAt
                ? '下一个可用时间：' + formatTime(data.nextAvailableAt)
                : '没有正在生效的忙碌限制',
            ),
          ),
          items.length
            ? h(
                'div',
                { style: { display: 'grid', gap: '8px', marginTop: '12px' } },
                items.map((item) =>
                  h(
                    'div',
                    {
                      key: item.id,
                      style: {
                        display: 'flex',
                        flexWrap: 'wrap',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '10px 12px',
                        borderRadius: '9px',
                        background: COLORS.soft,
                        border: '1px solid ' + COLORS.border,
                        fontSize: '12px',
                      },
                    },
                    h('span', { style: { color: COLORS.primary, fontWeight: 600 } }, item.title || '忙碌'),
                    h('span', { style: { color: COLORS.secondary } },
                      formatTime(item.startAt) + ' – ' + formatTime(item.endAt)),
                  ),
                ),
              )
            : h(
                'div',
                { style: { marginTop: '10px', color: COLORS.secondary, fontSize: '12px' } },
                '暂无手动设置的忙碌时段',
              ),
        ),
      )
    }

    function Panel() {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(true)

      const load = React.useCallback(async () => {
        try {
          const response = await fetch('/kairos/api/overview', { headers: { accept: 'application/json' } })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const next = await response.json()
          setData(next)
          setError('')
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        void load()
        const timer = setInterval(() => void load(), 8000)
        return () => clearInterval(timer)
      }, [load])

      if (loading && !data) {
        return h('div', { style: { padding: '48px', color: COLORS.secondary, background: COLORS.bg, minHeight: '100%' } }, '正在读取 Kairos 记忆…')
      }

      if (error && !data) {
        return h(
          'div',
          { style: { padding: '48px', color: COLORS.primary, background: COLORS.bg, minHeight: '100%' } },
          h('h1', { style: { fontSize: '20px', margin: '0 0 8px' } }, 'Kairos 暂时不可用'),
          h('p', { style: { color: COLORS.secondary, lineHeight: '22px' } }, error),
          h('button', {
            onClick: () => void load(),
            style: {
              marginTop: '8px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid ' + COLORS.borderStrong,
              background: COLORS.panel,
              color: COLORS.primary,
              cursor: 'pointer',
            },
          }, '重试'),
        )
      }

      const counts = data.counts || {}
      const facts = data.facts || []
      const upcoming = facts
        .filter((fact) => fact.status === 'due' || fact.status === 'waiting')
        .sort((a, b) => String(a.dueAt || '').localeCompare(String(b.dueAt || '')))
      const memories = facts
        .filter((fact) => fact.status === 'stored')
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      const history = facts
        .filter((fact) => fact.status === 'done' || fact.status === 'cancelled')
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, 20)

      return h(
        'div',
        {
          style: {
            minHeight: '100%',
            overflow: 'auto',
            padding: '26px 28px 64px',
            background: COLORS.bg,
            color: COLORS.primary,
            fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
          },
        },
        h(
          'div',
          { style: { maxWidth: '1080px', margin: '0 auto' } },
          h(
            'header',
            { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' } },
            h(
              'div',
              null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
                h('span', { style: { display: 'inline-flex', color: COLORS.brand } }, h(KairosIcon, { size: 24, active: true })),
                h('h1', { style: { margin: 0, fontSize: '22px', fontWeight: 650 } }, 'Kairos 记忆与议程'),
              ),
              h('p', { style: { margin: '8px 0 0', color: COLORS.secondary, fontSize: '13px', lineHeight: '21px' } },
                'Router 记住的长期事实、即将到来的提醒，以及它们产生的工单。只读视图。',
              ),
            ),
            h('button', {
              onClick: () => void load(),
              style: {
                flex: '0 0 auto',
                padding: '7px 12px',
                borderRadius: '8px',
                border: '1px solid ' + COLORS.border,
                background: COLORS.panel,
                color: COLORS.secondary,
                cursor: 'pointer',
                fontSize: '12px',
              },
            }, loading ? '刷新中…' : '刷新'),
          ),
          error ? h('div', { style: { marginTop: '12px', color: COLORS.danger, fontSize: '12px' } }, '刷新失败：' + error) : null,
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '20px' } },
            h(CountCard, { label: '待审视长期记忆', value: counts.pendingReview, accent: COLORS.brand }),
            h(CountCard, { label: '等待到期', value: counts.waiting, accent: COLORS.warning }),
            h(CountCard, { label: '已到期', value: counts.due, accent: COLORS.danger }),
            h(CountCard, { label: '已完成', value: counts.done, accent: COLORS.success }),
          ),
          h(
            'div',
            {
              style: {
                display: 'flex',
                flexWrap: 'wrap',
                gap: '8px',
                marginTop: '14px',
                padding: '11px 14px',
                borderRadius: '10px',
                background: COLORS.soft,
                border: '1px solid ' + COLORS.border,
                color: COLORS.secondary,
                fontSize: '12px',
              },
            },
            h('span', null, '议程审视每 ' + Math.round((data.agenda?.intervalSeconds || 900) / 60) + ' 分钟一次'),
            h('span', null, '每轮最多 ' + (data.agenda?.maxFacts || 8) + ' 条'),
            h('span', null, '共 ' + (counts.total || 0) + ' 条事实'),
            data.stateDir ? h('span', { title: data.stateDir }, '本地记忆库') : null,
          ),
          h(AvailabilitySection, { availability: data.availability }),
          h(Section, { title: '接下来的提醒', hint: '按到期时间排序', facts: upcoming }),
          h(Section, { title: '长期记忆', hint: '尚无到期时间；由议程审视决定是否安排', facts: memories }),
          h(Section, { title: '最近完成与取消', hint: '最多显示 20 条', facts: history }),
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: 'kairos', order: 40, label: 'Kairos' },
          KairosIcon,
        ),
      )
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: 'kairos' }, Panel),
      )
    }

    return { inject: ['slots'], apply }
  },
})
