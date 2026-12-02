export const androidPackageName = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u

// AOSP prints ActivityRecord objects for these fields across ActivityManager versions.
const foregroundField = /^\s*(?:topResumedActivity|mResumedActivity|ResumedActivity)\s*[:=]\s*(.*?)\s*$/u
const resumedRecord = /^ActivityRecord\{[0-9a-f]+\s+u(\d+)\s+([^/\s]+)\/\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\s+t\d+)?\}(?:\s+(?:mState|state)\s*[:=]\s*RESUMED)?$/iu
const inactiveScreen = /^\s*(?:mKeyguardShowing|mAodShowing|mSleeping)\s*=\s*true\s*$/u

/** Return a package only when the dump identifies one resumed package and Android user. */
export function parseAndroidForegroundPackage(dumpsysOutput, expectedUserId) {
  if (typeof dumpsysOutput !== 'string') return
  let foreground
  for (const line of dumpsysOutput.split(/\r?\n/u)) {
    if (inactiveScreen.test(line)) return
    const field = foregroundField.exec(line)
    if (!field) continue
    const record = resumedRecord.exec(field[1])
    if (!record || !androidPackageName.test(record[2])) return
    const [, user, packageName] = record
    if (foreground && (foreground.packageName !== packageName || foreground.user !== user)) return
    foreground = { packageName, user }
  }
  if (foreground && (expectedUserId === undefined || foreground.user === String(expectedUserId))) return foreground.packageName
}

/** Project only the enrolled values of a single-valued foreground category. */
export function projectAndroidForegroundFacts(packageName, { fieldKey, packageCategories }) {
  if (typeof packageName !== 'string' || !androidPackageName.test(packageName)
    || !Object.hasOwn(packageCategories, packageName)) return []
  const currentCategory = packageCategories[packageName]
  const categories = new Set(Object.values(packageCategories))
  return [...categories].map(value => ({ key: fieldKey, value, truth: value === currentCategory }))
}
