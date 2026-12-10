import { spawn } from 'node:child_process'
import process from 'node:process'

const CAPTCHA_ATTEMPTS = 3
const GROK_TIMEOUT_MS = 90_000
const MAX_IMAGE_BYTES = 256 * 1024
const MAX_PROMPT_CHARS = 24_000

const CAPTCHA_SYSTEM = 'You transcribe short codes from images. Reply with the code only.'
const CAPTCHA_PROMPT = [
  'Read the characters in the attached image from left to right.',
  'It is a short code of letters and digits. A line may cross the characters.',
  'Preserve letter case.',
  'If the image is an arithmetic expression, reply with the numeric result only.',
  'Otherwise reply with the characters only.',
].join(' ')

export { CAPTCHA_ATTEMPTS }

export function isCaptchaMismatch(message: string): boolean {
  return /验证码|captcha/i.test(message)
}

export function normalizeCaptchaReading(text: string): string {
  const compact = text.trim().replace(/\s+/g, '').replace(/^["'`。.,，]+|["'`。.,，]+$/g, '')
  if (!/^[A-Za-z0-9]{1,8}$/.test(compact))
    throw new Error('Grok returned an unusable CAPTCHA reading')
  return compact
}

export function captchaFromGrokStdout(stdout: string): string {
  let payload: { type?: unknown, message?: unknown, text?: unknown }
  try {
    payload = JSON.parse(stdout) as typeof payload
  }
  catch {
    throw new Error('Grok returned an unreadable result')
  }
  if (payload.type === 'error') {
    const message = typeof payload.message === 'string' ? payload.message : 'Grok failed to read the CAPTCHA'
    throw new Error(message)
  }
  if (typeof payload.text !== 'string')
    throw new Error('Grok returned no CAPTCHA text')
  return normalizeCaptchaReading(payload.text)
}

export function grokFailureDetail(stdout: string, stderr: string, code: number | null): string {
  const errLine = firstLine(stderr)
  if (errLine)
    return errLine
  try {
    const payload = JSON.parse(stdout) as { message?: unknown }
    if (typeof payload.message === 'string' && payload.message.trim())
      return firstLine(payload.message)
  }
  catch {
    // stdout 不是 JSON 时，下面用退出码说明失败原因
  }
  return `exit ${code ?? 'unknown'}`
}

export function grokCaptchaArgs(image: Buffer, cwd: string): string[] {
  if (image.length === 0 || image.length > MAX_IMAGE_BYTES)
    throw new Error('CAPTCHA image is too large to send to Grok')
  const prompt = JSON.stringify([
    { type: 'text', text: CAPTCHA_PROMPT },
    { type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') },
  ])
  if (prompt.length > MAX_PROMPT_CHARS)
    throw new Error('CAPTCHA image is too large to send to Grok')
  return [
    '--prompt-json',
    prompt,
    '--system-prompt-override',
    CAPTCHA_SYSTEM,
    '--output-format',
    'json',
    '--max-turns',
    '1',
    '--no-memory',
    '--disable-web-search',
    '--no-subagents',
    '--no-plan',
    '--no-auto-update',
    '--effort',
    'low',
    '--verbatim',
    '--cwd',
    cwd,
  ]
}

export async function readCaptchaWithGrok(image: Buffer, cwd: string): Promise<string> {
  const args = grokCaptchaArgs(image, cwd)
  const command = process.env.GROK_BIN?.trim() || 'grok'
  let result: { code: number, stdout: string, stderr: string }
  try {
    result = await runGrok(command, args, cwd)
  }
  catch (error) {
    if (error instanceof Error && error.name === 'AbortError')
      throw new Error('Grok timed out while reading the CAPTCHA')
    if (isEnoent(error))
      throw new Error('grok CLI was not found on PATH')
    throw error
  }
  if (result.code !== 0)
    throw new Error(`Grok could not read the CAPTCHA (${grokFailureDetail(result.stdout, result.stderr, result.code)})`)
  return captchaFromGrokStdout(result.stdout)
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/).find(Boolean) ?? ''
  return line.length > 300 ? `${line.slice(0, 300)}...` : line
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function runGrok(command: string, args: string[], cwd: string): Promise<{ code: number, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: AbortSignal.timeout(GROK_TIMEOUT_MS),
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    const finish = (callback: () => void) => {
      if (settled)
        return
      settled = true
      callback()
    }
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', error => finish(() => reject(error)))
    child.on('close', (code) => {
      finish(() => resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }))
    })
  })
}
