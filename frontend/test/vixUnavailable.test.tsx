import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

/**
 * Cboe refused the VIX quote in production and the backend published `vix: 0`,
 * logged as `VIX: 0.00`. The backend now sends `null` with `vixUnavailable`.
 * This holds the page to that: an unavailable VIX reads as unavailable, with
 * the reason, and never as a number. It also holds the panel out of its
 * loading skeleton — the old guard `vix != null` would have hidden the reason
 * behind an endless skeleton.
 */
beforeEach(() => vi.resetModules())

function mock(map: Record<string, unknown>) {
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async (u: string) => {
      const body = map[u]
      return body === undefined
        ? { ok: false, status: 503, json: async () => ({ error: 'not loaded' }) }
        : { ok: true, status: 200, json: async () => body }
    }),
  }))
}

const REFUSED = 'vix, vix9d, vix3m, vix6m, vix1y, vxn: HTTP 403 — AccessDenied'

describe('VIX term structure when Cboe refuses', () => {
  test('a null VIX is shown as unavailable with its reason, never as 0', async () => {
    mock({
      '/api/macro/vix': {
        vix: null, vix9d: null, vix3m: null, vix6m: null, vix1y: null, vxn: null,
        vixUnavailable: REFUSED,
        putCallRatioEquity: null, putCallRatioIndex: null,
        putCallUnavailable: 'HTTP 403 — AccessDenied',
        updatedAt: '2026-12-19T13:44:32.862Z',
      },
    })
    const Page = (await import('@/app/macro/page')).default
    render(<Page />)
    await waitFor(() => expect(screen.getByText(/VIX unavailable —/)).toBeTruthy())
    const panel = screen.getByText(/VIX TERM STRUCTURE/).closest('.card')!.textContent!
    expect(panel).toContain(REFUSED)
    expect(panel).not.toMatch(/\b0\.0+\b/)
    expect(panel).not.toMatch(/LOW VOL/)
    expect(panel).toContain('n/a')
  })

  test('a present VIX still renders as a reading', async () => {
    mock({
      '/api/macro/vix': {
        vix: 16.42, vix9d: null, vix3m: 18.1, vix6m: null, vix1y: null, vxn: null,
        vixUnavailable: 'vix9d, vix6m, vix1y, vxn: HTTP 403 — AccessDenied',
        putCallRatioEquity: null, putCallRatioIndex: null,
        updatedAt: '2026-12-19T13:44:32.862Z',
      },
    })
    const Page = (await import('@/app/macro/page')).default
    render(<Page />)
    await waitFor(() => expect(screen.getByText('16.4')).toBeTruthy())
    const panel = screen.getByText(/VIX TERM STRUCTURE/).closest('.card')!.textContent!
    expect(panel).toContain('LOW VOL')
    expect(panel).toContain('VIX unavailable — vix9d')
  })
})
