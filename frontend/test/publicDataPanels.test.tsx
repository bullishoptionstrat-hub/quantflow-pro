import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { net, trillions } from '@/components/macro/PublicDataPanels'

beforeEach(() => vi.resetModules())

function mock(map: Record<string, unknown>) {
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async (u: string) => {
      const body = map[u]
      return body === undefined
        ? { ok: false, status: 503, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => body }
    }),
  }))
}

const DEBT = { recordDate: '2026-12-02', totalPublicDebt: 40850688793544.69, debtHeldByPublic: 33085512384663.94, intragovernmentalHoldings: null }
const COT = {
  code: '13874A', market: 'E-mini S&P 500', reportDate: '2026-11-24', openInterest: 2177354,
  dealer: { long: 198242, short: 1040872 }, assetManager: { long: 1150142, short: 233592 }, leveragedFunds: { long: null, short: 442266 },
}

describe('public-domain macro panels', () => {
  test('formatters: missing is a dash, never zero', () => {
    expect(trillions(null)).toBe('—')
    expect(trillions(40850688793544.69)).toBe('$40.851T')
    expect(net({ long: null, short: 5 })).toBe('—')
    expect(net({ long: 5, short: null })).toBe('—')
    expect(net({ long: 198242, short: 1040872 })).toBe('-842,630')
    expect(net({ long: 10, short: 4 })).toBe('+6')
  })

  test("render the routes' own fields, dated and attributed", async () => {
    mock({ '/api/macro/treasury': { debt: DEBT }, '/api/macro/cot': { reports: [COT] } })
    const P = (await import('@/components/macro/PublicDataPanels')).default
    render(<P />)
    await waitFor(() => expect(screen.getByText('$40.851T')).toBeTruthy())
    const t = screen.getByTestId('treasury-panel').textContent!
    expect(t).toContain('As of 2026-12-02')
    expect(t).toMatch(/Intragovernmental: —/)
    const c = screen.getByTestId('cot-panel').textContent!
    expect(c).toContain('-842,630')
    expect(c).toContain('2026-11-24')
    expect(c).toContain('CFTC')
  })

  test('no answer shows the empty state, not numbers', async () => {
    mock({ '/api/macro/treasury': { debt: null } })
    const P = (await import('@/components/macro/PublicDataPanels')).default
    render(<P />)
    const { apiFetch } = await import('@/lib/apiFetch')
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    await new Promise(r => setTimeout(r, 20))
    expect(screen.getByText(/No Treasury data available/)).toBeTruthy()
    expect(screen.getByText(/No CFTC positioning available/)).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/\$\d/)
  })
})
