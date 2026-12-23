/**
 * A display filter was deleting the tape.
 *
 * `useFlowFeed.handleEvent` began `if (!passesFilters(event)) return`, so the
 * store held only what matched the filters **at the moment each signal
 * arrived**. The filters are a view control the reader moves: raising
 * `minPremium` to $1M for a minute and putting it back deleted every sub-$1M
 * print from that minute, permanently, while the control on screen said they
 * were admitted again.
 *
 * The predicate was written out twice — once at ingest, once in `FlowFeed` for
 * display — so the display copy re-filtered an already-filtered set and was a
 * no-op for anything but a narrowing. It was dead code guarding against a loss
 * the other copy had already caused.
 *
 * A source scan cannot catch this: both copies are correct in isolation, and
 * the damage is in the order the store and the filter run in. Only feeding
 * events through the real hook and then widening a filter shows it.
 */
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { matchesFilters, isPowerAlert } from '@/lib/flowFilter'
import type { FlowEvent } from '@/lib/types'

/**
 * The store from the *current* module registry.
 *
 * `vi.resetModules()` between tests gives each one its own copy of the module
 * graph, so a statically imported store is a different singleton from the one
 * the dynamically imported hook and component use.
 */
async function store() {
  return (await import('@/store/useStore')).useStore
}

const BASE_FILTERS = {
  ticker: '', minPremium: 25_000, optionType: 'ALL', orderType: 'ALL',
  sentiment: 'ALL', minHeat: 0, unusualOnly: false, observedOnly: false,
}

/** The socket the hook subscribes to, captured so a test can push batches. */
let emit: ((batch: FlowEvent[]) => void) | null = null

function mockSocket() {
  vi.doMock('@/lib/socket', () => ({
    getSocket: () => ({
      on: (event: string, cb: (b: FlowEvent[]) => void) => {
        if (event === 'flow_batch') emit = cb
      },
      off: () => {},
    }),
  }))
}

const flow = (o: Partial<FlowEvent> = {}): FlowEvent => ({
  id: `e${Math.random()}`,
  underlying: 'SPY', option_type: 'C', order_type: 'SWEEP',
  strike: 610, expiry: '2026-10-16',
  total_premium: 50_000, total_size: 100,
  heat_score: 50, sentiment: 'BULLISH', side: 'BUY',
  is_unusual: false, synthetic: false,
  created_at: new Date().toISOString(),
  ...o,
} as FlowEvent)

beforeEach(async () => {
  vi.resetModules()
  emit = null
  ;(await store()).setState({
    flowEvents: [], powerAlerts: [], connected: false, voiceEnabled: false,
    filters: { ...BASE_FILTERS },
  } as never)
})
afterEach(() => vi.doUnmock('@/lib/socket'))

/** Mount the real feed and wait for the socket subscription. */
async function mountFeed() {
  mockSocket()
  const { useFlowFeed } = await import('@/hooks/useFlowFeed')
  function Probe() { useFlowFeed(); return null }
  render(<Probe />)
  await act(async () => {})
  expect(emit).not.toBeNull()
}

async function send(events: FlowEvent[]) {
  await act(async () => { emit!(events) })
}

describe('the filters no longer decide what is kept', () => {
  test('a signal excluded by the filters is still stored', async () => {
    await mountFeed()
    const s = await store()
    s.setState({ filters: { ...BASE_FILTERS, minPremium: 1_000_000 } } as never)

    await send([flow({ id: 'small', total_premium: 40_000 })])

    // It used to be dropped here and unrecoverable.
    expect(s.getState().flowEvents.map(e => e.id)).toContain('small')
  })

  test('widening a filter brings the signals back', async () => {
    // The failure this PR exists for: narrow, receive, widen. Before, the
    // signals received while narrowed were gone for good.
    await mountFeed()
    const s = await store()
    s.setState({ filters: { ...BASE_FILTERS, minPremium: 1_000_000 } } as never)
    await send([flow({ id: 'a', total_premium: 40_000 }), flow({ id: 'b', total_premium: 2_000_000 })])

    const narrowed = s.getState().flowEvents.filter(e => matchesFilters(e, s.getState().filters))
    expect(narrowed.map(e => e.id)).toEqual(['b'])

    s.setState({ filters: { ...BASE_FILTERS, minPremium: 25_000 } } as never)
    const widened = s.getState().flowEvents.filter(e => matchesFilters(e, s.getState().filters))
    expect(widened.map(e => e.id).sort()).toEqual(['a', 'b'])
  })
})

describe('alerts follow the market, not the view', () => {
  test('a filtered-out signal still raises its alert', async () => {
    // Choosing to look at puts used to stop the terminal announcing a call
    // sweep — a view control with a side effect on an out-of-band channel.
    await mountFeed()
    const s = await store()
    s.setState({ filters: { ...BASE_FILTERS, optionType: 'P' } } as never)

    await send([flow({ id: 'call', option_type: 'C', is_unusual: true, heat_score: 90 })])

    expect(s.getState().powerAlerts.map(a => a.flow_event_id)).toContain('call')
  })

  test('the alert criterion is the backend\'s own unusual flag', () => {
    // It was `is_unusual && heat_score >= 75`, and the backend sets
    // `is_unusual` to exactly `heat_score >= 75` — so the second term was
    // implied by the first and restated the threshold in a second home.
    expect(isPowerAlert(flow({ is_unusual: true }))).toBe(true)
    expect(isPowerAlert(flow({ is_unusual: false }))).toBe(false)
    // A sweep on its own is not an alert, whatever the page used to claim.
    expect(isPowerAlert(flow({ is_unusual: false, heat_score: 99, order_type: 'SWEEP' }))).toBe(false)
    // And the frontend no longer holds an opinion about where the line is.
    expect(isPowerAlert(flow({ is_unusual: true, heat_score: 10 }))).toBe(true)
  })

  test('an alert carries the order type that raised it', async () => {
    // `alert_type` was assigned `event.order_type as any` against a union that
    // did not contain SPLIT, MULTI_LEG or LARGE.
    await mountFeed()
    await send([flow({ id: 'ml', order_type: 'MULTI_LEG', is_unusual: true, heat_score: 88 })])
    expect((await store()).getState().powerAlerts[0].alert_type).toBe('MULTI_LEG')
  })
})

describe('an alert records the rule that raised it and where it went (ROADMAP 5.3)', () => {
  function withSpeech() {
    const spoken: string[] = []
    ;(window as any).speechSynthesis = { speak: (u: { text: string }) => spoken.push(u.text) }
    ;(globalThis as any).SpeechSynthesisUtterance = class { rate = 1; pitch = 1; constructor(public text: string) {} }
    return spoken
  }
  afterEach(() => { delete (window as any).speechSynthesis })

  test('the threshold comes from the event, and the channels from what happened', async () => {
    const spoken = withSpeech()
    const s = await store()
    s.setState({ voiceEnabled: true } as never)
    await mountFeed()
    await send([flow({ id: 'hot', is_unusual: true, heat_score: 83, unusual_threshold: 75 })])
    const [a] = s.getState().powerAlerts
    expect(a.trigger).toEqual({ heat_score: 83, unusual_threshold: 75, spoken: true, speak_above: 80, pushed: false, push_above: 85 })
    expect(spoken).toHaveLength(1)
  })

  test('an event with no published threshold records null, never a borrowed 75', async () => {
    await mountFeed()
    await send([flow({ id: 'old', is_unusual: true, heat_score: 90 })])
    expect((await store()).getState().powerAlerts[0].trigger.unusual_threshold).toBeNull()
  })

  test('nothing is spoken that does not get a row', async () => {
    // Speech ran on its own heat test, so a backend whose threshold sat above
    // 80 would have had the terminal speak a trade the alerts page never
    // listed. Every announcement is an alert first now.
    const spoken = withSpeech()
    const s = await store()
    s.setState({ voiceEnabled: true } as never)
    await mountFeed()
    await send([flow({ id: 'loud', is_unusual: false, heat_score: 95, unusual_threshold: 97 })])
    expect(spoken).toHaveLength(0)
    expect(s.getState().powerAlerts).toHaveLength(0)
  })

  test('a push the browser refused is not recorded as pushed', async () => {
    ;(globalThis as any).Notification = Object.assign(function () {}, { permission: 'denied' })
    try {
      await mountFeed()
      await send([flow({ id: 'p', is_unusual: true, heat_score: 99, unusual_threshold: 75 })])
      expect((await store()).getState().powerAlerts[0].trigger.pushed).toBe(false)
    } finally {
      delete (globalThis as any).Notification
    }
  })
})

describe('the stat tiles say what they are over', () => {
  async function renderStats(flowEvents: FlowEvent[]) {
    ;(await store()).setState({ flowEvents } as never)
    const { FlowStats } = await import('@/components/flow/FlowStats')
    return render(<FlowStats />)
  }

  test('nothing is labelled TOTAL, and the window is stated', async () => {
    const { container } = await renderStats([
      flow({ created_at: new Date(Date.now() - 90_000).toISOString() }),
      flow({ created_at: new Date().toISOString() }),
    ])

    expect(container.textContent).not.toMatch(/TOTAL/)
    expect(container.textContent).toMatch(/over the 2 signals received this session/)
    expect(container.textContent).toMatch(/spanning 1m 30s/)
  })

  test('a full window says older signals have dropped off', async () => {
    const { container } = await renderStats(Array.from({ length: 500 }, () => flow()))
    expect(container.textContent).toMatch(/window full at 500/)
  })

  test('constructed prints are counted where the aggregate mixes them', async () => {
    // The feed marks them per row; an aggregate that pools them has to say so.
    const { container } = await renderStats([flow({ synthetic: true }), flow()])
    expect(container.textContent).toMatch(/1 constructed/)
  })

  test('an all-put tape is not coloured green', async () => {
    // `Number('—') > 1` is false, so the most bearish tape there is came out
    // in the bullish colour.
    const { container } = await renderStats([flow({ option_type: 'P', total_premium: 1e6 })])
    const tile = Array.from(container.querySelectorAll('.card'))
      .find(c => c.textContent?.includes('PUT/CALL $'))!
    expect(tile.textContent).toMatch(/—/)
    expect(tile.innerHTML).not.toMatch(/#22c55e/)
  })

  test('the ratio names its basis', async () => {
    // Three quantities shared the label `P/C RATIO`: this one (premium), the
    // backend's count ratio, and the macro page's Cboe exchange volume.
    const { container } = await renderStats([
      flow({ option_type: 'C', total_premium: 1e6 }),
      flow({ option_type: 'P', total_premium: 2e6 }),
    ])
    expect(container.textContent).toMatch(/PUT\/CALL \$/)
    expect(container.textContent).toMatch(/2\.00/)
    expect(container.textContent).not.toMatch(/P\/C RATIO/)
  })
})
