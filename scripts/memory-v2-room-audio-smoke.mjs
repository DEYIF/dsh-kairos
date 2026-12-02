import assert from 'node:assert/strict'

export const roomAudioModel = 'kairos-room-audio-fixture'

function syntheticAudio(frequency) {
  const sampleRate = 16_000
  const samples = sampleRate * 5
  const buffer = Buffer.alloc(44 + samples * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) {
    buffer.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * frequency * i / sampleRate)), 44 + i * 2)
  }
  return buffer
}

/** Local provider-shaped ASR fixture for a generated PCM room capture. */
export function createRoomAudioFixture(transcript) {
  const wav = syntheticAudio(440)
  const unclearWav = syntheticAudio(660)
  let asrRequests = 0

  return {
    get requests() { return asrRequests },
    wav,
    unclearWav,
    async handle(request, response) {
      if (request.url !== '/v1/audio/transcriptions') return false
      assert.equal(request.method, 'POST')
      assert.equal(request.headers.authorization, undefined)
      const chunks = []
      let total = 0
      for await (const chunk of request) {
        total += chunk.length
        assert(total <= wav.length + 4096, 'Unexpected amount of fixture ASR data.')
        chunks.push(chunk)
      }
      const form = await new Request('http://127.0.0.1/v1/audio/transcriptions', {
        method: 'POST', headers: { 'content-type': request.headers['content-type'] },
        body: Buffer.concat(chunks),
      }).formData()
      assert.equal(form.get('model'), roomAudioModel)
      const file = form.get('file')
      assert(file && typeof file.arrayBuffer === 'function')
      assert.equal(file.type, 'audio/wav')
      const bytes = Buffer.from(await file.arrayBuffer())
      const clear = bytes.equals(wav)
      assert(clear || bytes.equals(unclearWav), 'The room upload changed before reaching ASR.')
      asrRequests++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ text: clear ? transcript : '苗苗、小宇，' + transcript.split('，').slice(1).join('，') }))
      return true
    },
  }
}

export async function createRoomAudioSmoke({ base, fixture, command, roomInput }) {
  const { endpointId, speakerKey, addresseeKey } = roomInput
  const credential = await command('source-credential-issue', { input: {
    source: 'room-dialogue', endpointId, speakerKey, addresseeKey, audio: { addressees: [
      { key: addresseeKey, aliases: ['苗苗'] }, { key: 'voice-sibling', aliases: ['小宇'] },
    ] },
  } })
  assert(typeof credential.token === 'string' && credential.token.length > 0)

  function send(externalId, wav, token) {
    return fetch(base + '/kairos/api/memory-v2/room-audio', {
      method: 'POST', signal: AbortSignal.timeout(10_000), redirect: 'manual', body: wav,
      headers: { 'content-type': 'audio/wav', 'x-kairos-source-event-id': externalId,
        'x-kairos-captured-from': roomInput.capturedFrom, 'x-kairos-captured-to': roomInput.capturedTo,
        ...(token ? { 'x-kairos-source-token': token } : {}) },
    })
  }

  async function accepted(response, label) {
    assert.equal(response.status, 202, label)
    return response.json()
  }

  async function assertUnauthorized(response) {
    assert([401, 403].includes(response.status), 'Room audio without active authority must be rejected.')
    await response.text()
  }

  await assertUnauthorized(await send('anonymous-room-audio', fixture.wav))
  assert.equal(fixture.requests, 0)
  const unclear = await accepted(await send('unclear-room-audio', fixture.unclearWav, credential.token), 'Ambiguous audio response')
  assert.equal(unclear.queued, false)
  assert.equal(fixture.requests, 1)

  return {
    submit: async input => accepted(await send(input.externalId, fixture.wav, credential.token), 'Attributed room audio response'),
    async revoke() {
      assert.deepEqual(await command('source-credential-revoke', { id: credential.id }), { revoked: true })
      const calls = fixture.requests
      await assertUnauthorized(await send('revoked-room-audio', fixture.wav, credential.token))
      assert.equal(fixture.requests, calls)
    },
  }
}
