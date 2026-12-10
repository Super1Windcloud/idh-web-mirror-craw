import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(temp, text, { flag: 'wx' })
    await fs.rename(temp, file)
  }
  finally { await fs.rm(temp, { force: true }) }
}
