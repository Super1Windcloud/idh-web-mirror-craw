import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { watchServer } from '../src/archive/archive-server-watch.ts'

const holdScript = `
import fs from 'node:fs'
fs.writeFileSync(process.argv[2], String(process.pid))
setInterval(() => {}, 1000)
`

async function waitForChange(file: string, previous = ''): Promise<string> {
  const start = Date.now()
  while (Date.now() - start < 5000) {
    try {
      const value = (await fs.readFile(file, 'utf8')).trim()
      if (value && value !== previous)
        return value
    }
    catch {
      // the child has not written the pid yet
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`timed out waiting for ${file}`)
}

test('watchServer exits when the server process exits', async () => {
  const running = watchServer({
    args: ['-e', 'process.exit(4)'],
    files: [],
  })
  expect(await running.done).toBe(4)
})

test('watchServer exits when the server process is killed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-watch-kill-'))
  const script = path.join(root, 'hold.mjs')
  const pidFile = path.join(root, 'pid')
  await fs.writeFile(script, holdScript)
  const running = watchServer({
    args: [script, pidFile],
    cwd: root,
    files: [],
  })
  try {
    const pid = Number(await waitForChange(pidFile))
    process.kill(pid, 'SIGKILL')
    expect(await running.done).not.toBe(0)
  }
  finally {
    running.stop()
    await running.done
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('watchServer restarts the server when a watched source file changes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-watch-restart-'))
  const script = path.join(root, 'hold.mjs')
  const pidFile = path.join(root, 'pid')
  const source = path.join(root, 'source.txt')
  await fs.writeFile(script, holdScript)
  await fs.writeFile(source, 'one')
  const running = watchServer({
    args: [script, pidFile],
    cwd: root,
    files: [source],
  })
  try {
    const first = await waitForChange(pidFile)
    await fs.writeFile(source, 'two')
    const second = await waitForChange(pidFile, first)
    expect(second).not.toBe(first)
    const replacement = path.join(root, 'replacement.txt')
    await fs.writeFile(replacement, 'three')
    await fs.rename(replacement, source)
    const third = await waitForChange(pidFile, second)
    await fs.writeFile(source, 'four')
    expect(await waitForChange(pidFile, third)).not.toBe(third)
  }
  finally {
    running.stop()
    await running.done
    await fs.rm(root, { recursive: true, force: true })
  }
})
