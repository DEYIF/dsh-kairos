import { describe, expect, it } from 'vitest'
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
