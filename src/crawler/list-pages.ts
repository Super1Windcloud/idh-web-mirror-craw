import { existsSync } from 'node:fs'
import process from 'node:process'
import type { LastPostNewResponse } from '../posts/last-post-new.ts'
import { siteAuthEntries } from '../auth/login.ts'
import { matchesPage, successCode } from './list-response.ts'

export interface MainListPage {
  site: string
  envKey: string
  ok: boolean
  detail: string
  total: number | null
  lastPage: number | null
  perPage: number | null
  currentPage: number | null
}

export function formatMainListPage(page: MainListPage): string {
  if (!page.ok)
    return `[${page.site}] 主列表不可用（${page.detail}）`
  return [
    `[${page.site}] 主列表 post/lastPostNew`,
    `页数 result.total: ${showCount(page.total)}`,
    `总帖子数 result.last_page: ${showCount(page.lastPage)}`,
    `每页条数 result.per_page: ${showCount(page.perPage)}`,
    `当前页 result.current_page: ${showCount(page.currentPage)}`,
  ].join('\n')
}

export async function fetchMainListPage(input: {
  site: string
  envKey: string
  token: string | undefined
}, page: number, fetchImpl: typeof fetch = fetch): Promise<MainListPage> {
  const empty = {
    site: input.site,
    envKey: input.envKey,
    ok: false,
    detail: '',
    total: null,
    lastPage: null,
    perPage: null,
    currentPage: null,
  }
  if (!/^[a-z0-9.-]+$/i.test(input.site))
    return { ...empty, detail: '站点名无效' }
  if (!Number.isInteger(page) || page < 1)
    return { ...empty, detail: 'page 必须是正整数' }
  if (!input.token)
    return { ...empty, detail: '未设置 token' }
  if (!/^[\x21-\x7e]+$/.test(input.token))
    return { ...empty, detail: 'token 格式无效' }

  const url = new URL('/api/app/post/lastPostNew', `https://${input.site}`)
  url.searchParams.set('page', String(page))
  url.searchParams.set('keyword', '')
  try {
    const response = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', token: input.token },
    })
    if (response.status === 401)
      return { ...empty, detail: 'HTTP 401' }
    const text = await response.text()
    if (!response.ok)
      return { ...empty, detail: `HTTP ${response.status}` }
    let body: LastPostNewResponse | null = null
    try {
      body = JSON.parse(text) as LastPostNewResponse
    }
    catch {
      return { ...empty, detail: '响应不是 JSON' }
    }
    const code = String(body?.code)
    if (code === '401' || code === '420')
      return { ...empty, detail: `API code ${code}` }
    if (!successCode(body?.code))
      return { ...empty, detail: `API code ${code}` }
    const result = body?.result
    if (!Array.isArray(result?.data))
      return { ...empty, detail: '缺少 result.data' }
    if (!matchesPage(result.current_page, page))
      return { ...empty, detail: 'result.current_page 与请求页不一致' }
    const stats = {
      total: readCount(result?.total),
      lastPage: readCount(result?.last_page),
      perPage: readCount(result?.per_page),
      currentPage: readCount(result?.current_page),
    }
    const missing = [
      stats.total === null ? 'result.total' : '',
      stats.lastPage === null ? 'result.last_page' : '',
      stats.perPage === null ? 'result.per_page' : '',
      stats.currentPage === null ? 'result.current_page' : '',
    ].filter(Boolean)
    return {
      ...empty,
      ...stats,
      ok: missing.length === 0,
      detail: missing.length === 0 ? 'code 0' : `缺少 ${missing.join('、')}`,
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '请求失败'
    return { ...empty, detail: redact(message, input.token) }
  }
}

function showCount(value: number | null): string {
  return value === null ? '缺失' : String(value)
}

function readCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0)
    return value
  if (typeof value === 'string' && /^\d+$/.test(value))
    return Number(value)
  return null
}

function redact(message: string, token: string): string {
  return message.replaceAll(token, '[redacted]')
}

function loadEnvFile(): void {
  if (!existsSync('.env'))
    return
  try {
    process.loadEnvFile('.env')
  }
  catch {
    // 忽略损坏的 .env，改用已经存在的进程环境变量
  }
}

function parsePage(argv: string[]): number {
  let page = 1
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      console.log(`用法: npm run list-pages -- [--page <n>]

请求 idh166.com 与 yq141.com 的主列表 GET /api/app/post/lastPostNew。
默认只读第 1 页。result.total 是有数据的页数，result.last_page 是帖子条数。
不写入列表缓存，不打印帖子正文。`)
      return Number.NaN
    }
    if (arg === '--page') {
      page = Number(argv[++index])
      continue
    }
    throw new Error(`未知参数 ${arg ?? ''}`)
  }
  if (!Number.isInteger(page) || page < 1)
    throw new Error('--page 必须是正整数')
  return page
}

async function main(): Promise<void> {
  const page = parsePage(process.argv.slice(2))
  if (Number.isNaN(page))
    return
  loadEnvFile()
  let failed = false
  console.log(`主列表 post/lastPostNew?page=${page}&keyword=。result.total 是页数，result.last_page 是帖子条数。`)
  for (const entry of siteAuthEntries()) {
    const stats = await fetchMainListPage(entry, page)
    console.log(formatMainListPage(stats))
    if (!stats.ok)
      failed = true
  }
  if (failed)
    process.exitCode = 1
}

if (import.meta.main)
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '列表页数查询失败'
    console.error(message)
    process.exitCode = 1
  })
