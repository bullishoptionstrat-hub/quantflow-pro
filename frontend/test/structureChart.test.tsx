/**
 * The structure chart over the generated fixture
 * (`backend/tools/fixtures/structureFixture.ts`). The look-ahead rule is tested
 * at every cursor: nothing drawn is from after the cursor, and every mark sits
 * at or after the bar that closed at its knownAt.
 */
import { describe, expect, test } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chartModel, isCandle, type ChartEvent } from '@/lib/structureChart'
import { StructureChart } from '@/components/structure/StructureChart'

const report = JSON.parse(readFileSync(join(__dirname, '..', '..', 'backend', 'test', 'fixtures', 'structureReplay.json'), 'utf8')).report
const events = report.events as ChartEvent[]
const bars = report.bars as { closedAt: number }[]

describe('structure chart model', () => {
  test('the fixture carries closed bars and every one is a candle', () => {
    expect(bars.length).toBe(390)
    expect(bars.every(isCandle)).toBe(true)
  })

  test('at every cursor: no bar after it, no event before its knownAt, every mark at its knownAt bar', () => {
    for (let k = 0; k < bars.length; k += 7) {
      const cursor = bars[k]!.closedAt
      const m = chartModel(bars, events, cursor)
      expect(m.bars.length).toBe(k + 1)
      expect(m.bars.every((b) => b.closedAt <= cursor)).toBe(true)
      for (const o of m.overlays) {
        expect(o.knownAt).toBeLessThanOrEqual(cursor)
        expect(m.bars[o.x]!.closedAt).toBe(o.knownAt)
        if (o.type === 'BOX') { expect(o.xEnd).toBeGreaterThanOrEqual(o.x); expect(o.xEnd).toBeLessThanOrEqual(k) }
      }
    }
  })

  test('a prefix shows exactly the full chart’s marks known by then', () => {
    const full = chartModel(bars, events, null)
    const cut = bars[200]!.closedAt
    const part = chartModel(bars, events, cut)
    expect(part.overlays.map((o) => o.id)).toEqual(full.overlays.filter((o) => o.knownAt <= cut).map((o) => o.id))
  })

  test('swings are marked at their confirming bar, not back-dated to the pivot', () => {
    const sh = events.find((e) => e.kind === 'SWING_HIGH')!
    const m = chartModel(bars, events, null)
    const o = m.overlays.find((x) => x.id === sh.id)!
    expect(m.bars[o.x]!.closedAt).toBe(sh.knownAt)
    expect(m.bars[o.x]!.closedAt).not.toBe((sh.pivot as { closedAt: number }).closedAt)
  })

  test('an FVG box ends at the event that closed it, and stays open only while none has', () => {
    const m = chartModel(bars, events, null)
    const formed = events.find((e) => e.kind === 'FVG_FORMED' && events.some((x) => x.kind === 'FVG_FILLED' && x.fvgId === e.fvgId))!
    const end = events.find((x) => ['FVG_FILLED', 'FVG_INVERTED', 'FVG_EXPIRED'].includes(x.kind) && x.fvgId === formed.fvgId)!
    const box = m.overlays.find((o) => o.id === formed.id)!
    expect(box.type).toBe('BOX')
    if (box.type === 'BOX') { expect(m.bars[box.xEnd]!.closedAt).toBe(end.knownAt); expect(box.open).toBe(false) }
    const before = chartModel(bars, events, formed.knownAt).overlays.find((o) => o.id === formed.id)!
    if (before.type === 'BOX') expect(before.open).toBe(true)
  })

  test('a bar that is not a candle is counted, never drawn or repaired; an unplaceable event is counted', () => {
    const bad = [...bars.slice(0, 3), { ...bars[3]!, h: 0 }, { ...bars[4]!, c: Number.NaN }]
    const m = chartModel(bad, [], null)
    expect(m.bars.length).toBe(3)
    expect(m.unreadableBars).toBe(2)
    // An infinite high satisfies every ordering test; only the finiteness check refuses it.
    expect(isCandle({ ...bars[0]!, h: Number.POSITIVE_INFINITY })).toBe(false)
    expect(isCandle({ ...bars[0]!, closedAt: undefined })).toBe(false)
    const ghost: ChartEvent = { id: 'g', kind: 'SWING_HIGH', knownAt: bars[1]!.closedAt + 1, price: 1 }
    expect(chartModel(bars.slice(0, 5), [ghost], null).unplacedEvents).toBe(1)
  })

  test('an event without a price is not drawn, and no price is defaulted', () => {
    const e: ChartEvent = { id: 'p', kind: 'SWING_LOW', knownAt: bars[2]!.closedAt }
    expect(chartModel(bars.slice(0, 5), [e], null).overlays).toEqual([])
  })

  test('no bars at all draws nothing', () => {
    expect(chartModel(undefined, events, null)).toMatchObject({ bars: [], overlays: [], cursor: null })
  })
})

describe('structure chart component', () => {
  test('renders every candle, and the cursor removes later bars and marks', () => {
    const { container } = render(<StructureChart bars={bars} events={events} />)
    expect(container.querySelectorAll('[data-bar]').length).toBe(390)
    const full = container.querySelectorAll('[data-overlay]').length
    fireEvent.change(screen.getByLabelText('Replay cursor'), { target: { value: '10' } })
    expect(container.querySelectorAll('[data-bar]').length).toBe(11)
    const shown = container.querySelectorAll('[data-overlay]').length
    expect(shown).toBeLessThan(full)
    expect(shown).toBe(chartModel(bars, events, bars[10]!.closedAt).overlays.length)
  })

  test('a report with no bars says so', () => {
    render(<StructureChart bars={[]} events={events} />)
    expect(screen.getByRole('note').textContent).toMatch(/No drawable bar/)
  })
})

// ── The order-flow overlay ──────────────────────────────────────────────────
import { flowOverlayModel, PROXY_LABEL } from '@/lib/structureChart'

const overlay = report.overlay
const flowBars = (overlay.orderFlow as any[]).filter((e) => e.kind === 'ORDER_FLOW_BAR')
const profile = (overlay.profile as any[]).find((e) => e.kind === 'SESSION_PROFILE')
const ibEvent = (overlay.profile as any[]).find((e) => e.kind === 'INITIAL_BALANCE')

describe('order-flow overlay model', () => {
  test('the fixture carries an overlay with per-bar values, a session profile and an initial balance', () => {
    expect(overlay.proxy).toBe('OHLCV_PROXY')
    expect(flowBars.length).toBe(390)
    expect(profile).toBeDefined()
    expect(ibEvent).toBeDefined()
  })

  test('at every cursor: every point and level sits at a bar that closed at or before the cursor, at its own knownAt', () => {
    const byClose = new Map(flowBars.map((e) => [e.knownAt, e]))
    for (let k = 0; k < bars.length; k += 13) {
      const cursor = bars[k]!.closedAt
      const m = chartModel(bars, events, cursor)
      const f = flowOverlayModel(overlay, m.bars, m.cursor)!
      for (const s of [...f.price, ...f.cvd]) for (const seg of s.segments) for (const p of seg) {
        expect(p.x).toBeLessThanOrEqual(k)
        expect(byClose.get(m.bars[p.x]!.closedAt)).toBeDefined()
      }
      for (const l of f.levels) {
        expect(l.knownAt).toBeLessThanOrEqual(cursor)
        expect(m.bars[l.x]!.closedAt).toBe(l.knownAt)
      }
      expect(f.unplaced).toBe(0)
    }
  })

  test('the VWAP point at a bar is that bar’s own value, never a later one', () => {
    const m = chartModel(bars, events, bars[100]!.closedAt)
    const f = flowOverlayModel(overlay, m.bars, m.cursor)!
    const vwap = f.price.find((s) => s.id === 'VWAP')!
    for (const seg of vwap.segments) for (const p of seg) expect(p.v).toBe(byKnown(m.bars[p.x]!.closedAt).vwap)
    const cvd = f.cvd.find((s) => s.id === 'CVD_CLOSE_LOCATION')!
    for (const seg of cvd.segments) for (const p of seg) expect(p.v).toBe(byKnown(m.bars[p.x]!.closedAt).cvd.closeLocation)
  })

  test('POC and value area appear only from the session close; the IB only from its own close', () => {
    const beforeClose = chartModel(bars, events, profile.knownAt - 60_000)
    const f1 = flowOverlayModel(overlay, beforeClose.bars, beforeClose.cursor)!
    expect(f1.levels.some((l) => l.kind === 'POC')).toBe(false)
    const atClose = chartModel(bars, events, profile.knownAt)
    const f2 = flowOverlayModel(overlay, atClose.bars, atClose.cursor)!
    expect(f2.levels.filter((l) => ['POC', 'VAH', 'VAL'].includes(l.kind)).length).toBe(3)
    const beforeIb = chartModel(bars, events, ibEvent.knownAt - 60_000)
    expect(flowOverlayModel(overlay, beforeIb.bars, beforeIb.cursor)!.levels.some((l) => l.kind.startsWith('IB'))).toBe(false)
    const atIb = chartModel(bars, events, ibEvent.knownAt)
    const ib = flowOverlayModel(overlay, atIb.bars, atIb.cursor)!.levels.filter((l) => l.kind.startsWith('IB'))
    expect(ib.map((l) => l.price).sort()).toEqual([ibEvent.ib.low, ibEvent.ib.high].sort())
  })

  test('a null value breaks the line; it is never drawn as zero', () => {
    const withNull = { ...overlay, orderFlow: flowBars.map((e, i) => (i === 50 ? { ...e, vwap: null, cvd: { tickRule: null, closeLocation: null } } : e)) }
    const m = chartModel(bars, events, null)
    const f = flowOverlayModel(withNull, m.bars, m.cursor)!
    const vwap = f.price.find((s) => s.id === 'VWAP')!
    expect(vwap.segments.flat().some((p) => p.x === 50)).toBe(false)
    expect(vwap.segments.flat().some((p) => p.v === 0)).toBe(false)
    expect(vwap.segments.some((seg) => seg.some((p) => p.x === 49)) && vwap.segments.some((seg) => seg[0]!.x === 51)).toBe(true)
  })

  test('the session profile falls back to TPO when a bar carried no volume, and says so in its label', () => {
    const m = chartModel(bars, events, null)
    const f = flowOverlayModel(overlay, m.bars, m.cursor)!
    expect(profile.volume).toBeNull()
    expect(f.tpoFallbacks).toBe(1)
    expect(f.levels.find((l) => l.kind === 'POC')!.label).toBe(`POC (TPO) · ${PROXY_LABEL}`)
    const withVol = { ...overlay, profile: overlay.profile.map((e: any) => (e === profile ? { ...e, volume: { ...e.tpo, poc: 1 } } : e)) }
    const g = flowOverlayModel(withVol, m.bars, m.cursor)!
    expect(g.levels.find((l) => l.kind === 'POC')!.label).toBe(`POC (VOL) · ${PROXY_LABEL}`)
    expect(g.levels.find((l) => l.kind === 'POC')!.price).toBe(1)
  })

  test('every element carries the OHLCV PROXY label, and no overlay means no model', () => {
    const m = chartModel(bars, events, null)
    const f = flowOverlayModel(overlay, m.bars, m.cursor)!
    for (const s of [...f.price, ...f.cvd]) expect(s.label).toContain(PROXY_LABEL)
    for (const l of f.levels) expect(l.label).toContain(PROXY_LABEL)
    expect(f.price.map((s) => s.id)).toEqual(['VWAP', 'VWAP+1', 'VWAP-1', 'VWAP+2', 'VWAP-2'])
    expect(flowOverlayModel(null, m.bars, m.cursor)).toBeNull()
    expect(flowOverlayModel(undefined, m.bars, m.cursor)).toBeNull()
  })

  test('the chart draws the overlay lines and the CVD pane, each titled OHLCV PROXY', () => {
    const { container } = render(<StructureChart bars={bars} events={events} overlay={overlay} />)
    const paths = Array.from(container.querySelectorAll('[data-flow]'))
    expect(paths.some((p) => p.getAttribute('data-flow') === 'VWAP')).toBe(true)
    expect(paths.some((p) => p.getAttribute('data-flow') === 'CVD_TICK_RULE')).toBe(true)
    expect(paths.some((p) => p.getAttribute('data-flow') === 'CVD_CLOSE_LOCATION')).toBe(true)
    for (const p of paths) expect(p.querySelector('title')!.textContent).toContain(PROXY_LABEL)
    expect(container.querySelectorAll('[data-flow-level="POC"]').length).toBe(1)
    expect(screen.getByLabelText('Overlay legend').textContent).toContain('CVD TICK_RULE')
    const none = render(<StructureChart bars={bars} events={events} />)
    expect(none.container.querySelectorAll('[data-flow]').length).toBe(0)
  })
})

test('a line never joins two sessions, and each band is its own multiple', () => {
  const twoSessions = { ...overlay, orderFlow: flowBars.map((e, i) => (i >= 60 ? { ...e, sessionDate: '2026-01-06' } : e)) }
  const m = chartModel(bars, events, null)
  const f = flowOverlayModel(twoSessions, m.bars, m.cursor)!
  for (const s of [...f.price, ...f.cvd]) for (const seg of s.segments) {
    const xs = seg.map((p) => p.x)
    expect(xs.includes(59) && xs.includes(60)).toBe(false)
  }
  const g = flowOverlayModel(overlay, m.bars, m.cursor)!
  for (const id of ['VWAP+1', 'VWAP-1', 'VWAP+2', 'VWAP-2']) {
    const mult = Number(id.slice(5)), up = id[4] === '+'
    for (const seg of g.price.find((s) => s.id === id)!.segments) for (const p of seg) {
      const band = byKnown(m.bars[p.x]!.closedAt).bands.find((b: any) => b.multiple === mult)
      expect(p.v).toBe(up ? band.upper : band.lower)
    }
  }
})

function byKnown(t: number): any { return flowBars.find((e) => e.knownAt === t) }
