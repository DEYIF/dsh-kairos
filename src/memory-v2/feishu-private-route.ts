import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryStore } from './store.ts'

/** Retained enrollments still keep private member commands out of the legacy Router. */
export function hasStoredFeishuPrivateRoute(dataDir: string, conversation: string): boolean {
  const path = join(dataDir, 'memory-v2', 'kairos.sqlite')
  if (!existsSync(path)) return false
  const store = new MemoryStore(path, { readOnly: true })
  try {
    if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='v2_feishu_recall_binding'").get()) return false
    return store.db.prepare('SELECT 1 FROM v2_feishu_recall_binding WHERE conversation=?').get(conversation) !== undefined
  } finally {
    store.close()
  }
}
