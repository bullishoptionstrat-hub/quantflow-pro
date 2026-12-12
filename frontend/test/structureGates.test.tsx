/**
 * Measured God's Plan gates from structure-engine events over imported bars.
 *
 * The rule this file exists for: a structure finding can only tighten a ticket.
 * It turns a trader PASS (or an unanswered gate) into a COMPUTED FAIL, and
 * nothing else. Over generated tickets, no gate ever reads PASS with the
 * context unless it read PASS without it, and the decision is never more
 * permissive.
 */
import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ANSWERED_GATES, evaluateTicket, minutesOf, visibleGates,
  type DecisionState, type PlanContext, type TicketInput,
} from '@/lib/tradeTicket'
import {
  LOOKBACK_BARS, STRUCTURE_GATE_IDS, parseStructureReport, structureContext,
  type Finding, type StructureContext, type StructureEvent, type StructureReportLike,
} from '@/lib/structureContext'
import { specFor } from '@/lib/contractSpecs'

const FIXTURE = JSON.parse(readFileSync(join(__dirname, '../../backend/test/fixtures/structureReplay.json'), 'utf8'))

const PLAN: PlanContext = { status: 'WRITTEN', date: '2026-11-09', missing: [], lossLimit: null, maxAttempts: null, windows: [], day: null }

function spyTicket(o: Partial<TicketInput> = {}): TicketInput {
  const s = specFor('SPY')!
  const base: Omit<TicketInput, 'answers'> = {
    symbol: 'SPY', spec: { tickSize: s.tickSize, tickValue: s.tickValue, unit: s.unit, micro: s.micro }, contract: '',
    side: 'LONG', setupId: 'SPY-1', model: 'TRAP_FADE', sessionProfile: 'ONEPAGER', alsoRequire: { candle23: false, cisd: false },
    narrative: { htfContext: 'a', poi: 'b', liquidityEvent: 'c', invalidation: 'd', cancelCondition: 'e', managementPlan: 'f', screenshot: 'g' },
    entry: 500, stop: 499, targets: [{ price: 504, kind: 'EXTERNAL' }],
    riskBudget: 1000, costPerUnit: 0, slippageTicks: 0, minR: 2,
    clock: { state: 'OPEN', nowMinutesEt: minutesOf('10:00'), closeMinutesEt: minutesOf('16:00') },
    plan: PLAN, ...o,
  }
  const answers: TicketInput['answers'] = {}
  for (const { def } of visibleGates({ ...base, answers: {} })) answers[def.id] = 'PASS'
  return { ...base, answers: o.answers ?? answers }
}

const MIN = 60_000
const T0 = Date.UTC(2026, 0, 5, 14, 30)
function bars(n: number, lastUp = true) {
  return Array.from({ length: n }, (_, i) => {
    const up = i === n - 1 ? lastUp : true
    return { tOpen: T0 + i * MIN, closedAt: T0 + (i + 1) * MIN, o: 100, h: 102, l: 98, c: up ? 101 : 99 }
  })
}
const ev = (kind: string, barIdx: number, extra: Record<string, unknown> = {}): StructureEvent =>
  ({ id: `${kind}:${barIdx}`, kind, knownAt: T0 + (barIdx + 1) * MIN, ...extra })

function report(events: StructureEvent[], o: Partial<StructureReportLike> = {}): StructureReportLike {
  return { symbol: 'SPY', pairSymbol: 'QQQ', bars: bars(40), events, ...o }
}
const LONG_OK = [
  ev('SWEEP_RECLAIM', 35, { side: 'LOW' }),
  ev('DISPLACEMENT', 36, { direction: 'BULL' }),
  ev('SMT_DIVERGENCE', 35, { side: 'LOW' }),
  ev('DEALING_RANGE', 30, { eq: 600 }),
  ev('FVG_FORMED', 37, { direction: 'BULLISH', fvgId: 'F1', top: 101, bottom: 100 }),
]
const ctx = (r: StructureReportLike, side: 'LONG' | 'SHORT' = 'LONG', entry: number | null = 500) => {
  const c = structureContext(r, 'SPY', side, entry)
  if (!c || !c.applicable) throw new Error('not applicable')
  return c.findings
}

describe('the rules, one at a time', () => {
  test('a clean long has no finding against any gate', () => {
    const f = ctx(report(LONG_OK))
    for (const id of STRUCTURE_GATE_IDS) expect(f[id].status, id).toBe('NO_FINDING')
  })
  test('no sweep-reclaim of a low fails the liquidity event; a high sweep does not count for a long', () => {
    const f = ctx(report([...LONG_OK.filter((e) => e.kind !== 'SWEEP_RECLAIM'), ev('SWEEP_RECLAIM', 35, { side: 'HIGH' })]))
    expect(f.liquidityEvent.status).toBe('FAIL')
  })
  test('a sweep older than the lookback window does not count', () => {
    const f = ctx(report([...LONG_OK.filter((e) => e.kind !== 'SWEEP_RECLAIM'), ev('SWEEP_RECLAIM', 40 - LOOKBACK_BARS - 2, { side: 'LOW' })]))
    expect(f.liquidityEvent.status).toBe('FAIL')
  })
  test('an event known after the last close is never read (no look-ahead)', () => {
    const f = ctx(report([...LONG_OK.filter((e) => e.kind !== 'SWEEP_RECLAIM'), ev('SWEEP_RECLAIM', 45, { side: 'LOW' })]))
    expect(f.liquidityEvent.status).toBe('FAIL')
  })
  test('displacement: wrong direction fails; only-unmeasurable stays unmeasurable', () => {
    const no = LONG_OK.filter((e) => e.kind !== 'DISPLACEMENT')
    expect(ctx(report([...no, ev('DISPLACEMENT', 36, { direction: 'BEAR' })])).displacement.status).toBe('FAIL')
    expect(ctx(report([...no, ev('DISPLACEMENT_UNMEASURABLE', 36)])).displacement.status).toBe('UNMEASURABLE')
  })
  test('SMT: no pair is unmeasurable; a high-side divergence does not count for a long', () => {
    expect(ctx(report(LONG_OK, { pairSymbol: null })).smt.status).toBe('UNMEASURABLE')
    const f = ctx(report([...LONG_OK.filter((e) => e.kind !== 'SMT_DIVERGENCE'), ev('SMT_DIVERGENCE', 35, { side: 'HIGH' })]))
    expect(f.smt.status).toBe('FAIL')
  })
  test('notMidrange: a long at EQ or above fails, below passes no finding; a short mirrors it', () => {
    expect(ctx(report(LONG_OK), 'LONG', 600).notMidrange.status).toBe('FAIL')
    expect(ctx(report(LONG_OK), 'LONG', 599.99).notMidrange.status).toBe('NO_FINDING')
    expect(ctx(report(LONG_OK), 'SHORT', 600).notMidrange.status).toBe('FAIL')
    expect(ctx(report(LONG_OK), 'SHORT', 600.01).notMidrange.status).toBe('NO_FINDING')
    expect(ctx(report(LONG_OK), 'LONG', null).notMidrange.status).toBe('UNMEASURABLE')
    expect(ctx(report(LONG_OK.filter((e) => e.kind !== 'DEALING_RANGE'))).notMidrange.status).toBe('UNMEASURABLE')
  })
  test('a dealing range older than the lookback window is still the range in force', () => {
    const r = report([...LONG_OK.filter((e) => e.kind !== 'DEALING_RANGE'), ev('DEALING_RANGE', 1, { eq: 400 })])
    expect(ctx(r, 'LONG', 500).notMidrange.status).toBe('FAIL')
  })
  test('the range in force is the latest known one', () => {
    const r = report([...LONG_OK, ev('DEALING_RANGE', 38, { eq: 400 })])
    expect(ctx(r, 'LONG', 500).notMidrange.status).toBe('FAIL')
  })
  test('confirmation reads the last closed bar', () => {
    expect(ctx(report(LONG_OK, { bars: bars(40, false) })).confirmation.status).toBe('FAIL')
    expect(ctx(report(LONG_OK, { bars: bars(40, false) }), 'SHORT', 700).confirmation.status).toBe('NO_FINDING')
    const doji = bars(40); doji[39] = { ...doji[39], c: doji[39].o }
    expect(ctx(report(LONG_OK, { bars: doji })).confirmation.status).toBe('FAIL')
  })
  test('POI: a filled, inverted or expired FVG is not open; a bearish one does not count for a long', () => {
    for (const end of ['FVG_FILLED', 'FVG_INVERTED', 'FVG_EXPIRED']) {
      expect(ctx(report([...LONG_OK, ev(end, 38, { fvgId: 'F1' })])).poiQuality.status, end).toBe('FAIL')
    }
    const noF = LONG_OK.filter((e) => e.kind !== 'FVG_FORMED')
    expect(ctx(report([...noF, ev('FVG_FORMED', 37, { direction: 'BEARISH', fvgId: 'F2' })])).poiQuality.status).toBe('FAIL')
  })
})

describe('applicability', () => {
  test('another symbol, no direction, or no report: nothing is measured', () => {
    expect(structureContext(report(LONG_OK), 'QQQ', 'LONG', 1)).toMatchObject({ applicable: false })
    expect(structureContext(report(LONG_OK), 'SPY', null, 1)).toMatchObject({ applicable: false })
    expect(structureContext(null, 'SPY', 'LONG', 1)).toBeNull()
    const t = spyTicket()
    expect(evaluateTicket({ ...t, structure: structureContext(report([]), 'QQQ', 'LONG', 500) })).toEqual(evaluateTicket(t))
  })
  test('parses the recorded engine report and refuses non-reports', () => {
    const r = parseStructureReport(FIXTURE)
    expect(typeof r).not.toBe('string')
    expect(parseStructureReport({})).toMatch(/Not a structure report/)
    expect(parseStructureReport({ symbol: 'SPY', bars: [{ tOpen: 1 }], events: [] })).toMatch(/finite candle/)
    const c = structureContext(r as StructureReportLike, 'SPY', 'LONG', 590)
    expect(c?.applicable).toBe(true)
  })
})

describe('wiring into the ticket', () => {
  test('a FAIL finding turns a trader PASS into a COMPUTED FAIL that blocks', () => {
    const t = spyTicket()
    expect(evaluateTicket(t).state).toBe('APPROVED_TRADE')
    const r = evaluateTicket({ ...t, structure: structureContext(report(LONG_OK.filter((e) => e.kind !== 'DISPLACEMENT')), 'SPY', 'LONG', 500) })
    const g = r.gates.find((x) => x.id === 'displacement')!
    expect(g).toMatchObject({ status: 'FAIL', source: 'COMPUTED' })
    expect(r.state).toBe('BLOCKED')
    expect(r.blockers.map((b) => b.code)).toContain('NO_DISPLACEMENT')
  })
  test('a clean context changes no status and shows its evidence', () => {
    const t = spyTicket()
    const r = evaluateTicket({ ...t, structure: structureContext(report(LONG_OK), 'SPY', 'LONG', 500) })
    expect(r.state).toBe('APPROVED_TRADE')
    expect(r.gates.find((x) => x.id === 'liquidityEvent')!.measured).toMatch(/Sweep-reclaim/)
  })
  test('a clean context does not pass an unanswered gate', () => {
    const t = spyTicket()
    const answers = { ...t.answers }; delete answers.displacement
    const r = evaluateTicket({ ...t, answers, structure: structureContext(report(LONG_OK), 'SPY', 'LONG', 500) })
    expect(r.gates.find((x) => x.id === 'displacement')!.status).toBe('UNANSWERED')
    expect(r.state).toBe('WAIT_FOR_TRIGGER')
  })
})

// --- the property: over generated tickets, no gate is ever loosened ---------

function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) }
const RANK: Record<DecisionState, number> = { APPROVED_TRADE: 4, WAIT_FOR_TRIGGER: 3, NO_TRADE: 2, NEUTRAL: 1, BLOCKED: 0 }

describe('tighten-only, over generated tickets', () => {
  test('600 tickets × random findings: no PASS appears, no decision loosens, no blocker is lost', () => {
    const r = rng(7)
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
    for (let i = 0; i < 600; i++) {
      const side = pick(['LONG', 'SHORT', null] as const)
      const t = spyTicket({ side, entry: pick([500, 499.5, null]) })
      const answers: TicketInput['answers'] = {}
      for (const d of ANSWERED_GATES) { const a = pick(['PASS', 'PASS', 'FAIL', undefined] as const); if (a) answers[d.id] = a }
      const findings = {} as Record<(typeof STRUCTURE_GATE_IDS)[number], Finding>
      for (const id of STRUCTURE_GATE_IDS) findings[id] = { status: pick(['FAIL', 'NO_FINDING', 'UNMEASURABLE'] as const), evidence: 'x' }
      const sc: StructureContext = { applicable: true, version: 'v', symbol: 'SPY', asOf: 0, findings }
      const without = evaluateTicket({ ...t, answers })
      const withSc = evaluateTicket({ ...t, answers, structure: sc })
      for (const g of withSc.gates) {
        const before = without.gates.find((x) => x.id === g.id)!
        if (g.status === 'PASS') expect(before.status, `${i} ${g.id}`).toBe('PASS')
        if (before.status === 'FAIL') expect(g.status, `${i} ${g.id}`).toBe('FAIL')
      }
      expect(RANK[withSc.state], `${i}`).toBeLessThanOrEqual(RANK[without.state])
      for (const b of without.blockers) expect(withSc.blockers.map((x) => x.code), `${i}`).toContain(b.code)
    }
  })
})
