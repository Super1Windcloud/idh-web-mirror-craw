import { expect, test } from 'vitest'
import { tokenNeedsRefresh } from '../src/auth/refresh-tokens.ts'
import { envForCrawl, firstDailyRun, formatShanghai, mergeMissingPath, nextDailyRun, parseScheduleArgs, pathListFromProfile, SCHEDULE_TOKEN_LEAD_MINUTES, scheduledCrawlArgs, scheduledRefreshArgs, taskBoundary, twiceDailyRuns } from '../src/schedule/schedule-crawl.ts'

test('first daily crawl is 09:00 Shanghai on the next calendar day', () => {
  const start = firstDailyRun(new Date('2026-12-10T00:09:24+08:00'), { hour: 9, minute: 0 })
  expect(formatShanghai(start)).toBe('2026-12-11 09:00')
  expect(taskBoundary(start)).toBe('2026-12-11T09:00:00+08:00')
  const earlyMorning = firstDailyRun(new Date('2026-12-10T08:30:00+08:00'), { hour: 9, minute: 0 })
  expect(formatShanghai(earlyMorning)).toBe('2026-12-11 09:00')
})

test('first daily crawl crosses the year boundary', () => {
  const start = firstDailyRun(new Date('2026-12-31T23:10:00+08:00'), { hour: 9, minute: 0 })
  expect(formatShanghai(start)).toBe('2027-01-01 09:00')
})

test('next daily run is the upcoming 09:00', () => {
  expect(formatShanghai(nextDailyRun(new Date('2026-12-10T08:30:00+08:00'), { hour: 9, minute: 0 }))).toBe('2026-12-10 09:00')
  expect(formatShanghai(nextDailyRun(new Date('2026-12-10T09:00:00+08:00'), { hour: 9, minute: 0 }))).toBe('2026-12-11 09:00')
  expect(formatShanghai(nextDailyRun(new Date('2026-12-31T23:10:00+08:00'), { hour: 9, minute: 0 }))).toBe('2027-01-01 09:00')
})

test.each([
  ['2026-12-10T08:30:00+08:00', '2026-12-10 09:00', '2026-12-10 21:00'],
  ['2026-12-10T09:00:00+08:00', '2026-12-10 21:00', '2026-12-11 09:00'],
  ['2026-12-10T15:30:00+08:00', '2026-12-10 21:00', '2026-12-11 09:00'],
  ['2026-12-31T21:00:00+08:00', '2027-01-01 09:00', '2027-01-01 21:00'],
])('twice-daily runs use the next two Shanghai slots after %s', (now, first, second) => {
  const runs = twiceDailyRuns(new Date(now), { hour: 9, minute: 0 })
  expect(runs.map(formatShanghai)).toEqual([first, second])
  expect(runs[1].getTime() - runs[0].getTime()).toBe(12 * 60 * 60 * 1000)
})

test('scheduled crawl refreshes a token that expires before the next run', () => {
  const now = Date.now()
  const lead = SCHEDULE_TOKEN_LEAD_MINUTES * 60_000
  const payload = (msFromNow: number) => {
    const body = Buffer.from(JSON.stringify({ exp: Math.floor((now + msFromNow) / 1000) })).toString('base64url')
    return `aaa.${body}.ccc`
  }
  expect(SCHEDULE_TOKEN_LEAD_MINUTES).toBe(12 * 60)
  expect(tokenNeedsRefresh(payload(11 * 60 * 60_000), 'valid', now, lead)).toBe(true)
  expect(tokenNeedsRefresh(payload(13 * 60 * 60_000), 'valid', now, lead)).toBe(false)
  expect(tokenNeedsRefresh(payload(60 * 60_000), 'rejected', now, lead)).toBe(true)
  const args = scheduledRefreshArgs('A:/repo')
  expect(args[0]?.replaceAll('\\', '/')).toBe('A:/repo/src/auth/refresh-tokens.ts')
  expect(args.slice(1)).toEqual(['--once', '--lead-minutes', '720'])
})

test('crawl env drops site tokens and profile PATH entries are prepended once', () => {
  const env = envForCrawl({ PATH: 'C:\\Windows', IDH166_AUTH_TOKEN: 'old', YQ141_AUTH_TOKEN: 'old', CRAWL_SITES: 'idh166.com' })
  expect(env.IDH166_AUTH_TOKEN).toBeUndefined()
  expect(env.YQ141_AUTH_TOKEN).toBeUndefined()
  expect(env.CRAWL_SITES).toBe('idh166.com')
  expect(pathListFromProfile('C:\\User\\shims\r\n---\r\nC:\\Windows\\System32\r\n')).toBe('C:\\User\\shims;C:\\Windows\\System32')
  expect(mergeMissingPath('C:\\Windows', 'C:\\User\\shims;C:\\Windows')).toBe('C:\\User\\shims;C:\\Windows')
})

test('custom schedule wraps past midnight and preserves minutes', () => {
  const runs = twiceDailyRuns(new Date('2026-12-10T18:00:00+08:00'), { hour: 20, minute: 15 })
  expect(runs.map(formatShanghai)).toEqual(['2026-12-10 20:15', '2026-12-11 08:15'])
})

test('manual scheduler runs can opt in to parallel sites', () => {
  expect(parseScheduleArgs(['--run']).parallelSites).toBe(false)
  expect(parseScheduleArgs(['--run', '--parallel-sites']).parallelSites).toBe(true)
  expect(() => parseScheduleArgs(['--show', '--parallel-sites'])).toThrow('--parallel-sites')
})

test('scheduled topic coverage is refreshed in the Shanghai morning and reused in the evening', () => {
  const morning = new Date('2026-12-16T09:00:00+08:00')
  const evening = new Date('2026-12-16T21:00:00+08:00')
  expect(scheduledCrawlArgs('A:/repo', false, morning).slice(1)).toEqual(['--incremental', '--out', 'data', '--refresh-topic-baseline'])
  expect(scheduledCrawlArgs('A:/repo', true, evening).slice(1)).toEqual(['--incremental', '--out', 'data', '--parallel-sites', '--adaptive-topic-pages'])
})
