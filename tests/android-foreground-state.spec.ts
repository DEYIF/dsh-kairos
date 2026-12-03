import { describe, expect, it, vi } from 'vitest'
import { checkAndroidConnector, sampleAndPublish } from '../scripts/android-foreground-source.mjs'
import { androidPackageName, parseAndroidForegroundPackage, projectAndroidForegroundFacts } from '../scripts/android-foreground-state.mjs'

const legacy = '  mResumedActivity: ActivityRecord{7d9900 u0 dev.fixture.video/.MainActivity t41}'
const current = '    topResumedActivity=ActivityRecord{315082 u0 dev.fixture.video/dev.fixture.viewer.VideoActivity t41}'

describe('Android foreground state', () => {
  it('reads stack and task manager resumed records across output formats', () => {
    expect(parseAndroidForegroundPackage('ACTIVITY MANAGER ACTIVITIES\r\n' + legacy)).toBe('dev.fixture.video')
    expect(parseAndroidForegroundPackage(current)).toBe('dev.fixture.video')
    expect(parseAndroidForegroundPackage([
      current,
      ' ResumedActivity: ActivityRecord{315082 u0 dev.fixture.video/dev.fixture.viewer.VideoActivity t41}',
      '  topPausingActivity=ActivityRecord{2d8802 u0 dev.fixture.old/.MainActivity t45}',
    ].join('\n'))).toBe('dev.fixture.video')
  })

  it('abstains when two packages or Android user profiles are present', () => {
    expect(parseAndroidForegroundPackage([legacy, current.replace('dev.fixture.video/', 'dev.fixture.study/')].join('\n'))).toBeUndefined()
    expect(parseAndroidForegroundPackage([legacy, current.replace('u0', 'u10')].join('\n'))).toBeUndefined()
    expect(parseAndroidForegroundPackage(current.replace('u0', 'u10'), 0)).toBeUndefined()
    expect(parseAndroidForegroundPackage(current.replace('u0', 'u10'), 10)).toBe('dev.fixture.video')
  })

  it('abstains for absent, malformed or explicitly non-resumed records', () => {
    expect(parseAndroidForegroundPackage('')).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy.replace('mResumedActivity', 'mLastPausedActivity'))).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy.replace('mResumedActivity', '* Hist #0'))).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy + ' state=PAUSED')).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy + ' state=RESUMED')).toBe('dev.fixture.video')
    expect(parseAndroidForegroundPackage(legacy + '\ntopResumedActivity=null')).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy.replace('.video/', '.video/../'))).toBeUndefined()
    expect(parseAndroidForegroundPackage(legacy.replace('dev.fixture.video', 'dev.2fixture.video'))).toBeUndefined()
    expect(androidPackageName.test('dev.fixture_1.Video')).toBe(true)
    expect(androidPackageName.test('dev..video')).toBe(false)
  })

  it('abstains when the dump explicitly reports keyguard, always-on display or sleep', () => {
    for (const marker of ['mKeyguardShowing', 'mAodShowing', 'mSleeping']) {
      expect(parseAndroidForegroundPackage(legacy + '\n  ' + marker + '=true')).toBeUndefined()
      expect(parseAndroidForegroundPackage(legacy + '\n  ' + marker + '=false')).toBe('dev.fixture.video')
    }
  })

  it('uses enrolled categories only and does not project absence or unknown apps as false', () => {
    const mapping = {
      fieldKey: 'digital.foreground.category',
      packageCategories: {
        'dev.fixture.video': 'short-video',
        'dev.fixture.alt': 'short-video',
        'dev.fixture.study': 'study',
      },
    }
    expect(projectAndroidForegroundFacts('dev.fixture.video', mapping)).toEqual([
      { key: mapping.fieldKey, value: 'short-video', truth: true },
      { key: mapping.fieldKey, value: 'study', truth: false },
    ])
    expect(projectAndroidForegroundFacts('dev.fixture.study', mapping)).toEqual([
      { key: mapping.fieldKey, value: 'short-video', truth: false },
      { key: mapping.fieldKey, value: 'study', truth: true },
    ])
    expect(projectAndroidForegroundFacts('dev.fixture.VIDEO', mapping)).toEqual([])
    expect(projectAndroidForegroundFacts('dev.fixture.unknown', mapping)).toEqual([])
    expect(projectAndroidForegroundFacts(undefined, mapping)).toEqual([])
  })
})

const enrollment = {
  baseUrl: 'http://127.0.0.1:3184', serial: 'lab-device', tokenEnv: 'KAIROS_ANDROID_TEST_TOKEN',
  fieldKey: 'digital.phone.foreground_category', packageCategories: {
    'dev.fixture.video': 'entertainment', 'dev.fixture.study': 'research',
  },
}
const token = 'kairos-src-' + 'a'.repeat(43)
const now = () => 1_800_000_000_000

it('preflights the enrolled Android user and category without posting app or identity data', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'ready', fields: [
    { key: enrollment.fieldKey, values: ['entertainment', 'research'] },
  ] }))
  const probeUser = vi.fn(async () => 0)
  expect(await checkAndroidConnector(enrollment, { token, fetchImpl, probeUser }))
    .toEqual({ ready: true, android: 'ready', endpoint: 'ready' })
  expect(probeUser).toHaveBeenCalledWith(expect.objectContaining({ serial: enrollment.serial, androidUserId: 0 }))
  const [url, request] = fetchImpl.mock.calls[0]!
  expect(String(url)).toBe(enrollment.baseUrl + '/kairos/api/memory-v2/connector-evidence')
  expect(request).toMatchObject({ method: 'GET', headers: { 'x-kairos-source-token': token } })
  expect(request?.body).toBeUndefined()
  const wrongUser = await checkAndroidConnector(enrollment, { token, fetchImpl, probeUser: async () => 10 })
  expect(wrongUser).toEqual({ ready: false, android: 'wrong_user', endpoint: 'ready' })
  const wrongCategories = await checkAndroidConnector({ ...enrollment, packageCategories: { 'dev.fixture.unknown': 'unknown' } },
    { token, fetchImpl, probeUser })
  expect(wrongCategories).toEqual({ ready: false, android: 'ready', endpoint: 'category_not_enrolled' })
})

it('publishes a category sample without forwarding Android app or user identifiers', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'recorded' }, { status: 202 }))
  const result = await sampleAndPublish(enrollment, { token, now, fetchImpl, queryForeground: async () => current })
  expect(result).toMatchObject({ status: 'recorded', event: { facts: [
    { key: enrollment.fieldKey, value: 'entertainment', truth: true },
    { key: enrollment.fieldKey, value: 'research', truth: false },
  ] } })
  const payload = String(fetchImpl.mock.calls[0]?.[1]?.body)
  expect(payload).not.toContain('dev.fixture')
  expect(payload).not.toContain(enrollment.serial)
  expect(payload).not.toContain('androidUserId')
})

it('bounds a slow Android read to its original acquisition interval and consumes its freshness budget', async () => {
  const clock = vi.fn<() => number>().mockReturnValueOnce(now()).mockReturnValueOnce(now() + 3_500)
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'recorded' }, { status: 202 }))
  const result = await sampleAndPublish(enrollment, { token, now: clock, fetchImpl, queryForeground: async () => current })
  expect(result).toMatchObject({ status: 'recorded', event: { capturedFrom: new Date(now()).toISOString(),
    capturedTo: new Date(now() + 3_500).toISOString(), validUntil: new Date(now() + 8_000).toISOString(),
    facts: expect.arrayContaining([{ key: enrollment.fieldKey, value: 'entertainment', truth: true }]),
  } })
})

it.each([8_000, 9_000, -100])('publishes only unknown when the read cannot be timed within the evidence window (%i ms)',
  async duration => {
    const clock = vi.fn<() => number>().mockReturnValueOnce(now()).mockReturnValueOnce(now() + duration)
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'recorded' }, { status: 202 }))
    const result = await sampleAndPublish(enrollment, { token, now: clock, fetchImpl, queryForeground: async () => current })
    expect(result).toMatchObject({ status: 'unknown', event: { capturedFrom: new Date(now() + duration).toISOString(),
      facts: [], unknownKeys: [enrollment.fieldKey],
    } })
    expect(result.event).not.toHaveProperty('capturedTo')
  })

it.each([
  ['a different Android profile', async () => current.replace('u0', 'u10')],
  ['an unregistered app', async () => current.replace('dev.fixture.video/', 'dev.fixture.other/')],
  ['a locked phone', async () => current + '\nmKeyguardShowing=true'],
  ['an unavailable ADB sample', async () => { throw new Error('Test USB disconnected') }],
] as const)('explicitly expires the old evidence when reading %s', async (_label, queryForeground) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'recorded' }, { status: 202 }))
  const result = await sampleAndPublish(enrollment, { token, now, fetchImpl, queryForeground })
  expect(result).toMatchObject({ status: 'unknown', receiptStatus: 'recorded',
    event: { facts: [], unknownKeys: [enrollment.fieldKey] } })
  const [url, request] = fetchImpl.mock.calls[0]!
  expect(String(url)).toBe(enrollment.baseUrl + '/kairos/api/memory-v2/connector-evidence')
  expect(JSON.parse(String(request?.body))).toMatchObject({ capturedFrom: new Date(now()).toISOString(),
    validUntil: new Date(now() + 8_000).toISOString(), facts: [], unknownKeys: [enrollment.fieldKey] })
})
