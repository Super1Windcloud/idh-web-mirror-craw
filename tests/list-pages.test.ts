import { expect, test } from 'vitest'
import { fetchMainListPage, formatMainListPage } from '../src/crawler/list-pages.ts'

const entry = { site: 'idh166.com', envKey: 'IDH166_AUTH_TOKEN', token: 'secret-token-value' }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('prints page count, post count, per_page and current_page without the token or post body', async () => {
  let url = ''
  let header = ''
  const stats = await fetchMainListPage(entry, 1, (async (input, init) => {
    url = String(input)
    header = new Headers(init?.headers).get('token') ?? ''
    return jsonResponse({
      code: 0,
      result: {
        total: 138,
        last_page: '686',
        per_page: 5,
        current_page: 1,
        data: [{ content: 'secret-body', phone: 'secret-token-value' }],
      },
    })
  }) as typeof fetch)
  expect(url).toBe('https://idh166.com/api/app/post/lastPostNew?page=1&keyword=')
  expect(header).toBe(entry.token)
  expect(stats.ok).toBe(true)
  const text = formatMainListPage(stats)
  expect(text).toContain('页数 result.total: 138')
  expect(text).toContain('总帖子数 result.last_page: 686')
  expect(text).toContain('每页条数 result.per_page: 5')
  expect(text).toContain('当前页 result.current_page: 1')
  expect(text).not.toContain(entry.token)
  expect(text).not.toContain('secret-body')
})

test('missing token is reported without a request', async () => {
  const stats = await fetchMainListPage({ ...entry, token: undefined }, 1, (() => {
    throw new Error('should not fetch')
  }) as typeof fetch)
  expect(stats.ok).toBe(false)
  expect(formatMainListPage(stats)).toBe('[idh166.com] 主列表不可用（未设置 token）')
})

test('API 401 and 420 reject the list request', async () => {
  for (const code of [401, 420]) {
    const stats = await fetchMainListPage(entry, 1, (async () => jsonResponse({ code, result: { data: [] } })) as typeof fetch)
    expect(stats.ok).toBe(false)
    expect(formatMainListPage(stats)).toContain(`API code ${code}`)
    expect(formatMainListPage(stats)).not.toContain(entry.token)
  }
})

test('page inspection reports an API returning the wrong page', async () => {
  const body = { code: 0, result: { data: [], total: 3, last_page: 12, per_page: 5, current_page: 1 } }
  const page = await fetchMainListPage(entry, 2, (async () => jsonResponse(body)) as typeof fetch)
  expect(page.ok).toBe(false)
  expect(page.detail).toContain('current_page')
})

test('a request failure redacts the token', async () => {
  const stats = await fetchMainListPage(entry, 1, (async () => {
    throw new Error(`connect ${entry.token}`)
  }) as typeof fetch)
  expect(stats.ok).toBe(false)
  expect(stats.detail).toContain('[redacted]')
  expect(formatMainListPage(stats)).not.toContain(entry.token)
})
