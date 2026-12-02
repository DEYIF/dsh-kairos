import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export async function memberPanelControls({ base, scopeId, controlScope, member, devDir, command, query, panel,
  legitimate, waitFor }) {
  const basis = 'fixture-owner-controls'
  const intentId = 'owner-controlled-reminder'
  const approval = 'fixture-owner-work-approval'
  const purpose = 'member-panel-controls'
  const workTitle = '汇总测试记录'
  const workTask = 'Summarize the synthetic note for this fixture only.'
  const now = Date.now()
  const outbox = new DatabaseSync(join(devDir, 'superagent', 'orchestrator.sqlite'), { readOnly: true })
  const receipt = id => outbox.prepare("SELECT json_extract(value, '$.status') AS status FROM outbox WHERE id = ?").get(id)?.status

  async function executor(paused) {
    const response = await fetch(base + '/orchestrator/api/executor/pause', {
      method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify({ paused }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { paused })
  }

  const change = (state, revision, scope = scopeId) => ({ command: 'intent-state', id: intentId, scopeId: scope, revision, state })

  async function currentIntent() {
    const view = await query({ command: 'overview', scopeId })
    return view.intents.find(item => item.id === intentId)
  }

  async function grant(id, operation, restrictions) {
    await command('grant', { input: {
      scopeId, id, grantedByPersonId: member, subjectPersonId: member, granteeRef: 'kairos', purpose,
      confirmationEvidenceId: basis, validFrom: now, operation, restrictions,
    } })
  }

  let paused = false
  try {
    await command('evidence', { input: { scopeId, id: basis, externalId: basis, sourceKey: 'panel-fixture',
      kind: 'message', receivedAt: now, payload: { text: '用于面板验收的合成确认。' },
      participants: [{ ref: member, personId: member, relation: 'speaker' }] } })
    await grant('owner-control-delivery', 'deliver', { channels: ['local-file'] })
    await grant(approval, 'read', { actions: ['dsh_work'] })
    await executor(true)
    paused = true

    const dueAt = Date.now()
    await command('intent', { input: {
      rule: { id: intentId, scope_id: scopeId, source: 'explicit_request', due_at: dueAt, valid_until: dueAt + 120_000 },
      recipientId: member, basisEvidenceId: basis, purpose, channel: 'local-file', state: 'active', revision: 1, text: '保留此提醒',
    } })
    const pending = await waitFor(async () => (await command('actions', { scopeId })).find(item =>
      item.action.intentId === intentId && item.status === 'submitted' && receipt(item.action.id) === 'pending'),
      'actionable panel fixture reminder awaiting dispatch')
    const before = await currentIntent()
    assert.equal(before.state, 'active')
    assert.equal(before.revision, 1)
    assert.equal(before.recipientPersonId, member)
    assert.equal(before.dueAt, dueAt)

    const missingCookie = await panel(change('paused', 1), { origin: base, 'x-kairos-panel-request': '1' })
    assert.equal(missingCookie.status, 401)
    await missingCookie.text()
    const wrongScope = await panel(change('paused', 1, controlScope), legitimate)
    assert(wrongScope.status >= 400 && wrongScope.status < 500, 'Another scope cannot modify this intent.')
    await wrongScope.text()
    assert.equal((await currentIntent()).state, 'active')
    assert.equal(receipt(pending.action.id), 'pending')

    const suspended = await query(change('paused', 1))
    assert.deepEqual(suspended, { id: intentId, revision: 2, state: 'paused', withdrawnActionIds: [pending.action.id] })
    assert.equal((await currentIntent()).state, 'paused')
    assert.equal(receipt(pending.action.id), undefined)
    const pendingState = (await command('actions', { scopeId })).find(item => item.action.id === pending.action.id)?.status
    assert.equal(pendingState, 'canceled')
    const stale = await panel(change('active', 1), legitimate)
    assert.equal(stale.status, 409)
    await stale.text()
    assert.equal((await currentIntent()).revision, 2)

    const resumed = await query(change('active', 2))
    assert.equal(resumed.state, 'active')
    assert.equal(resumed.revision, 3)
    const canceled = await query(change('canceled', 3))
    assert.equal(canceled.state, 'canceled')
    assert.equal(canceled.revision, 4)
    const terminal = await panel(change('active', 4), legitimate)
    assert.equal(terminal.status, 409)
    await terminal.text()
    assert.equal((await currentIntent()).state, 'canceled')

    const work = await command('work-request', { input: { scopeId, requestKey: 'fixture-work-entry', requesterId: member,
      purpose, basisEvidenceId: basis, approvalGrantId: approval, title: workTitle, task: workTask,
      acceptanceCriteria: ['Use the synthetic note only.'] } })
    const view = await query({ command: 'overview', scopeId })
    const entry = view.work.find(item => item.id === work.id)
    assert(entry)
    assert.equal(entry.title, workTitle)
    assert.equal(entry.state, work.state)
    assert.equal(entry.requesterPersonId, member)
    assert(!JSON.stringify(entry).includes(workTask), 'Owner work listing must expose the bounded summary.')
    const other = await query({ command: 'overview', scopeId: controlScope })
    assert(!other.intents.some(item => item.id === intentId))
    assert(!other.work.some(item => item.id === work.id))
    return { lifecycle: ['active', suspended.state, resumed.state, canceled.state], withdrawnPending: true,
      staleRevisionDenied: true, canceledResumeDenied: true, workId: work.id, workState: entry.state }
  } finally {
    try {
      if (paused) await executor(false)
    } finally {
      outbox.close()
    }
  }
}
