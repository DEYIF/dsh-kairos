import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const roomAudioModel = 'kairos-room-audio-fixture'
export const roomAudioAnchor = '苗苗，我想跟你说一件事。'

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
export function createRoomAudioFixture(transcript, clips) {
  const wav = clips?.wav ?? syntheticAudio(440)
  const unclearWav = clips?.unclearWav ?? syntheticAudio(660)
  const anchorWav = clips?.anchorWav ?? syntheticAudio(330)
  const maxWavBytes = Math.max(wav.length, unclearWav.length, anchorWav.length)
  let asrRequests = 0

  return {
    get requests() { return asrRequests },
    wav,
    unclearWav,
    anchorWav,
    async handle(request, response) {
      if (request.url !== '/v1/audio/transcriptions') return false
      assert.equal(request.method, 'POST')
      assert.equal(request.headers.authorization, undefined)
      const chunks = []
      let total = 0
      for await (const chunk of request) {
        total += chunk.length
        assert(total <= maxWavBytes + 4096, 'Unexpected amount of fixture ASR data.')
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
      const text = bytes.equals(wav) ? transcript : bytes.equals(anchorWav) ? roomAudioAnchor
        : bytes.equals(unclearWav) ? '苗苗、小宇，大家先停一停。' : undefined
      assert(text, 'The room upload changed before reaching ASR.')
      asrRequests++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ text }))
      return true
    },
  }
}

export async function createRoomSpeakerFixture(transcript, repo, captureWave = wav => wav) {
  const [{ createRoomSpeakerMatcher }, { createRoomSpeakerSource }] = await Promise.all([
    import('./room-speaker-embedding.mjs'), import('./room-speaker-source.mjs'),
  ])
  const cached = resolve(process.env.KAIROS_SPEAKER_FIXTURE_DIR?.trim() || join(repo, '.tmp-dsh', 'speaker-probe'))
  const runtimePath = join(cached, 'npm', 'node_modules', 'sherpa-onnx-node')
  const modelPath = join(cached, 'campplus-pinned.onnx')
  const loadClip = (voice, index) => readFile(join(cached, 'english-' + voice + '-' + index + '.wav'))
  const [wav, anchorWav, unclearWav, unknown, enrolled, otherEnrollment] = await Promise.all([
    loadClip('slt', 3), loadClip('slt', 4), loadClip('slt', 5), loadClip('awb', 3),
    Promise.all([0, 1, 2].map(index => loadClip('slt', index))),
    Promise.all([0, 1, 2].map(index => loadClip('rms', index))),
    access(modelPath), access(join(runtimePath, 'package.json')),
  ]).catch(error => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing speaker fixtures in ' + cached
      + '. Set KAIROS_SPEAKER_FIXTURE_DIR to the cache with campplus-pinned.onnx, the Sherpa-ONNX runtime, and the synthetic WAV files.')
  })
  return {
    fixture: createRoomAudioFixture(transcript, { wav: captureWave(wav), anchorWav: captureWave(anchorWav),
      unclearWav: captureWave(unclearWav) }),
    unknown: captureWave(unknown),
    createRoomSpeakerSource,
    createMatcher: speakerKey => createRoomSpeakerMatcher({
      runtimePath, modelPath,
      enrollments: [{ speakerId: speakerKey, clips: enrolled }, { speakerId: 'other-fixture-speaker', clips: otherEnrollment }],
    }),
  }
}

export async function createRoomAudioSmoke({ base, fixture, speaker, command, roomInput }) {
  const { endpointId, speakerKey, addresseeKey } = roomInput
  const credential = await command('source-credential-issue', { input: {
    source: 'room-dialogue', endpointId, speakerKey, addresseeKey, audio: { addressees: [
      { key: addresseeKey, aliases: ['苗苗'] }, { key: 'voice-sibling', aliases: ['小宇'] },
    ] },
  } })
  assert(typeof credential.token === 'string' && credential.token.length > 0)
  const conversationId = 'homework-conversation'
  const anchorId = 'named-room-audio'
  let source
  let forwarded = 0
  let tokenSelected = 0
  if (speaker) {
    const matchSpeaker = await speaker.createMatcher(speakerKey)
    source = speaker.createRoomSpeakerSource({
      baseUrl: base, matchSpeaker,
      tokenFor(id) {
        tokenSelected++
        return id === speakerKey ? credential.token : undefined
      },
      fetchImpl(url, init) {
        forwarded++
        return fetch(url, init)
      },
    })
  }

  function send(externalId, wav, token, options = {}) {
    return fetch(base + '/kairos/api/memory-v2/room-audio', {
      method: 'POST', signal: AbortSignal.timeout(10_000), redirect: 'manual', body: wav,
      headers: { 'content-type': 'audio/wav', 'x-kairos-source-event-id': externalId,
        'x-kairos-captured-from': options.capturedFrom ?? roomInput.capturedFrom,
        'x-kairos-captured-to': options.capturedTo ?? roomInput.capturedTo,
        ...(token ? { 'x-kairos-source-token': token } : {}),
        ...(options.conversationId ? { 'x-kairos-conversation-id': options.conversationId } : {}),
        ...(options.previousId ? { 'x-kairos-previous-event-id': options.previousId } : {}) },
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

  async function matched(externalId, wav, label, options = {}) {
    if (!source) return accepted(await send(externalId, wav, credential.token, options), label)
    const result = await source.submit({
      wav, externalId,
      capturedFrom: options.capturedFrom ?? roomInput.capturedFrom,
      capturedTo: options.capturedTo ?? roomInput.capturedTo,
      conversationId: options.conversationId, previousExternalId: options.previousId,
    })
    assert.equal(result.speakerId, speakerKey, label)
    assert(['queued', 'quiet'].includes(result.status), label)
    return { queued: result.status === 'queued' }
  }

  await assertUnauthorized(await send('anonymous-room-audio', fixture.wav))
  assert.equal(fixture.requests, 0)
  if (source) {
    const unknown = await source.submit({
      wav: speaker.unknown, externalId: 'unknown-synthetic-speaker',
      capturedFrom: roomInput.capturedFrom, capturedTo: roomInput.capturedTo,
    })
    assert.equal(unknown.status, 'unattributed')
    assert.equal(tokenSelected, 0)
    assert.equal(forwarded, 0)
    assert.equal(fixture.requests, 0)
  }
  const unclear = await matched('unclear-room-audio', fixture.unclearWav, 'Ambiguous audio response')
  assert.equal(unclear.queued, false)
  assert.equal(fixture.requests, 1)

  return {
    speakerProof: speaker && (() => ({ engine: 'CAM++ CPU', unknown: 'held-local', forwarded })),
    async anchor() {
      const endsAt = Date.parse(roomInput.capturedFrom) - 1_000
      const anchor = await matched(anchorId, fixture.anchorWav, 'Explicitly addressed room audio response', {
        conversationId, capturedFrom: new Date(endsAt - 5_000).toISOString(), capturedTo: new Date(endsAt).toISOString(),
      })
      assert.equal(anchor.queued, true)
    },
    async assertDifferentConversationSilent() {
      const unclear = await matched('another-conversation-audio', fixture.wav, 'Different conversation follow-up response', {
        conversationId: 'separate-homework-conversation', previousId: anchorId,
      })
      assert.equal(unclear.queued, false)
    },
    submit: async input => matched(input.externalId, fixture.wav, 'Attributed room audio response', {
      conversationId, previousId: anchorId,
    }),
    async revoke() {
      assert.deepEqual(await command('source-credential-revoke', { id: credential.id }), { revoked: true })
      const calls = fixture.requests
      await assertUnauthorized(await send('revoked-room-audio', fixture.wav, credential.token))
      assert.equal(fixture.requests, calls)
    },
  }
}
