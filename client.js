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

    const EVENT_STATUS = {
      remembered: { label: '已记住', color: COLORS.secondary },
      upcoming: { label: '即将发生', color: COLORS.brand },
      scheduled: { label: '已安排服务', color: COLORS.brand },
      pending_review: { label: '待重审', color: COLORS.warning },
      pending: { label: '待处理', color: COLORS.warning },
      in_progress: { label: '执行中', color: COLORS.brand },
      ended: { label: '已过去', color: COLORS.idle },
      resolved: { label: '已解决', color: COLORS.success },
      expired: { label: '已过期', color: COLORS.idle },
    }
    const CLOSED_EVENTS = new Set(['ended', 'resolved', 'expired'])
    const STATUS_URL = 'http://127.0.0.1:3084/'
    const UNIT_STATUS = {
      draft: { label: '服务待定', color: COLORS.idle },
      stale: { label: '服务待重审', color: COLORS.warning },
      cancelled: { label: '服务已取消', color: COLORS.idle },
    }
    const SERVICE_STATUS = {
      due: { label: '已到期', color: COLORS.danger },
      waiting: { label: '等待到期', color: COLORS.warning },
      stored: { label: '尚未安排', color: COLORS.secondary },
      done: { label: '已提交', color: COLORS.brand },
      cancelled: { label: '已取消', color: COLORS.idle },
    }

    function formatTime(value, timeZone) {
      if (!value) return '未设置时间'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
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

    function StatusPill({ meta }) {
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

    function ticketLabel(ticket) {
      const outcomes = { completed: '已完成', stopped: '已停止' }
      const reports = { ready: '已提交成果', waiting: '等待中', blocked: '受阻', failed: '失败', dropped: '已放弃' }
      const assignments = { pending: '待执行', running: '执行中', ended: '本轮执行已结束' }
      if (ticket.outcome) return outcomes[ticket.outcome] || ticket.outcome
      if (ticket.needsAttention) return '待处理'
      return reports[ticket.reportState] || assignments[ticket.assignmentState] || ticket.state || ticket.stage || '已建单'
    }

    function serviceStatus(fact, now) {
      if (fact.status === 'waiting' && Date.parse(fact.dueAt) <= now) return SERVICE_STATUS.due
      if (fact.status === 'done') {
        return {
          ...SERVICE_STATUS.done,
          label: fact.delivery === 'notify' ? '已提交投递' : '已进入工单流程',
        }
      }
      return SERVICE_STATUS[fact.status] || SERVICE_STATUS.stored
    }

    const cardStyle = { borderRadius: '12px', border: '1px solid ' + COLORS.border, background: COLORS.panel }
    const metadataStyle = { display: 'flex', flexWrap: 'wrap', gap: '6px 14px', color: COLORS.secondary, fontSize: '12px' }
    const textStyle = { color: COLORS.secondary, fontSize: '13px', lineHeight: '21px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }
    const buttonStyle = {
      padding: '7px 12px', borderRadius: '8px', border: '1px solid ' + COLORS.border,
      background: COLORS.panel, color: COLORS.primary, cursor: 'pointer', fontSize: '12px',
    }

    function eventStatus(event) {
      return event.displayStatus || (CLOSED_EVENTS.has(event.status) ? event.status : 'remembered')
    }

    function TicketChip({ ticket }) {
      return h(
        'span',
        {
          title: ticket.id,
          style: {
            padding: '4px 9px',
            borderRadius: '7px',
            border: '1px solid ' + COLORS.border,
            background: COLORS.panel,
            color: COLORS.secondary,
            fontSize: '12px',
            overflowWrap: 'anywhere',
          },
        },
        h('span', { style: { color: COLORS.primary } }, ticket.title || '工单'),
        ' · ' + ticketLabel(ticket),
      )
    }

    function ServiceRow({ fact, now }) {
      const agendaCandidate = fact.status === 'stored' && fact.delivery !== 'notify'
      const evidence = fact.evidence || (fact.observationIds || []).length > 0
      return h(
        'li',
        { style: { padding: '12px 14px', borderRadius: '9px', background: COLORS.soft, listStyle: 'none' } },
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '6px 12px' } },
          h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, fact.subject),
          h(StatusPill, { meta: serviceStatus(fact, now) }),
        ),
        h('div', { style: { ...metadataStyle, marginTop: '4px' } },
          h('span', null, fact.delivery === 'notify' ? '提醒' : '交付任务'),
          fact.dueAt ? h('time', { dateTime: fact.dueAt }, '到期 ' + formatTime(fact.dueAt, fact.dueDetails?.timeZone)) : null,
          agendaCandidate ? h('span', null, fact.reviewed ? '议程已审视' : '等待议程审视') : null,
        ),
        fact.text && fact.text !== fact.subject ? h('p', { style: { ...textStyle, margin: '6px 0 0' } }, fact.text) : null,
        fact.tickets?.length ? h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
          fact.tickets.map(ticket => h(TicketChip, { key: ticket.id, ticket })),
        ) : null,
        evidence ? h(
          'details',
          { style: { ...textStyle, marginTop: '6px' } },
          h('summary', { style: { cursor: 'pointer' } }, '证据与来源'),
          fact.evidence ? h('div', null, fact.evidence) : null,
          fact.observationIds?.length ? h('div', null, '观察记录 ' + fact.observationIds.join('、')) : null,
        ) : null,
      )
    }

    const EVENT_FACT_KIND = { schedule: '日程', topic: '议题', need: '需求', preference: '偏好', note: '备注' }

    function EventCard({ event, now, onDelete, deleting, deleteError, canDelete }) {
      const unit = event.unit
      const unitStatus = unit && UNIT_STATUS[unit.status]
      const nextService = (unitStatus ? [] : event.services)
        .filter(fact => (fact.status === 'waiting' || fact.status === 'due') && fact.dueAt)
        .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0]
      return h(
        'details',
        { style: cardStyle },
        h(
          'summary',
          { style: { padding: '14px 16px', cursor: 'pointer', overflowWrap: 'anywhere', color: COLORS.primary } },
          h('strong', { style: { marginLeft: '4px', fontSize: '15px' } }, event.title),
          h(
            'span',
            { style: { ...metadataStyle, alignItems: 'center', marginTop: '8px', paddingLeft: '17px' } },
            h(StatusPill, { meta: EVENT_STATUS[eventStatus(event)] || EVENT_STATUS.remembered }),
            unitStatus && eventStatus(event) !== 'pending_review' ? h(StatusPill, { meta: unitStatus }) : null,
            event.time ? h('time', { dateTime: event.time }, '事件时间 ' + formatTime(event.time, event.timeDetails?.timeZone)) : null,
            nextService ? h('time', { dateTime: nextService.dueAt }, '下个服务到期 ' + formatTime(nextService.dueAt, nextService.dueDetails?.timeZone)) : null,
            h('span', null, event.services.length ? event.services.length + ' 项服务' : '暂无主动服务'),
          ),
        ),
        h(
          'div',
          { style: { borderTop: '1px solid ' + COLORS.border, padding: '14px 16px 16px' } },
          event.participants.length ? h('div', { style: metadataStyle }, '参与人 ' + event.participants.join('、')) : null,
          event.context ? h('p', { style: { ...textStyle, margin: '8px 0 0' } }, event.context) : null,
          event.facts.length ? h(
            'section',
            { style: { marginTop: '12px' } },
            h('h3', { style: { margin: '0 0 5px', fontSize: '13px' } }, '记忆要点'),
            h('ul', { style: { ...textStyle, margin: 0, paddingLeft: '20px' } }, event.facts.map(fact => h(
              'li', { key: fact.id },
              (EVENT_FACT_KIND[fact.kind] || fact.kind) + ' · ' + fact.text + (fact.status === 'resolved' ? '（已解决）' : ''),
            ))),
          ) : null,
          event.cues.length ? h(
            'section',
            { style: { marginTop: '12px' } },
            h('h3', { style: { margin: '0 0 5px', fontSize: '13px' } }, '关注线索'),
            h('ul', { style: { ...textStyle, margin: 0, paddingLeft: '20px' } }, event.cues.map((cue, index) => h(
              'li', { key: index }, [cue.at ? formatTime(cue.at, event.timeDetails?.timeZone) : cue.when, cue.reason].filter(Boolean).join(' · '),
            ))),
          ) : null,
          event.services.length ? h(
            'section',
            { style: { marginTop: '14px' } },
            h('h3', { style: { margin: '0 0 6px', fontSize: '13px' } }, '主动服务'),
            h('ul', { style: { display: 'grid', gap: '8px', margin: 0, padding: 0 } },
              event.services.map(fact => h(ServiceRow, { key: fact.id, fact, now })),
            ),
          ) : null,
          canDelete ? h(
            'div',
            { style: { marginTop: '14px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
            h('button', {
              type: 'button', disabled: Boolean(deleting), style: { ...buttonStyle, color: COLORS.danger },
              onClick: () => void onDelete(event),
            }, deleting === event.id ? '正在删除…' : '删除事件'),
            deleteError ? h('span', { role: 'alert', style: { ...textStyle, color: COLORS.danger } }, deleteError) : null,
          ) : null,
        ),
      )
    }

    function AvailabilitySection({ availability }) {
      if (!availability) return h('p', { style: textStyle }, '忙碌时段暂不可用')
      const data = availability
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


    const SERVICE_NAMES = { server: 'DSH', feishu: '飞书', voice: 'Duet', esp32: 'ESP32' }
    const SUPERVISOR_STATES = {
      running: '运行中', stopped: '已停止', starting: '启动中', stopping: '停止中', error: '异常',
      orphaned: '服务在运行，Supervisor 已退出',
    }

    const RSI_SLOT_LABELS = {
      gate: '感知门控',
      agenda: '议程',
      arbitration: '时机仲裁',
      action: '渠道行动',
    }
    const MEMORY_MODALITY_LABELS = {
      feishu: '飞书',
      voice: '语音',
      vision: '视觉',
      audio_cue: '环境音',
    }
    const TRACE_DECISION_LABELS = {
      OBSERVED: '已记录观察',
      CANDIDATE: '触发建议',
      SILENT: '保持静默',
    }

    const SERVICE_STATES = { active: '运行中', paused: '已暂停', stopped: '已停用', skipped: '已跳过', completed: '本次已触发' }
    const SERVICE_ACTIONS = { voice: '语音', message: '消息', report: '报告' }
    const SERVICE_COMMANDS = { stop: '停用', skip: '跳过本次', resume: '恢复', adopt: '标记已采用', crystallize: '固化为工具' }

    function EmergentSection({ refreshAt }) {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [commandError, setCommandError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const requestVersion = React.useRef(0)
      const load = React.useCallback(async command => {
        const version = ++requestVersion.current
        if (command) {
          setBusy(true)
          setNotice('')
          setError('')
          setCommandError('')
        }
        try {
          const response = await fetch('/kairos/api/rsi/services', {
            headers: { 'X-Kairos-Request': '1', 'content-type': 'application/json' },
            method: command ? 'POST' : 'GET',
            body: command ? JSON.stringify(command) : undefined,
            signal: AbortSignal.timeout(10000),
          })
          if (!command && response.status === 404) return
          const result = await response.json()
          if (version !== requestVersion.current) return
          if (!response.ok) throw new Error(result.error || 'HTTP ' + response.status)
          setData(result)
          setError('')
          if (command?.kind === 'offer') setNotice(command.accept ? '请求已提交，请等待处理。' : '已记录，今后会少推这类建议。')
        } catch (err) {
          if (version === requestVersion.current) {
            if (command) setCommandError(err.message)
            else setError(err.message)
          }
        } finally {
          if (command) setBusy(false)
        }
      }, [])
      React.useEffect(() => { if (!busy) void load() }, [load, refreshAt])
      if (!data && !error) return null
      const services = data?.services || []
      const offers = (data?.offers || []).filter(o => o.status === 'open')
      const tools = data?.tools || []
      const control = (label, command) => h('button', {
        key: label, type: 'button', style: buttonStyle, disabled: busy, onClick: () => void load(command),
      }, label)
      const rating = a => {
        if (a.feedback) return '已反馈 · ' + (a.feedback === 'positive' ? '更主动' : '少打扰')
        if (a.canRate === false || a.interrupted || !a.outboxIds.length || a.status !== (a.action === 'voice' ? 'played' : 'sent')) return null
        return [
          control('不喜欢，暂停此服务', { kind: 'rate', actionId: a.actionId, positive: false }),
          control('更主动', { kind: 'rate', actionId: a.actionId, positive: true }),
        ]
      }
      return h('section', { style: { ...cardStyle, marginTop: '14px', padding: '12px 16px' } },
        h('h2', { style: { margin: 0, fontSize: '15px' } },
          '涌现服务 · ' + services.length + ' 项 · ' + (data?.workflows?.length || 0) + ' 个流程 · 已固化工具 ' +
            tools.filter(t => t.status === 'active').length + ' 个'),
        error || commandError ? h('p', { role: 'alert', style: { ...textStyle, color: COLORS.danger } }, error || commandError) : null,
        notice ? h('p', { role: 'status', style: textStyle }, notice) : null,
        data && !data.enabled ? h('p', { style: textStyle }, '自动发现已关闭') : null,
        h('div', { 'aria-live': 'polite' },
          offers.map(o => h('article', { key: o.id, style: { ...textStyle, marginTop: '12px', overflowWrap: 'anywhere' } },
            h('div', { style: metadataStyle }, '主动建议（不会启用现场规则） · ' + formatTime(o.createdAt) +
              (o.expiresAt ? ' · 有效至 ' + formatTime(o.expiresAt) : '')),
            h('strong', {}, o.title),
            h('div', {}, o.text),
            o.channel === 'report' ? h('div', { style: metadataStyle }, o.recordTitle
              ? '确认生成会附上这项观察的本轮记录 · ' + o.recordTitle
              : '没有关联到观察记录，只能提供建议或列出缺少的资料。') : null,
            h('div', { style: metadataStyle }, o.channel === 'report'
              ? '点击后将请求生成材料，完成后只发到安装者绑定的私聊。'
              : '点击后将这条建议发到安装者绑定的私聊。'),
            h('div', { style: { ...metadataStyle, marginTop: '6px' } },
              control(o.channel === 'report' ? '生成材料' : '发给我', { kind: 'offer', offerId: o.id, accept: true }),
              control('少推这类', { kind: 'offer', offerId: o.id, accept: false }))))),
        data && !services.length && !offers.length ? h('p', { style: textStyle }, '暂时没有已安装的服务。') : null,
        services.map(s => {
          const id = s.serviceId
          const log = data.audit.filter(a => a.serviceId === id).slice(-6).reverse()
          const actions = data.actions.filter(a => a.serviceId === id).reverse()
          const tool = tools.find(t => t.toolId === (s.toolId || s.progress?.toolId) && t.status === 'active')
          const workflow = data.workflows?.find(w => w.workflowId === s.workflowId)
          const progress = s.progress
          const unit = ['continuous', 'cumulative'].includes(s.spec?.mode) ? ' 秒' : ' 次'
          const command = (kind, actionId) => control(SERVICE_COMMANDS[kind], { serviceId: id, kind, actionId })
          const paused = s.state === 'paused'
          const scope = [s.subject !== s.goal && s.subject, s.conditionActor && '行为人 ' + s.conditionActor,
            s.actor && '接收者 ' + s.actor, s.recurring === true ? '每次满足条件时' : s.recurring === false ? '仅一次' : '',
            s.sampling?.until && '截至 ' + formatTime(s.sampling.until)].filter(Boolean).join(' · ')
          return h('details', { key: id, style: { ...textStyle, overflowWrap: 'anywhere', borderTop: '1px solid ' + COLORS.border, marginTop: '10px', paddingTop: '10px' } },
            h('summary', { style: { cursor: 'pointer', color: COLORS.primary, fontWeight: 600 } },
              s.goal + ' · ' + (SERVICE_STATES[s.state] || s.state) + ' · v' + s.revision,
              paused ? h('span', { style: { ...metadataStyle, color: COLORS.warning } },
                (s.reason || '已暂停') + (data.enabled ? ' · 展开后可恢复' : '')) : null,
              h('span', { style: metadataStyle }, '适用范围　' + (scope || '未指定')),
              h('span', { style: metadataStyle }, '触发条件　' + s.condition)),
            h('p', { style: metadataStyle }, [s.origin === 'latent' ? '推断需求' : '自然约定',
              SERVICE_ACTIONS[s.action], '第 ' + s.run + ' 次运行'].join(' · ')),
            s.visualWatch && !s.condition?.startsWith(s.visualWatch) ? h('div', {}, '观察内容　' + s.visualWatch) : null,
            !paused && s.reason ? h('div', {}, '原因　' + s.reason) : null,
            h('div', {}, '来源　' + s.evidenceIds.join('、')),
            s.success && s.success !== s.goal ? h('div', {}, '目标　' + s.success) : null,
            workflow ? h('div', {}, '流程　' + workflow.steps.join(' → ')) : null,
            progress ? h('div', {}, '进度　' + Number(progress.progress.toFixed(1)) + ' / ' + progress.threshold + unit +
              (progress.engine === 'generated' ? ' · 使用固化工具' : ' · 按工作流执行')) : null,
            tool ? h('div', {}, '已注册工具　' + tool.toolId + ' · v' + tool.version + ' · 通过 ' + tool.testsPassed + ' 项测试') : null,
            h('div', { style: { ...metadataStyle, margin: '10px 0' } },
              s.state === 'active' ? command('skip') : null,
              ['paused', 'stopped'].includes(s.state) ? command('resume') : command('stop'),
              !tool && !paused && s.state !== 'stopped' ? command('crystallize') : null),
            h('strong', {}, '近期交付和反馈'),
            !actions.length ? h('div', {}, '尚未投递') : null,
            actions.map(a => h('div', { key: a.actionId, style: { margin: '6px 0' } },
              h('div', {}, formatTime(a.deliveredAt || a.createdAt) + ' · ' + (a.cancelled ? '已取消' : a.status) +
                (a.adopted ? ' · 已采用' : '')),
              h('div', { style: metadataStyle }, [...a.outboxIds, ...(a.messageIds || [])].join(' · ') || '暂无渠道回执'),
              a.deliveredAt && !a.cancelled ? h('div', { style: metadataStyle },
                !a.adopted ? command('adopt', a.actionId) : null,
                rating(a)) : null)),
            log.map((entry, i) => h('div', { key: i }, formatTime(entry.at) + ' · ' + entry.kind + ' · ' + entry.reason)))
        }))
    }

    function MemoRsiSection({ refreshAt }) {
      const [rsi, setRsi] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [revokingId, setRevokingId] = React.useState('')
      const [msg, setMsg] = React.useState('')

      const loadRsi = React.useCallback(async () => {
        try {
          const response = await fetch('/kairos/api/rsi/overview', {
            headers: { accept: 'application/json', 'X-Kairos-Request': '1' },
            signal: AbortSignal.timeout(5000),
          })
          if (response.ok) setRsi(await response.json())
        } catch {
          // Sidecar optional
        }
      }, [])

      React.useEffect(() => { void loadRsi() }, [loadRsi, refreshAt])

      async function triggerReflect() {
        setBusy(true)
        setMsg('')
        try {
          const response = await fetch('/kairos/api/rsi/reflect', {
            method: 'POST',
            headers: { 'X-Kairos-Request': '1', 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(20000),
          })
          const result = await response.json()
          setMsg(result.report?.reason || (result.ok ? '反思完成' : result.error))
          await loadRsi()
        } catch (err) {
          setMsg('反思请求失败：' + err.message)
        } finally {
          setBusy(false)
        }
      }

      async function rollbackTo(targetVersion) {
        setBusy(true)
        setMsg('')
        try {
          const response = await fetch('/kairos/api/rsi/rollback', {
            method: 'POST',
            headers: { 'X-Kairos-Request': '1', 'content-type': 'application/json' },
            body: JSON.stringify({ targetVersion, reason: '面板手动回滚' }),
            signal: AbortSignal.timeout(8000),
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          setMsg('已回滚至 v' + targetVersion)
          await loadRsi()
        } catch (err) {
          setMsg('回滚失败：' + err.message)
        } finally {
          setBusy(false)
        }
      }

      async function revokeMemory(sourceId) {
        setRevokingId(sourceId)
        setMsg('')
        try {
          const response = await fetch('/kairos/api/rsi/memories/revoke', {
            method: 'POST',
            headers: { 'X-Kairos-Request': '1', 'content-type': 'application/json' },
            body: JSON.stringify({ sourceId, reason: '面板手动遗忘' }),
            signal: AbortSignal.timeout(10000),
          })
          const result = await response.json()
          if (!response.ok) throw new Error(result.error || ('HTTP ' + response.status))
          setMsg('已遗忘该条长期记忆')
          await loadRsi()
        } catch (err) {
          setMsg('遗忘失败：' + err.message)
        } finally {
          setRevokingId('')
        }
      }

      if (!rsi || !rsi.healthy) {
        return h('section', { style: { ...cardStyle, marginTop: '14px', padding: '12px 16px' } },
          h('h2', { style: { margin: 0, fontSize: '15px' } }, 'MemoProAgent × RSI 演进'),
          h('p', { style: { ...textStyle, marginTop: '6px', color: COLORS.secondary } },
            rsi?.error ? 'Sidecar 未连接：' + rsi.error : '正在等待 Memo-RSI Sidecar 就绪…'))
      }

      const pb = rsi.playbook
      const activeRules = (pb?.rules || []).filter(r => r.status === 'active')
      const memories = Array.isArray(rsi.activeMemories) ? rsi.activeMemories : []
      const traces = Array.isArray(rsi.recentTraces) ? rsi.recentTraces : []
      return h('section', { style: { ...cardStyle, marginTop: '14px', padding: '12px 16px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('h2', { style: { margin: 0, fontSize: '15px' } },
            `MemoProAgent × RSI · 个人策略 v${pb?.version ?? 0}`),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: () => void triggerReflect() },
              busy ? '处理中…' : '触发慢回路反思'),
            pb?.parentVersion !== null && pb?.parentVersion !== undefined ? h('button', {
              type: 'button', style: buttonStyle, disabled: busy, onClick: () => void rollbackTo(pb.parentVersion),
            }, `回滚到 v${pb.parentVersion}`) : null)),
        msg ? h('p', { role: 'status', style: { ...textStyle, marginTop: '6px', color: COLORS.brand } }, msg) : null,
        activeRules.length
          ? h('ul', { style: { ...textStyle, paddingInlineStart: '18px', marginTop: '8px' } },
              activeRules.map(rule => h('li', { key: rule.id },
                `[${RSI_SLOT_LABELS[rule.slot] || rule.slot}] ${rule.text}`)))
          : h('p', { style: { ...textStyle, marginTop: '8px', color: COLORS.secondary } }, '暂无个人校准规则（默认基线策略）'),
        h('details', { style: { marginTop: '10px', borderTop: '1px solid ' + COLORS.border, paddingTop: '10px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, color: COLORS.primary } },
            `已记住的长期记忆（${memories.length} 条）`),
          memories.length
            ? h('ul', { style: { display: 'grid', gap: '8px', margin: '10px 0 0', padding: 0 } },
                memories.map(item => h('li', {
                  key: item.sourceId,
                  style: {
                    listStyle: 'none', padding: '10px 12px', borderRadius: '9px',
                    background: COLORS.soft, border: '1px solid ' + COLORS.border,
                  },
                },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('div', { style: { ...metadataStyle, fontSize: '12px' } },
                    h('span', { style: { color: COLORS.primary, fontWeight: 600 } },
                      MEMORY_MODALITY_LABELS[item.modality] || item.modality),
                    h('time', { dateTime: item.occurredAt }, formatTime(item.occurredAt)),
                    h('span', null, item.indexed ? '已建图谱索引' : '热缓冲待索引')),
                  h('button', {
                    type: 'button',
                    disabled: Boolean(revokingId),
                    style: { ...buttonStyle, padding: '3px 9px', fontSize: '12px', color: COLORS.danger },
                    onClick: () => void revokeMemory(item.sourceId),
                  }, revokingId === item.sourceId ? '遗忘中…' : '遗忘')),
                h('p', { style: { ...textStyle, color: COLORS.primary, margin: '6px 0 0' } },
                  item.rewrite || item.text),
                item.text && item.rewrite && item.text !== item.rewrite
                  ? h('p', { style: { ...textStyle, fontSize: '12px', margin: '4px 0 0' } }, '原文：' + item.text)
                  : null,
                item.entities?.length
                  ? h('div', { style: { ...metadataStyle, marginTop: '6px', fontSize: '12px' } },
                      '实体：' + item.entities.join('、'))
                  : null)))
            : h('p', { style: { ...textStyle, margin: '8px 0 0', color: COLORS.secondary } }, '当前暂无活跃长期记忆')),
        h('details', { style: { marginTop: '10px', borderTop: '1px solid ' + COLORS.border, paddingTop: '10px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, color: COLORS.primary } },
            `近期主动决策记录（${traces.length} 条）`),
          traces.length
            ? h('ul', { style: { ...textStyle, paddingInlineStart: '18px', margin: '8px 0 0' } },
                traces.map(tr => h('li', { key: tr.traceId },
                  `${MEMORY_MODALITY_LABELS[tr.modality] || tr.modality} · ${formatTime(tr.occurredAt)} · ${TRACE_DECISION_LABELS[tr.decision] || tr.decision}${tr.routerOutcome ? ` (${tr.routerOutcome})` : ''}`)))
            : h('p', { style: { ...textStyle, margin: '8px 0 0', color: COLORS.secondary } }, '暂无决策记录')))
    }

    async function statusRequest(url, path, options) {
      const response = await fetch(new URL(path, url), {
        cache: 'no-store', signal: AbortSignal.timeout(20000), ...options,
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'HTTP ' + response.status)
      return result
    }

    function StatusSection({ url }) {
      const [status, setStatus] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [sending, setSending] = React.useState(false)
      const [error, setError] = React.useState('')
      const [openedOperation, setOpenedOperation] = React.useState(false)
      const refreshInFlight = React.useRef(null)
      const refresh = React.useCallback(async () => {
        if (refreshInFlight.current) return refreshInFlight.current
        setRefreshing(true)
        const request = statusRequest(url, 'api/status')
          .then(result => { setStatus(result); setError('') })
          .catch(cause => { setError(cause.message === 'Failed to fetch' ? '无法连接本机状态监控器' : cause.message) })
          .finally(() => { refreshInFlight.current = null; setRefreshing(false) })
        refreshInFlight.current = request
        return request
      }, [url])

      const working = ['pending', 'running'].includes(status?.operation?.state)
      React.useEffect(() => { void refresh() }, [refresh])
      React.useEffect(() => {
        if (!working) return
        const timer = setInterval(() => void refresh(), 1500)
        return () => clearInterval(timer)
      }, [working, refresh])

      async function action(name) {
        if (name === 'stop' && !window.confirm('停止 Kairos？正在运行的任务可能中断。独立监控页仍可用于启动。')) return
        setSending(true)
        try {
          const result = await statusRequest(url, 'api/' + name, {
            method: 'POST', headers: { 'X-Kairos-CSRF': status.csrfToken },
          })
          if (name === 'open-kairos') {
            window.location.assign(result.url)
            return
          }
          setOpenedOperation(true)
          setStatus(current => ({ ...current, operation: result.operation }))
          if (refreshInFlight.current) await refreshInFlight.current
          await refresh()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setSending(false)
        }
      }

      const blocked = working || sending || Boolean(error)
      const supervisorState = status?.supervisor?.status
      const statusLabel = status
        ? SUPERVISOR_STATES[supervisorState] || (status.services?.server?.ready ? '运行中' : '状态未知')
        : refreshing ? '正在检查' : '状态未知'
      const operationError = status?.operation?.error
      const badgeColor = error ? COLORS.danger : status?.services?.server?.ready ? COLORS.success : COLORS.secondary
      return h(
        'section',
        { style: { ...cardStyle, padding: '14px 16px', marginTop: '14px' }, 'aria-label': 'Kairos Status' },
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px' } },
          h('h2', { style: { margin: 0, fontSize: '15px' } }, 'Kairos Status'),
          h(StatusPill, { meta: { label: error ? '连接异常' : statusLabel, color: badgeColor } }),
          h('span', { style: { flex: '1 1 0' } }),
          h('button', { type: 'button', disabled: refreshing || sending, style: buttonStyle, onClick: () => void refresh() }, '刷新状态'),
          h('button', { type: 'button', disabled: blocked || !status?.canStart, style: buttonStyle, onClick: () => void action('start') }, '启动 Kairos'),
          h('button', { type: 'button', disabled: blocked || !status?.canStop, style: buttonStyle, onClick: () => void action('stop') }, '停止 Kairos'),
        ),
        status ? h(
          'div',
          { style: { ...metadataStyle, marginTop: '10px' } },
          Object.entries(SERVICE_NAMES).map(([name, label]) => {
            const service = status.services?.[name]
            const serviceState = service?.ready ? '就绪' : service?.enabled === false ? '未启用' : service?.alive ? '运行中' : '未就绪'
            return h('span', { key: name }, label + ' · ' + serviceState)
          }),
        ) : null,
        error || operationError ? h('p', { role: 'alert', style: { ...textStyle, color: COLORS.danger, margin: '8px 0 0' } }, error || operationError) : null,
        working ? h('p', { role: 'status', style: { ...textStyle, margin: '8px 0 0' } }, status.operation.action === 'start' ? '正在启动 Kairos…' : '正在停止 Kairos…') : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
          h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', style: { color: COLORS.brand, fontSize: '12px' } }, '打开独立监控'),
          openedOperation && status?.canOpenKairos && !blocked ? h(
            'button', { type: 'button', style: buttonStyle, onClick: () => void action('open-kairos') }, '重新打开 Kairos',
          ) : null,
        ),
      )
    }

    function Panel({ openSession } = {}) {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(true)
      const [filter, setFilter] = React.useState('all')
      const [deleting, setDeleting] = React.useState(null)
      const [deleteError, setDeleteError] = React.useState(null)
      const loadVersion = React.useRef(0)

      const load = React.useCallback(async () => {
        const version = ++loadVersion.current
        try {
          const response = await fetch('/kairos/api/overview', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const next = await response.json()
          if (version !== loadVersion.current) return
          setData(next)
          setError('')
        } catch (cause) {
          if (version === loadVersion.current) setError(cause.message)
        } finally {
          if (version === loadVersion.current) setLoading(false)
        }
      }, [])

      async function deleteEvent(event) {
        if (deleting || !window.confirm('删除「' + event.title + '」？未触发的关联提醒和计划将一并移除。')) return
        setDeleting(event.id)
        setDeleteError(null)
        try {
          const response = await fetch('/kairos/api/events/delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-Kairos-Request': '1' },
            body: JSON.stringify({ eventId: event.id }),
            signal: AbortSignal.timeout(10000),
          })
          const result = await response.json()
          if (!response.ok || !result.ok) throw new Error(result.error || 'HTTP ' + response.status)
          void load()
          setData(current => ({ ...current, events: current.events.filter(item => item.id !== event.id) }))
        } catch (cause) {
          setDeleteError({ id: event.id, message: cause.message })
        } finally {
          setDeleting(null)
        }
      }

      React.useEffect(() => {
        void load()
        const timer = setInterval(() => void load(), 8000)
        return () => clearInterval(timer)
      }, [load])

      const events = data?.events || []
      const active = events.filter(event => !CLOSED_EVENTS.has(eventStatus(event)))
      const closed = events.filter(event => CLOSED_EVENTS.has(eventStatus(event)))
      const filters = [
        { key: 'all', label: '全部', events },
        { key: 'active', label: '未结束', events: active },
        { key: 'closed', label: '已结束', events: closed },
      ]
      const visible = filters.find(item => item.key === filter).events
      const unlinked = data?.unlinkedFacts || data?.facts || []
      const now = Date.parse(data?.generatedAt)

      return h(
        'div',
        {
          style: {
            boxSizing: 'border-box',
            height: '100%',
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
                h('h1', { style: { margin: 0, fontSize: '22px', fontWeight: 650 } }, 'Kairos 事件记忆'),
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
          h(AvailabilitySection, { availability: data?.availability }),
          data?.canViewRsi === true ? h(EmergentSection, { refreshAt: data.generatedAt }) : null,
          data?.canViewRsi === true ? h(MemoRsiSection, { refreshAt: data.generatedAt }) : null,
          data?.statusUrl || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost'
            ? h(StatusSection, { url: data?.statusUrl || STATUS_URL }) : null,
          error ? h('div', { role: 'status', style: { marginTop: '12px', color: COLORS.danger, fontSize: '12px' } }, '事件记忆刷新失败：' + error) : null,
          h(
            'div',
            { role: 'group', 'aria-label': '按事件状态筛选', style: { display: 'flex', flexWrap: 'wrap', gap: '8px', margin: '20px 0 12px' } },
            filters.map(item => h('button', {
              key: item.key,
              type: 'button',
              'aria-pressed': filter === item.key,
              onClick: () => setFilter(item.key),
              style: {
                padding: '7px 12px',
                borderRadius: '8px',
                border: '1px solid ' + (filter === item.key ? COLORS.brand : COLORS.border),
                background: COLORS.panel,
                color: filter === item.key ? COLORS.brand : COLORS.secondary,
                cursor: 'pointer',
              },
            }, item.label + ' ' + item.events.length)),
          ),
          visible.length
            ? h('div', { style: { display: 'grid', gap: '10px' } }, visible.map(event => h(EventCard, {
                key: event.id, event, now, onDelete: deleteEvent, deleting,
                canDelete: data?.canDeleteEvents === true && !error,
                deleteError: deleteError?.id === event.id ? deleteError.message : null,
              })))
            : h('div', { style: { ...cardStyle, padding: '24px', textAlign: 'center', color: COLORS.secondary } },
                loading ? '正在读取事件记忆…' : data?.events === undefined ? '当前服务尚未加载事件视图' : filter === 'all' ? '暂无事件记忆' : '暂无此状态的事件',
              ),
          unlinked.length ? h(
            'details',
            { style: { ...cardStyle, marginTop: '14px' } },
            h('summary', { style: { padding: '12px 16px', cursor: 'pointer', color: COLORS.secondary } },
              (data?.events === undefined ? '现有服务 ' : '未关联事件的服务 ') + unlinked.length,
            ),
            h('ul', { style: { display: 'grid', gap: '8px', margin: 0, padding: '0 16px 16px' } },
              unlinked.map(fact => h(ServiceRow, { key: fact.id, fact, now })),
            ),
          ) : null,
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
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'kairos' }, () =>
        h(Panel, { openSession: sessionId => ctx.get('uiWorkspace')?.openSession(sessionId) })))
    }

    return { inject: ['slots', 'uiWorkspace'], apply }
  },
})
