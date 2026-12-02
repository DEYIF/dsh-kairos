import assert from 'node:assert/strict'

const tokenHeader = 'x-kairos-source-token'

export async function createIngressSmoke({ base, controlUrl, command, roomInput, deskEndpoint, phoneEndpoint, deskText }) {
  const ingressUrl = `${base}/kairos/api/memory-v2/ingress`
  const checks = []
  const credentials = new Map()

  async function post(url, authentication, body) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authentication },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8_000) })
  }

  async function deny(label, status, token, body) {
    const response = await post(ingressUrl, token ? { [tokenHeader]: token } : {}, body)
    await response.text()
    assert.equal(response.status, status, label)
    checks.push(label)
  }

  async function issue(input) {
    const credential = await command('source-credential-issue', { input })
    assert(typeof credential.id === 'string' && typeof credential.token === 'string' && credential.token.length > 0,
      'Admin should issue a source credential.')
    credentials.set(input.endpointId, credential)
    return credential
  }

  const desk = await issue({ source: 'connector', endpointId: deskEndpoint })
  const phone = await issue({ source: 'connector', endpointId: phoneEndpoint })
  const { endpointId, speakerKey, addresseeKey, ...dialogue } = roomInput
  const room = await issue({ source: 'room-dialogue', endpointId, speakerKey, addresseeKey })
  assert(new Set([desk.token, phone.token, room.token]).size === 3, 'Every bound endpoint should receive its own token.')

  const sensorProbe = { source: 'connector', externalId: 'denied-observation', text: deskText,
    capturedFrom: new Date().toISOString() }
  const dialogueProbe = { ...dialogue, source: 'room-dialogue', externalId: 'denied-utterance' }
  await deny('missing source credential', 401, undefined, sensorProbe)
  await deny('connector credential cannot submit room dialogue', 401, desk.token, dialogueProbe)
  await deny('room credential cannot submit connector evidence', 401, room.token, sensorProbe)
  await deny('connector cannot select another bound endpoint', 400, desk.token, { ...sensorProbe, endpointId: phoneEndpoint })
  await deny('room cannot replace its enrolled speaker', 400, room.token, { ...dialogueProbe, speakerKey: addresseeKey })
  await deny('room cannot replace its enrolled addressee', 400, room.token, { ...dialogueProbe, addresseeKey: speakerKey })
  await deny('connector cannot select the activity actor', 400, desk.token, { ...sensorProbe, actorId: 'sibling' })

  const admin = await post(controlUrl, { 'x-kairos-control-token': desk.token, [tokenHeader]: desk.token },
    { command: 'source-credential-rotate', id: desk.id })
  await admin.text()
  assert.equal(admin.status, 401, 'Ingestion credentials cannot administer Kairos.')
  checks.push('source credential cannot administer Kairos')

  async function submit(source, input) {
    const { endpointId, externalId, text, capturedFrom, capturedTo } = input
    const credential = credentials.get(endpointId)
    assert(credential, 'Expected a credential for the fixture input endpoint.')
    const response = await post(ingressUrl, { [tokenHeader]: credential.token },
      { source, externalId, text, capturedFrom, capturedTo })
    assert.equal(response.status, 202, `Ingress HTTP acceptance for ${externalId}`)
    const result = await response.json()
    assert(typeof result.queued === 'boolean', 'Ingress should expose whether it queued an event.')
    return result
  }

  return {
    checks,
    submit,
    async rotateDesk() {
      const next = await command('source-credential-rotate', { id: desk.id })
      assert(typeof next.id === 'string' && next.id !== desk.id, 'Rotation should issue a replacement credential ID.')
      assert(typeof next.token === 'string' && next.token.length > 0 && next.token !== desk.token,
        'Rotation should issue a different token for the same binding.')
      credentials.set(deskEndpoint, next)
      await deny('rotated connector token is rejected', 401, desk.token,
        { ...sensorProbe, externalId: 'rotated-token-observation', capturedFrom: new Date().toISOString() })
    },
    async revokePhone() {
      assert.deepEqual(await command('source-credential-revoke', { id: phone.id }), { revoked: true })
      await deny('revoked connector token is rejected', 401, phone.token,
        { ...sensorProbe, externalId: 'revoked-token-observation', capturedFrom: new Date().toISOString() })
    },
  }
}
