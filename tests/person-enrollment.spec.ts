import { once } from 'node:events'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConversationMemory } from '../src/conversation-memory.ts'
import { JsonState } from '../src/data.ts'
import type { DeviceApiHost } from '../src/device-api.ts'
import * as enrollment from '../src/person-enrollment-api.ts'

it('lets a local operator enroll an existing household member with a board-confirmed voice sample', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kairos-person-enrollment-'))
  const state = new JsonState(join(dir, 'state.json'))
  const memory = new ConversationMemory(state)
  const person = memory.upsertPerson('family', { name: '林岚' }, 'workbench')!
  const routes: Parameters<DeviceApiHost['register']>[0][] = []
  let approved = Promise.withResolvers<enrollment.PersonEnrollmentCapture>()
  const sample = join(dir, 'sample.wav')
  let extracted = false
  let fail = false
  const server = createServer((req, res) => {
    const route = routes.find(route => route.path === req.url)
    if (route === undefined) res.writeHead(404).end()
    else void route.handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address() as { port: number }
    const host = { host: '127.0.0.1', port, register(route: typeof routes[number]) { routes.push(route); return () => {} } }
    const service = enrollment.createPersonEnrollment({
      state, memory, authorizedConversation: () => 'family',
      capture: async () => approved.promise,
      extract: async (modality, path) => {
        expect(path).toBe(sample)
        extracted = true
        if (fail) throw new Error('fixture rejected the sample')
        return { model: 'fixture-' + modality, vectors: [[1, 0]] }
      },
    })
    enrollment.registerPersonEnrollmentApi(host, service)
    const base = 'http://127.0.0.1:' + port
    const headers = { 'X-Kairos-Request': '1' }
    const endpoint = base + enrollment.personEnrollmentPath
    const send = (input: unknown, origin = base) => fetch(endpoint, {
      method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const start = (modality: 'voice' | 'face') => send({ action: 'start', personId: person.id, modality })
    const readStatus = async () => (await (await fetch(endpoint, { headers })).json()).enrollment?.status
    const respond = async () => {
      await writeFile(sample, 'approved local sample')
      approved.resolve({ sample, release: () => rm(sample, { force: true }) })
    }
    const started = await start('voice')
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({ enrollment: { personId: person.id, status: 'awaiting_confirmation' } })
    expect(extracted).toBe(false)
    await respond()
    await expect.poll(readStatus).toBe('completed')
    await expect(access(sample)).rejects.toThrow()
    expect(extracted).toBe(true)
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: true, face: false })
    fail = true
    approved = Promise.withResolvers()
    expect((await start('face')).status).toBe(202)
    await respond()
    await expect.poll(readStatus).toBe('failed')
    await expect(access(sample)).rejects.toThrow()
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: true, face: false })
    fail = false
    approved = Promise.withResolvers()
    expect((await start('face')).status).toBe(202)
    await respond()
    await expect.poll(readStatus).toBe('completed')
    await expect(access(sample)).rejects.toThrow()
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: true, face: true })
    expect(await service.match('family', 'face', sample)).toEqual([expect.objectContaining({ personId: person.id, modality: 'face' })])
    approved = Promise.withResolvers()
    const { enrollment: pending } = await (await start('face')).json()
    expect((await send({ action: 'cancel', id: pending.id })).status).toBe(202)
    await respond()
    await expect.poll(readStatus).toBe('cancelled')
    await expect(access(sample)).rejects.toThrow()
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: true, face: true })
    expect((await send({ action: 'unbind', personId: person.id, modality: 'voice' }, 'https://external.invalid')).status).toBe(403)
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: true, face: true })
    expect((await send({ action: 'unbind', personId: person.id, modality: 'voice' })).status).toBe(204)
    expect(service.bindingStatus('family', person.id)).toEqual({ voice: false, face: true })
    expect(await service.match('family', 'voice', sample)).toEqual([])
    expect(await service.match('family', 'face', sample)).toEqual([expect.objectContaining({ personId: person.id, modality: 'face' })])
    expect((await fetch(endpoint, { headers: { ...headers, Origin: 'https://external.invalid' } })).status).toBe(403)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  }
})
