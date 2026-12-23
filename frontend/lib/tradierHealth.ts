/**
 * What `/api/health` says about the Tradier stream, read and nothing more.
 *
 * The backend publishes five separate facts about Tradier, each from a
 * different part of the pipeline, and until now the browser read one of them
 * (`printActivity`). With a live token in production the other four are the
 * ones that answer "is this feed actually being recorded?":
 *
 *   - `ingestion.entitlement.tradier`  what the vendor said when asked
 *   - `ingestion.tradierUniverse`      which contracts are subscribed, by rule
 *   - `ingestion.tradierCoverage`      what that rule never observes
 *   - `ingestion.tradierLive`          the validator: VALIDATED, or HELD and why
 *   - `history.recorder.heldBySource`  how many signals the hold kept out
 *
 * Every field here is the backend's own value, carried through. Nothing is
 * computed, defaulted or inferred: a field the backend did not send is `null`
 * and the page says it was not published, because "not published" and "zero"
 * are different answers (an older backend has no `tradierLive` at all, and a
 * count of 0 held signals is a fact). Fields of the wrong type are treated as
 * not published rather than coerced.
 */

export type ValidationState = 'NOT_STARTED' | 'AWAITING_DATA' | 'VALIDATED' | 'FAILING'

export interface TradierCheck {
  name: string
  pass: boolean
  observed: string
  required: string
}

export interface TradierValidation {
  state: ValidationState
  recording: 'ADMITTED' | 'HELD'
  printsSeen: number | null
  checks: TradierCheck[]
  universeProblems: string[]
  basis: string | null
}

export interface TradierUniverse {
  contracts: number | null
  builtAt: number | null
  perUnderlying: Record<string, number>
  failures: Record<string, string>
  unreadableRows: number | null
  rule: { expirationsPerUnderlying: number | null; strikeBand: number | null; maxPerUnderlying: number | null } | null
}

export interface TradierHealth {
  /** `ingestion.sources.tradier`, or null when absent. */
  state: string | null
  entitlement: { state: string; detail: string | null; checkedAt: string | null } | null
  universe: TradierUniverse | null
  coverage: { statement: string | null; problems: string[] } | null
  validation: TradierValidation | null
  activity: { accepted: number; lastAcceptedAt: string | null } | null
  /** Signals the recorder held out of the record for Tradier; null when unpublished. */
  heldSignals: number | null
}

const VALIDATION_STATES: readonly ValidationState[] = ['NOT_STARTED', 'AWAITING_DATA', 'VALIDATED', 'FAILING']

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}
function numberMap(v: unknown): Record<string, number> {
  const o = rec(v)
  const out: Record<string, number> = {}
  if (!o) return out
  for (const [k, x] of Object.entries(o)) { const n = num(x); if (n !== null) out[k] = n }
  return out
}
function stringMap(v: unknown): Record<string, string> {
  const o = rec(v)
  const out: Record<string, string> = {}
  if (!o) return out
  for (const [k, x] of Object.entries(o)) if (typeof x === 'string') out[k] = x
  return out
}

function readValidation(v: unknown): TradierValidation | null {
  const o = rec(v)
  if (!o) return null
  const state = VALIDATION_STATES.find((s) => s === o.state)
  // `recording` is the one field the banner acts on, so an unreadable one is
  // an unpublished verdict — never a guess that the feed is admitted.
  const recording = o.recording === 'ADMITTED' || o.recording === 'HELD' ? o.recording : null
  if (!state || !recording) return null
  const checks: TradierCheck[] = Array.isArray(o.checks)
    ? o.checks.flatMap((c) => {
        const r = rec(c)
        if (!r || typeof r.name !== 'string' || typeof r.pass !== 'boolean') return []
        return [{ name: r.name, pass: r.pass, observed: typeof r.observed === 'string' ? r.observed : '', required: typeof r.required === 'string' ? r.required : '' }]
      })
    : []
  return {
    state,
    recording,
    printsSeen: num(o.printsSeen),
    checks,
    universeProblems: strings(rec(o.universe)?.problems),
    basis: str(o.basis),
  }
}

function readUniverse(v: unknown): TradierUniverse | null {
  const o = rec(v)
  if (!o) return null
  const rule = rec(o.rule)
  return {
    contracts: num(o.contracts),
    builtAt: num(o.builtAt),
    perUnderlying: numberMap(o.perUnderlying),
    failures: stringMap(o.failures),
    unreadableRows: num(o.unreadableRows),
    rule: rule
      ? { expirationsPerUnderlying: num(rule.expirationsPerUnderlying), strikeBand: num(rule.strikeBand), maxPerUnderlying: num(rule.maxPerUnderlying) }
      : null,
  }
}

export function readTradierHealth(body: unknown): TradierHealth {
  const root = rec(body)
  const ing = rec(root?.ingestion)
  const ent = rec(rec(ing?.entitlement)?.tradier)
  const cov = rec(ing?.tradierCoverage)
  const act = rec(rec(ing?.printActivity)?.tradier)
  const held = rec(rec(rec(root?.history)?.recorder)?.heldBySource)
  const heldBySourcePublished = held !== null
  return {
    state: str(rec(ing?.sources)?.tradier),
    entitlement: ent && str(ent.state) ? { state: ent.state as string, detail: str(ent.detail), checkedAt: str(ent.checkedAt) } : null,
    universe: readUniverse(ing?.tradierUniverse),
    coverage: cov ? { statement: str(cov.statement), problems: strings(cov.problems) } : null,
    validation: readValidation(ing?.tradierLive),
    activity: act && num(act.accepted) !== null ? { accepted: act.accepted as number, lastAcceptedAt: str(act.lastAcceptedAt) } : null,
    // A published map without a Tradier key is a real zero: the recorder
    // counts per source and has held nothing for this one.
    heldSignals: heldBySourcePublished ? (num(held!.tradier) ?? 0) : null,
  }
}

/**
 * Whether Tradier signals are being held out of the record right now.
 *
 * The validator reports `recording: 'HELD'` even before Tradier has started —
 * there is nothing to admit yet — so a hold only means signals are being kept
 * out once the stream has started (any state but NOT_STARTED) or the recorder
 * has actually held some.
 */
export function tradierHeld(t: TradierHealth): boolean {
  const v = t.validation
  if (!v || v.recording !== 'HELD') return false
  return v.state !== 'NOT_STARTED' || (t.heldSignals ?? 0) > 0
}

/** The failing checks, by name, for a one-line reason. */
export function failingChecks(v: TradierValidation): TradierCheck[] {
  return v.checks.filter((c) => !c.pass)
}
