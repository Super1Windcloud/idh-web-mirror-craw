import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const retryDelays = [50, 100, 200, 400, 800, 1600]

// Windows readers can temporarily deny replacement. Keep both files intact between attempts.
export async function replaceAtomic(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(source, target)
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || attempt >= retryDelays.length
        || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES'))
        throw error
      await delay(retryDelays[attempt])
    }
  }
}

export async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(temp, text, { flag: 'wx' })
    await replaceAtomic(temp, file)
  }
  finally { await fs.rm(temp, { force: true }) }
}
