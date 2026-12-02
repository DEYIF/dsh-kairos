import { randomUUID } from 'node:crypto'

export interface ReportVersion {
  version: number
  path: string
  summary: string
  createdAt: string
  workerId?: string
  contentDigest?: string
}

export interface Report {
  id: string
  title: string
  eventId?: string
  thread?: string
  currentVersion: number
  versions: ReportVersion[]
  createdAt: string
  updatedAt: string
}

export interface ReportInput {
  id?: string
  title: string
  path: string
  summary: string
  eventId?: string
  thread?: string
  workerId?: string
  contentDigest?: string
}

interface ReportState {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V | undefined): void
  keys(prefix: string): string[]
}

const PREFIX = 'kairos-memory:report:'

export class ReportStore {
  constructor(private readonly state: ReportState) {}

  get(id: string): Report | undefined { return this.state.get<Report>(`${PREFIX}${id}`) }

  list(): Report[] {
    return this.state.keys(PREFIX)
      .map(key => this.state.get<Report>(key))
      .filter((item): item is Report => item !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  byThread(thread: string): Report[] { return this.list().filter(report => report.thread === thread) }

  latestPath(report: Report): ReportVersion | undefined {
    return report.versions.find(version => version.version === report.currentVersion) ?? report.versions.at(-1)
  }

  record(input: ReportInput, now = new Date()): Report {
    const stamp = now.toISOString()
    const current = input.id === undefined ? undefined : this.get(input.id)
    const id = current?.id ?? input.id ?? randomUUID()
    const version: ReportVersion = {
      version: (current?.versions.length ?? 0) + 1,
      path: input.path,
      summary: input.summary,
      createdAt: stamp,
      ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
      ...(input.contentDigest === undefined ? {} : { contentDigest: input.contentDigest }),
    }
    const report: Report = {
      id,
      title: input.title,
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
      ...(input.thread === undefined ? {} : { thread: input.thread }),
      currentVersion: version.version,
      versions: [...(current?.versions ?? []), version],
      createdAt: current?.createdAt ?? stamp,
      updatedAt: stamp,
    }
    this.state.set(`${PREFIX}${id}`, report)
    return report
  }
}

export function renderReport(report: Report): string {
  const current = report.versions.at(-1)
  return [
    `[${report.id}] ${report.title} v${report.currentVersion}`,
    `最近文件：${current?.path ?? '无'}`,
    `摘要：${current?.summary ?? '无'}`,
    `历史版本：${report.versions.map(item => `v${item.version}`).join(', ')}`,
  ].join('\n')
}
