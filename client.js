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

    function ObservationInference({ inference, openSession }) {
      const shadow = inference?.shadow
      if (!shadow && !inference?.decisionModel) return null
      const phases = { configured: '等待推理', queued: '已提交会话', requested: '请求中', accepted: '已记录结果', failed: '失败' }
      const stages = { session: '会话', selection: '模型选择', attachment: '图片附件', request: '模型请求', result: '判断结果' }
      const round = shadow?.roundId?.split('-').at(-1)
      const shadowState = !shadow ? null : phases[shadow.state]
        + (round ? ' · 第 ' + round + ' 轮' : '')
        + (shadow.stage ? ' · ' + stages[shadow.stage] : '')
        + (shadow.reason ? ' · ' + shadow.reason : '')
      return h('dl', { style: { ...textStyle, display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 12px',
        margin: '10px 0 0' } },
      inference?.decisionModel ? h(React.Fragment, null,
        h('dt', null, '生效模型'), h('dd', { style: { margin: 0 } }, inference.decisionModel)) : null,
      shadow ? h(React.Fragment, null,
        h('dt', null, inference?.authority === 'dsh-session' ? 'DSH 会话模型' : '影子模型'),
        h('dd', { style: { margin: 0, overflowWrap: 'anywhere' } },
          h('div', null, (shadow.actualModel || shadow.configuredModel) + (shadow.actualModel ? '' : '（配置）')),
          h('div', { style: { color: shadow.state === 'failed' ? COLORS.danger : COLORS.secondary } }, shadowState),
          inference.lastResult ? h('div', null, inference.lastResult.summary) : null,
          shadow.sessionId && openSession ? h('button', { type: 'button', style: { ...buttonStyle, marginTop: '6px' },
            onClick: () => openSession(shadow.sessionId) }, '打开 DSH 会话') : null)) : null)
    }

    function ObservationTaskSection({ refreshAt, openSession }) {
      const [task, setTask] = React.useState(undefined)
      const [latestFinished, setLatestFinished] = React.useState(undefined)
      const [error, setError] = React.useState('')
      const [stopping, setStopping] = React.useState(false)
      const version = React.useRef(0)
      const mutation = React.useRef(false)
      const path = '/kairos/api/observation-task'

      const read = React.useCallback(async () => {
        if (mutation.current) return
        const request = ++version.current
        try {
          const response = await fetch(path, { headers: { 'X-Kairos-Request': '1' }, signal: AbortSignal.timeout(8000) })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const result = await response.json()
          if (request === version.current) {
            setTask(result.task)
            setLatestFinished(result.latestFinished)
            setError('')
          }
        } catch (cause) {
          if (request === version.current) {
            setTask(undefined)
            setError('读取持续感知状态失败。' + cause.message)
          }
        }
      }, [])

      React.useEffect(() => {
        void read()
        const timer = setInterval(() => void read(), 3000)
        return () => {
          clearInterval(timer)
          ++version.current
        }
      }, [read])

      React.useEffect(() => { if (refreshAt) void read() }, [read, refreshAt])

      async function stop(id) {
        if (mutation.current) return
        mutation.current = true
        ++version.current
        setStopping(true)
        try {
          const response = await fetch(path, {
            method: 'POST', headers: { 'X-Kairos-Request': '1', 'content-type': 'application/json' },
            body: JSON.stringify({ id }), signal: AbortSignal.timeout(8000),
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const result = await response.json()
          setTask(result.task)
          setLatestFinished(result.latestFinished)
          setError('')
        } catch (cause) {
          setError('停止持续感知任务失败。' + cause.message)
        } finally {
          mutation.current = false
          setStopping(false)
        }
      }

      const frame = task?.latestFrame
      const stage = task === null ? '当前无持续感知任务' : task === undefined ? '正在读取任务状态'
        : task.phase === 'confirming' ? '等待确认活动开始' : '持续感知中'

      return h('section', { style: { marginTop: '20px', padding: '16px', border: '1px solid ' + COLORS.border,
        borderRadius: '10px', background: COLORS.panel } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' } },
          h('h2', { style: { margin: 0, fontSize: '16px' } }, '持续感知'),
          task ? h('button', { type: 'button', style: buttonStyle, disabled: stopping,
            onClick: () => void stop(task.id) }, stopping ? '正在停止…' : '停止任务') : null),
        !error || task ? h('p', { role: 'status', style: { margin: '8px 0 0', color: COLORS.secondary } }, stage) : null,
        error ? h('p', { role: 'status', style: { margin: '8px 0 0', color: COLORS.danger } }, error) : null,
        h(ObservationInference, { inference: task?.inference, openSession }),
        latestFinished ? h('details', { style: { marginTop: '10px' } },
          h('summary', { style: { ...textStyle, cursor: 'pointer' } }, '最近结束的任务 · ' + formatTime(latestFinished.closedAt)),
          h(ObservationInference, { inference: latestFinished.inference, openSession })) : null,
        frame ? h('figure', { style: { margin: '10px 0 0' } },
          h('img', { src: frame.imageUrl, alt: '当前任务最近采集的画面', style: { display: 'block', maxWidth: '100%',
            maxHeight: '320px', objectFit: 'contain', borderRadius: '6px' } }),
          h('figcaption', { style: { marginTop: '6px', color: COLORS.secondary, fontSize: '12px' } },
            h('time', { dateTime: frame.capturedAt }, '采集于 ' + formatTime(frame.capturedAt))))
          : task ? h('p', { style: { margin: '8px 0 0', color: COLORS.secondary } }, '等待首帧') : null)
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

    function StandingAgreementsSection({ agreements, error }) {
      const body = error ? h('p', { role: 'status', style: { color: COLORS.danger } }, '无法读取长期约定（' + error + '）')
        : agreements === null ? h('p', { role: 'status', style: { color: COLORS.secondary } }, '正在读取长期约定…')
        : !agreements.length ? h('p', { style: { color: COLORS.secondary } }, '暂无长期约定')
        : agreements.map(agreement => h('details', { key: agreement.id, style: { marginTop: '8px' } },
            h('summary', { style: { cursor: 'pointer', overflowWrap: 'anywhere' } },
              (agreement.subjectPersonName ? agreement.subjectPersonName + ' · ' : '') + agreement.activity + ' · ',
              agreement.status === 'revoked' ? '已撤销' : '生效中',
              ' · 第 ' + agreement.revision + ' 版'),
            h('div', { style: { ...textStyle, marginTop: '6px', paddingInlineStart: '16px' } },
              h('div', null, '触发条件 · ' + agreement.condition),
              h('div', null, '提醒内容 · ' + agreement.response),
              agreement.recipientRole ? h('div', null, '受话人 · ' + agreement.recipientRole) : null,
              agreement.evidence.map(citation => h('blockquote', {
                key: JSON.stringify([citation.messageId, citation.quote]),
                style: { margin: '6px 0 10px', paddingInlineStart: '8px', borderInlineStart: '2px solid ' + COLORS.border },
              }, citation.quote)),
            ),
          ))
      return h('section', { style: { ...cardStyle, marginTop: '14px', padding: '12px 16px' } },
        h('h2', { style: { margin: 0, fontSize: '15px' } }, '长期约定'),
        body,
      )
    }

    function HouseholdMemorySections({ refreshAt }) {
      const [people, setPeople] = React.useState(null)
      const [agreements, setAgreements] = React.useState(null)
      const [currentIdentity, setCurrentIdentity] = React.useState(null)
      const [identityHistory, setIdentityHistory] = React.useState([])
      const [identityRefresh, setIdentityRefresh] = React.useState(0)
      const [error, setError] = React.useState('')
      const [enrollmentSupport, setEnrollmentSupport] = React.useState(null)
      const [enrollment, setEnrollment] = React.useState(null)
      const [enrollmentError, setEnrollmentError] = React.useState('')
      const [enrollmentPending, setEnrollmentPending] = React.useState(false)
      const enrollmentActive = enrollment?.status === 'awaiting_confirmation' || enrollment?.status === 'processing'
      async function enrollmentRequest(action) {
        setEnrollmentPending(true)
        setEnrollmentError('')
        try {
          const response = await fetch('/kairos/api/person-enrollment', {
            method: 'POST', headers: { 'X-Kairos-Request': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify(action), signal: AbortSignal.timeout(8000),
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          if (action.action === 'unbind') {
            setIdentityRefresh(count => count + 1)
          } else {
            setEnrollment((await response.json()).enrollment)
          }
        } catch (cause) {
          setEnrollmentError('登记操作失败（' + cause.message + '）')
        } finally {
          setEnrollmentPending(false)
        }
      }
      async function correctIdentity(event, observationId) {
        event.preventDefault()
        const raw = new FormData(event.currentTarget).get('person')
        try {
          const response = await fetch('/kairos/api/identity-correction', {
            method: 'POST', headers: { 'X-Kairos-Request': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              taskId: currentIdentity.taskId, observationId, ...(raw ? { personId: raw } : {}),
            }),
            signal: AbortSignal.timeout(8000),
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          setEnrollmentError('')
          setIdentityRefresh(count => count + 1)
        } catch (cause) {
          setEnrollmentError('身份纠正失败（' + cause.message + '）')
        }
      }
      React.useEffect(() => {
        if (!enrollmentActive) return
        const controller = new AbortController()
        const poll = async () => {
          try {
            const response = await fetch('/kairos/api/person-enrollment', {
              headers: { 'X-Kairos-Request': '1' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
            })
            if (!response.ok) throw new Error('HTTP ' + response.status)
            const { enrollment: current } = await response.json()
            if (controller.signal.aborted) return
            setEnrollment(current)
            setEnrollmentError('')
            if (current?.status === 'completed') {
              setPeople(rows => rows?.map(person => person.id === current.personId
                ? { ...person, bindings: { ...person.bindings, [current.modality]: true } } : person) ?? null)
            }
          } catch (cause) {
            if (!controller.signal.aborted) setEnrollmentError('读取登记状态失败（' + cause.message + '）')
          }
        }
        const timer = setInterval(() => void poll(), 1000)
        return () => { clearInterval(timer); controller.abort() }
      }, [enrollmentActive])
      React.useEffect(() => {
        const controller = new AbortController()
        fetch('/kairos/api/people', {
          headers: { accept: 'application/json', 'X-Kairos-Request': '1' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        })
          .then(response => {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.json()
          })
          .then(result => {
            if (controller.signal.aborted) return
            setPeople(result.people)
            setAgreements(result.standingAgreements ?? [])
            setCurrentIdentity(result.currentIdentity ?? null)
            setIdentityHistory(result.identityHistory ?? [])
            setEnrollmentSupport(result.enrollmentSupport)
            setError('')
          })
          .catch(cause => {
            if (!controller.signal.aborted) {
              setPeople(null)
              setAgreements(null)
              setCurrentIdentity(null)
              setIdentityHistory([])
              setError(cause.message)
            }
          })
        return () => controller.abort()
      }, [refreshAt, identityRefresh])

      const body = error ? h('p', { role: 'status', style: { color: COLORS.danger } }, '无法读取人物记忆（' + error + '）')
        : people === null ? h('p', { role: 'status', style: { color: COLORS.secondary } }, '正在读取人物记忆…')
        : !people.length ? h('p', { style: { color: COLORS.secondary } }, '暂无人物资料')
        : people.map(person => h('details', { key: person.id, style: { marginTop: '8px' } },
            h('summary', { style: { cursor: 'pointer' } }, person.name),
            person.bindings ? h('div', { style: { ...textStyle, display: 'flex', flexWrap: 'wrap', gap: '8px 12px' } },
              ...['voice', 'face'].map(modality => {
                const label = modality === 'voice' ? '声纹' : '人脸'
                return h('div', { key: modality },
                  label + (person.bindings[modality] ? '已绑定' : '未绑定'),
                  enrollmentSupport?.[modality] && !person.bindings[modality] ? h('button', {
                    type: 'button', style: { ...buttonStyle, marginInlineStart: '6px' }, disabled: enrollmentActive || enrollmentPending,
                    onClick: () => void enrollmentRequest({ action: 'start', personId: person.id, modality }),
                  }, '登记' + label) : person.bindings[modality] ? h('button', {
                    type: 'button', style: { ...buttonStyle, marginInlineStart: '6px' }, disabled: enrollmentPending,
                    onClick: () => {
                      if (window.confirm('确认应本人请求解除' + label + '绑定？')) {
                        void enrollmentRequest({ action: 'unbind', personId: person.id, modality })
                      }
                    },
                  }, '解除' + label) : null,
                )
              }),
            ) : null,
            enrollment?.personId === person.id ? h('div', { style: textStyle, role: 'status' },
              ({ awaiting_confirmation: '请本人在 ESP32 上确认后采样', processing: '正在本机提取特征', completed: '登记完成', failed: '登记失败', cancelled: '登记已取消' })[enrollment.status],
              enrollmentActive ? h('button', {
                type: 'button', style: { ...buttonStyle, marginInlineStart: '6px' }, disabled: enrollmentPending,
                onClick: () => void enrollmentRequest({ action: 'cancel', id: enrollment.id }),
              }, '取消登记') : null,
            ) : null,
            person.aliases.length ? h('p', { style: { color: COLORS.secondary } }, '称谓 ' + person.aliases.join('、')) : null,
            person.relationship ? h('p', null, person.relationship) : null,
            person.currentActivityRole ? h('div', { style: textStyle },
              h('p', null, '当前活动角色 · ' + person.currentActivityRole.label),
              h('blockquote', { style: { margin: '6px 0 10px', paddingInlineStart: '8px', borderInlineStart: '2px solid ' + COLORS.border } },
                person.currentActivityRole.evidence.quote),
            ) : null,
            person.pendingActivityRole ? h('p', { style: textStyle },
              person.pendingActivityRole.label + ' · 暂缓点名 · ' + person.pendingActivityRole.reason,
            ) : null,
            person.relationships.length ? h('ul', { style: { paddingInlineStart: '20px' } },
              person.relationships.map(relation => h('li', {
                key: JSON.stringify([relation.personId, relation.relatedPersonId, relation.label]),
              },
                relation.personName + '是' + relation.relatedPersonName + '的' + relation.label,
                relation.evidence.map(citation => h('blockquote', {
                  key: JSON.stringify([citation.messageId, citation.quote]),
                  style: { margin: '6px 0 10px', paddingInlineStart: '8px', borderInlineStart: '2px solid ' + COLORS.border, color: COLORS.secondary, overflowWrap: 'anywhere' },
                }, citation.quote)),
              )),
            ) : null,
          ))
      return h(React.Fragment, null,
        h('section', { style: { ...cardStyle, marginTop: '14px', padding: '12px 16px' } },
          h('h2', { style: { margin: 0, fontSize: '15px' } }, '人物记忆'),
          enrollmentError ? h('p', { role: 'status', style: { color: COLORS.danger } }, enrollmentError) : null,
          body,
          currentIdentity && (currentIdentity.presence.length || currentIdentity.speech.length) ? h(
            'details', { style: { ...textStyle, marginTop: '10px' } },
            h('summary', null, '当前任务的在场与说话依据'),
            currentIdentity.presence.length ? h('p', null, '在场 · ' + currentIdentity.presence.map(person => person.name).join('、')) : null,
            currentIdentity.speech.slice(-8).map(turn => h('div', { key: turn.observationId },
              h('p', { style: { marginBottom: '4px' } }, (turn.speaker.name || (turn.speaker.status === 'conflict' ? '身份线索冲突' : '说话人待确定'))
                + ' · ' + turn.transcript),
              turn.speaker.sources?.length ? h('small', null, '身份线索 · ' + turn.speaker.sources
                .map(source => ({ voice: '声纹', text: '话语', workbench: '工作台纠正' })[source]).filter(Boolean).join('、')) : null,
              turn.identityChange ? h('small', null, ' · ' + (turn.identityChange === 'binding_removed' ? '已解绑' : '身份已纠正')) : null,
              h('form', { onSubmit: event => void correctIdentity(event, turn.observationId) },
                h('select', { name: 'person', 'aria-label': '纠正说话人' },
                  h('option', { value: '' }, '将说话人留待确定'),
                  ...people.map(person => h('option', { key: person.id, value: person.id }, person.name))),
                h('button', { type: 'submit', style: buttonStyle }, '纠正'),
              ),
            )),
          ) : null,
          identityHistory.length ? h('details', { style: { ...textStyle, marginTop: '10px' } },
            h('summary', null, '身份变更涉及的提醒'),
            h('ul', { style: { paddingInlineStart: '20px' } }, identityHistory.map(item => h('li', { key: item.id },
              [item.name, item.actualPlayback === 'played' ? '已播放' : '已撤回',
                item.identityChange === 'binding_removed' ? '已解绑' : '身份已纠正',
                formatTime(item.observedAt)].filter(Boolean).join(' · '),
            ))),
          ) : null,
        ),
        h(StandingAgreementsSection, { agreements, error }),
      )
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
          data?.canViewObservationTask === true ? h(ObservationTaskSection, { refreshAt: data.generatedAt, openSession }) : null,
          h(AvailabilitySection, { availability: data?.availability }),
          data?.canViewPeople === true ? h(HouseholdMemorySections, { refreshAt: data.generatedAt }) : null,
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
