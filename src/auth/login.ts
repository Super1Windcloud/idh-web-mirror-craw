import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { parseEnv } from 'node:util'
import { networkErrorMessage } from '../shared/network-error.ts'
import { PREFLIGHT_TIMEOUT_MS, waitForPreflightRetry } from './preflight.ts'
import { CAPTCHA_ATTEMPTS, isCaptchaMismatch, readCaptchaWithGrok } from './login-captcha.ts'

const sites = new Map([
  ['idh166.com', 'IDH166'],
  ['yq141.com', 'YQ141'],
])

export function siteAuthEntries(): Array<{ site: string, envKey: string, token: string | undefined }> {
  return [...sites].map(([site, prefix]) => {
    const token = process.env[`${prefix}_AUTH_TOKEN`]?.trim()
    return { site, envKey: `${prefix}_AUTH_TOKEN`, token: token || undefined }
  })
}

export function configuredSiteTokens(): Map<string, string | undefined> {
  return new Map(siteAuthEntries().map(entry => [entry.site, entry.token]))
}

export function hasSiteLogin(site: string): boolean {
  const prefix = sites.get(site)
  return Boolean(prefix && process.env[`${prefix}_LOGIN_USERNAME`]?.trim() && process.env[`${prefix}_LOGIN_PASSWORD`])
}

function updateEnv(source: string, key: string, token: string): string {
  const expected = { ...parseEnv(source), [key]: token }
  const quote = ['"', "'", '`'].find(character => !token.includes(character))
  if (!quote)
    throw new Error(`Cannot represent ${key} in .env`)
  const assignment = `${key}=${quote}${token}${quote}`
  const matches = (text: string) => {
    const values = parseEnv(text)
    return Object.keys(values).length === Object.keys(expected).length
      && Object.entries(expected).every(([name, value]) => values[name] === value)
  }

  const pattern = new RegExp(`^([ \\t]*(?:export[ \\t]+)?)${key}[ \\t]*=[^\\r\\n]*`, 'gm')
  let replaced = false
  const edited = source.replace(pattern, (_, prefix: string) => {
    if (replaced)
      return ''
    replaced = true
    return prefix + assignment
  })
  if (replaced && matches(edited))
    return edited

  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const separator = source && !source.endsWith('\n') ? newline : ''
  const appended = source + separator + assignment + newline
  if (!matches(appended))
    throw new Error(`Cannot update ${key} without changing other .env settings`)
  return appended
}

async function saveToken(key: string, token: string): Promise<void> {
  const lockDir = '.env.login-lock'
  const draft = path.join(lockDir, 'env')
  await fs.mkdir(lockDir, { mode: 0o700 })
  try {
    const current = await fs.readFile('.env', 'utf8')
    await fs.writeFile(draft, updateEnv(current, key, token), { flag: 'wx', mode: 0o600 })
    await fs.rename(draft, '.env')
  }
  finally {
    await fs.rm(lockDir, { recursive: true, force: true })
  }
}

class CaptchaRejected extends Error {}

async function readCaptcha(site: string, file: string, image: Buffer): Promise<string> {
  try {
    const captcha = await readCaptchaWithGrok(image, path.dirname(file))
    console.log(`[${site}] Grok read CAPTCHA: ${captcha}`)
    return captcha
  }
  catch (error) {
    const reason = error instanceof Error ? error.message : 'Grok failed to read the CAPTCHA'
    console.error(`[${site}] ${reason}`)
    if (!process.stdin.isTTY)
      throw new Error(`[${site}] Could not read the CAPTCHA with Grok`)
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const captcha = (await prompt.question(`[${site}] CAPTCHA: `)).trim()
      if (!captcha)
        throw new Error(`[${site}] No CAPTCHA entered`)
      return captcha
    }
    finally {
      prompt.close()
    }
  }
}

async function loadCaptcha(url: URL): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS) })
      if (response.ok && response.headers.get('content-type')?.startsWith('image/jpeg'))
        return Buffer.from(await response.arrayBuffer())
    }
    catch (error) {
      const message = `[${url.hostname}] 获取验证码失败：${networkErrorMessage(error)}`
      if (await waitForPreflightRetry(attempt, message)) continue
      throw new Error(message)
    }
    throw new Error(`[${url.hostname}] Could not load the CAPTCHA image (HTTP ${response.status})`)
  }
}

async function submitLogin(site: string, username: string, password: string): Promise<string> {
  const origin = `https://${site}`
  const uuid = randomUUID()
  const captchaUrl = new URL('/api/captcha.jpg', origin)
  captchaUrl.searchParams.set('uuid', uuid)
  const bytes = await loadCaptcha(captchaUrl)
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'crawl-login-'))
  try {
    const file = path.join(folder, `${site}.jpg`)
    await fs.writeFile(file, bytes, { mode: 0o600 })
    console.log(`[${site}] Open CAPTCHA image: ${file}`)
    const captcha = await readCaptcha(site, file, bytes)
    const response = await fetch(new URL('/api/app/user/passwordLogin', origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, uuid, captcha }),
    }).catch(error => {
      throw new Error(`[${site}] 登录请求失败：${networkErrorMessage(error, username, password, captcha)}`)
    })
    if (!response.ok)
      throw new Error(`[${site}] Login failed (HTTP ${response.status})`)

    const result = await response.json().catch(() => null) as { code?: unknown, msg?: unknown, token?: unknown } | null
    const code = String(result?.code)
    if (code !== '0') {
      const msg = typeof result?.msg === 'string' ? result.msg : ''
      const detail = /^\d{3}$/.test(code) ? ` (API code ${code})` : ''
      const suffix = msg ? `: ${msg}` : '. Check the credentials and CAPTCHA.'
      const failure = new Error(`[${site}] Login failed${detail}${suffix}`)
      if (isCaptchaMismatch(msg))
        throw new CaptchaRejected(failure.message)
      throw failure
    }
    if (typeof result?.token !== 'string' || !/^[\x21-\x7e]+$/.test(result.token))
      throw new Error(`[${site}] Login response did not contain a valid token`)
    return result.token
  }
  finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
}

async function login(site: string, username: string, password: string): Promise<string> {
  for (let attempt = 1; attempt <= CAPTCHA_ATTEMPTS; attempt++) {
    try {
      return await submitLogin(site, username, password)
    }
    catch (error) {
      if (!(error instanceof CaptchaRejected) || attempt === CAPTCHA_ATTEMPTS)
        throw error
      console.error(`${error.message}. Reading a new CAPTCHA (${attempt + 1}/${CAPTCHA_ATTEMPTS})`)
    }
  }
  throw new Error(`[${site}] Login failed`)
}

export async function loginSites(selected: string[]): Promise<Map<string, string>> {
  const accounts = [...new Set(selected)].map(site => {
    const prefix = sites.get(site)
    if (!prefix)
      throw new Error('Supported login sites are idh166.com and yq141.com')
    const username = process.env[`${prefix}_LOGIN_USERNAME`]?.trim()
    const password = process.env[`${prefix}_LOGIN_PASSWORD`]
    if (!username || !password)
      throw new Error(`Set ${prefix}_LOGIN_USERNAME and ${prefix}_LOGIN_PASSWORD in .env`)
    return { site, username, password, tokenKey: `${prefix}_AUTH_TOKEN` }
  })
  const tokens = new Map<string, string>()
  for (const { site, username, password, tokenKey } of accounts) {
    const token = await login(site, username, password)
    await saveToken(tokenKey, token)
    tokens.set(site, token)
    console.log(`[${site}] Updated ${tokenKey} in .env`)
  }
  return tokens
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.some(arg => arg === '--help' || arg === '-h')) {
    console.log('Usage: npm run login -- [idh166.com] [yq141.com]')
    return
  }
  process.loadEnvFile('.env')
  await loginSites(args.length ? args : [...sites.keys()])
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Login failed')
    process.exitCode = 1
  })
}
