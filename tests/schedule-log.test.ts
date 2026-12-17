import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from 'vitest'
import { openScheduleLog } from '../src/schedule/schedule-log.ts'

const limit = 1024 * 1024

test.each(['schedule-crawl.log', 'schedule-deleted-content-key.log'])('%s wraps at 1 MiB across runs and queued writes', async name => {
  const dir = await fs.mkdtemp(path.resolve('.schedule-log-test-'))
  const file = path.join(dir, name)
  try {
    const first = await openScheduleLog(file)
    first.write(Buffer.alloc(limit - 3, 'a'))
    first.write('中')
    await first.close()
    expect((await fs.stat(file)).size).toBe(limit)

    const second = await openScheduleLog(file)
    second.write('新')
    second.write(Buffer.from('日志\n'))
    await second.close()
    expect(await fs.readFile(file, 'utf8')).toBe('新日志\n')

    const third = await openScheduleLog(file)
    third.write(Buffer.alloc(limit - 12, 'b'))
    third.write('结束')
    third.write(' exit=0\n')
    await third.close()
    expect(await fs.readFile(file, 'utf8')).toBe('结束 exit=0\n')

    const large = await openScheduleLog(file)
    large.write('中' + 'x'.repeat(limit - 2))
    await large.close()
    expect(await fs.readFile(file, 'utf8')).toBe('x'.repeat(limit - 2))
  }
  finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
