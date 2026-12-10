import { expect, test } from 'vitest'
import { firstDailyRun, formatShanghai, nextDailyRun, taskBoundary } from '../src/schedule-crawl.ts'

test('first daily crawl is 09:00 Shanghai on the next calendar day', () => {
  const start = firstDailyRun(new Date('2026-12-10T00:09:24+08:00'), { hour: 9, minute: 0 })
  expect(formatShanghai(start)).toBe('2026-12-11 09:00')
  expect(taskBoundary(start)).toBe('2026-12-11T09:00:00')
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
