export const PREFLIGHT_TIMEOUT_MS = 8000
const delays = [2000, 5000]

// Only retry read-only checks, never resubmit a login after a transport error.
export async function waitForPreflightRetry(attempt: number, reason: string): Promise<boolean> {
  const wait = delays[attempt]
  if (!wait) return false
  console.warn(`[preflight] ${reason}，${wait / 1000} 秒后重试`)
  await new Promise(resolve => setTimeout(resolve, wait))
  return true
}
