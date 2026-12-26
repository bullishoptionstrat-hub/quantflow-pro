/**
 * Per-underlying premium timeline on /flow (MASTER_PLAN Phase 10).
 *
 * Sums of published figures only: sentiment is the backend's, never re-derived;
 * an unknown sentiment is its own column; a multi-leg signal's legs are summed
 * under its one sentiment; an unusable premium or time is counted, never added
 * as 0; constructed signals are counted; the panel reads the feed's filters
 * and names its window.
 */
import { describe, expect, test, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { premiumTimeline } from '@/lib/premiumTimeline'
import { PremiumTimeline } from '@/components/flow/PremiumTimeline'
import { useStore } from '@/store/useStore'
import type { FlowEvent, FlowEventLeg } from '@/lib/types'

const T0 = '2026-12-23T15:00:00.000Z'
const flow = (o: Partial<FlowEvent> = {}): FlowEvent => ({
  id: `e${Math.random()}`,
  underlying: 'SPY', option_type: 'C', order_type: 'SWEEP',
  strike: 600, expiry: '2026-12-31',
  total_premium: 10_000, total_size: 10,
  heat_score: 50, sentiment: 'BULLISH', side: 'BUY',
  is_unusual: false, synthetic: false,
  created_at: T0,
  ...o,
} as FlowEvent)
const leg = (o: Partial<FlowEventLeg>): FlowEventLeg => ({
  underlying: 'SPY', expiry: '2026-12-31', strike: 600, option_type: 'C', side: 'BUY',
  total_size: 1, total_premium: 1, avg_price: 1, prints: 1, exchanges: [], ...o,
} as FlowEventLeg)
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString()

describe('premiumTimeline', () => {
  test('buckets by created_at and splits by the published sentiment', () => {
    const tl = premiumTimeline([
      flow({ total_premium: 10_000, sentiment: 'BULLISH', created_at: at(0) }),
      flow({ total_premium: 4_000, sentiment: 'BEARISH', created_at: at(4.99) }),
      flow({ total_premium: 1_000, sentiment: 'NEUTRAL', created_at: at(5) }),
    ], 5)
    const [b1, b2] = tl.underlyings[0]!.buckets
    expect(b1).toMatchObject({ startMs: Date.parse(T0), bullish: 10_000, bearish: 4_000, neutral: 0, net: 6_000, signals: 2 })
    expect(b2).toMatchObject({ startMs: Date.parse(T0) + 300_000, neutral: 1_000, net: 0, signals: 1 })
    expect(tl.underlyings[0]!.total).toBe(15_000)
  })

  test('a sentiment that is none of the three is its own column, never a side', () => {
    const b = premiumTimeline([flow({ sentiment: 'WHATEVER' as never, total_premium: 7 })]).underlyings[0]!.buckets[0]!
    expect(b).toMatchObject({ bullish: 0, bearish: 0, neutral: 0, unknown: 7, net: 0 })
  })

  test('a multi-leg signal sums its legs under its one sentiment', () => {
    const b = premiumTimeline([flow({
      order_type: 'MULTI_LEG', total_premium: 100, sentiment: 'NEUTRAL',
      legs: [leg({ total_premium: 100 }), leg({ option_type: 'P', total_premium: 40 })],
    })]).underlyings[0]!.buckets[0]!
    expect(b.neutral).toBe(140)
    expect(b.signals).toBe(1)
  })

  test('an unusable premium, leg or time is counted and not added', () => {
    const tl = premiumTimeline([
      flow({ total_premium: NaN }),
      flow({ total_premium: -1 }),
      flow({ created_at: 'not a time' }),
      flow({ legs: [leg({ total_premium: Infinity })] }),
      flow({ underlying: '' }),
      flow({ total_premium: 0 }),
    ])
    expect(tl.skipped).toBe(5)
    expect(tl.underlyings[0]!.buckets[0]!.bullish).toBe(0)
    expect(tl.underlyings[0]!.signals).toBe(1)
  })

  test('constructed signals are counted; only an explicit synthetic:false is observed', () => {
    const u = premiumTimeline([flow({ synthetic: true }), flow({ synthetic: undefined as never }), flow()]).underlyings[0]!
    expect(u.constructed).toBe(2)
    expect(u.buckets[0]!.constructed).toBe(2)
  })

  test('underlyings rank by total premium, then signals, then name; the limit is stated', () => {
    const tl = premiumTimeline([
      flow({ underlying: 'QQQ', total_premium: 5 }), flow({ underlying: 'AAPL', total_premium: 5 }),
      flow({ underlying: 'SPY', total_premium: 50 }), flow({ underlying: 'IWM', total_premium: 1 }),
    ], 5, 3)
    expect(tl.underlyings.map(u => u.underlying)).toEqual(['SPY', 'AAPL', 'QQQ'])
    expect(tl.seen).toBe(4)
  })

  test('the bucket width must be a positive whole number of minutes', () => {
    expect(() => premiumTimeline([], 0)).toThrow()
    expect(() => premiumTimeline([], 2.5)).toThrow()
  })
})

describe('PremiumTimeline panel', () => {
  const BASE = {
    ticker: '', minPremium: 0, optionType: 'ALL', orderType: 'ALL',
    sentiment: 'ALL', minHeat: 0, unusualOnly: false, observedOnly: false,
  }
  beforeEach(() => {
    useStore.setState({ flowEvents: [], filters: { ...BASE } } as never)
  })

  test('names its window and says when nothing is held', () => {
    render(<PremiumTimeline />)
    expect(screen.getByText(/No signals held yet/)).toBeTruthy()
    expect(screen.getByText(/Not a session total/)).toBeTruthy()
  })

  test('reads the feed filters: Observed Only drops constructed signals', () => {
    useStore.setState({
      flowEvents: [flow({ underlying: 'SPY', synthetic: true }), flow({ underlying: 'QQQ' })],
      filters: { ...BASE, observedOnly: true },
    } as never)
    render(<PremiumTimeline />)
    const panels = screen.getAllByTestId('premium-timeline')
    expect(panels).toHaveLength(1)
    expect(panels[0]!.textContent).toContain('QQQ')
    expect(screen.getAllByTestId('premium-bucket')[0]!.textContent).toContain('+$10K')
  })

  test('a net-bearish bucket shows a minus sign and SYN counts', () => {
    useStore.setState({
      flowEvents: [flow({ sentiment: 'BEARISH', total_premium: 20_000, synthetic: true }), flow({ total_premium: 5_000 })],
    } as never)
    render(<PremiumTimeline />)
    const row = screen.getAllByTestId('premium-bucket')[0]!.textContent!
    expect(row).toContain('−$15K')
    expect(row).toContain('(1 SYN)')
  })
})
