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

    const memoryLocale = 'kairosMemory'
    const memoryLabels = {
      overview: ['记忆与议程', 'Memory and agenda'], v2: ['记忆 V2', 'Memory V2'], languageTag: ['zh-CN', 'en'],
      navigation: ['Kairos 导航', 'Kairos navigation'], scope: ['作用域', 'Scope'],
      personal: ['个人', 'Personal'], household: ['家庭', 'Household'], workspace: ['工作区', 'Workspace'],
      members: ['成员', 'Members'], claims: ['记忆条目', 'Memory entries'], actions: ['动作', 'Actions'],
      intents: ['未来提醒与约定', 'Future reminders and agreements'], work: ['工单', 'Work items'],
      refresh: ['刷新', 'Refresh'], loading: ['正在读取记忆…', 'Loading memory…'], empty: ['暂无记录', 'No records yet'],
      noScopes: ['暂无可用的记忆作用域。', 'No memory scopes are available.'],
      unavailable: ['记忆 V2 当前不可用。', 'Memory V2 is unavailable.'],
      forbidden: ['当前会话无权访问此请求。', 'This session cannot access the requested resource.'],
      requestError: ['请求失败，请重试。', 'Request failed. Try again.'],
      conflict: ['这条提醒已更新。请关闭当前确认并查看最新状态。', 'This reminder has changed. Dismiss this confirmation and review the updated state.'],
      shadow: ['影子模式', 'Shadow mode'], active: ['运行中', 'Active'],
      evidence: ['证据', 'Evidence'], explain: ['查看依据', 'Explain'], hide: ['收起依据', 'Hide explanation'],
      missingAction: ['该动作已无法查看。', 'This action is no longer available.'],
      history: ['获准时的决策', 'Recorded approval'], latestDecision: ['后续决策', 'Later decision'],
      dueAt: ['到期时间', 'Due'], expiresAt: ['失效时间', 'Expires'], uncertain: ['送达结果未确认', 'Delivery outcome unconfirmed'],
      validFrom: ['生效时间', 'Effective from'], conditional: ['按情境触发', 'Triggered by context'],
      ambient_claim: ['情境约定', 'Contextual agreement'], explicit_request: ['明确请求', 'Explicit request'],
      intentActive: ['已启用', 'Enabled'], paused: ['已暂停', 'Paused'],
      pauseIntent: ['暂停提醒', 'Pause reminder'], resumeIntent: ['恢复提醒', 'Resume reminder'], cancelIntent: ['取消提醒', 'Cancel reminder'],
      pausePrompt: ['暂停后，这条提醒将等待你恢复。', 'This reminder will stay paused until you resume it.'],
      resumePrompt: ['恢复这条提醒的自动评估。', 'Resume automatic evaluation for this reminder.'],
      cancelPrompt: ['取消后，这条提醒将停止触发。', 'Cancel this reminder and stop future triggers.'],
      pauseDone: ['提醒已暂停。', 'Reminder paused.'], resumeDone: ['提醒已恢复。', 'Reminder resumed.'],
      cancelDone: ['提醒已取消。', 'Reminder canceled.'], dismiss: ['关闭', 'Dismiss'],
      ticket: ['DSH 工单', 'DSH ticket'], report: ['报告', 'Report'],
      requested: ['待提交', 'Requested'], filtered: ['未通过准入', 'Filtered'], accepted: ['已受理', 'Accepted'],
      awaiting_report: ['等待报告', 'Awaiting report'], reported: ['报告已就绪', 'Report ready'], closed: ['已关闭', 'Closed'],
      unrecorded: ['暂无决策记录', 'No recorded decision'],
      revision: ['版本', 'Revision'],
      available: ['可用', 'Available'], withdrawn: ['已撤回', 'Withdrawn'],
      withdraw: ['撤回', 'Withdraw'], correct: ['更正', 'Correct'], cancel: ['取消', 'Cancel'],
      confirm: ['确认撤回', 'Confirm withdrawal'], save: ['保存更正', 'Save correction'],
      withdrawPrompt: ['撤回这条证据及其派生内容。', 'Withdraw this evidence and its derived content.'],
      correctPrompt: ['输入更正后的内容。保存后会撤回原证据。', 'Enter the corrected content. Saving withdraws the original evidence.'],
      replacement: ['更正内容', 'Corrected content'], saved: ['更正已保存。', 'Correction saved.'],
      withdrawnDone: ['证据已撤回。', 'Evidence withdrawn.'], working: ['正在处理…', 'Working…'],
      supports: ['支持', 'Supports'], contradicts: ['反驳', 'Contradicts'],
      intent_basis: ['意图来源', 'Intent source'], approval: ['获准依据', 'Approval evidence'],
      latest_decision: ['后续决策依据', 'Later decision evidence'],
      asserted: ['已记录', 'Asserted'], corroborated: ['已印证', 'Corroborated'],
      disputed: ['有争议', 'Disputed'], retracted: ['已撤回', 'Retracted'],
      observed: ['观察', 'Observed'], reported: ['转述', 'Reported'], inferred: ['推断', 'Inferred'], imported: ['导入', 'Imported'],
      queued: ['已排队', 'Queued'], dispatching: ['正在投递', 'Dispatching'], submitted: ['已提交', 'Submitted'], sending: ['正在发送', 'Sending'],
      sent: ['已送达', 'Sent'], unknown: ['待核实', 'Unconfirmed'], canceled: ['已取消', 'Canceled'],
      'local-file': ['本地文件', 'Local file'], 'feishu-private': ['飞书私聊', 'Feishu DM'], esp32: ['ESP32 设备', 'ESP32 device'],
      message: ['消息', 'Message'], asr: ['转写', 'Transcript'], vlm: ['视觉分析', 'Visual analysis'], connector: ['连接器', 'Connector'],
      image: ['图像', 'Image'], audio: ['音频', 'Audio'], confirmation: ['确认', 'Confirmation'],
      deliver: ['投递', 'Deliver'], silent: ['保持静默', 'Stay silent'], observe: ['继续观察', 'Observe'], wait: ['等待', 'Wait'],
      clock_due: ['已到提醒时间', 'The reminder is due'], conditions_supported: ['证据支持触发条件', 'Evidence supports the conditions'],
      not_yet_valid: ['尚未生效', 'The intent is not yet in effect'], not_due: ['尚未到期', 'The reminder is not due'],
      episode_in_future: ['该活动还未开始', 'The activity is in the future'], episode_missing: ['缺少活动信息', 'Activity context is missing'],
      actor_uncertain: ['成员身份待确认', 'The member identity is uncertain'], evidence_missing: ['需要更多证据', 'More evidence is needed'],
      evidence_conflicting: ['证据相互矛盾', 'The evidence conflicts'], exception_uncertain: ['例外条件待确认', 'An exception is uncertain'],
      independent_sources_missing: ['需要独立证据来源', 'Independent sources are needed'], invalid_intent: ['意图无效', 'The intent is invalid'],
      scope_mismatch: ['作用域不匹配', 'The scope does not match'], expired: ['意图已过期', 'The intent expired'],
      episode_outside_validity: ['活动不在有效时段内', 'The activity is outside the valid time window'],
      actor_mismatch: ['成员不匹配', 'The member does not match'], condition_refuted: ['证据否定触发条件', 'Evidence refutes a condition'],
      exception_applies: ['符合例外条件', 'An exception applies'], authorization_pending: ['等待授权', 'Authorization is pending'],
      authorization_denied: ['缺少有效授权', 'Authorization is unavailable'],
    }
    const memoryDictionaries = Object.fromEntries(['zh', 'en'].map((lang, index) => [lang,
      Object.fromEntries(Object.entries(memoryLabels).map(([key, values]) => [key, values[index]])),
    ]))
    const v2Button = {
      border: '1px solid ' + COLORS.border, borderRadius: '8px', padding: '6px 11px',
      background: COLORS.panel, color: COLORS.primary, fontSize: 'inherit', cursor: 'pointer',
    }
    const v2Card = { border: '1px solid ' + COLORS.border, borderRadius: '12px', background: COLORS.panel, padding: '13px 15px', minWidth: 0 }
    const v2Meta = { color: COLORS.secondary, fontSize: '12px', lineHeight: '19px', overflowWrap: 'anywhere' }
    const v2Row = { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }
    const v2Columns = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 335px), 1fr))', alignItems: 'start', gap: '16px' }
    const intentChanges = {
      active: { button: 'resumeIntent', prompt: 'resumePrompt', done: 'resumeDone' },
      paused: { button: 'pauseIntent', prompt: 'pausePrompt', done: 'pauseDone' },
      canceled: { button: 'cancelIntent', prompt: 'cancelPrompt', done: 'cancelDone' },
    }

    async function memoryRequest(command, input, signal) {
      const response = await fetch('/kairos/api/memory-v2/panel', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-kairos-panel-request': '1' },
        body: JSON.stringify({ command, ...input }),
      })
      if (response.status === 404) throw new Error('unavailable')
      if (response.status === 401 || response.status === 403) throw new Error('forbidden')
      if (response.status === 409) throw new Error('conflict')
      if (!response.ok) throw new Error('requestError')
      const body = await response.json()
      if (body.ok !== true) throw new Error('requestError')
      return body.result
    }

    function memoryError(t, error) {
      return t(['unavailable', 'forbidden', 'conflict'].includes(error?.message) ? error.message : 'requestError')
    }

    function memoryDenied(error) {
      return ['unavailable', 'forbidden'].includes(error?.message)
    }

    function memoryTime(value, timeZone, t) {
      return new Intl.DateTimeFormat(t('languageTag'), { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(value)
    }

    function v2Label(t, id) {
      return Object.hasOwn(memoryLabels, id) ? t(id) : String(id || '')
    }

    function MemoryList({ title, items, render, t }) {
      return h('section', { style: { minWidth: 0 } },
        h('h2', { style: { margin: '0 0 10px', fontSize: '16px' } }, title),
        h('div', { style: { display: 'grid', gap: '8px' } },
          items.length ? items.map(render) : h('p', { style: { ...v2Card, ...v2Meta, margin: 0 } }, t('empty')),
        ),
      )
    }

    function MemoryEvidence({ items, timeZone, onEdit, t }) {
      return h('ul', { style: { display: 'grid', gap: '7px', padding: 0, margin: '9px 0 0', listStyle: 'none' } }, items.map(item => {
        const id = item.id
        const withdrawn = item.status === 'withdrawn'
        const labels = [...(item.relations || []), item.stance, item.kind].filter(Boolean).map(value => v2Label(t, value))
        return h('li', { key: id, style: { ...v2Row, borderTop: '1px solid ' + COLORS.border, paddingTop: '7px' } },
          h('div', { style: v2Meta }, h('code', null, id),
            h('div', null, [withdrawn ? t('withdrawn') : t('available'), ...labels,
              item.occurredFrom == null ? '' : memoryTime(item.occurredFrom, timeZone, t)].filter(Boolean).join(' · '))),
          !withdrawn && item.canCorrect !== false && onEdit ? h('div', { style: v2Row },
            h('button', { type: 'button', style: v2Button, onClick: () => onEdit(id, 'correct') }, t('correct')),
            h('button', { type: 'button', style: { ...v2Button, color: COLORS.danger }, onClick: () => onEdit(id, 'withdraw') }, t('withdraw')),
          ) : null,
        )
      }))
    }

    function DecisionDetail({ title, decision, timeZone, t }) {
      return h('div', { style: { marginTop: '10px' } },
        h('strong', null, title),
        decision ? h('div', { style: v2Meta },
          [v2Label(t, decision.kind), v2Label(t, decision.reason), decision.evaluatedAt == null ? '' : memoryTime(decision.evaluatedAt, timeZone, t)].filter(Boolean).join(' · '),
        ) : h('div', { style: v2Meta }, t('unrecorded')),
      )
    }

    function IntentCard({ item, memberName, timeZone, onChange, t }) {
      const choices = item.state === 'active' ? ['paused', 'canceled'] : item.state === 'paused' ? ['active', 'canceled'] : []
      return h('article', { style: v2Card },
        h('div', { style: v2Row },
          h('strong', { style: { overflowWrap: 'anywhere' } }, item.title || item.id),
          h('span', { style: { ...v2Meta, color: item.state === 'paused' ? COLORS.warning : COLORS.secondary } },
            v2Label(t, item.state === 'active' ? 'intentActive' : item.state)),
        ),
        h('div', { style: { ...v2Meta, marginTop: '5px' } },
          [memberName(item.recipientPersonId), v2Label(t, item.channel),
            item.dueAt == null ? t('conditional') : `${t('dueAt')} ${memoryTime(item.dueAt, timeZone, t)}`,
          ].filter(Boolean).join(' · ')),
        h('div', { style: v2Meta },
          [v2Label(t, item.source), item.validFrom == null ? '' : `${t('validFrom')} ${memoryTime(item.validFrom, timeZone, t)}`,
            item.validUntil == null ? '' : `${t('expiresAt')} ${memoryTime(item.validUntil, timeZone, t)}`,
          ].filter(Boolean).join(' · ')),
        onChange && choices.length ? h('div', { style: { ...v2Row, justifyContent: 'flex-start', marginTop: '8px' } },
          choices.map(state => h('button', { key: state, type: 'button', style: { ...v2Button, ...(state === 'canceled' ? { color: COLORS.danger } : {}) },
            onClick: () => onChange(item, state),
          }, t(intentChanges[state].button))),
        ) : null,
      )
    }

    function WorkItemCard({ item, memberName, timeZone, t }) {
      return h('article', { style: v2Card },
        h('div', { style: v2Row },
          h('strong', { style: { overflowWrap: 'anywhere' } }, item.title || item.id),
          h('span', { style: { ...v2Meta, color: item.state === 'reported' ? COLORS.success : COLORS.secondary } }, v2Label(t, item.state)),
        ),
        h('div', { style: { ...v2Meta, marginTop: '5px' } },
          [memberName(item.requesterPersonId), item.requestedAt == null ? '' : memoryTime(item.requestedAt, timeZone, t)].filter(Boolean).join(' · ')),
        item.ticketId ? h('div', { style: v2Meta }, t('ticket'), ' ', h('code', null, item.ticketId)) : null,
        item.report ? h('div', { style: v2Meta }, `${t('report')} · ${t('revision')} ${item.report.version}`) : null,
      )
    }

    function MemoryV2Scope({ scope, refresh, t }) {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [selected, setSelected] = React.useState('')
      const [detail, setDetail] = React.useState(null)
      const [detailError, setDetailError] = React.useState('')
      const [edit, setEdit] = React.useState(null)
      const [result, setResult] = React.useState('')
      const [version, setVersion] = React.useState(0)
      const formRef = React.useRef(null)
      const writeRef = React.useRef(null)
      const scopeId = scope.id
      const timeZone = scope.timeZone

      React.useEffect(() => () => writeRef.current?.abort(), [])
      React.useEffect(() => {
        const request = new AbortController()
        setError('')
        memoryRequest('overview', { scopeId }, request.signal)
          .then(view => { if (!request.signal.aborted) setData(view) })
          .catch(cause => {
            if (request.signal.aborted) return
            if (memoryDenied(cause)) { setData(null); setDetail(null); setEdit(null) }
            setError(memoryError(t, cause))
          })
        return () => request.abort()
      }, [scopeId, refresh, version, t])
      React.useEffect(() => {
        if (!selected) return
        const request = new AbortController()
        memoryRequest('action-explain', { scopeId, id: selected }, request.signal)
          .then(view => {
            if (request.signal.aborted) return
            setDetail(view)
            setDetailError(view ? '' : t('missingAction'))
          })
          .catch(cause => {
            if (request.signal.aborted) return
            if (memoryDenied(cause)) setDetail(null)
            setDetailError(memoryError(t, cause))
          })
        return () => request.abort()
      }, [scopeId, selected, refresh, version, t])

      function onEdit(id, kind) {
        if (writeRef.current) return
        setResult('')
        setEdit({ id, kind, text: '', error: '', pending: false })
      }

      function onIntentChange(item, state) {
        if (writeRef.current) return
        setResult('')
        setEdit({ id: item.id, title: item.title, kind: 'intent', revision: item.revision, state, error: '', pending: false })
      }

      React.useEffect(() => {
        if (edit?.id) formRef.current?.focus()
      }, [edit?.id, edit?.kind])

      async function saveEdit(event) {
        event.preventDefault()
        if (!edit || writeRef.current || edit.conflict || (edit.kind === 'correct' && !edit.text.trim())) return
        const request = new AbortController()
        writeRef.current = request
        setEdit({ ...edit, pending: true, error: '' })
        try {
          if (edit.kind === 'intent') {
            await memoryRequest('intent-state', { scopeId, id: edit.id, revision: edit.revision, state: edit.state }, request.signal)
          } else {
            const correction = edit.kind === 'correct'
            await memoryRequest(correction ? 'evidence-correct' : 'evidence-withdraw', {
              scopeId, evidenceId: edit.id, ...(correction ? { replacementText: edit.text.trim() } : {}),
            }, request.signal)
          }
          if (request.signal.aborted) return
          setEdit(null)
          setResult(t(edit.kind === 'intent' ? intentChanges[edit.state].done : edit.kind === 'correct' ? 'saved' : 'withdrawnDone'))
          setVersion(previous => previous + 1)
        } catch (cause) {
          if (request.signal.aborted) return
          const conflict = edit.kind === 'intent' && cause?.message === 'conflict'
          setEdit({ ...edit, pending: false, conflict, error: memoryError(t, cause) })
          if (conflict) setVersion(previous => previous + 1)
        } finally {
          writeRef.current = null
        }
      }

      if (error && !data) return h('p', { role: 'alert', style: { color: COLORS.danger } }, error)
      if (!data) return h('p', { role: 'status', style: v2Meta }, t('loading'))
      const members = data.members || []
      const memberName = id => members.find(person => person.id === id)?.displayName || id
      const writable = data.canWrite !== false
      const claims = data.claims || []
      const actions = data.actions || []
      const intentEdit = edit?.kind === 'intent' ? intentChanges[edit.state] : null
      return h('div', { style: { display: 'grid', gap: '20px', fontSize: '13px' } },
        error ? h('div', { role: 'alert', style: { color: COLORS.danger } }, error) : null,
        result ? h('div', { role: 'status', style: { color: COLORS.success } }, result) : null,
        edit ? h('form', { onSubmit: saveEdit, ref: formRef, tabIndex: -1, style: v2Card },
          h('p', { style: { margin: '0 0 6px' } }, t(intentEdit?.prompt || (edit.kind === 'correct' ? 'correctPrompt' : 'withdrawPrompt'))),
          edit.title ? h('strong', null, edit.title) : h('code', { style: v2Meta }, edit.id),
          edit.kind === 'correct' ? h('textarea', { 'aria-label': t('replacement'), value: edit.text, disabled: edit.pending, maxLength: 4000, rows: 3,
            onChange: event => setEdit({ ...edit, text: event.target.value }),
            style: { ...v2Button, cursor: 'text', boxSizing: 'border-box', width: '100%', marginTop: '7px', fontFamily: 'inherit' },
          }) : null,
          edit.error ? h('div', { role: 'alert', style: { color: COLORS.danger } }, edit.error) : null,
          h('div', { style: { ...v2Row, justifyContent: 'flex-end', marginTop: '8px' } },
            h('button', { type: 'button', style: v2Button, disabled: edit.pending, onClick: () => setEdit(null) }, t(edit.conflict ? 'dismiss' : 'cancel')),
            h('button', { type: 'submit', style: { ...v2Button, color: edit.kind === 'withdraw' || edit.state === 'canceled' ? COLORS.danger : COLORS.brand },
              disabled: edit.pending || edit.conflict || (edit.kind === 'correct' && !edit.text.trim()),
            }, t(edit.pending ? 'working' : intentEdit?.button || (edit.kind === 'correct' ? 'save' : 'confirm'))),
          ),
        ) : null,
        h(MemoryList, { t, title: t('members'), items: members, render: person => h('div', { key: person.id, style: { ...v2Card, ...v2Row } },
          h('strong', null, person.displayName || person.id), person.displayName ? h('code', { style: v2Meta }, person.id) : null,
        ) }),
        h('div', { style: v2Columns },
          h(MemoryList, { t, title: t('intents'), items: data.intents || [], render: item => h(IntentCard, {
            key: item.id, item, memberName, timeZone, t, onChange: writable ? onIntentChange : undefined,
          }) }),
          h(MemoryList, { t, title: t('work'), items: data.work || [], render: item => h(WorkItemCard, {
            key: item.id, item, memberName, timeZone, t,
          }) }),
        ),
        h('div', { style: v2Columns },
          h(MemoryList, { t, title: t('claims'), items: claims, render: claim => h('article', { key: claim.id, style: v2Card },
            h('div', { style: v2Row }, h('strong', { style: { overflowWrap: 'anywhere' } }, claim.predicate || v2Label(t, claim.state)),
              h('span', { style: v2Meta }, v2Label(t, claim.state))),
            claim.value == null ? null : h('div', { style: { marginTop: '5px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' } }, String(claim.value)),
            h('div', { style: v2Meta }, [memberName(claim.subjectPersonId), v2Label(t, claim.origin), `${t('revision')} ${claim.revision}`,
              claim.recordedAt == null ? '' : memoryTime(claim.recordedAt, timeZone, t)].filter(Boolean).join(' · ')),
            claim.evidence?.length ? h('details', { style: { marginTop: '7px' } },
              h('summary', { style: { cursor: 'pointer', color: COLORS.secondary } }, t('evidence')),
              h(MemoryEvidence, { items: claim.evidence, timeZone, t, onEdit: writable && claim.state !== 'retracted' ? onEdit : undefined }),
            ) : null,
          ) }),
          h(MemoryList, { t, title: t('actions'), items: actions, render: item => {
            const action = item.action
            const status = action.status
            const open = selected === action.id
            return h('article', { key: action.id, style: v2Card },
              h('div', { style: v2Row },
                h('strong', null, v2Label(t, action.channel)),
                h('span', { style: { ...v2Meta, color: status === 'sent' ? COLORS.success : status === 'unknown' ? COLORS.warning : COLORS.secondary } }, v2Label(t, status)),
              ),
              h('div', { style: { ...v2Meta, marginTop: '5px' } },
                [memberName(item.recipientPersonId), action.dueAt == null ? '' : `${t('dueAt')} ${memoryTime(action.dueAt, timeZone, t)}`].filter(Boolean).join(' · ')),
              h('code', { title: action.id, style: v2Meta }, action.id),
              h('div', { style: { marginTop: '8px' } }, h('button', { type: 'button', style: v2Button, 'aria-expanded': open,
                onClick: () => { setDetail(null); setDetailError(''); setSelected(open ? '' : action.id) },
              }, t(open ? 'hide' : 'explain'))),
              open ? h('div', { style: { borderTop: '1px solid ' + COLORS.border, marginTop: '10px', paddingTop: '8px' } },
                detailError ? h('div', { role: 'alert', style: { color: COLORS.danger } }, detailError) : null,
                !detail && !detailError ? h('div', { role: 'status', style: v2Meta }, t('loading')) : null,
                detail ? h(React.Fragment, null,
                  detail.action?.terminalUncertain ? h('div', { style: { color: COLORS.warning } }, t('uncertain')) : null,
                  detail.action?.expiresAt == null ? null : h('div', { style: v2Meta }, `${t('expiresAt')} ${memoryTime(detail.action.expiresAt, timeZone, t)}`),
                  h(DecisionDetail, { title: t('history'), decision: detail.decision, timeZone, t }),
                  detail.latestDecision ? h(DecisionDetail, { title: t('latestDecision'), decision: detail.latestDecision, timeZone, t }) : null,
                  h(MemoryEvidence, { items: detail.evidence || [], timeZone, t, onEdit: writable ? onEdit : undefined }),
                ) : null,
              ) : null,
            )
          } }),
        ),
      )
    }

    function MemoryV2Panel({ t }) {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [scopeId, setScope] = React.useState('')
      const [refresh, setRefresh] = React.useState(0)
      React.useEffect(() => {
        const request = new AbortController()
        setError('')
        memoryRequest('scopes', {}, request.signal)
          .then(view => { if (!request.signal.aborted) setData(view) })
          .catch(cause => {
            if (request.signal.aborted) return
            if (memoryDenied(cause)) setData(null)
            setError(memoryError(t, cause))
          })
        return () => request.abort()
      }, [refresh, t])
      const scopes = data?.scopes || []
      const scope = scopes.find(item => item.id === (scopeId || data?.selectedScopeId)) || scopes[0]
      return h('section', { style: { maxWidth: '1080px', margin: '0 auto', padding: '22px 28px 60px', color: COLORS.primary } },
        h('header', { style: { ...v2Row, marginBottom: '16px' } },
          h('div', null, h('h1', { style: { margin: '0 0 6px', fontSize: '22px' } }, t('v2')),
            data?.mode && data.mode !== 'legacy' ? h('span', { style: v2Meta }, v2Label(t, data.mode)) : null),
          h('div', { style: v2Row },
            scope ? h('label', { style: v2Row }, h('span', { style: v2Meta }, t('scope')),
              h('select', { value: scope.id, onChange: event => setScope(event.target.value), style: { ...v2Button, maxWidth: 'min(68vw, 320px)' } },
                scopes.map(item => h('option', { key: item.id, value: item.id }, `${item.id} · ${v2Label(t, item.kind)}`))),
            ) : null,
            h('button', { type: 'button', style: v2Button, onClick: () => setRefresh(previous => previous + 1) }, t('refresh')),
          ),
        ),
        error ? h('p', { role: 'alert', style: { color: COLORS.danger } }, error) : null,
        data && !scopes.length && !error ? h('p', { style: v2Card }, t(data.mode === 'legacy' ? 'unavailable' : 'noScopes')) : null,
        !data && !error ? h('p', { role: 'status', style: v2Meta }, t('loading')) : null,
        scope ? h(MemoryV2Scope, { key: scope.id, scope, refresh, t }) : null,
      )
    }

    function KairosPanel({ t }) {
      const [page, setPage] = React.useState('overview')
      return h('div', { style: { height: '100%', overflow: 'auto', background: COLORS.bg, color: COLORS.primary, fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif' } },
        h('nav', { 'aria-label': t('navigation'), style: { maxWidth: '1080px', margin: '0 auto', padding: '18px 28px 0', display: 'flex', gap: '6px' } },
          ['overview', 'v2'].map(id => h('button', { key: id, type: 'button', 'aria-pressed': page === id, onClick: () => setPage(id),
            style: { ...v2Button, color: page === id ? COLORS.brand : COLORS.secondary, background: page === id ? COLORS.soft : COLORS.panel },
          }, t(id))),
        ),
        page === 'v2' ? h(MemoryV2Panel, { t }) : h(Panel),
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(memoryLocale, memoryDictionaries), 'dsh-kairos: memory dictionaries')
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: 'kairos', order: 40, label: 'Kairos' },
          KairosIcon,
        ),
      )
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: 'kairos', locale: memoryLocale, inject: () => ({}) }, KairosPanel),
      )
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
