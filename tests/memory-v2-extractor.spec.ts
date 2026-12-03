import { describe, expect, it, vi } from 'vitest'
import { createSemanticExtractor } from '../src/memory-v2/extractor.ts'
import type { SemanticExtractionInput, SemanticExtractionResult } from '../src/memory-v2/extractor.ts'
import { exactDayPermission, exactHandover } from '../src/memory-v2/standing-extractor.ts'
import { resolveTime } from '../src/time.ts'

const input: SemanticExtractionInput = {
  scopeId: 'private-household',
  timeZone: 'Asia/Hong_Kong',
  evidence: [
    {
      id: 'voice-1',
      kind: 'asr',
      text: '五分钟后，如果林林还没吃饭，就提醒我去厨房。已经在吃就不要提醒。',
      timeOrigin: { kind: 'observation', id: 'source-1' },
      speakerPersonId: 'parent',
    },
    { id: 'vision-1', kind: 'vlm', text: '餐桌前坐着一人，画面没有拍到餐具。' },
  ],
  people: [{ id: 'parent', name: '家长' }, { id: 'child', name: '林林', roles: ['child'] }],
  predicateKeys: ['meal_status'],
}

const propose: SemanticExtractionResult = {
  intents: [{
    evidenceIds: ['voice-1'],
    actor: { personId: 'child', role: 'child' },
    recipientPersonId: 'parent',
    appliesTo: 'future_episodes',
    when: [{ key: 'meal_status', value: 'not_started', exclusive: true }],
    exceptions: [[{ key: 'meal_status', value: 'eating', exclusive: true }]],
    time: { kind: 'after_source', minutes: 5, origin: { kind: 'observation', id: 'source-1' } },
    message: '去厨房看看',
  }],
  facts: [{
    evidenceIds: ['vision-1'],
    personId: null,
    key: 'position',
    value: 'at_table',
    truth: true,
    origin: 'observed',
  }],
}

function completion(candidate: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(candidate) } }] })
}

const standingDialogue: SemanticExtractionInput = {
  scopeId: 'private-household', timeZone: 'Asia/Hong_Kong', interactionMode: 'ambient',
  evidence: [{ id: 'household-agreement', kind: 'asr', speakerPersonId: 'parent', addresseePersonId: 'child',
    text: '林林，以后你写作业时，如果在刷手机短视频，就先把作业写完。你可以继续看老师发的课程短视频。' }],
  people: [{ id: 'parent', name: '家长' }, { id: 'child', name: '林林' }],
}
const quotedStandingRule = {
  targetQuote: '你', standingQuote: '以后', conditions: ['写作业', '刷手机短视频'],
  exceptionGroups: [['老师发的课程短视频']], actionQuote: '先把作业写完',
}

function handoverDialogue(text: string): SemanticExtractionInput {
  return {
    ...standingDialogue,
    evidence: [{ ...standingDialogue.evidence[0]!, text }],
    handoverRecipients: [
      { personId: 'mother', aliases: ['妈妈', '媽媽', 'Ava'] },
      { personId: 'father', aliases: ['爸爸'] },
    ],
  }
}

describe('grounded conversational handover', () => {
  it('uses the admitted room alias as the address even when the member has a different display name', () => {
    const source = handoverDialogue('小林。等妈妈有空的时候，告诉她门卡放桌上。')
    expect(exactHandover(source)).toBeUndefined()
    source.evidence[0]!.addresseeVocative = '小林'
    expect(exactHandover(source)).toMatchObject({ intermediaryPersonId: 'child', recipientPersonId: 'mother',
      when: [{ key: 'condition', value: '有空的时候' }], message: '门卡放桌上。' })
  })

  it.each([
    ['林林，等妈妈开完会，记得告诉她图书馆的借阅证在玄关的抽屉里。', 'mother', '开完会', '图书馆的借阅证在玄关的抽屉里。'],
    ['林林！爸爸忙完後，要讓他知道備用電池在工具箱裡。', 'father', '忙完', '備用電池在工具箱裡。'],
    ['等媽媽做完复健，讓媽媽知道门卡已经送到了。', 'mother', '做完复健', '门卡已经送到了。'],
    ['After ＡＶＡ finishes rehearsal, please tell her that the spare key is in the hall.',
      'mother', 'finishes rehearsal', 'the spare key is in the hall.'],
    ['林林，等妈妈有空了，告诉她门卡放桌上。', 'mother', '有空了', '门卡放桌上。'],
    ['After Ava is free, tell her the key is on the table.', 'mother', 'is free', 'the key is on the table.'],
    ['林林。等媽媽有空的時候,通知她明天會下雨。', 'mother', '有空的時候', '明天會下雨。'],
  ])('extracts a literal message and keeps the three participants separate (%s)', async (line, recipient, condition, message) => {
    const fetchImpl = vi.fn<typeof fetch>()
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fixture', compactStanding: true, fetchImpl })
    await expect(extract(handoverDialogue(line))).resolves.toEqual({ intents: [], facts: [], handover: {
      evidenceId: 'household-agreement', senderPersonId: 'parent', intermediaryPersonId: 'child', recipientPersonId: recipient,
      when: [{ key: 'condition', value: condition }], message,
    } })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    '林林，等妈妈开完会，记得告诉爸爸卡在抽屉里。',
    '林林，等阿姨开完会，记得告诉她卡在抽屉里。',
    '林林，等妈妈可能开完会，记得告诉她卡在抽屉里。',
    '林林，等妈妈说她开完会，记得告诉她卡在抽屉里。',
    '林林，等妈妈开完会，别告诉她卡在抽屉里。',
    '林林，等妈妈开完会，是不是要告诉她卡在抽屉里？',
    '林林，爸爸说等妈妈开完会，记得告诉她卡在抽屉里。',
    '林林，“等妈妈开完会，记得告诉她卡在抽屉里。”',
    '林林，等妈妈开完会，记得告诉她卡在抽屉里。算了。',
    '林林，等妈妈开完会，记得告诉她卡在抽屉里，再去拿一本书。',
    '林林，等妈妈开完会，记得告诉她卡在抽屉里，再告诉爸爸一遍。',
    '林林，等妈妈每次开完会，记得告诉她卡在抽屉里。',
    '林林，等妈妈开完会，记得告诉她们卡在抽屉里。',
    '林林，等妈妈开完会，记得告诉妈妈朋友卡在抽屉里。',
    'After Ava finishes rehearsal, please tell them that the spare key is in the hall.',
    '林林，等妈妈有空或者爸爸到家，告诉她门卡放桌上。',
    '林林，等妈妈好像有空，告诉她门卡放桌上。',
    'After Ava says she is free, tell her the key is on the table.',
    'After Ava is probably free, tell her the key is on the table.',
  ])('rejects unsupported, ambiguous or reported wording (%s)', (line) => {
    expect(exactHandover(handoverDialogue(line))).toBeUndefined()
  })

  it('requires verified original parties and a unique approved third person', () => {
    const source = handoverDialogue('等妈妈开完会，告诉她卡在抽屉里。')
    const evidence = source.evidence[0]!
    expect(exactHandover({ ...source, handoverRecipients: undefined })).toBeUndefined()
    expect(exactHandover({ ...source, handoverRecipients: [{ personId: 'child', aliases: ['妈妈'] }] })).toBeUndefined()
    expect(exactHandover({ ...source, handoverRecipients: [{ personId: 'parent', aliases: ['妈妈'] }] })).toBeUndefined()
    expect(exactHandover({ ...source, evidence: [{ ...evidence, addresseePersonId: undefined }] })).toBeUndefined()
    expect(exactHandover({ ...source, evidence: [{ ...evidence, kind: 'message' }] })).toBeUndefined()
    expect(exactHandover({ ...source, handoverRecipients: [...source.handoverRecipients!, { personId: 'other', aliases: ['妈妈'] }] }))
      .toBeUndefined()
  })
})

describe('semantic extraction', () => {
  it('sends text and authorized context and validates generic facts, intent conditions, and source-relative timing', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://example.test/v1/chat/completions')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key')
      const body = JSON.parse(String(init?.body))
      expect(body.model).toBe('fake-model')
      expect(body.response_format).toEqual({ type: 'json_object' })
      expect(body.messages[0].role).toBe('system')
      expect(body.messages[0].content).toContain('only when the evidence explicitly supports a standing rule')
      expect(JSON.parse(body.messages[1].content)).toEqual({
        timeZone: input.timeZone,
        evidence: input.evidence,
        people: input.people,
        predicateKeys: input.predicateKeys,
      })
      return completion(propose)
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1/', model: 'fake-model', apiKey: 'test-key', fetchImpl })
    const result = await extract(input)
    expect(result).toEqual(propose)
    const time = result.intents[0]?.time
    expect(time && resolveTime(time, {
      findOrigin: origin => origin.id === 'source-1' ? '2026-12-02T15:00:00+08:00' : undefined,
    }).at).toBe('2026-12-02T07:05:00.000Z')
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('rejects outputs that cite new people, unrelated evidence, or unapproved origins', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1/chat/completions', model: 'fake-model', fetchImpl })
    const original = propose.intents[0]!
    fetchImpl.mockResolvedValueOnce(completion({ ...propose, intents: [{ ...original, recipientPersonId: 'stranger' }] }))
    await expect(extract(input)).rejects.toThrow('unknown actor, recipient, or role')
    fetchImpl.mockResolvedValueOnce(completion({ ...propose, intents: [{ ...original, evidenceIds: ['foreign-evidence'] }] }))
    await expect(extract(input)).rejects.toThrow('unavailable or duplicate evidence')
    fetchImpl.mockResolvedValueOnce(completion({ ...propose, intents: [{ ...original, evidenceIds: ['vision-1'] }] }))
    await expect(extract(input)).rejects.toThrow('unavailable time origin')
  })

  it('can request provider-side constraints and still rejects unknown participants', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { response_format: format } = JSON.parse(String(init?.body))
      expect(format.type).toBe('json_schema')
      expect(format.json_schema).toMatchObject({ name: 'kairos_semantic_candidates', schema: {
        type: 'object', required: ['intents', 'facts'], additionalProperties: false,
      } })
      return completion({ ...propose, facts: [{ ...propose.facts[0], personId: 'unknown-person' }] })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', fetchImpl })
    await expect(extract(input)).rejects.toThrow('unknown fact subject')
  })

  it('uses only referenced conditions and genuine observation quotes in focused mode', async () => {
    const observation = { id: 'camera', kind: 'vlm' as const, text: '孩子正在写作业。她手持手机，屏幕内容无法辨认。',
      observedPersonId: 'child' }
    const conditions = [
      { key: 'activity', value: 'homework' }, { key: 'phone_use', value: 'short_video' },
      { key: 'screen_state', value: 'visible' }, { key: 'activity', value: 'talking' },
    ]
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.response_format.json_schema.name === 'kairos_visual_evidence_review') {
        expect(JSON.parse(body.messages[1].content)).toEqual({ subject: '林林', description: observation.text,
          quotes: [{ index: 0, verdict: 'supports', quote: '正在写作业', condition: conditions[0] }] })
        return completion({ confirmed: [0] })
      }
      expect(body.response_format.json_schema.name).toBe('kairos_observation_judgments')
      expect(JSON.parse(body.messages[1].content)).toMatchObject({ subject: '林林',
        observation: { kind: 'vlm', text: observation.text },
        conditions: conditions.map((item, index) => ({ index, ...item })) })
      return completion({ judgments: [
        { index: 0, verdict: 'supports', quote: '正在写作业' },
        { index: 1, verdict: 'supports', quote: '正在刷短视频' },
        { index: 2, verdict: 'unknown', quote: null },
        { index: 3, verdict: 'supports', quote: '手持手机' },
        { index: 3, verdict: 'refutes', quote: '屏幕内容无法辨认' },
        { index: 8, verdict: 'supports', quote: '正在写作业' },
      ] })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', responseFormat: 'json_schema',
      groundObservations: true, fetchImpl })
    await expect(extract({ ...input, evidence: [observation], predicateHints: conditions })).resolves.toEqual({
      intents: [], observationGrounding: 'judged', facts: [{ evidenceIds: ['camera'], personId: 'child', key: 'activity',
        value: 'homework', origin: 'observed', truth: true }],
    })
  })

  it('leaves an action or its purpose unknown when the cited frame shows only objects or a posture', async () => {
    const text = '小林坐在桌前，手里拿着笔。打开的本子放在桌上。'
    const hints = ['写字', '写作业', '坐着'].map(value => ({ key: 'visible.action', value }))
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [
        { index: 0, verdict: 'supports', quote: '手里拿着笔' },
        { index: 1, verdict: 'supports', quote: '打开的本子放在桌上' },
        { index: 2, verdict: 'supports', quote: '小林坐在桌前' },
      ] }))
      .mockResolvedValueOnce(completion({ confirmed: [2] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: hints,
      evidence: [{ id: 'camera', kind: 'vlm', observedPersonId: 'child', text }] })
    const review = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))
    expect(review.response_format.json_schema.name).toBe('kairos_visual_evidence_review')
    expect(JSON.parse(review.messages[1].content).quotes).toMatchObject([{ index: 2 }])
    expect(result.facts).toEqual([{ ...hints[2], truth: true, origin: 'observed', evidenceIds: ['camera'], personId: 'child' }])
  })

  it.each([
    ['A woman with a cheerful face is holding a notebook with a pencil in it.', 'holding a notebook', true],
    ['The person with a blue scarf is carrying a paper bag.', 'carrying a paper bag', true],
    ['A woman is holding a notebook-shaped case.', 'holding a notebook', false],
    ['A woman is holding a notebook.', 'holding a borrowed notebook', false],
    ['A woman is not holding a notebook.', 'holding a notebook', false],
    ['A woman is holding a notebook. Another person stands beside her.', 'holding a notebook', false],
    ['A woman with a girl is holding a notebook.', 'holding a notebook', false],
    ['A woman is holding a phone in her hands.', 'holding a notebook', false],
    ['A woman is possibly holding a notebook.', 'holding a notebook', false],
  ] as const)('recovers an exact single-person camera quote after model abstention (%s)', async (text, value, direct) => {
    const hint = { key: 'visible.action', value }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'unknown', quote: null }] }))
      .mockResolvedValueOnce(completion({ confirmed: [0] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, evidence: [{ id: 'camera', kind: 'vlm', text, observedPersonId: 'child' }],
      predicateHints: [hint] })
    expect(result.facts).toEqual(direct
      ? [{ ...hint, truth: true, origin: 'observed', evidenceIds: ['camera'], personId: 'child' }]
      : [])
    expect(fetchImpl).toHaveBeenCalledTimes(direct ? 2 : 1)
    if (direct) {
      const secondRequest = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))
      expect(secondRequest.response_format.json_schema.name).toBe('kairos_visual_evidence_review')
      expect(JSON.parse(secondRequest.messages[1].content).quotes).toEqual([{
        index: 0, verdict: 'supports', quote: text, condition: hint,
      }])
    }
  })

  it('retains an explicit negative quote for a boolean condition expressed in another language', async () => {
    const text = '手机正在播放娱乐短视频。当前视频不是老师发的课程短视频。'
    const hints = [{ key: 'phone_activity', value: 'short_video' }, { key: 'teacher_course_video', value: true }]
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [
        { index: 0, verdict: 'supports', quote: '手机正在播放娱乐短视频' },
        { index: 1, verdict: 'refutes', quote: '当前视频不是老师发的课程短视频' },
      ] }))
      .mockResolvedValueOnce(completion({ confirmed: [0] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: hints,
      evidence: [{ id: 'camera', kind: 'vlm', observedPersonId: 'child', text }] })
    expect(JSON.parse(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).messages[1].content).quotes)
      .toMatchObject([{ index: 0 }])
    expect(result.facts).toMatchObject([{ ...hints[0], truth: true }, { ...hints[1], truth: false }])
  })

  it.each([[1], [0, 0]])('rejects a review containing unknown or duplicate indexes (%j)', async (...confirmed) => {
    const text = 'The person is writing a note.'
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'supports', quote: 'is writing a note' }] }))
      .mockResolvedValueOnce(completion({ confirmed }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', groundObservations: true, fetchImpl })
    await expect(extract({ ...input, predicateHints: [{ key: 'visible.action', value: '正在写字' }],
      evidence: [{ id: 'camera', kind: 'vlm', observedPersonId: 'child', text }] }))
      .rejects.toThrow('invalid judgment reference')
  })

  it.each([
    {
      originalText: '苗苗，每次写作业的时候不要用手机。',
      action: '不要用手机', conditions: ['写作业', '用手机'],
      text: '你如果要查资料，可以用手机。', exception: '查资料',
    },
    {
      originalText: '苗苗，每次寫作業的時候不要用手機。',
      action: '不要用手機', conditions: ['寫作業', '用手機'],
      text: '你查資料可以。', exception: '查資料',
    },
    {
      originalText: 'Lin, when recording, do not speak.',
      action: 'do not speak', conditions: ['recording', 'speak'],
      text: 'You may speak if someone needs help.', exception: 'someone needs help',
    },
  ])('compiles a separately cited permission for $action while retaining its exact prerequisite',
    async ({ originalText, action, conditions, text, exception }) => {
      const followUpInput = {
        ...standingDialogue,
        evidence: [{ ...standingDialogue.evidence[0]!, text }],
        standingException: { originalText, action, conditions },
      }
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const { messages, response_format: format } = JSON.parse(String(init?.body))
        expect(format.json_schema.name).toBe('kairos_standing_exception')
        expect(JSON.parse(messages[1].content)).toEqual({ task: 'standing_exception', text, originalText, action, conditions })
        return completion({ amendment: { anchorQuote: action, permissionQuote: text, conditions: [exception] } })
      })
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
        responseFormat: 'json_schema', compactStanding: true, fetchImpl })

      await expect(extract(followUpInput)).resolves.toEqual({
        intents: [], facts: [], standingException: { exceptions: [[{ key: 'condition', value: exception }]] },
      })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    {
      originalText: '苗苗，每次写作业的时候不要用手机。',
      action: '不要用手机', conditions: ['写作业', '用手机'],
      text: '你如果要查资料而且老师同意，可以用手机。', exceptions: ['查资料', '老师同意'],
    },
    {
      originalText: '苗苗，每次写作业的时候不要用手机。',
      action: '不要用手机', conditions: ['写作业', '用手机'],
      text: '你如果要查资料就可以用手机', exceptions: ['查资料'],
    },
    {
      originalText: 'Lin, when recording, do not speak.',
      action: 'do not speak', conditions: [],
      text: 'You may speak if someone needs help.', exceptions: ['someone needs help'],
    },
  ])('keeps conditional permission for $action when the model declines but the behavior is repeated literally',
    async ({ originalText, action, conditions, text, exceptions }) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ amendment: null }))
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
        responseFormat: 'json_schema', compactStanding: true, fetchImpl })
      await expect(extract({
        ...standingDialogue,
        evidence: [{ ...standingDialogue.evidence[0]!, text }],
        standingException: { originalText, action, conditions },
      })).resolves.toEqual({
        intents: [], facts: [], standingException: { exceptions: [exceptions.map(value => ({ key: 'condition', value }))] },
      })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    { text: '你今天查资料可以。', permissionQuote: '你今天查资料可以。', condition: '查资料' },
    { text: '你查资料不可以。', permissionQuote: '你查资料不可以。', condition: '查资料' },
    { text: '她說：「你查资料可以。」另外你可以休息。', permissionQuote: '你查资料可以。', condition: '查资料' },
    { text: '你要查资料，可以用电脑。', permissionQuote: '你要查资料，可以用电脑。', condition: '查资料' },
    { text: '你查资料而且老师同意，可以用手机。', permissionQuote: '你查资料而且老师同意，可以用手机。', condition: '查资料' },
    { text: '有人听说你查资料可以。', permissionQuote: '你查资料可以。', condition: '查资料' },
    { text: '你查资料，可以用手机。', permissionQuote: '可以用手机。', condition: '查资料' },
    { text: '你今天如果要查资料，可以用手机。', permissionQuote: '你今天如果要查资料，可以用手机。', condition: '查资料' },
    { text: '你如果要查资料，可以使用手机。', permissionQuote: '你如果要查资料，可以使用手机。', condition: '查资料' },
    { text: '你今天如果要查资料就可以用手机', permissionQuote: '你今天如果要查资料就可以用手机', condition: '查资料' },
    { text: '你如果听说可以用手机', permissionQuote: '你如果听说可以用手机', condition: '听说' },
  ])('falls back to ordinary extraction for an unsupported amendment in $text',
    async ({ text, permissionQuote, condition }) => {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(completion({ amendment: { anchorQuote: '不要用手机', permissionQuote, conditions: [condition] } }))
        .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
        responseFormat: 'json_schema', compactStanding: true, fetchImpl })
      await expect(extract({
        ...standingDialogue,
        evidence: [{ ...standingDialogue.evidence[0]!, text }],
        standingException: { originalText: '苗苗，每次写作业的时候不要用手机。', action: '不要用手机', conditions: ['用手机'] },
      })).resolves.toEqual({ intents: [], facts: [], standingReviewRequired: 'future_episodes' })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    ['苗苗，每次录音的时候不要讲话。', '不要讲话', '你今天可以讲话。'],
    ['苗苗，做作業的時候不要玩手機。', '不要玩手機', '今天可以玩手机。'],
    ['苗苗，做作業的時候不要玩手機。', '不要玩手機', '今天你可以玩手机。'],
    ['Lin, when recording, do not speak.', 'do not speak', 'You may speak today.'],
  ])('recognizes a complete same-behavior day permission without a model request',
    async (originalText, action, text) => {
      const fetchImpl = vi.fn<typeof fetch>()
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', compactStanding: true, fetchImpl })
      await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }],
        standingException: { originalText, action, conditions: [] } })).resolves.toEqual({
        intents: [], facts: [], temporaryStandingPermission: 'today',
      })
      expect(fetchImpl).not.toHaveBeenCalled()
    },
  )

  it('keeps distinct actions distinct when simplified conversion alone would merge them', () => {
    expect(exactDayPermission({ task: 'standing_exception', originalText: '操作儀器時不要開發。',
      action: '不要開發', text: '今天還是不能開髮。', conditions: [] })).toBeUndefined()
  })

  it.each(['你今天可以讲话？', '你今天不可以讲话。', '你今天可以上网。', '别人说：“你今天可以讲话。”', '你下次可以讲话。'])(
    'does not treat %s as today’s permission',
    async text => {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const request = JSON.parse(String(init?.body))
        return completion(request.response_format.json_schema.name === 'kairos_standing_exception' ? { amendment: null } : { intents: [], facts: [] })
      })
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
        responseFormat: 'json_schema', compactStanding: true, fetchImpl })
      await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }],
        standingException: { originalText: '苗苗，每次录音的时候不要讲话。', action: '不要讲话', conditions: [] } }))
        .resolves.toEqual({ intents: [], facts: [], standingReviewRequired: 'future_episodes' })
    },
  )

  it('compiles literal permission and trigger quotes against the verified household listener', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { messages, response_format: format } = JSON.parse(String(init?.body))
      expect(format.json_schema.name).toMatch(/standing_intent/u)
      expect(JSON.parse(messages[1].content)).toEqual({
        interaction: 'ambient_addressee', text: standingDialogue.evidence[0]!.text, listenerName: '林林',
      })
      return completion({ rule: quotedStandingRule })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract(standingDialogue)
    expect(result.intents).toEqual([{
      evidenceIds: ['household-agreement'], actor: { personId: 'child' }, recipientPersonId: 'child',
      appliesTo: 'future_episodes', when: [{ key: 'condition', value: '写作业' }, { key: 'condition', value: '刷手机短视频' }],
      exceptions: [[{ key: 'condition', value: '老师发的课程短视频' }]], time: null, message: '先把作业写完',
    }])
    expect(result.facts).toEqual([])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    ['林林', '镜头里另一个人在写作业。画面里没有看到林林。', '画面里没有看到林林', false],
    ['林林', '林林已走出画面，此刻在做什么看不到。', '林林已走出画面，此刻在做什么看不到', false],
    ['林林', '林林坐在桌边，正在看漫画，没有写作业。', '林林坐在桌边，正在看漫画，没有写作业', true],
    ['Lin (home)', 'Lin (home) is not visible in the frame.', 'Lin (home) is not visible in the frame', false],
  ] as const)('distinguishes visibility from a stated opposing activity for %s', async (name, text, quote, directlyRefuted) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'refutes', quote }] }))
      .mockResolvedValueOnce(completion({ confirmed: [0] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', groundObservations: true, fetchImpl })
    const result = await extract({
      ...input, people: [{ id: 'child', name }],
      evidence: [{ id: 'vision-1', kind: 'vlm', observedPersonId: 'child', text }],
      predicateHints: [{ key: 'condition', value: '写作业' }],
    })
    expect(result.facts).toEqual(directlyRefuted
      ? [{ key: 'condition', value: '写作业', personId: 'child', origin: 'observed', truth: false, evidenceIds: ['vision-1'] }]
      : [])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('does not let a shared excerpt refute an unrelated condition quoted from dialogue', async () => {
    const premise = '手机正在显示小林的画。它不是老师发的课程视频。'
    const quote = '它不是老师发的课程视频。'
    const hints = ['写作业', '显示小林的画', '老师发的课程视频'].map(value => ({ key: 'condition', value }))
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(completion({ judgments: [
      { index: 0, verdict: 'refutes', quote },
      { index: 1, verdict: 'supports', quote: '手机正在显示小林的画。' },
      { index: 2, verdict: 'refutes', quote },
    ] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', groundObservations: true, fetchImpl })
    const result = await extract({
      ...input, evidence: [{ id: 'phone', kind: 'connector', observedPersonId: 'child', text: premise }],
      predicateHints: hints,
    })
    expect(result.facts).toMatchObject([
      { key: 'condition', value: '显示小林的画', truth: true },
      { key: 'condition', value: '老师发的课程视频', truth: false },
    ])
  })

  it.each([1, null, 8] as const)('accepts only a supplied source window as a recovered connector refutation (%s)', async selection => {
    const text = '下一小时现场温度会低于报警阈值。\n隔壁机房没有读数。'
    const hint = { key: 'condition', value: '下一小时现场温度会达到报警阈值' }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'refutes', quote: hint.value }] }))
      .mockResolvedValueOnce(completion({ id: selection }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: [hint],
      evidence: [{ id: 'forecast', kind: 'connector', observedPersonId: 'child', text }] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const second = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))
    expect(second.response_format.json_schema.name).toBe('kairos_refutation_citations')
    expect(JSON.parse(second.messages[1].content)).toEqual({
      subject: '林林', hypothesis: { index: 0, ...hint }, windows: [
        { id: 1, text: '下一小时现场温度会低于报警阈值。' }, { id: 2, text: '隔壁机房没有读数。' }, { id: 3, text },
      ],
    })
    expect(result.facts).toEqual(selection === 1 ? [{ ...hint, truth: false, origin: 'observed',
      evidenceIds: ['forecast'], personId: 'child', refutationOnly: true }] : [])
  })

  it('leaves unsupported camera refutations without a second provider call', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(completion({ judgments: [
      { index: 0, verdict: 'refutes', quote: '没有写作业' },
    ] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: [{ key: 'condition', value: '写作业' }],
      evidence: [{ id: 'camera', kind: 'vlm', observedPersonId: 'child', text: '书桌前没人。' }] })
    expect(result.facts).toEqual([])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    ['预报表示接下来不会下雨。', '会下雨', '接下来会下雨', null, false],
    ['预报表示接下来会下雨。机场今晚不会下雪。', '预报表示接下来会下雨。机场今晚不会下雪。', '接下来会下雨', 1, true],
    ['展厅此时没有观众。', '展厅此时没有观众。', '展厅此时没有观众', 1, true],
    ['预报表示接下来不会下雨。', '会下雨', '接下来会下雨', 15, false],
  ] as const)('checks the source context of an ambiguous textual affirmation in %s', async (text, quote, value, id, supports) => {
    const hint = { key: 'condition', value }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'supports', quote }] }))
      .mockResolvedValueOnce(completion({ id }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: [hint],
      evidence: [{ id: 'connector', kind: 'connector', observedPersonId: 'child', text }] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const second = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))
    expect(second.response_format.json_schema.name).toBe('kairos_affirmation_citations')
    expect(result.facts).toEqual(supports ? [{ ...hint, truth: true, origin: 'observed',
      evidenceIds: ['connector'], personId: 'child' }] : [])
  })

  it.each([
    ['供水传感器离线，暂时无法确认读数。', '读数', null],
    ['供水传感器离线，备用表确认读数是54度。下游没有读数。', '供水传感器离线，备用表确认读数是54度。下游没有读数。', 1],
  ] as const)('checks a cited refutation in a connector report with uncertain data in %s', async (text, quote, id) => {
    const hint = { key: 'supply_temperature_above_60', value: true }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ judgments: [{ index: 0, verdict: 'refutes', quote }] }))
      .mockResolvedValueOnce(completion({ id }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', groundObservations: true, fetchImpl })
    const result = await extract({ ...input, predicateHints: [hint],
      evidence: [{ id: 'sensor', kind: 'connector', observedPersonId: 'child', text }] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const second = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))
    expect(second.response_format.json_schema.name).toBe('kairos_refutation_citations')
    expect(result.facts).toEqual(id === null ? [] : [{ ...hint, truth: false, origin: 'observed',
      evidenceIds: ['sensor'], personId: 'child' }])
  })

  it.each([false, true])('recovers the explicit activity and preserves the separate permission with duplicated condition %s',
    async duplicatedPermission => {
      const permission = '你可以继续看老师发的课程短视频'
      const text = `林林，以后写作业时如果你在刷手机短视频，就先把作业写完。${permission}。`
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
        targetQuote: '林林', standingQuote: '以后写作业时', actionQuote: '先把作业写完',
        conditions: ['你在刷手机短视频', ...(duplicatedPermission ? [permission] : [])],
        exceptionGroups: [[permission]],
      } }))
      const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
        responseFormat: 'json_schema', compactStanding: true, fetchImpl })
      await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
        .resolves.toMatchObject({ compiledStanding: true, intents: [{
          actor: { personId: 'child' }, recipientPersonId: 'child',
          when: ['写作业', '你在刷手机短视频'].map(value => ({ key: 'condition', value })),
          exceptions: [[{ key: 'condition', value: permission }]], message: '先把作业写完',
        }] })
      expect(fetchImpl).toHaveBeenCalledOnce()
    })

  it('recovers a traditional Chinese activity and keeps the original cited phrases', async () => {
    const text = '林林：以後做作業時如果你在看手機，就請先把作業寫完。允許查資料。'
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
      targetQuote: '林林', standingQuote: '以後做作業時', actionQuote: '請先把作業寫完',
      conditions: ['你在看手機', '查資料'], exceptionGroups: [['查資料']],
    } }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toMatchObject({ compiledStanding: true, intents: [{
        when: ['做作業', '你在看手機'].map(value => ({ key: 'condition', value })),
        exceptions: [[{ key: 'condition', value: '查資料' }]], message: '請先把作業寫完',
      }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    {
      text: '林林，以後配藥的時候，如果你聽到計時器響，而且桌上的標籤已經貼好，就把瓶子收起來。',
      target: '林林', standing: '以後配藥的時候', action: '把瓶子收起來',
      cited: ['你聽到計時器響'], expected: ['配藥', '你聽到計時器響', '桌上的標籤已經貼好'],
    },
    {
      text: '林林，以后你摆摊时，如果收款结束，而且冰箱已经关上，就记得锁门。',
      target: '林林', standing: '以后你摆摊时', action: '记得锁门',
      cited: ['你摆摊', '收款结束'], expected: ['你摆摊', '收款结束', '冰箱已经关上'],
    },
    {
      text: '林林，以后，如果烤箱已经预热，并且面团发起来，就请把面包放进烤箱。',
      target: '林林', standing: '以后', action: '请把面包放进烤箱',
      cited: ['面团发起来'], expected: ['烤箱已经预热', '面团发起来'],
    },
    {
      text: 'From now on, while sewing, if the iron is hot, and the cord is plugged in, then please turn it off.',
      target: null, standing: 'From now on, while sewing', action: 'please turn it off',
      cited: ['the iron is hot'], expected: ['sewing', 'the iron is hot', 'the cord is plugged in'],
    },
  ])('preserves every required condition from a verified ambient directive ($text)', async ({
    text, target, standing, action, cited, expected,
  }) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
      targetQuote: target, standingQuote: standing, actionQuote: action, conditions: cited, exceptionGroups: [],
    } }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] })
    expect(result).toMatchObject({ compiledStanding: true, intents: [{
      evidenceIds: ['household-agreement'], actor: { personId: 'child' }, recipientPersonId: 'child',
      when: expected.map(value => ({ key: 'condition', value })), message: action,
    }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    '林林，以后进工作室时，如果烤箱还开着，或者熨斗还插着，就先断电。',
    '林林，以后进工作室时，如果烤箱还开着，而且熨斗还插着或抽风机开着，就先断电。',
  ])('keeps ambiguous ambient condition composition advisory in %s', async text => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule: { targetQuote: '林林', standingQuote: '以后进工作室时',
        actionQuote: '先断电', conditions: ['烤箱还开着'], exceptionGroups: [] } }))
      .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toMatchObject({ standingReviewRequired: 'conditional', intents: [] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    { conditions: ['你可以继续录其他音轨'], exceptionGroups: [['你可以继续录其他音轨']] },
    { conditions: ['你开始讲话', '你可以继续录其他音轨'], exceptionGroups: [] },
  ])('keeps an unclear secondary trigger or unlabeled separate permission advisory with %j', async slots => {
    const text = '林林，以后录音时如果你开始讲话，就请先停下来。你可以继续录其他音轨。'
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule: {
        targetQuote: '林林', standingQuote: '以后录音时', actionQuote: '请先停下来', ...slots,
      } }))
      .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toMatchObject({ standingReviewRequired: 'conditional', intents: [] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('keeps an addressed explicit condition pair without recovering a redundant actor or time variant', async () => {
    const text = 'Kairos，以后我准备出门去公司时，如果公司附近接下来一小时会下雨，就提醒我带伞。'
    const conditions = ['准备出门去公司', '公司附近接下来一小时会下雨']
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
      targetQuote: '我', standingQuote: '以后我准备出门去公司时，如果公司附近接下来一小时会下雨',
      actionQuote: '提醒我带伞', conditions, exceptionGroups: [],
    } }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, interactionMode: 'addressed_to_agent', evidence: [{
      ...standingDialogue.evidence[0]!, kind: 'message', addresseePersonId: undefined, text,
    }] })).resolves.toMatchObject({ compiledStanding: true, intents: [{
      actor: { personId: 'parent' }, recipientPersonId: 'parent',
      when: conditions.map(value => ({ key: 'condition', value })), exceptions: [], message: '提醒我带伞',
    }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  const addressedRequest = (text: string): SemanticExtractionInput => ({
    scopeId: 'private-personal', timeZone: 'Asia/Hong_Kong', interactionMode: 'addressed_to_agent',
    evidence: [{ id: 'self-request', kind: 'message', speakerPersonId: 'owner', text }],
    people: [{ id: 'owner' }],
  })

  it.each([
    {
      text: '以后我准备刻新印章，如果工作台空出来，提醒我拿手套。',
      targetQuote: '我', standingQuote: '以后', actionQuote: '提醒我拿手套',
      cited: '工作台空出来', expected: ['我准备刻新印章', '工作台空出来'],
    },
    {
      text: '以后，如果我在门口，而且钥匙还在桌上，就提醒我。',
      targetQuote: '我', standingQuote: '以后', actionQuote: '提醒我',
      cited: '钥匙还在桌上', expected: ['我在门口', '钥匙还在桌上'],
    },
    {
      text: 'From now on, if I am packing, and the meeting is offsite, then remind me to take a charger.',
      targetQuote: 'I', standingQuote: 'From now on', actionQuote: 'remind me to take a charger',
      cited: 'the meeting is offsite', expected: ['I am packing', 'the meeting is offsite'],
    },
    {
      text: '以后，如果生面团发起来，提醒我开烤箱。',
      targetQuote: '我', standingQuote: '以后', actionQuote: '提醒我开烤箱',
      cited: '生面团发起来', expected: ['生面团发起来'],
    },
  ])('preserves the complete condition set for the personal request $text', async ({
    text, targetQuote, standingQuote, actionQuote, cited, expected,
  }) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({
      rule: { targetQuote, standingQuote, actionQuote, conditions: [cited], exceptionGroups: [] },
    }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract(addressedRequest(text))
    expect(result).toMatchObject({ compiledStanding: true, intents: [{
      evidenceIds: ['self-request'], actor: { personId: 'owner' }, recipientPersonId: 'owner',
      when: expected.map(value => ({ key: 'condition', value })), exceptions: [], message: actionQuote,
    }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    {
      text: '以后如果我在门口，而且钥匙在桌上或手机没电，就提醒我。',
      targetQuote: '我', standingQuote: '以后', actionQuote: '提醒我', cited: '我在门口',
    },
    {
      text: '以后，如果我在门口，或者钥匙还在桌上，就提醒我。',
      targetQuote: '我', standingQuote: '以后', actionQuote: '提醒我', cited: '钥匙还在桌上',
    },
    {
      text: 'From now on, if I am packing, or the meeting is offsite, then remind me to take a charger.',
      targetQuote: 'I', standingQuote: 'From now on', actionQuote: 'remind me to take a charger', cited: 'the meeting is offsite',
    },
  ])('keeps disjunctive personal triggers for review in $text', async ({
    text, targetQuote, standingQuote, actionQuote, cited,
  }) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({
        rule: { targetQuote, standingQuote, actionQuote, conditions: [cited], exceptionGroups: [] },
      }))
      .mockResolvedValueOnce(completion({ intents: [{
        evidenceIds: ['self-request'], actor: { personId: 'owner' }, recipientPersonId: 'owner',
        appliesTo: 'future_episodes', when: [{ key: 'condition', value: cited }], exceptions: [], time: null, message: actionQuote,
      }], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract(addressedRequest(text))
    expect(result.standingReviewRequired).toBe('conditional')
    expect(result.compiledStanding).toBeUndefined()
    expect(result.intents).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('rejects fabricated compact spans and falls back to the advisory generic result', async () => {
    const generic: SemanticExtractionResult = {
      facts: [], intents: [{ evidenceIds: ['household-agreement'], actor: { personId: 'child' }, recipientPersonId: 'child',
        appliesTo: 'future_episodes', when: [{ key: 'activity', value: 'homework' }],
        exceptions: [], time: null, message: 'Generic suggestion' }],
    }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule: { ...quotedStandingRule, conditions: ['说话人要求安装监控'] } }))
      .mockResolvedValueOnce(completion(generic))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract(standingDialogue)
    expect(result.intents).toEqual(generic.intents)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).response_format.json_schema.name))
      .toEqual([expect.stringMatching(/standing_intent/u), 'kairos_semantic_candidates'])
  })

  it('accepts a verified contextual listener with no repeated name, while one-time requests use generic extraction', async () => {
    const withoutName = { ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!,
      text: '还有，你以后写作业时如果在刷手机短视频，就先把作业写完。' }] }
    const oneTime = { ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!,
      text: '你现在刷完这个视频，就先把这次作业写完。' }] }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule: { ...quotedStandingRule, exceptionGroups: [] } }))
      .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    expect((await extract(withoutName)).intents[0]?.recipientPersonId).toBe('child')
    await expect(extract(oneTime)).resolves.toEqual({ intents: [], facts: [], standingReviewRequired: 'future_episodes' })
    const [compact, generic] = fetchImpl.mock.calls.map(([, request]) => JSON.parse(String(request?.body)))
    expect(JSON.parse(compact.messages[1].content)).toEqual({
      interaction: 'ambient_addressee', text: withoutName.evidence[0]!.text,
    })
    expect(generic.response_format.json_schema.name).toBe('kairos_semantic_candidates')
  })

  it.each([
    ['林林，写作业的时候不要玩手机。查资料可以。', {
      targetQuote: '林林', standingQuote: '写作业的时候', conditions: ['写作业', '玩手机'],
      exceptionGroups: [['查资料']], actionQuote: '不要玩手机',
    }],
    ['林林：寫字的時候別看手機。查資料可以。', {
      targetQuote: '林林', standingQuote: '寫字的時候', conditions: ['寫字', '看手機'],
      exceptionGroups: [['查資料']], actionQuote: '別看手機',
    }],
    ['While you reconcile invoices, please verify the payee. Invoices you already approved are exempt.', {
      targetQuote: 'you', standingQuote: 'While you reconcile invoices', conditions: ['reconcile invoices'],
      exceptionGroups: [['Invoices you already approved']], actionQuote: 'please verify the payee',
    }],
    ['煮饭时记得关火。', {
      targetQuote: null, standingQuote: '煮饭时', conditions: ['煮饭'],
      exceptionGroups: [], actionQuote: '记得关火',
    }],
  ] as const)('compiles a habitual ambient directive in %s using exact activity and action spans', async (text, rule) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { response_format: format } = JSON.parse(String(init?.body))
      expect(format.json_schema.name).toBe('kairos_standing_intent')
      return completion({ rule })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    const result = await extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] })
    expect(result).toEqual({ compiledStanding: true, facts: [], intents: [{
      evidenceIds: ['household-agreement'], actor: { personId: 'child' }, recipientPersonId: 'child',
      appliesTo: 'future_episodes', when: rule.conditions.map(value => ({ key: 'condition', value })),
      exceptions: rule.exceptionGroups.map(group => group.map(value => ({ key: 'condition', value }))),
      time: null, message: rule.actionQuote,
    }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('binds a sentence-separated habitual direction to the enrolled room nickname', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body))
      expect(JSON.parse(messages[1].content).listenerName).toBe('小林')
      return completion({ rule: { targetQuote: '小林', standingQuote: '写作业的时候', conditions: ['写作业', '玩手机'],
        exceptionGroups: [], actionQuote: '不要玩手机' } })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!,
      text: '小林。写作业的时候不要玩手机。', addresseeVocative: '小林' }] })).resolves.toMatchObject({
      compiledStanding: true, intents: [expect.objectContaining({ actor: { personId: 'child' }, recipientPersonId: 'child' })],
    })
  })

  it.each([
    '林林，今天写作业的时候不要玩手机。',
    '林林，今天写完作业以后不要玩手机。',
    '林林：今天做完作業以後不要看手機。',
    '林林：這次寫字的時候別看手機。',
    '林林：現在寫字的時候請關掉通知。',
    '林林，这次开车时请关掉通知。',
    '林林，现在开车时不要玩手机。',
    '林林，下次煮饭时记得关火。',
    'When you drive next time, please silence notifications.',
    'While you cook today, please open the window.',
    '这个故事里说：“写作业的时候不要玩手机。”',
    '写作业的时候手机都在桌上。',
  ])('leaves bounded or merely described activity to generic extraction in %s', async text => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { response_format: format } = JSON.parse(String(init?.body))
      expect(format.json_schema.name).toBe('kairos_semantic_candidates')
      return completion({ intents: [], facts: [] })
    })
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toEqual({ intents: [], facts: [], standingReviewRequired: 'future_episodes' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    { conditions: ['玩手机'] },
    { actionQuote: '玩手机' },
    { actionQuote: '查资料可以' },
    { targetQuote: '小王' },
    { standingQuote: '写作业' },
  ])('keeps an implicit rule advisory with ungrounded compact slots %j', async override => {
    const text = '林林，写作业的时候不要玩手机。查资料可以。'
    const rule = { targetQuote: '林林', standingQuote: '写作业的时候', conditions: ['写作业', '玩手机'],
      exceptionGroups: [['查资料']], actionQuote: '不要玩手机', ...override }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule }))
      .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toEqual({ intents: [], facts: [], standingReviewRequired: 'future_episodes' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['林林，写作业的时候不要玩手机。查资料可以。', '写作业的时候不要玩手机。查资料可以。', '写作业', '不要玩手机。', '玩手机'],
    ['林林！录音的时候别讲话！紧急情况可以开口。', '录音的时候别讲话', '录音的时候', '别讲话！', '讲话'],
    ['林林：寫字的時候別看手機。查資料可以。', '寫字的時候別看手機。', '寫字', '別看手機。', '看手機'],
  ])('grounds an omitted prohibited behavior and a misplaced pronoun in %s', async (text, standingQuote, activity, actionQuote, behavior) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
      targetQuote: '你', standingQuote, conditions: [activity], exceptionGroups: [], actionQuote,
    } }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toMatchObject({ compiledStanding: true, intents: [{
        actor: { personId: 'child' }, recipientPersonId: 'child',
        when: [activity, behavior].map(value => ({ key: 'condition', value })),
        message: actionQuote,
      }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    ['林林，录音师说录音的时候别讲话，紧急情况可以开口。我刚听他这么说。', '录音的时候'],
    ['林林，录音的时候别讲话。', '讲话'],
    ['录音时别讲话，林林是下一个录音员。', '录音'],
  ])('does not promote reported speech, an action-only condition, or a non-vocative name in %s', async (text, condition) => {
    const standingQuote = text.includes('录音的时候') ? '录音的时候别讲话' : '录音时别讲话'
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(completion({ rule: {
        targetQuote: '你', standingQuote, conditions: [condition], exceptionGroups: [], actionQuote: '别讲话',
      } }))
      .mockResolvedValueOnce(completion({ intents: [], facts: [] }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract({ ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }))
      .resolves.toMatchObject({ intents: [], standingReviewRequired: 'future_episodes' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('preserves an explicit from-now rule with a separately bounded exception', async () => {
    const text = '林林，从现在起写作业的时候不要玩手机。今天查资料可以。'
    const input = { ...standingDialogue, evidence: [{ ...standingDialogue.evidence[0]!, text }] }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(completion({ rule: {
      targetQuote: '林林', standingQuote: '从现在起', conditions: ['写作业', '玩手机'],
      exceptionGroups: [['今天查资料']], actionQuote: '不要玩手机',
    } }))
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1', model: 'fake-model',
      responseFormat: 'json_schema', compactStanding: true, fetchImpl })
    await expect(extract(input)).resolves.toMatchObject({ compiledStanding: true, intents: [{
      appliesTo: 'future_episodes', message: '不要玩手机',
    }] })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('rejects permission fields and reports model failures without surfacing the response body', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const extract = createSemanticExtractor({ endpoint: 'https://example.test/v1/chat/completions', model: 'fake-model', fetchImpl })
    fetchImpl.mockResolvedValueOnce(completion({
      ...propose,
      intents: [{ ...propose.intents[0], authorization: 'allowed' }],
    }))
    await expect(extract(input)).rejects.toThrow('violates the candidate schema')
    fetchImpl.mockResolvedValueOnce(completion({ ...propose, intents: [{ ...propose.intents[0], appliesTo: 'forever' }] }))
    await expect(extract(input)).rejects.toThrow('violates the candidate schema')
    fetchImpl.mockResolvedValueOnce(new Response('raw private data', { status: 429 }))
    await expect(extract(input)).rejects.toThrow(/^Semantic extraction failed \(HTTP 429\)$/)
  })
})
