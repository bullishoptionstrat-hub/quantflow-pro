/**
 * What the structure chart may draw at a replay cursor, computed from the
 * structure report alone. Pure and clock-free.
 *
 * Rules:
 *  - Only bars that have closed at or before the cursor are drawn. The report
 *    publishes closed bars only, so there is never a forming bar.
 *  - An event is drawn only once the cursor reaches its `knownAt`, and only
 *    from the bar that closed at `knownAt` onward. A swing is marked at the bar
 *    that confirmed it, not back-dated to its pivot, so the chart never shows
 *    a swing at a moment it could not yet have been known.
 *  - An FVG box spans from its formation's `knownAt` to the `knownAt` of the
 *    first event that ended it (filled, inverted, expired), or to the cursor.
 *  - A bar whose prices do not form a candle (non-finite, high below the
 *    body, low above it) is not drawn and is counted, never repaired. An
 *    event whose `knownAt` matches no drawn bar is not drawn and is counted.
 *  - A price the event did not carry is not drawn; nothing is defaulted.
 */

export interface ChartBar { tOpen: number; closedAt: number; o: number; h: number; l: number; c: number }
export interface ChartEvent { id: string; kind: string; knownAt: number; [k: string]: unknown }

export type Overlay =
  | { type: 'MARK'; id: string; kind: string; knownAt: number; x: number; price: number; label: string }
  | { type: 'LEVEL'; id: string; kind: string; knownAt: number; x: number; price: number; label: string }
  | { type: 'BOX'; id: string; kind: string; knownAt: number; x: number; xEnd: number; top: number; bottom: number; label: string; open: boolean }

export interface ChartModel {
  bars: ChartBar[]
  overlays: Overlay[]
  unreadableBars: number
  unplacedEvents: number
  cursor: number | null
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export function isCandle(b: unknown): b is ChartBar {
  if (typeof b !== 'object' || b === null) return false
  const r = b as Record<string, unknown>
  if (![r.tOpen, r.closedAt, r.o, r.h, r.l, r.c].every(fin)) return false
  const x = r as unknown as ChartBar
  return x.closedAt > x.tOpen && x.h >= Math.max(x.o, x.c) && x.l <= Math.min(x.o, x.c)
}

const priceOf = (v: unknown): number | null => {
  if (fin(v)) return v
  if (typeof v === 'object' && v !== null && fin((v as Record<string, unknown>).price)) return (v as Record<string, number>).price
  return null
}

const FVG_END = new Set(['FVG_FILLED', 'FVG_INVERTED', 'FVG_EXPIRED'])

/** `cursor` is a close time; null means the last bar. */
export function chartModel(rawBars: unknown, events: ChartEvent[], cursor: number | null): ChartModel {
  const all = Array.isArray(rawBars) ? rawBars : []
  const good = all.filter(isCandle)
  const unreadableBars = all.length - good.length
  const last = good.length > 0 ? good[good.length - 1]!.closedAt : null
  const at = cursor ?? last
  const bars = at === null ? [] : good.filter((b) => b.closedAt <= at)
  const index = new Map(bars.map((b, i) => [b.closedAt, i]))

  const visible = at === null ? [] : events.filter((e) => fin(e.knownAt) && e.knownAt <= at)
  const ends = new Map<string, number>()
  for (const e of visible) if (FVG_END.has(e.kind) && typeof e.fvgId === 'string') {
    const prev = ends.get(e.fvgId)
    if (prev === undefined || e.knownAt < prev) ends.set(e.fvgId, e.knownAt)
  }

  const overlays: Overlay[] = []
  let unplaced = 0
  for (const e of visible) {
    const x = index.get(e.knownAt)
    const place = (o: Overlay | null) => { if (o === null) return; if (x === undefined) { unplaced++; return } overlays.push(o) }
    if (e.kind === 'SWING_HIGH' || e.kind === 'SWING_LOW') {
      const p = priceOf(e.price)
      if (p !== null && x !== undefined) overlays.push({ type: 'MARK', id: e.id, kind: e.kind, knownAt: e.knownAt, x, price: p, label: e.kind === 'SWING_HIGH' ? 'SH' : 'SL' })
      else if (p !== null) unplaced++
    } else if (e.kind === 'FVG_FORMED') {
      if (!fin(e.top) || !fin(e.bottom) || typeof e.fvgId !== 'string') continue
      const endAt = ends.get(e.fvgId)
      const xEnd = endAt !== undefined ? index.get(endAt) : bars.length - 1
      if (x === undefined || xEnd === undefined) { unplaced++; continue }
      place({ type: 'BOX', id: e.id, kind: e.kind, knownAt: e.knownAt, x, xEnd, top: e.top, bottom: e.bottom, open: endAt === undefined, label: e.direction === 'BULLISH' ? 'FVG+' : 'FVG−' })
    } else if (e.kind === 'BOS' || e.kind === 'CHOCH') {
      const p = priceOf(e.broken)
      if (p !== null) place({ type: 'MARK', id: e.id, kind: e.kind, knownAt: e.knownAt, x: x ?? -1, price: p, label: e.kind })
    } else if (e.kind === 'SWEEP_RECLAIM') {
      const p = priceOf(e.extreme)
      if (p !== null) place({ type: 'MARK', id: e.id, kind: e.kind, knownAt: e.knownAt, x: x ?? -1, price: p, label: 'SWP' })
    } else if (e.kind === 'SESSION_LEVEL') {
      const p = priceOf(e.price)
      if (p !== null) place({ type: 'LEVEL', id: e.id, kind: e.kind, knownAt: e.knownAt, x: x ?? -1, price: p, label: typeof e.name === 'string' ? e.name : 'LEVEL' })
    }
  }
  return { bars, overlays, unreadableBars, unplacedEvents: unplaced, cursor: at }
}

// ── The order-flow overlay ──────────────────────────────────────────────────
//
// The same look-ahead rules, applied to the report's `overlay`: a per-bar value
// (VWAP, a band, a CVD) is drawn at the bar that closed at its `knownAt` and
// only once the cursor has reached it; a session profile (POC, value area) is
// drawn from the close that resolved the session, the initial balance from the
// close that ended it. A null is a gap in the line, never a zero. Every element
// is labelled `OHLCV PROXY`: a bar records no aggressor, so none of this is
// buying or selling volume.

export const PROXY_LABEL = 'OHLCV PROXY'

export interface Pt { x: number; v: number }
export interface Series { id: string; label: string; segments: Pt[][] }
export interface FlowLevel { id: string; kind: 'POC' | 'VAH' | 'VAL' | 'IB_HIGH' | 'IB_LOW'; knownAt: number; x: number; price: number; label: string }
export interface FlowOverlayModel {
  price: Series[]
  cvd: Series[]
  levels: FlowLevel[]
  /** Overlay events whose knownAt matched no drawn bar. */
  unplaced: number
  /** Profiles that used TPO because a bar in the session carried no volume. */
  tpoFallbacks: number
}

const rec = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const fmtMult = (m: number) => `${m}σ`

class SeriesBuilder {
  segments: Pt[][] = []
  private cur: Pt[] = []
  private lastX = -2
  private lastSession: unknown = undefined
  constructor(readonly id: string, readonly label: string) {}
  push(x: number, v: number | null, session: unknown) {
    if (v === null || x !== this.lastX + 1 || session !== this.lastSession) this.end()
    if (v !== null) this.cur.push({ x, v })
    this.lastX = x; this.lastSession = session
  }
  end() { if (this.cur.length > 0) this.segments.push(this.cur); this.cur = [] }
  done(): Series { this.end(); return { id: this.id, label: this.label, segments: this.segments } }
}

/**
 * `bars` are the bars drawn at the cursor (`chartModel(...).bars`); `cursor` is
 * that model's cursor. Anything past the cursor is not drawn.
 */
export function flowOverlayModel(overlay: unknown, bars: ChartBar[], cursor: number | null): FlowOverlayModel | null {
  const o = rec(overlay)
  if (o === null) return null
  const index = new Map(bars.map((b, i) => [b.closedAt, i]))
  const visible = (e: Record<string, unknown>) => cursor !== null && fin(e.knownAt) && e.knownAt <= cursor
  let unplaced = 0, tpoFallbacks = 0

  const mults = arr(o.bandMultiples).filter(fin)
  const vwap = new SeriesBuilder('VWAP', `VWAP · ${PROXY_LABEL}`)
  const bandB = new Map<number, { up: SeriesBuilder; lo: SeriesBuilder }>()
  for (const m of mults) bandB.set(m, { up: new SeriesBuilder(`VWAP+${m}`, `VWAP +${fmtMult(m)} · ${PROXY_LABEL}`), lo: new SeriesBuilder(`VWAP-${m}`, `VWAP −${fmtMult(m)} · ${PROXY_LABEL}`) })
  const cvdTick = new SeriesBuilder('CVD_TICK_RULE', `CVD TICK_RULE · ${PROXY_LABEL}`)
  const cvdLoc = new SeriesBuilder('CVD_CLOSE_LOCATION', `CVD CLOSE_LOCATION · ${PROXY_LABEL}`)

  const flows = arr(o.orderFlow).map(rec).filter((e): e is Record<string, unknown> => e !== null && e.kind === 'ORDER_FLOW_BAR' && visible(e))
  flows.sort((a, b) => (a.knownAt as number) - (b.knownAt as number))
  for (const e of flows) {
    const x = index.get(e.knownAt as number)
    if (x === undefined) { unplaced++; continue }
    const s = e.sessionDate
    vwap.push(x, fin(e.vwap) ? e.vwap : null, s)
    const bands = arr(e.bands).map(rec)
    for (const [m, b] of Array.from(bandB)) {
      const band = bands.find((q) => q !== null && q.multiple === m)
      b.up.push(x, band && fin(band.upper) ? band.upper : null, s)
      b.lo.push(x, band && fin(band.lower) ? band.lower : null, s)
    }
    const cvd = rec(e.cvd)
    cvdTick.push(x, cvd && fin(cvd.tickRule) ? cvd.tickRule : null, s)
    cvdLoc.push(x, cvd && fin(cvd.closeLocation) ? cvd.closeLocation : null, s)
  }

  const levels: FlowLevel[] = []
  for (const e of arr(o.profile).map(rec)) {
    if (e === null || !visible(e)) continue
    const at = e.knownAt as number
    const x = index.get(at)
    const add = (kind: FlowLevel['kind'], price: unknown, basis: string) => {
      if (!fin(price)) return
      if (x === undefined) { unplaced++; return }
      levels.push({ id: `${e.id}:${kind}`, kind, knownAt: at, x, price, label: `${kind.replace('_', ' ')}${basis} · ${PROXY_LABEL}` })
    }
    if (e.kind === 'SESSION_PROFILE') {
      const vol = rec(e.volume)
      const va = vol ?? rec(e.tpo)
      if (vol === null) tpoFallbacks++
      if (va === null) continue
      const basis = vol !== null ? ' (VOL)' : ' (TPO)'
      add('POC', va.poc, basis); add('VAH', va.vah, basis); add('VAL', va.val, basis)
    } else if (e.kind === 'INITIAL_BALANCE') {
      const ib = rec(e.ib)
      if (ib === null) continue
      const basis = ib.status === 'COMPLETE' ? '' : ' (INCOMPLETE)'
      add('IB_HIGH', ib.high, basis); add('IB_LOW', ib.low, basis)
    }
  }

  const price = [vwap.done()]
  for (const b of Array.from(bandB.values())) price.push(b.up.done(), b.lo.done())
  return { price, cvd: [cvdTick.done(), cvdLoc.done()], levels, unplaced, tpoFallbacks }
}
