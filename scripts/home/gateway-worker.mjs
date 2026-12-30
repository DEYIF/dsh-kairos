import { parentPort, workerData } from 'node:worker_threads'
import { openArchive } from './archive.mjs'
import { readHomeProfile, readStudyProfile } from './preference.mjs'

// SQLite may wait on another writer. Keep it entirely off the audio event loop.
let archive
parentPort.on('message', item => {
  if (!item) {
    try { archive?.close() } finally { parentPort.close() }
    return
  }
  if (item.profileId) {
    const profile = readHomeProfile(workerData.root, item.deviceId)
    profile.study = readStudyProfile(workerData.root, item.deviceId, { includeWaiting: true })
    parentPort.postMessage({ profileId: item.profileId, profile })
    return
  }
  try {
    archive ??= openArchive(workerData.root)
    if (item.bytes) {
      const { bytes } = item
      archive.image({ ...item, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) })
    } else archive.turn(item)
    parentPort.postMessage(true)
  } catch {
    // Never propagate the failing record, path or database error to gateway logs.
    parentPort.postMessage(false)
  }
})
