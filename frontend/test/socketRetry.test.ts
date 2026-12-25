import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { refusalRetryDelayMs } from '@/lib/socket'
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn(), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } } }))

describe('retry after a handshake refusal', () => {
  it('doubles from 5s and caps at a minute', () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(refusalRetryDelayMs)).toEqual([5000, 10000, 20000, 40000, 60000, 60000, 60000])
  })
  it('never returns less than 5s for a bad attempt count', () => {
    expect(refusalRetryDelayMs(-3)).toBe(5000)
    expect(refusalRetryDelayMs(NaN)).toBeGreaterThanOrEqual(5000)
  })
  it('retries only a refusal (inactive socket) on an attempt that carried a token', () => {
    const s = readFileSync(join(__dirname, '../lib/socket.ts'), 'utf8')
    expect(s).toMatch(/!s\.active && lastAttemptHadToken && !retryTimer/)
  })
})
