/**
 * Settings lists every connector the backend knows — including disabled ones
 * and ones that never reported — with the variable that enables each and its
 * rights class, and says plainly that keys are not entered here.
 */
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

function mockApi(health: unknown) {
  vi.doMock('@/lib/apiFetch', () => ({
    apiFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => health })),
  }))
}

beforeEach(() => vi.resetModules())
afterEach(() => vi.clearAllMocks())

const conn = (source: string, envVars: string[], state: string, display: string, persist: string, datasetId: string | null) =>
  ({ source, envVars, state, display, persist, datasetId, mode: 'PRIVATE_RESEARCH' })

const HEALTH = {
  ingestion: {
    sources: { tradier: 'disabled', simulation: 'disabled' },
    sourceErrors: {
      tradier: 'No credentials — TRADIER_TOKEN is not set.',
      simulation: 'SIMULATION_MODE is unset (default off) — no simulated prints are produced.',
    },
    sourceNotes: {},
    connectors: [
      conn('tradier', ['TRADIER_TOKEN'], 'disabled', 'PERMITTED', 'PERMITTED', 'TRADIER_STREAM'),
      conn('schwab', ['SCHWAB_APP_KEY', 'SCHWAB_APP_SECRET', 'SCHWAB_REFRESH_TOKEN'], 'not_reported', 'PERMITTED', 'PERMITTED', 'SCHWAB_API'),
      conn('cboe', [], 'not_reported', 'UNVERIFIED', 'UNVERIFIED', 'CBOE_CDN_DELAYED_CHAIN'),
      conn('fred', ['FRED_API_KEY'], 'not_reported', 'UNKNOWN_DATASET', 'UNKNOWN_DATASET', null),
      conn('simulation', ['SIMULATION_MODE', 'DEMO_MODE'], 'disabled', 'PERMITTED', 'PERMITTED', 'SIMULATION'),
    ],
    simulation: { mode: 'off', forcedByDemo: false, reason: 'SIMULATION_MODE is unset (default off) — no simulated prints are produced.' },
  },
}

async function renderPage(h: unknown) {
  mockApi(h)
  const Page = (await import('@/app/settings/page')).default
  render(<Page />)
  await waitFor(() => expect(screen.getByText('tradier')).toBeTruthy())
}

describe('the connector list', () => {
  test('a connector that never reported is still listed, with its variables', async () => {
    await renderPage(HEALTH)
    expect(screen.getByText('schwab')).toBeTruthy()
    const meta = screen.getByTestId('connector-meta-schwab').textContent ?? ''
    expect(meta).toContain('env: SCHWAB_APP_KEY, SCHWAB_APP_SECRET, SCHWAB_REFRESH_TOKEN')
    expect(meta).toContain('DISPLAY PERMITTED · PERSIST PERMITTED')
    expect(document.body.textContent).toMatch(/NOT REPORTED/)
  })

  test('a disabled connector names its variable and rights class', async () => {
    await renderPage(HEALTH)
    expect(screen.getByTestId('connector-meta-tradier').textContent).toContain('env: TRADIER_TOKEN')
    expect(document.body.textContent).toMatch(/NO CREDENTIALS/)
  })

  test('keyless and unregistered sources say so', async () => {
    await renderPage(HEALTH)
    expect(screen.getByTestId('connector-meta-cboe').textContent).toMatch(/^keyless · DISPLAY UNVERIFIED/)
    expect(screen.getByTestId('connector-meta-fred').textContent).toContain('not in the rights registry')
  })

  test('the simulator reads OFF, not NO CREDENTIALS, with its switches', async () => {
    await renderPage(HEALTH)
    const row = screen.getByTestId('connector-meta-simulation').parentElement!
    expect(row.textContent).toMatch(/^simulationOFF/)
    expect(row.textContent).not.toMatch(/NO CREDENTIALS/)
    expect(row.textContent).toContain('env: SIMULATION_MODE, DEMO_MODE')
    expect(screen.getByTestId('simulation-card').textContent).toContain('SIMULATION_MODE: OFF')
  })

  test('demo-forced simulation is labelled as forced', async () => {
    await renderPage({
      ingestion: { ...HEALTH.ingestion, simulation: { mode: 'on', forcedByDemo: true, reason: 'DEMO_MODE=1 forces simulation on.' } },
    })
    expect(screen.getByTestId('simulation-card').textContent).toContain('SIMULATION_MODE: ON (forced by DEMO_MODE)')
  })

  test('the page says keys are not entered here, and has no input for one', async () => {
    await renderPage(HEALTH)
    expect(screen.getByTestId('keys-not-here').textContent).toMatch(/Render.s environment or in backend\/\.env/)
    expect(document.querySelectorAll('input').length).toBe(0)
  })

  test('an older backend without the registry still lists what reported', async () => {
    await renderPage({ ingestion: { sources: { tradier: 'disabled' }, sourceErrors: {}, sourceNotes: {} } })
    expect(screen.queryByTestId('connector-meta-tradier')).toBeNull()
    expect(screen.queryByTestId('simulation-card')).toBeNull()
  })
})
