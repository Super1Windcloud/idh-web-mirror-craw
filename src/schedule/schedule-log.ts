import { mkdir, open, truncate } from 'node:fs/promises'
import path from 'node:path'

const MAX_BYTES = 1024 * 1024

export type ScheduleLog = Awaited<ReturnType<typeof openScheduleLog>>

export async function openScheduleLog(file: string) {
  await mkdir(path.dirname(file), { recursive: true })
  const handle = await open(file, 'a')
  let size: number
  try { size = (await handle.stat()).size }
  catch (error) {
    await handle.close()
    throw error
  }
  let pending = Promise.resolve()
  return {
    write(data: string | Buffer) {
      if (!data.length) return
      const bytes = typeof data === 'string' ? Buffer.from(data) : data
      // Serialize stdout and stderr so truncation never races a pending append.
      pending = pending.then(async () => {
        let start = Math.max(0, bytes.length - MAX_BYTES)
        if (size + bytes.length > MAX_BYTES) {
          // Windows append-only handles cannot truncate the file directly.
          await truncate(file, 0)
          size = 0
          // A child process chunk may start inside a UTF-8 character.
          while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
        }
        await handle.appendFile(bytes.subarray(start))
        size += bytes.length - start
      })
      // Surface write failures at close, even if the child is still running.
      void pending.catch(() => {})
    },
    async close() {
      try { await pending }
      finally { await handle.close() }
    },
  }
}
