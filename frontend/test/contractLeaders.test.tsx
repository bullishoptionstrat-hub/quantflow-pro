/**
 * Top contracts by premium on /flow.
 *
 * A sum over published per-signal figures, nothing more. What is held here:
 * - a multi-leg signal is split by leg, so no leg's premium is credited to a
 *   contract that did not trade it;
 * - a figure that is not a finite, non-negative number is left out and
 *   counted, never added as 0 or NaN;
 * - the order is deterministic (premium, then signals, then key);
 * - constructed signals are counted per contract, only an explicit
 *   `synthetic: false` counts as observed;
 * - the panel reads the feed's filters and states its window.
 */
import { describe, expect, test, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { contractLeaders } from '@/lib/contractLeaders'
import { ContractLeaders } from '@/components/flow/ContractLeaders'
import { useStore } from '@/store/useStore'
import type { FlowEvent, FlowEventLeg } from '@/lib/types'

const flow = (o: Partial<FlowEvent> = {}): FlowEvent => ({
  id: `e${Math.random()}`,
  underlying: 'SPY', option_type: 'C', order_type: 'SWEEP',
  strike: 600, expiry: '2026-12-31',
  total_premium: 10_000, total_size: 10,
  heat_score: 50, sentiment: 'BULLISH', side: 'BUY',
  is_unusual: false, synthetic: false,
  created_at: '2026-12-23T15:00:00.000Z',
  ...o,
} as FlowEvent)

const leg = (o: Partial<FlowEventLeg>): FlowEventLeg => ({
  underlying: 'SPY', expiry: '2026-12-31', strike: 600, option_type: 'C', side: 'BUY',
  total_size: 1, total_premium: 1, avg_price: 1, prints: 1, exchanges: [], ...o,
} as FlowEventLeg)

describe('contractLeaders', () => {
  test('sums premium and size per contract and counts signals', () => {
    const b = contractLeaders([
      flow({ total_premium: 10_000, total_size: 10 }),
      flow({ total_premium: 5_000, total_size: 4 }),
      flow({ strike: 610, total_premium: 7_000, total_size: 3 }),
    ])
    expect(b.leaders.map(r => [r.key, r.premium, r.size, r.signals])).toEqual([
      ['SPY|2026-12-31|600|C', 15_000, 14, 2],
      ['SPY|2026-12-31|610|C', 7_000, 3, 1],
    ])
    expect(b.contracts).toBe(2)
    expect(b.skipped).toBe(0)
  })

  test('the option type and expiry are part of the contract', () => {
    const b = contractLeaders([flow({ option_type: 'C' }), flow({ option_type: 'P' }), flow({ expiry: '2027-01-15' })])
    expect(b.contracts).toBe(3)
  })

  test('a multi-leg signal is split by leg, and counts once per contract', () => {
    const b = contractLeaders([flow({
      order_type: 'MULTI_LEG', strike: 600, option_type: 'C', total_premium: 30_000, total_size: 30,
      legs: [
        leg({ strike: 600, option_type: 'C', total_premium: 20_000, total_size: 20 }),
        leg({ strike: 600, option_type: 'C', total_premium: 1_000, total_size: 1 }),
        leg({ strike: 580, option_type: 'P', total_premium: 9_000, total_size: 9 }),
      ],
    })])
    expect(b.leaders.map(r => [r.key, r.premium, r.size, r.signals])).toEqual([
      ['SPY|2026-12-31|600|C', 21_000, 21, 1],
      ['SPY|2026-12-31|580|P', 9_000, 9, 1],
    ])
  })

  test('an empty legs array falls back to the signal itself', () => {
    const b = contractLeaders([flow({ legs: [], total_premium: 4_000 })])
    expect(b.leaders[0].premium).toBe(4_000)
  })

  test('an unusable figure is left out and counted, never added', () => {
    const b = contractLeaders([
      flow({ total_premium: 5_000 }),
      flow({ total_premium: NaN }),
      flow({ total_premium: Infinity }),
      flow({ total_premium: -1 }),
      flow({ total_size: NaN }),
      flow({ total_premium: null as unknown as number }),
      flow({ strike: NaN }),
    ])
    expect(b.skipped).toBe(6)
    expect(b.leaders).toHaveLength(1)
    expect(b.leaders[0].premium).toBe(5_000)
    expect(b.leaders[0].signals).toBe(1)
  })

  test('a real zero is kept', () => {
    const b = contractLeaders([flow({ total_premium: 0, total_size: 0 })])
    expect(b.skipped).toBe(0)
    expect(b.leaders[0].premium).toBe(0)
  })

  test('ties break on signals, then on the key', () => {
    const b = contractLeaders([
      flow({ strike: 620, total_premium: 10_000 }),
      flow({ strike: 610, total_premium: 5_000 }), flow({ strike: 610, total_premium: 5_000 }),
      flow({ strike: 605, total_premium: 10_000 }),
    ])
    expect(b.leaders.map(r => r.strike)).toEqual([610, 605, 620])
  })

  test('the limit cuts the list and the total still counts every contract', () => {
    const events = Array.from({ length: 12 }, (_, i) => flow({ strike: 500 + i, total_premium: 1_000 + i }))
    const b = contractLeaders(events, 10)
    expect(b.leaders).toHaveLength(10)
    expect(b.contracts).toBe(12)
    expect(b.leaders[0].strike).toBe(511)
  })

  test('only an explicit synthetic: false is observed', () => {
    const noFlag = flow() as unknown as Record<string, unknown>
    delete noFlag.synthetic
    const b = contractLeaders([flow({ synthetic: false }), flow({ synthetic: true }), noFlag as unknown as FlowEvent])
    expect(b.leaders[0].signals).toBe(3)
    expect(b.leaders[0].constructed).toBe(2)
  })

  test('lastAt is the latest parseable time, and null when none parses', () => {
    const b = contractLeaders([
      flow({ created_at: '2026-12-23T15:00:00.000Z' }),
      flow({ created_at: '2026-12-23T15:05:00.000Z' }),
      flow({ created_at: '2026-12-23T14:00:00.000Z' }),
      flow({ strike: 1, created_at: 'not a time' }),
    ])
    expect(b.leaders.find(r => r.strike === 600)!.lastAt).toBe('2026-12-23T15:05:00.000Z')
    expect(b.leaders.find(r => r.strike === 1)!.lastAt).toBeNull()
  })
})

describe('the panel', () => {
  const BASE = {
    ticker: '', minPremium: 0, optionType: 'ALL', orderType: 'ALL',
    sentiment: 'ALL', minHeat: 0, unusualOnly: false, observedOnly: false,
  }
  beforeEach(() => {
    useStore.setState({ flowEvents: [], filters: { ...BASE } } as never)
  })

  test('empty store', () => {
    render(<ContractLeaders />)
    expect(screen.getByText('No signals held yet.')).toBeDefined()
  })

  test('it reads the feed filters and states its window', () => {
    useStore.setState({
      flowEvents: [
        flow({ underlying: 'SPY', total_premium: 10_000 }),
        flow({ underlying: 'QQQ', total_premium: 90_000, synthetic: true }),
      ],
      filters: { ...BASE, ticker: 'SPY' },
    } as never)
    render(<ContractLeaders />)
    expect(screen.getAllByTestId('contract-leader')).toHaveLength(1)
    expect(screen.getByText(/Over 1 of 2 signals held in this browser/)).toBeDefined()
    expect(screen.getByText(/Not a session total/)).toBeDefined()
    expect(screen.queryByText(/QQQ/)).toBeNull()
  })

  test('Observed Only narrows the panel the same way it narrows the feed', () => {
    useStore.setState({
      flowEvents: [flow({ strike: 600, synthetic: false }), flow({ strike: 610, synthetic: true, total_premium: 99_000 })],
      filters: { ...BASE, observedOnly: true },
    } as never)
    render(<ContractLeaders />)
    const rows = screen.getAllByTestId('contract-leader')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toMatch(/600C/)
  })

  test('nothing passing the filters is said as such', () => {
    useStore.setState({ flowEvents: [flow()], filters: { ...BASE, ticker: 'QQQ' } } as never)
    render(<ContractLeaders />)
    expect(screen.getByText('No held signal passes the current filters.')).toBeDefined()
  })

  test('a contract with constructed signals is marked with the count', () => {
    useStore.setState({ flowEvents: [flow({ synthetic: true }), flow({ synthetic: false })] } as never)
    render(<ContractLeaders />)
    expect(screen.getByText('SYN 1/2')).toBeDefined()
  })

  test('an all-observed contract carries no mark', () => {
    useStore.setState({ flowEvents: [flow({ synthetic: false })] } as never)
    render(<ContractLeaders />)
    expect(screen.queryByText(/SYN/)).toBeNull()
  })

  test('skipped figures and hidden contracts are reported', () => {
    const many = Array.from({ length: 11 }, (_, i) => flow({ strike: 500 + i }))
    useStore.setState({ flowEvents: [...many, flow({ total_premium: NaN })] } as never)
    render(<ContractLeaders />)
    expect(screen.getByText(/1 signal\(s\) or leg\(s\) left out/)).toBeDefined()
    expect(screen.getByText('1 more contract(s) not shown.')).toBeDefined()
    expect(screen.getAllByTestId('contract-leader')).toHaveLength(10)
  })
})
