import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { enrichMessage, feishuPolicy } from '../scripts/feishu-input.mjs'
import { createDeliveries } from '../scripts/feishu-delivery.mjs'
import { RunPlanner } from '../src/run-planner.ts'
import { DuplexRuntime } from '../src/duplex-runtime.ts'
import { runSnapshot } from '../src/run-panel.ts'
import { setup } from './run-fixture.ts'

it('reflects saved and effective permissions in the panel and private-only bridge across mode changes, revocation and reload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-panel-'))
  const chat = 'oc_demo'
  const owner = 'ou_owner'
  const policy = feishuPolicy({ KAIROS_FEISHU_SELECTED_CHAT_FILE: join(root, 'selected-chat'),
    KAIROS_FEISHU_ALLOWED_USERS_FILE: join(root, 'allowed-users') }, new Set([chat]))
  writeFileSync(join(root, 'chats.json'), JSON.stringify([{ id: chat, label: '排练群' }]))
  const opts = { root, owner, host: {} as never, token: 'fixture', html: '', port: 0,
    notify: vi.fn(), config: { key: 'fixture', url: 'https://localhost.invalid', model: 'fixture', visionModel: 'fixture' } }
  let rt = new DuplexRuntime(opts)
  onTestFinished(() => {
    rt.store.close()
    vi.unstubAllGlobals()
    rmSync(root, { recursive: true, force: true })
  })
  // Exercise the real configuration and snapshot functions without starting a server, job loop or device.
  Object.assign(rt, { active: true })
  let standalone = true
  vi.stubGlobal('fetch', vi.fn(async (url: URL | string, init: RequestInit) => {
    if (String(url).endsWith('/duplex/mode')) {
      standalone = JSON.parse(String(init.body)).standalone
      return Response.json({ ok: true })
    }
    if (String(url).endsWith('/health')) return Response.json({ standalone, connected: true, autonomous: true })
    throw new Error('Unexpected network access')
  }))
  const grant = { active: true, observe: true, share: true, shareTopics: true, subject: '小组成员', chat }
  rt.configure({ epoch: rt.control.grant.epoch, ...grant })
  const epoch = rt.control.grant.epoch
  expect(policy.selected()).toBeUndefined()
  expect(policy.maySend(owner)).toBe(false)
  await rt.switchMode(false)
  expect(policy.selected()).toBe(chat)
  expect(policy.maySend(owner)).toBe(true)
  expect(policy.maySend('ou_someone')).toBe(true)
  const at = rt.control.now()
  rt.store.save('origin', { epoch, id: 'one', channel: 'feishu', actor: owner, chat, text: 'one',
    at, received: at, nicknameSource: 'unavailable' })
  rt.store.save('origin', { epoch, id: 'two', channel: 'feishu', actor: 'ou_member', chat, text: 'two',
    at: at + 1, received: at + 1, nicknameSource: 'unset' })
  expect(runSnapshot(rt).sources).toMatchObject([{ actor: '群成员', nicknameSource: 'unset' },
    { actor: '已绑定本人', nicknameSource: 'unavailable' }])
  rt.share({ epoch, share: false, shareTopics: false })
  expect(policy.maySend(owner)).toBe(false)
  expect(policy.selected()).toBe(chat)
  rt.share({ epoch, share: true, shareTopics: false })
  const pending = rt.control.queue({ channel: 'private', purpose: 'report', content: 'queued before switching' })
  await rt.switchMode(true)
  expect(policy.maySend(owner)).toBe(false)
  expect(policy.selected()).toBeUndefined()
  expect(runSnapshot(rt).grant).toMatchObject({ active: true, ownerBound: true, chat })
  await rt.switchMode(false)
  expect(policy.selected()).toBe(chat)
  expect(policy.maySend(owner)).toBe(true)
  expect(rt.store.get('action', pending)?.phase).toBe('cancelled')
  rt.configure({ epoch: rt.control.grant.epoch, active: false, observe: false, share: false, shareTopics: false, chat: '' })
  expect(policy.maySend(owner)).toBe(false)
  expect(policy.selected()).toBeUndefined()
  expect(opts.notify).not.toHaveBeenCalled()
  rt.store.close()
  rt = new DuplexRuntime(opts)
  expect(runSnapshot(rt).grant).toMatchObject({ active: false, observe: false, share: false, shareTopics: false })
  expect(runSnapshot(rt).grant.chat).toBeUndefined()
  expect(runSnapshot(rt).sources).toEqual([])
})

it('passes the model only same-group context with stable sender references, nickname snapshots and unambiguous roles', async () => {
  const h = setup()
  const prior = h.source('feishu', 'old alias', { groupNickname: '原称呼', nicknameSource: 'chat.nickname.get' })
  h.advance(1000)
  const other = h.source('feishu', 'same nickname', { actor: 'ou_other', groupNickname: '新称呼' })
  h.advance(1000)
  const missing = h.source('feishu', 'missing alias', { actor: 'ou_other', groupNickname: undefined, nicknameSource: 'unavailable' })
  h.advance(1000)
  const now = h.source('feishu', 'new alias', { groupNickname: '新称呼', nicknameSource: 'chat.nickname.get' })
  const recent = [missing, other, prior,
    ...[{ tenantKey: 'unexpected' }, { appId: 'different' }, { chat: 'other' }, { at: h.now + 1 },
      { at: h.grant.since - 1 }, { epoch: h.grant.epoch - 1 }, { actor: '' }]
      .map(overrides => h.source('feishu', 'excluded', overrides)),
    h.source('voice', 'excluded'),
  ]
  const fetcher = vi.fn(async (_url: string, _opts: RequestInit) =>
    Response.json({ choices: [{ message: { content: '{"kind":"ignore"}' } }] }))
  const planner = new RunPlanner({ model: 'fixture', visionModel: 'fixture', url: 'https://localhost.invalid',
    key: 'fixture', fetcher: fetcher as typeof fetch })
  const ctx = { grant: h.grant, agreements: [], runs: [], recent }
  await planner.plan(now, ctx, new AbortController().signal)
  const raw = JSON.parse(String(fetcher.mock.calls[0]![1].body)).messages[1].content
  const input = JSON.parse(raw)
  expect(raw).not.toMatch(/ou_owner|ou_other|oc_authorized|excluded/)
  expect(input.recent).toMatchObject([
    { text: 'old alias', senderNickname: '原称呼', senderRole: 'owner' },
    { text: 'same nickname', senderNickname: '新称呼', senderRole: 'member' },
    { text: 'missing alias', senderNickname: null, senderRole: 'member', nicknameSource: 'unavailable' },
  ])
  expect(input.current).toMatchObject({ senderRole: 'owner', senderNickname: '新称呼', senderRef: input.recent[0].senderRef })
  expect(input.current.senderRef).not.toBe(input.recent[1].senderRef)
  expect(input.recent[1].senderRef).toBe(input.recent[2].senderRef)
  expect((await planner.plan(other, ctx, new AbortController().signal)).kind).toBe('ignore')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('reads a group nickname only from the same app and sender and rejects a changed login', async () => {
  const msg = { sender: 'ou_author', conversation: 'oc_home', chat_type: 'group', appId: 'app', tenantKey: 'tenant' }
  const status = (appId: string, openId: string) => ({ appId, identities: { user: { available: true, openId } } })
  const cli = vi.fn().mockResolvedValueOnce(status('different', msg.sender)).mockResolvedValueOnce(status('app', 'ou_other'))
    .mockResolvedValueOnce(status('app', msg.sender)).mockResolvedValueOnce({ data: { nickname: 'group-specific' } })
    .mockResolvedValueOnce(status('app', msg.sender))
  const result = await enrichMessage({ ...msg }, { cli, profiles: ['wrong-app', 'other-person', 'author'] })
  expect(result.groupNickname).toBe('group-specific')
  expect(cli.mock.calls[3]![0]).toEqual(['im', 'chat.nickname', 'get', '--chat-id', 'oc_home', '--as', 'user', '--json', '--profile', 'author'])
  cli.mockResolvedValueOnce(status('app', msg.sender)).mockResolvedValueOnce({ data: { nickname: 'other' } })
    .mockResolvedValueOnce(status('app', 'ou_other'))
  const changed = await enrichMessage({ ...msg }, { cli })
  expect(changed.groupNicknameSource).toBe('unavailable')
  expect(changed.groupNickname).toBeUndefined()
  cli.mockResolvedValueOnce(status('app', msg.sender)).mockResolvedValueOnce({ data: { nickname: '' } })
    .mockResolvedValueOnce(status('app', msg.sender))
  expect((await enrichMessage({ ...msg }, { cli })).groupNicknameSource).toBe('unset')
})

it('rejects a queued message after a standalone switch even when the prior grant was restored', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-grant-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  const users = join(root, 'users')
  const chat = join(root, 'chat')
  writeFileSync(users, 'ou_owner')
  writeFileSync(chat, 'oc_home')
  const policy = feishuPolicy({ KAIROS_FEISHU_ALLOWED_USERS_FILE: users, KAIROS_FEISHU_SELECTED_CHAT_FILE: chat }, new Set(['oc_home']))
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const cli = vi.fn(async () => {
    started.resolve()
    await finish.promise
    return { data: { message_id: 'om_sent' } }
  })
  const d = createDeliveries({ path: ':memory:', appId: 'demo', policy, cli, attachment: () => ({ name: 'unused', hash: 'demo' }) })
  onTestFinished(() => d.close())
  const first = d.deliver({ userId: 'ou_owner', id: 'run-a', text: 'prior', files: ['fixture'] })
  await started.promise
  const queued = d.deliver({ userId: 'ou_owner', id: 'run-b', text: 'old queued message' })
  writeFileSync(users, '')
  writeFileSync(chat, '')
  expect(policy.maySend('ou_owner')).toBe(false)
  writeFileSync(users, 'ou_owner')
  writeFileSync(chat, 'oc_home')
  utimesSync(users, 10000, 10000)
  finish.resolve()
  expect((await first).status).toBe('revoked')
  expect((await queued).status).toBe('revoked')
  expect(cli).toHaveBeenCalledTimes(1)
})

it('prefers per-chat nicknames.json over bot global display name and supports wildcard all-groups mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-nick-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  const nicknamesFile = join(root, 'nicknames.json')
  writeFileSync(nicknamesFile, JSON.stringify({
    oc_home: { ou_user: '爸爸' },
    oc_school: { ou_user: '张老师' },
  }))
  const cli = vi.fn(async (args: string[]) => {
    if (args[0] === 'auth') return { appId: 'app', identities: { user: { available: false } } }
    if (args[2]?.includes('/members')) return { data: { items: [{ member_id: 'ou_user', name: '李四' }] } }
    return {}
  })
  const inHome = await enrichMessage(
    { sender: 'ou_user', conversation: 'oc_home', chat_type: 'group', appId: 'app', tenantKey: 'tenant' },
    { cli, nicknamesFile },
  )
  const inSchool = await enrichMessage(
    { sender: 'ou_user', conversation: 'oc_school', chat_type: 'group', appId: 'app', tenantKey: 'tenant' },
    { cli, nicknamesFile },
  )
  const inOther = await enrichMessage(
    { sender: 'ou_user', conversation: 'oc_other', chat_type: 'group', appId: 'app', tenantKey: 'tenant' },
    { cli, nicknamesFile },
  )
  expect(inHome).toMatchObject({ groupNickname: '爸爸', groupNicknameSource: 'local-map' })
  expect(inSchool).toMatchObject({ groupNickname: '张老师', groupNicknameSource: 'local-map' })
  expect(inOther).toMatchObject({ groupNickname: '李四', groupNicknameSource: 'chat.members.get' })

  const selectedFile = join(root, 'selected-chat')
  const allowedFile = join(root, 'allowed-users')
  writeFileSync(selectedFile, '*')
  writeFileSync(allowedFile, '*')
  const policy = feishuPolicy({ KAIROS_FEISHU_SELECTED_CHAT_FILE: selectedFile, KAIROS_FEISHU_ALLOWED_USERS_FILE: allowedFile }, new Set())
  expect(policy.selected()).toBe('*')
  expect(policy.accepts({ chat_type: 'group', conversation: 'oc_home', sender: 'ou_user' })).toBe(true)
  expect(policy.accepts({ chat_type: 'group', conversation: 'oc_school', sender: 'ou_user' })).toBe(true)
  expect(policy.maySend('ou_user')).toBe(true)
})
