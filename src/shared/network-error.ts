// Fetch wraps DNS, socket and TLS failures. Never dump request objects or headers.
export function networkErrorMessage(error: unknown, ...secrets: (string | undefined)[]): string {
  const parts = new Set<string>()
  function visit(value: unknown, depth: number) {
    if (!(value instanceof Error) || depth > 3) return
    const { code, syscall } = value as NodeJS.ErrnoException
    const detail = [code, syscall, value.message || value.name].filter(Boolean).join(' ')
    if (detail) parts.add(detail)
    if (value instanceof AggregateError)
      for (const child of value.errors.slice(0, 4)) visit(child, depth + 1)
    visit(value.cause, depth + 1)
  }
  visit(error, 0)
  let message = [...parts].join(' → ') || '请求失败'
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, '[redacted]')
  }
  return message.replace(/https?:\/\/\S+/gi, '[url]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\r\n]+/g, ' ').slice(0, 600)
}
