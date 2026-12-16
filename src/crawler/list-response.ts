export function successCode(code: unknown): boolean {
  return code === 0 || code === '0'
}

// Some legacy responses omit current_page. When present it must identify the requested page.
export function matchesPage(current: unknown, requested: number): boolean {
  return current === undefined || current === requested || current === String(requested)
}

function isId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function validRows(rows: unknown, allowSlots = false, field = 'id'): boolean {
  return Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row)
    && (isId(row[field]) || (allowSlots && Object.keys(row).length === 0)))
}

export function validListPage(data: unknown, page: number, allowSlots = false): data is { result: { data: unknown[] } } {
  const response = data as { code?: unknown, result?: { data?: unknown, current_page?: unknown } } | null
  return successCode(response?.code)
    && matchesPage(response?.result?.current_page, page)
    && validRows(response?.result?.data, allowSlots)
}

export function isEmptyListPage(file: string, data: unknown): boolean {
  const match = /^(?:list_lastPostNew|list_topic_\d+|topic_list_cate_\d+)_p(\d+)\.json$/.exec(file)
  if (!match || !validListPage(data, Number(match[1]))) return false
  return data.result.data.length === 0
}
