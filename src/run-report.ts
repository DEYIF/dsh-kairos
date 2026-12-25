import { duration, elapsedMs, meetingTime, type Run } from './agreements.ts'
import { coverage } from './episodes.ts'
import type { RunStore } from './run-store.ts'

function time(t: number) {
  return new Date(t).toLocaleString('zh-CN', { timeZone: process.env.KAIROS_TIME_ZONE || 'Asia/Hong_Kong', hour12: false })
}

export function buildReport(store: RunStore, run: Run, topics: boolean) {
  const end = run.end!
  const target = run.definition.durationSeconds
  const spent = Math.floor(elapsedMs(run, end) / 1000)
  const counted = meetingTime(run, end)
  const ledger = store.related('action', run.id)
  const lines = [
    '【' + run.definition.title + '】本次摘要',
    time(run.start) + ' 至 ' + time(end),
    '计时' + duration(spent) + (run.pauses.length ? '，已扣除暂停' + duration((end - run.start) / 1000 - spent) : '') +
      (run.definition.clock === 'observed' ? '，可确认活动' + duration(counted) : '') +
      (target ? '。目标' + duration(target) + (counted < target ? '，还差' + duration(target - counted) : '，已达到') : ''),
    run.reason!,
  ]
  for (const t of run.tracks) {
    const c = coverage(run, t, store.measurements(run.id, t.id), end)
    const reminders = ledger.filter(a => a.track === t.id)
    const confirmed = reminders.filter(a => a.result === 'played').length
    const interrupted = reminders.filter(a => a.result === 'interrupted').length
    const rest = reminders.length - confirmed - interrupted
    lines.push('• ' + t.goal.label + (run.revisions.length ? '（阶段' + t.id.split('.')[0] + '）' : '') +
      (c.visible ? '，可见时段确认' + (t.episodes.some(e => e.uncertain) ? '至少' : '') + t.episodes.length + '次' : '，无足够证据计数') +
      '。可判断' + duration(c.visible) + '，缺测' + duration(c.unknown) + (c.longest ? '，最长缺口' + duration(c.longest) : '') +
      '。已播提醒' + confirmed + '次，打断' + interrupted + '次' + (rest ? '，取消或未确认' + rest + '次' : ''))
  }
  const questions = store.related('origin', run.id).filter(s => s.topic && s.at <= end)
  if (topics && questions.length) {
    lines.push('相关提问共' + questions.length + '次')
    let included = 0
    for (const q of questions) {
      if (lines.join('\n').length > 2800) break
      lines.push('• ' + q.topic + '（' + (q.playback === 'played' ? '讲解已播完' : q.playback === 'interrupted' ? '讲解被打断' : '未确认答复') + '）')
      included++
    }
    if (included < questions.length) lines.push('另有' + (questions.length - included) + '条保存在本地。')
    const unfinished = questions.find(q => q.playback !== 'played')
    if (unfinished) lines.push('下次可先确认是否还需要继续讨论“' + unfinished.topic + '”。')
  }
  return lines.filter(Boolean).join('\n')
}
