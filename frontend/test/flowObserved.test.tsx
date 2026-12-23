/**
 * The Observed Only filter on /flow.
 *
 * With a Tradier token the tape now mixes three kinds of row: signals built
 * from prints a vendor reported as trades (`synthetic: false`), signals built
 * from a chain snapshot's day volume (`synthetic: true`, e.g. `cboe_options`),
 * and simulated ones. The per-row SYN badge says which is which, but a reader
 * who wants to watch only the observed tape during the session had to read
 * every badge. This filter hides everything else, at display only.
 *
 * Three rules are held here:
 * - only an explicit `synthetic: false` counts as observed; a missing flag
 *   does not, because absence is not evidence;
 * - it is a view control, so it never removes a held signal and never stops
 *   an alert (alerts are decided by `isPowerAlert`, not by the filters);
 * - an empty observed view says whether nothing observed has arrived at all or
 *   the other filters exclude what has.
 */
import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { matchesFilters, isObserved, isPowerAlert } from '@/lib/flowFilter'
import { flowCsv } from '@/lib/flowCsv'
import { useStore } from '@/store/useStore'
import type { FlowEvent, FlowFilters } from '@/lib/types'

vi.mock('@/lib/socket', () => {
  const s = { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false, connect: vi.fn(), disconnect: vi.fn(), io: { on: vi.fn(), off: vi.fn() } }
  return { getSocket: () => s, disconnectSocket: vi.fn() }
})

const BASE: FlowFilters = {
  ticker: '', minPremium: 0, optionType: 'ALL', orderType: 'ALL',
  sentiment: 'ALL', minHeat: 0, unusualOnly: false, observedOnly: false,
}

const flow = (o: Partial<FlowEvent> = {}): FlowEvent => ({
  id: `e${Math.random()}`,
  underlying: 'SPY', option_type: 'C', order_type: 'SWEEP',
  strike: 610, expiry: '2026-12-31',
  total_premium: 50_000, total_size: 100,
  heat_score: 50, sentiment: 'BULLISH', side: 'BUY',
  is_unusual: false, synthetic: false,
  created_at: new Date().toISOString(),
  ...o,
} as FlowEvent)

/** A row as an older backend would send it: no `synthetic` key at all. */
function withoutFlag(o: Partial<FlowEvent> = {}): FlowEvent {
  const e = flow(o) as unknown as Record<string, unknown>
  delete e.synthetic
  return e as unknown as FlowEvent
}

describe('isObserved', () => {
  test('only an explicit false is observed', () => {
    expect(isObserved(flow({ synthetic: false }))).toBe(true)
    expect(isObserved(flow({ synthetic: true }))).toBe(false)
    expect(isObserved(withoutFlag())).toBe(false)
  })
})

describe('matchesFilters with observedOnly', () => {
  test('on: keeps observed rows and drops constructed and unflagged ones', () => {
    const f = { ...BASE, observedOnly: true }
    expect(matchesFilters(flow({ synthetic: false }), f)).toBe(true)
    expect(matchesFilters(flow({ synthetic: true }), f)).toBe(false)
    expect(matchesFilters(withoutFlag(), f)).toBe(false)
  })

  test('off: every kind of row passes, as before', () => {
    expect(matchesFilters(flow({ synthetic: false }), BASE)).toBe(true)
    expect(matchesFilters(flow({ synthetic: true }), BASE)).toBe(true)
    expect(matchesFilters(withoutFlag(), BASE)).toBe(true)
  })

  test('it narrows on top of the other filters, it does not replace them', () => {
    const f = { ...BASE, observedOnly: true, optionType: 'P' as const }
    expect(matchesFilters(flow({ synthetic: false, option_type: 'C' }), f)).toBe(false)
    expect(matchesFilters(flow({ synthetic: false, option_type: 'P' }), f)).toBe(true)
  })

  test('an alert does not depend on it', () => {
    // A constructed print that crosses the threshold is still an alert; the
    // alert carries its own SYN marking. The filter is a view control only.
    expect(isPowerAlert(flow({ synthetic: true, is_unusual: true }))).toBe(true)
  })
})

describe('the store', () => {
  test('the default is off, and reset turns it off again', () => {
    useStore.getState().resetFilters()
    expect(useStore.getState().filters.observedOnly).toBe(false)
    useStore.getState().setFilters({ observedOnly: true })
    expect(useStore.getState().filters.observedOnly).toBe(true)
    useStore.getState().resetFilters()
    expect(useStore.getState().filters.observedOnly).toBe(false)
  })
})

describe('the CSV export names the filter', () => {
  const fmt = (iso: string) => iso
  test('on', () => {
    const csv = flowCsv([], 3, { ...BASE, observedOnly: true }, fmt)
    expect(csv.split('\n')[1]).toMatch(/ observedOnly$/)
  })
  test('off', () => {
    const csv = flowCsv([], 3, BASE, fmt)
    expect(csv.split('\n')[1]).not.toMatch(/observedOnly/)
  })
})

describe('the feed', () => {
  beforeEach(() => {
    useStore.setState({ flowEvents: [], powerAlerts: [], connected: true, filters: { ...BASE } } as never)
  })

  async function mount() {
    const { FlowFeed } = await import('@/components/flow/FlowFeed')
    render(<FlowFeed />)
  }

  test('the checkbox narrows the count, and unticking restores it', async () => {
    useStore.setState({ flowEvents: [flow({ synthetic: false }), flow({ synthetic: true }), withoutFlag()] } as never)
    await mount()
    expect(screen.getByText('3 signals')).toBeDefined()
    fireEvent.click(screen.getByLabelText(/Observed Only/))
    expect(useStore.getState().filters.observedOnly).toBe(true)
    expect(screen.getByText('1 of 3 signals')).toBeDefined()
    // Nothing held was removed: the filter is applied at display only.
    expect(useStore.getState().flowEvents).toHaveLength(3)
    fireEvent.click(screen.getByLabelText(/Observed Only/))
    expect(screen.getByText('3 signals')).toBeDefined()
  })

  test('with nothing observed held, the empty view says so', async () => {
    useStore.setState({
      flowEvents: [flow({ synthetic: true }), withoutFlag()],
      filters: { ...BASE, observedOnly: true },
    } as never)
    await mount()
    expect(screen.getByText('No observed flow yet')).toBeDefined()
    expect(screen.getByText(/2 signal\(s\) received; none was built from prints a vendor reported as trades/)).toBeDefined()
  })

  test('with observed signals held but filtered out, it blames the filters', async () => {
    useStore.setState({
      flowEvents: [flow({ synthetic: false, option_type: 'C' }), flow({ synthetic: true, option_type: 'P' })],
      filters: { ...BASE, observedOnly: true, optionType: 'P' },
    } as never)
    await mount()
    expect(screen.getByText('No flow matches these filters')).toBeDefined()
    expect(screen.queryByText('No observed flow yet')).toBeNull()
  })

  test('without the filter, a constructed-only tape is not called unobserved', async () => {
    useStore.setState({
      flowEvents: [flow({ synthetic: true, option_type: 'C' })],
      filters: { ...BASE, optionType: 'P' },
    } as never)
    await mount()
    expect(screen.getByText('No flow matches these filters')).toBeDefined()
    expect(screen.getByText('1 signal(s) received; none pass the current filters.')).toBeDefined()
    expect(screen.queryByText(/none was built from prints a vendor reported/)).toBeNull()
  })
})
