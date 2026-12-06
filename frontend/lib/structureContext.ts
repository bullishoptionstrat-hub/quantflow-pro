/**
 * Measured God's Plan gates, from the structure engine's events over bars the
 * trader imported (the report `/structure` produces).
 *
 * TIGHTEN-ONLY. A finding here can only turn a gate the trader answered into
 * a COMPUTED FAIL. It never passes a gate: "the engine saw a sweep-reclaim"
 * is not evidence the trade is good, and every rule below is an untuned,
 * versioned hypothesis with no measured predictive value. When the engine
 * finds nothing against a gate, the trader's answer stands and the evidence
 * is shown beside it.
 *
 * Every finding reads only events whose `knownAt` is at or before `asOf`, the
 * close of the report's last bar, so nothing here can look past the data.
 *
 * Rules (STRUCTURE_GATES_VERSION):
 * - liquidityEvent: a SWEEP_RECLAIM of a LOW (long) / HIGH (short) known in
 *   the last LOOKBACK_BARS bars. None: FAIL.
 * - displacement: a DISPLACEMENT BULL (long) / BEAR (short) in the window.
 *   None, and no DISPLACEMENT_UNMEASURABLE in the window: FAIL. Only
 *   unmeasurable: UNMEASURABLE (the trader's answer stands).
 * - smt: an SMT_DIVERGENCE on side LOW (long) / HIGH (short) in the window.
 *   Not computed without a pair, so UNMEASURABLE then.
 * - notMidrange: the DEALING_RANGE in force at asOf against the ticket's
 *   entry. A long at or above EQ, or a short at or below EQ: FAIL.
 * - confirmation: the last closed bar. A long whose last bar did not close
 *   above its open, or a short whose did not close below: FAIL.
 * - poiQuality: an FVG in the trade's direction formed and not yet filled,
 *   inverted or expired at asOf. None: FAIL.
 */
import type { Side } from './riskSize'

export const STRUCTURE_GATES_VERSION = 'structure-gates/1'
/** Untuned. How many bars back an event still counts as "recent". */
export const LOOKBACK_BARS = 30

export type StructureGateId = 'liquidityEvent' | 'displacement' | 'smt' | 'notMidrange' | 'confirmation' | 'poiQuality'
export const STRUCTURE_GATE_IDS: readonly StructureGateId[] = ['liquidityEvent', 'displacement', 'smt', 'notMidrange', 'confirmation', 'poiQuality']

export type FindingStatus = 'FAIL' | 'NO_FINDING' | 'UNMEASURABLE'
export interface Finding { status: FindingStatus; evidence: string }

export interface StructureBar { tOpen: number; closedAt: number; o: number; h: number; l: number; c: number }
export interface StructureEvent { id: string; kind: string; knownAt: number; [k: string]: unknown }
export interface StructureReportLike {
  symbol: string
  pairSymbol?: string | null
  bars: StructureBar[]
  events: StructureEvent[]
  methodVersion?: string
}

export type StructureContext =
  | { applicable: false; reason: string }
  | { applicable: true; version: string; symbol: string; asOf: number; findings: Record<StructureGateId, Finding> }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Reads an unknown value as a structure report, or says why it is not one. */
export function parseStructureReport(raw: unknown): StructureReportLike | string {
  const r = (raw && typeof raw === 'object' && 'report' in (raw as object)) ? (raw as { report: unknown }).report : raw
  if (!r || typeof r !== 'object') return 'Not a structure report: expected an object.'
  const o = r as Record<string, unknown>
  if (typeof o.symbol !== 'string' || o.symbol === '') return 'Not a structure report: no symbol.'
  if (!Array.isArray(o.bars) || !Array.isArray(o.events)) return 'Not a structure report: bars or events missing.'
  const bars: StructureBar[] = []
  for (const b of o.bars) {
    const x = b as Record<string, unknown>
    const vals = [x?.tOpen, x?.closedAt, x?.o, x?.h, x?.l, x?.c].map(num)
    if (vals.some((v) => v === null)) return 'Not a structure report: a bar is not a finite candle.'
    bars.push({ tOpen: vals[0]!, closedAt: vals[1]!, o: vals[2]!, h: vals[3]!, l: vals[4]!, c: vals[5]! })
  }
  const events: StructureEvent[] = []
  for (const e of o.events) {
    const x = e as Record<string, unknown>
    if (typeof x?.id !== 'string' || typeof x?.kind !== 'string' || num(x?.knownAt) === null) return 'Not a structure report: an event has no id, kind or knownAt.'
    events.push(x as StructureEvent)
  }
  return { symbol: o.symbol, pairSymbol: typeof o.pairSymbol === 'string' ? o.pairSymbol : null, bars, events, methodVersion: typeof o.methodVersion === 'string' ? o.methodVersion : undefined }
}

const et = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' ET'

/**
 * The context for one ticket. `entry` is the ticket's entry, or null when
 * none is written (notMidrange then cannot be measured).
 */
export function structureContext(report: StructureReportLike | null, ticketSymbol: string, side: Side | null, entry: number | null): StructureContext | null {
  if (!report) return null
  if (side === null) return { applicable: false, reason: 'Choose a direction to measure structure gates.' }
  if (ticketSymbol.trim().toUpperCase() !== report.symbol.trim().toUpperCase()) {
    return { applicable: false, reason: `The imported bars are ${report.symbol}; this ticket is ${ticketSymbol || 'no instrument'}. Nothing is measured across symbols.` }
  }
  if (report.bars.length === 0) return { applicable: false, reason: 'The imported report has no bars.' }
  const bars = [...report.bars].sort((a, b) => a.closedAt - b.closedAt)
  const asOf = bars[bars.length - 1].closedAt
  const windowStart = bars[Math.max(0, bars.length - LOOKBACK_BARS)].closedAt
  const known = report.events.filter((e) => e.knownAt <= asOf)
  const recent = known.filter((e) => e.knownAt >= windowStart)
  const long = side === 'LONG'
  const span = `the last ${Math.min(LOOKBACK_BARS, bars.length)} bars (${et(windowStart)} – ${et(asOf)})`
  const latest = (xs: StructureEvent[]) => xs.reduce<StructureEvent | null>((a, e) => (a === null || e.knownAt >= a.knownAt ? e : a), null)

  const findings = {} as Record<StructureGateId, Finding>

  // Liquidity event: sweep-reclaim on the side the trade fades.
  const sweeps = recent.filter((e) => e.kind === 'SWEEP_RECLAIM' && e.side === (long ? 'LOW' : 'HIGH'))
  const sw = latest(sweeps)
  findings.liquidityEvent = sw
    ? { status: 'NO_FINDING', evidence: `Sweep-reclaim of a ${String(sw.side).toLowerCase()} known ${et(sw.knownAt)} (${sw.id}).` }
    : { status: 'FAIL', evidence: `No sweep-reclaim of a ${long ? 'low' : 'high'} in ${span}.` }

  // Displacement.
  const disp = latest(recent.filter((e) => e.kind === 'DISPLACEMENT' && e.direction === (long ? 'BULL' : 'BEAR')))
  const dispUnmeasurable = recent.some((e) => e.kind === 'DISPLACEMENT_UNMEASURABLE')
  findings.displacement = disp
    ? { status: 'NO_FINDING', evidence: `${long ? 'Bullish' : 'Bearish'} displacement known ${et(disp.knownAt)} (${disp.id}).` }
    : dispUnmeasurable
      ? { status: 'UNMEASURABLE', evidence: `Displacement could not be measured on some bars in ${span}.` }
      : { status: 'FAIL', evidence: `No ${long ? 'bullish' : 'bearish'} displacement in ${span}.` }

  // SMT.
  if (!report.pairSymbol) {
    findings.smt = { status: 'UNMEASURABLE', evidence: 'No pair symbol was imported, so SMT was not computed.' }
  } else {
    const smt = latest(recent.filter((e) => e.kind === 'SMT_DIVERGENCE' && e.side === (long ? 'LOW' : 'HIGH')))
    findings.smt = smt
      ? { status: 'NO_FINDING', evidence: `SMT divergence on the ${String(smt.side).toLowerCase()}s against ${report.pairSymbol}, known ${et(smt.knownAt)}.` }
      : { status: 'FAIL', evidence: `No ${long ? 'low-side' : 'high-side'} SMT divergence against ${report.pairSymbol} in ${span}.` }
  }

  // Not midrange: the range in force at asOf.
  const range = latest(known.filter((e) => e.kind === 'DEALING_RANGE'))
  const eq = range ? num(range.eq) : null
  if (eq === null) findings.notMidrange = { status: 'UNMEASURABLE', evidence: 'No dealing range is known at the last bar.' }
  else if (entry === null || !Number.isFinite(entry)) findings.notMidrange = { status: 'UNMEASURABLE', evidence: `Dealing range EQ ${eq}; enter the entry to measure it.` }
  else if (long ? entry >= eq : entry <= eq) findings.notMidrange = { status: 'FAIL', evidence: `Entry ${entry} is ${long ? 'at or above' : 'at or below'} the dealing range EQ ${eq} (${range!.id}): a ${long ? 'long' : 'short'} from ${long ? 'premium' : 'discount'}.` }
  else findings.notMidrange = { status: 'NO_FINDING', evidence: `Entry ${entry} is in ${long ? 'discount, below' : 'premium, above'} EQ ${eq}.` }

  // Confirmation candle: the last closed bar.
  const last = bars[bars.length - 1]
  const confirms = long ? last.c > last.o : last.c < last.o
  findings.confirmation = confirms
    ? { status: 'NO_FINDING', evidence: `Last bar (${et(last.closedAt)}) closed ${long ? 'up' : 'down'}: ${last.o} → ${last.c}.` }
    : { status: 'FAIL', evidence: `Last bar (${et(last.closedAt)}) did not close ${long ? 'up' : 'down'}: ${last.o} → ${last.c}.` }

  // POI: an open FVG in the trade's direction.
  const dir = long ? 'BULLISH' : 'BEARISH'
  const ended = new Set(known.filter((e) => e.kind === 'FVG_FILLED' || e.kind === 'FVG_INVERTED' || e.kind === 'FVG_EXPIRED').map((e) => String(e.fvgId)))
  const open = latest(known.filter((e) => e.kind === 'FVG_FORMED' && e.direction === dir && !ended.has(String(e.fvgId))))
  findings.poiQuality = open
    ? { status: 'NO_FINDING', evidence: `Open ${dir.toLowerCase()} FVG ${open.bottom}–${open.top}, formed ${et(open.knownAt)}.` }
    : { status: 'FAIL', evidence: `No ${dir.toLowerCase()} FVG is open at the last bar.` }

  return { applicable: true, version: STRUCTURE_GATES_VERSION, symbol: report.symbol, asOf, findings }
}
