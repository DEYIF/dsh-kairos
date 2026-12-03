import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { OutboundMessage, RuntimeLike, SourceContextLike } from '../contracts.ts'
import type { DeviceApiHost } from '../device-api.ts'
import type { PerceptionProvider } from '../perception.ts'
import { createLocalNoticeTransport, createNoticeChannel, submitNotice } from './channel.ts'
import { registerMemoryActivity, registerMemoryControl, registerMemoryIngress, registerMemoryRoomAudio, registerStructuredConnector, type MemoryControlOptions } from './control.ts'
import { NativeIngress, type NativeSignal } from './native.ts'
import { MemoryRuntime } from './runtime.ts'
import { MemoryStore } from './store.ts'
import { hasStoredInboxReminderOwnership, initializeInboxReminderOwnership, recordInboxReminderOwnership, storedInboxReminderOwnership, type InboxReminderOwner } from './inbox-reminder-ownership.ts'
import { createWorkReplyKind, ScopedWorkTracker } from './work.ts'
import { ScopedReportDelivery } from './report-delivery.ts'
import { allowsCurrentLegacyReminder, LegacyNoticeHandoff } from './legacy-notices.ts'
import { allowsStoredLegacyWorkDelivery, LegacyWorkIndex, storedLegacyWorkChannel } from './legacy-work.ts'
import { reconcileLegacyMemoryDeletions } from './legacy.ts'
import type { FactStore } from '../facts.ts'
import { legacyTicketResultId, type LegacyReminderAttempt } from '../source.ts'
import type { ReportStore } from '../reports.ts'
import { TerminalRoutes, type ExternalChannel, type TerminalBinding } from './terminal-routes.ts'
import { createFeishuNoticeTransport, FEISHU_NOTICE_CHANNEL } from './terminal-feishu.ts'
import { createEsp32NoticeTransport, ESP32_NOTICE_CHANNEL } from './terminal-esp32.ts'
import { SourceAccess } from './source-access.ts'
import { AutomaticWorkReports, findAcceptedWorkTicket } from './auto-work.ts'
import { CaptureSchedules, type CaptureVision } from './capture-schedule.ts'
import { CalendarFeedSource } from './calendar-source.ts'
import { registerMemberPanel, type MemberPanelConnection } from './member-panel.ts'
import { MemberQueryAccess, registerMemberQuery } from './member-query-api.ts'
import { RoomMemoryRecall } from './room-recall.ts'
import { registerRoomAudience, RoomAudience } from './room-audience.ts'
import { Esp32PlaybackChecks, registerEsp32PlaybackCheck } from './esp32-playback-check.ts'
import { playOnEsp32 } from '../esp32-kind.ts'
import { FeishuMemoryRecall, type FeishuMemberRequest, type FeishuRecallDelivery } from './feishu-recall.ts'
import type { AdmittedInboxMessage } from '../inbox.ts'
import { reconcilePersonalStandingPrerequisites } from './standing-reconciliation.ts'

interface MemoryHostOptions extends Pick<MemoryControlOptions, 'extractor' | 'legacy'> {
  dataDir: string
  mode: 'shadow' | 'active'
  controlToken?: string
  workSource?: SourceContextLike
  reports?: Pick<ReportStore, 'get' | 'byThread' | 'record'>
  facts?: Pick<FactStore, 'get'>
  feishu?: { url: string; token?: string }
  esp32?: { url: string; token?: string }
  captureVision?: CaptureVision
  roomAudio?: Pick<PerceptionProvider, 'transcribeAudio'>
  connection?: MemberPanelConnection
  calendarFeedsFile?: string
}

/** Gate recovered legacy-channel receipts even when the profile rolls back to legacy mode. */
export function allowsStoredLegacyNoticeDelivery(dataDir: string, message: OutboundMessage,
  getFact: FactStore['get'], previouslyClaimed = false): boolean {
  if (!message.id.startsWith('kairos-reminder:')) return true
  if (!allowsCurrentLegacyReminder(message.id, getFact)) return false
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  if (!existsSync(path)) return !previouslyClaimed
  const store = new MemoryStore(path, { readOnly: true })
  try {
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_legacy_notice'").get()) return !previouslyClaimed
    return new LegacyNoticeHandoff(store, () => undefined, undefined, getFact, { initialize: false })
      .allowsDelivery(message, Date.now(), previouslyClaimed)
  } finally {
    store.close()
  }
}

export function hasStoredLegacyReminderOwnership(dataDir: string, factId: string): boolean {
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  if (!existsSync(path)) return false
  const store = new MemoryStore(path, { readOnly: true })
  try {
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_legacy_notice'").get()) return false
    return new LegacyNoticeHandoff(store, () => undefined, undefined, undefined, { initialize: false }).hasFactOwnership(factId)
  } finally { store.close() }
}

export function allowsStoredLegacyDelivery(dataDir: string, message: OutboundMessage, getFact: FactStore['get'],
  previouslyClaimed = false): boolean {
  if (message.id.startsWith('kairos-reminder:')) {
    return allowsStoredLegacyNoticeDelivery(dataDir, message, getFact, previouslyClaimed)
  }
  if (!message.id.startsWith(legacyTicketResultId('')) && (message.kind !== 'reply' || !message.ticketId)) return true
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  if (!existsSync(path)) return true
  const store = new MemoryStore(path, { readOnly: true })
  try {
    return allowsStoredLegacyWorkDelivery(store, message, dataDir)
  } finally { store.close() }
}

/** The original watcher can prepare an already approved result after a mode rollback. */
export function legacyWorkContinuity(dataDir: string, source: SourceContextLike, reports?: Pick<ReportStore, 'get'>) {
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  const deliveryChannel = (ticketId: string) => {
    if (!existsSync(path)) return
    const store = new MemoryStore(path, { readOnly: true })
    try { return storedLegacyWorkChannel(store, ticketId) }
    finally { store.close() }
  }
  return {
    deliveryChannel,
    prepareDelivery(message: OutboundMessage): boolean {
      if (!message.ticketId || message.id !== legacyTicketResultId(message.ticketId) || !deliveryChannel(message.ticketId)) return true
      const store = new MemoryStore(path, { initialize: false })
      try {
        const index = new LegacyWorkIndex(store, source, () => undefined, reports, undefined, dataDir, { initialize: false })
        return index.prepareDelivery(message, Date.now(), true)
      } finally { store.close() }
    },
  }
}

export function startMemoryHost(host: RuntimeLike, web: DeviceApiHost, options: MemoryHostOptions): {
  ingest(signal: NativeSignal): void
  inboxReminderOwnership(signal: NativeSignal): InboxReminderOwner
  feishuMemberEnabled: boolean
  handleFeishuMember(message: AdmittedInboxMessage, request: FeishuMemberRequest): void
  handoffReminder(attempt: LegacyReminderAttempt): boolean
  prepareLegacyWorkResult(message: OutboundMessage): boolean | undefined
  legacyWorkChannel(ticketId: string): ReturnType<LegacyWorkIndex['deliveryChannel']>
  reconcileLegacyDeletions(): void
  dispose(): void
} {
  const dir = join(options.dataDir, 'memory-v2')
  mkdirSync(dir, { recursive: true })
  const store = new MemoryStore(join(dir, 'kairos.sqlite'))
  const supported: ExternalChannel[] = []
  if (options.feishu) supported.push(FEISHU_NOTICE_CHANNEL)
  if (options.esp32) supported.push(ESP32_NOTICE_CHANNEL)
  const routes = new TerminalRoutes(store, supported)
  const workSource = options.workSource
  const tracker = workSource && new ScopedWorkTracker(store)
  const reportDelivery = tracker && workSource && options.reports && new ScopedReportDelivery(tracker, workSource, options.reports)
  let automaticWork: AutomaticWorkReports | undefined
  const runtime = new MemoryRuntime(store, options.mode,
    (intent, now) => reportDelivery?.allowed(store, intent, now) === true
      && (!intent.report?.automatic || automaticWork?.allows(intent, now) === true), routes)
  if (tracker && workSource && reportDelivery) {
    automaticWork = new AutomaticWorkReports(runtime, tracker, reportDelivery, workSource,
      work => findAcceptedWorkTicket(host, work))
  }
  const handoff = options.mode === 'active' && host.outbox?.status && options.facts
    ? new LegacyNoticeHandoff(store, id => host.outbox?.status?.(id), id => host.outbox?.withdraw(id),
      id => options.facts?.get(id)) : undefined
  const withdrawOutbox = host.outbox?.withdraw.bind(host.outbox)
  const reconcileLegacyDeletions = () => reconcileLegacyMemoryDeletions(runtime, options.legacy?.deletions?.() ?? [], withdrawOutbox)
  reconcileLegacyMemoryDeletions(runtime, options.legacy?.deletions?.() ?? [])
  const native = options.extractor ? new NativeIngress(runtime, options.extractor,
    options.mode === 'active' ? withdrawOutbox : undefined, host.outbox?.status?.bind(host.outbox)) : undefined
  if (!native) initializeInboxReminderOwnership(store)
  const sourceAccess = native && new SourceAccess(store,
    (source, endpointId) => native.credentialBinding(source, endpointId),
    input => native.resolveConnectorActivityPlan(input))
  const roomAudience = options.mode === 'active' && native && sourceAccess ? new RoomAudience(store, native, sourceAccess) : undefined
  if (native && roomAudience) {
    native.setCameraAudienceCheck((target, now, from, to) => roomAudience.covers(target, now, from, to))
  }
  const playbackDeadline = (binding: TerminalBinding, purpose: string, now: number): number | undefined => {
    if (binding.channel !== 'esp32' || !binding.audienceEndpointId) return Infinity
    return roomAudience ? roomAudience.expiresAt({ endpointId: binding.audienceEndpointId, scopeId: binding.scopeId,
      recipientId: binding.recipientId, deviceId: binding.destination, purpose }, now) : undefined
  }
  const calendar = options.mode === 'active' && native && sourceAccess
    ? new CalendarFeedSource(store, native, sourceAccess, options.calendarFeedsFile) : undefined
  const calendarReady = calendar && Promise.withResolvers<boolean>()
  const captureSchedules = options.mode === 'active' && native && options.captureVision
    ? new CaptureSchedules(runtime, native, options.captureVision, Date.now, sourceAccess) : undefined
  if (options.mode === 'active') {
    runtime.recover()
    for (const id of reconcilePersonalStandingPrerequisites(runtime, native)) {
      try { withdrawOutbox?.(id) } catch { console.error('Kairos could not withdraw the previous personal reminder') }
    }
  }
  const local = createLocalNoticeTransport(join(dir, 'deliveries'), action => reportDelivery?.attachment(action))
  const feishu = options.feishu && createFeishuNoticeTransport({
    workDir: join(options.dataDir, 'work'), endpoint: options.feishu.url, token: options.feishu.token,
    resolveUserId: action => routes.resolve(action.scopeId, action.recipientId, action.channel, action.terminal)?.destination,
    readAttachment: action => reportDelivery?.attachment(action),
  })
  const esp32Options = options.esp32
  const playbackChecks = options.mode === 'active' && esp32Options?.token ? new Esp32PlaybackChecks() : undefined
  const unregisterPlaybackCheck = playbackChecks && esp32Options?.token
    ? registerEsp32PlaybackCheck(web, esp32Options.token, playbackChecks) : undefined
  const esp32 = esp32Options && createEsp32NoticeTransport({
    resolveRoute(action) {
      const binding = routes.resolve(action.scopeId, action.recipientId, action.channel, action.terminal)
      const intent = runtime.getIntent(action.scopeId, action.intentId)
      if (!binding || !intent) return
      const expiresAt = playbackDeadline(binding, intent.purpose, Date.now())
      if (expiresAt === undefined) return
      const transport = { deviceId: binding.destination, bridgeUrl: esp32Options.url, token: esp32Options.token, expiresAt }
      if (!playbackChecks) return binding.channel === 'esp32' && binding.audienceEndpointId ? undefined : transport
      return { ...transport, playbackCheck: (deadline: number) => playbackChecks.register({
        id: action.id, deviceId: binding.destination, expiresAt: deadline,
        allowed: now => runtime.allowsSendingPlayback(action, now) && (playbackDeadline(binding, intent.purpose, now) ?? 0) > now,
      }) }
    },
  })
  const channel = createNoticeChannel(runtime, async action => {
    if (action.channel === FEISHU_NOTICE_CHANNEL && feishu) return feishu(action)
    if (action.channel === ESP32_NOTICE_CHANNEL && esp32) return esp32(action)
    return local(action)
  }, Date.now, calendarReady && (() => calendarReady.promise))
  // Shadow decisions must leave receipts already handed to DSH pending for active mode.
  const unregisterSource = options.mode === 'active' ? host.sources.register(channel) : undefined
  const source = host.context(channel)
  const unregisterWork = workSource && host.sources.register(createWorkReplyKind())
  const work = tracker && workSource && { tracker, source: workSource, delivery: reportDelivery }
  const legacyNotices = handoff && options.facts && { tracker: handoff, facts: options.facts }
  const legacyWork = workSource && options.facts && {
    index: new LegacyWorkIndex(store, workSource, id => host.outbox?.status?.(id), options.reports,
      (thread, triggerId, ticketId) => findAcceptedWorkTicket(host, { thread, triggerId }, ticketId) === ticketId, options.dataDir),
    facts: options.facts,
  }
  const memberQueryAccess = new MemberQueryAccess(store)
  const unregisterMemberQuery = registerMemberQuery(web, memberQueryAccess, store)
  const feishuRecall = options.mode === 'active' && options.feishu && new FeishuMemoryRecall(store, routes,
    createFeishuNoticeTransport<FeishuRecallDelivery>({
      workDir: join(options.dataDir, 'work'), endpoint: options.feishu.url, token: options.feishu.token,
      resolveUserId: action => action.userId,
    }), runtime, withdrawOutbox)
  const recallChannel = feishuRecall ? feishuRecall.channel() : undefined
  const unregisterRecall = recallChannel && host.sources.register(recallChannel)
  const recallSource = recallChannel && host.context(recallChannel)
  const roomRecall = options.mode === 'active' && sourceAccess && native && options.roomAudio?.transcribeAudio
    && esp32Options?.token ? new RoomMemoryRecall(store, routes,
      (endpoint, speaker) => native.roomRecallSpeaker(endpoint, speaker),
      async ({ id, text, deviceId, expiresAt, playbackAllowed }) => {
        const check = playbackAllowed && playbackChecks?.register({ id, deviceId, expiresAt, allowed: playbackAllowed })
        if (playbackAllowed && !check) return 'gone'
        try {
          const result = await playOnEsp32({ id, text, device: deviceId, expiresAt: new Date(expiresAt).toISOString(),
            ...(check && { roomPlaybackCheck: check.proof }) },
          { bridgeUrl: esp32Options.url, token: esp32Options.token, localRoomRecall: true })
          if (result.status === 'played') return 'sent'
          if (result.status === 'disabled' || result.status === 'expired' || result.status === 'stale'
            || (check && result.status === 'offline' && result.retryable !== false)) return 'gone'
          return 'unknown'
        } finally { check?.dispose() }
      },
      (credential, endpoint, speaker) => sourceAccess.isRoomRecallCredential(credential, endpoint, speaker), playbackDeadline) : undefined
  const roomRecallChannel = roomRecall?.channel()
  const unregisterRoomRecall = roomRecallChannel && host.sources.register(roomRecallChannel)
  const roomRecallSource = roomRecallChannel && host.context(roomRecallChannel)
  const unregisterControl = options.controlToken
    ? registerMemoryControl(web, runtime, options.controlToken, {
      ...options, native, work, legacyNotices, legacyWork, routes, sourceAccess, automaticWork, captureSchedules, reconcileLegacyDeletions,
      memberQueryAccess, feishuRecall: feishuRecall || undefined,
      withdrawOutbox: id => host.outbox?.withdraw(id),
    }) : undefined
  const unregisterIngress = sourceAccess && native && registerMemoryIngress(web, native, sourceAccess)
  const unregisterStructured = sourceAccess && native && registerStructuredConnector(web, native, sourceAccess, withdrawOutbox)
  const unregisterAudience = roomAudience && registerRoomAudience(web, roomAudience)
  const unregisterRoomAudio = sourceAccess && native && options.roomAudio?.transcribeAudio
    ? registerMemoryRoomAudio(web, native, sourceAccess, options.roomAudio, roomRecall && roomRecallSource
      ? input => roomRecall.enqueue(input, roomRecallSource) : undefined, withdrawOutbox) : undefined
  const unregisterActivity = sourceAccess && native && registerMemoryActivity(web, native, sourceAccess,
    id => host.outbox?.withdraw(id))
  const unregisterPanel = options.connection && registerMemberPanel(web, options.connection, runtime,
    id => host.outbox?.withdraw(id))
  const controller = new AbortController()
  let checkingWork: Promise<void> | undefined
  let running = true
  void (async () => {
    await source.ready
    while (running) {
      try {
        reconcileLegacyDeletions()
        const endedByCalendar = await calendar?.tick(controller.signal)
        if (!running) break
        const expiredActivities = native?.tick()
        for (const id of [...(endedByCalendar ?? []), ...(expiredActivities ?? [])]) {
          try { withdrawOutbox?.(id) } catch { console.error('Kairos could not reconcile an ended activity notice') }
        }
        // Recovered DSH Outbox messages can arrive before the first local feed snapshot.
        calendarReady?.resolve(true)
        captureSchedules?.tick()
        if (automaticWork && !checkingWork) {
          checkingWork = automaticWork.tick()
            .catch(error => { if (running) console.error('Kairos automatic report check failed', error) })
            .finally(() => { checkingWork = undefined })
        }
        handoff?.reconcile()
        native?.reconcileInboxCorrectionWithdrawals()
        if (feishuRecall) feishuRecall.prune()
        roomRecall?.prune()
        runtime.evaluateDue(Date.now())
        for (let count = 0; count < 20 && running; count++) {
          const didWork = await runtime.dispatchNext(action => submitNotice(source, action), Date.now())
          if (!didWork) break
        }
      } catch (error) { console.error('Kairos Memory V2 tick failed', error) }
      await delay(500, undefined, { signal: controller.signal })
    }
  })().catch(error => {
    if (running) console.error('Kairos Memory V2 stopped', error)
  }).finally(async () => {
    calendarReady?.resolve(false)
    await native?.idle()
    await captureSchedules?.idle()
    await checkingWork
    store.close()
  })
  return {
    ingest(signal) {
      if (running) native?.enqueue(signal)
    },
    inboxReminderOwnership(signal) {
      if (!running) return hasStoredInboxReminderOwnership(options.dataDir, signal) ? 'v2' : 'legacy'
      if (native) return native.inboxReminderOwnership(signal)
      return store.transaction(() => storedInboxReminderOwnership(store, signal) ?? recordInboxReminderOwnership(store, signal))
    },
    feishuMemberEnabled: Boolean(feishuRecall),
    handleFeishuMember(message, request) {
      if (running && feishuRecall && recallSource) feishuRecall.enqueue(message, request, recallSource)
    },
    handoffReminder(attempt) {
      return running && (handoff?.handle(attempt) ?? false)
    },
    prepareLegacyWorkResult(message) {
      if (running && options.mode === 'active' && legacyWork) return legacyWork.index.prepareDelivery(message)
    },
    legacyWorkChannel(ticketId) {
      if (running && options.mode === 'active' && legacyWork) return legacyWork.index.deliveryChannel(ticketId)
    },
    reconcileLegacyDeletions() {
      if (!running) return
      reconcileLegacyDeletions()
      handoff?.reconcile()
    },
    dispose() {
      running = false
      captureSchedules?.abortActive()
      calendarReady?.resolve(false)
      unregisterControl?.()
      unregisterIngress?.()
      unregisterStructured?.()
      unregisterAudience?.()
      unregisterPlaybackCheck?.()
      unregisterRoomAudio?.()
      unregisterRoomRecall?.()
      unregisterActivity?.()
      unregisterPanel?.()
      unregisterMemberQuery()
      unregisterRecall?.()
      unregisterWork?.()
      unregisterSource?.()
      controller.abort()
    },
  }
}
