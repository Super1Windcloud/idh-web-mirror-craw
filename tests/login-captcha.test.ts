import { expect, test, vi } from 'vitest'
import { loginSites } from '../src/auth/login.ts'
import { captchaFromGrokStdout, grokCaptchaArgs, grokFailureDetail, isCaptchaMismatch, normalizeCaptchaReading } from '../src/auth/login-captcha.ts'

test('offline login retries only the image request before failing with the transport cause', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubEnv('IDH166_LOGIN_USERNAME', 'fixture-user')
  vi.stubEnv('IDH166_LOGIN_PASSWORD', 'fixture-password')
  const request = vi.fn(async (_url: URL) => {
    throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') })
  })
  vi.stubGlobal('fetch', request)
  try {
    const failed = expect(loginSites(['idh166.com'])).rejects.toThrow(/idh166.com.*ECONNREFUSED/)
    await vi.advanceTimersByTimeAsync(7000)
    await failed
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls.every(([url]) => url.pathname === '/api/captcha.jpg')).toBe(true)
  }
  finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    warn.mockRestore()
    vi.useRealTimers()
  }
})

test('a grok JSON result becomes the captcha characters', () => {
  expect(captchaFromGrokStdout('{"text":" bnm6 ","stopReason":"end_turn"}')).toBe('bnm6')
  expect(normalizeCaptchaReading(' "Ab3" ')).toBe('Ab3')
  expect(normalizeCaptchaReading('12')).toBe('12')
})

test('grok errors and unusable readings are rejected', () => {
  expect(() => captchaFromGrokStdout('{"type":"error","message":"timed out"}')).toThrow('timed out')
  expect(() => captchaFromGrokStdout('not json')).toThrow('unreadable')
  expect(() => normalizeCaptchaReading('the code is bnm6')).toThrow('unusable')
  expect(() => normalizeCaptchaReading('')).toThrow('unusable')
})

test('only captcha API messages are retried', () => {
  expect(isCaptchaMismatch('验证码不正确')).toBe(true)
  expect(isCaptchaMismatch('Captcha expired')).toBe(true)
  expect(isCaptchaMismatch('用户不存在/密码错误')).toBe(false)
})

test('grok is invoked headless with the jpeg and outside the repo', () => {
  const args = grokCaptchaArgs(Buffer.from([0xff, 0xd8, 0xff]), 'A:/tmp/crawl-login')
  expect(args).toContain('--prompt-json')
  expect(args).toContain('--output-format')
  expect(args).toContain('json')
  expect(args).toContain('--max-turns')
  expect(args).toContain('--cwd')
  expect(args.at(-1)).toBe('A:/tmp/crawl-login')
  const prompt = JSON.parse(args[args.indexOf('--prompt-json') + 1]) as Array<{ type: string, mimeType?: string, data?: string }>
  expect(prompt[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg', data: '/9j/' })
  expect(grokFailureDetail('', 'Error: max turns reached\nmore', 1)).toBe('Error: max turns reached')
  expect(grokFailureDetail('{"type":"error","message":"model failed"}', '', 1)).toBe('model failed')
})
