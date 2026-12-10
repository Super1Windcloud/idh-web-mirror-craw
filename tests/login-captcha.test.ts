import { expect, test } from 'vitest'
import { captchaFromGrokStdout, grokCaptchaArgs, grokFailureDetail, isCaptchaMismatch, normalizeCaptchaReading } from '../src/auth/login-captcha.ts'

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
