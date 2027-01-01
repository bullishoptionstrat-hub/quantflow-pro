/**
 * VARIANT B — Sweep and Reclaim with a strict FULL-ENGULF confirmation.
 *
 * Baseline A (`sweepReclaim.ts`, `SETUP_RULES_VERSION`) triggers on the first
 * bar after the zone touch that CLOSES beyond the zone. It never asks what the
 * trigger bar looks like against the bar before it, so a small candle sitting
 * inside the previous bar's body and range triggers (external audit,
 * 2026-12-31). That is A's definition and A is not changed: it is the
 * reproducible baseline every variant is compared against.
 *
 * B is A plus one gate, evaluated at A's trigger bar against the series bar
 * immediately before it:
 *
 * - LONG: the trigger bar closes UP (c > o), its body engulfs the previous
 *   bar's body (o ≤ min(prev o, c) and c ≥ max(prev o, c)), and its range
 *   engulfs the previous bar's range (l ≤ prev l and h ≥ prev h).
 * - SHORT mirrors the body (c < o, o ≥ max, c ≤ min); the range test is the same.
 * - No previous bar → the gate cannot be measured → it FAILS. Unmeasured is
 *   never a pass here, as everywhere else in this engine.
 *
 * A trigger that fails the gate is not retried on a later bar: B withholds
 * A's idea (`NO_FULL_ENGULF`) rather than finding a different trigger, so the
 * two variants decide the SAME ideas and differ only in which they admit.
 * That is what makes the comparison B-vs-A a measure of the gate alone.
 * Ideas keep A's `ideaId` for the same reason; give each variant its own
 * attempt ledger. An idea B blocks leaves no attempt in B's ledger.
 *
 * Proposed, untuned, unmeasured — a hypothesis to test, not evidence.
 * `FULL_ENGULF_RULES_VERSION` versions this file; it is pinned separately from
 * A in `setupLookahead.test.ts`, so changing B cannot move A's pin.
 */
import { Bar, barId } from '../market/bar';
import {
  MachineInput, MachineResult, SetupBlockerCode, SetupIdea, SetupSide, SetupTransition, runSweepReclaim,
} from './sweepReclaim';
import { setupMethodVersionOf, DEFAULT_SETUP_PARAMS } from './params';
import { STRUCTURE_METHOD_VERSION } from '../structure/params';

export const FULL_ENGULF_RULES_VERSION = 'setup-variant-b-full-engulf/1';

export type VariantBlockerCode = SetupBlockerCode | 'NO_FULL_ENGULF';
export interface VariantTransition extends Omit<SetupTransition, 'reasons'> {
  reasons: { code: VariantBlockerCode; detail: string }[];
}
export interface VariantIdea extends Omit<SetupIdea, 'history'> {
  history: VariantTransition[];
}
export interface VariantResult extends Omit<MachineResult, 'ideas'> {
  /** B's own method version: the variant rule plus A's full method version. */
  methodVersion: string;
  /** A's method version, so a reader can pair B's ideas with A's. */
  baselineMethodVersion: string;
  ideas: VariantIdea[];
}

/** Whether `t` fully engulfs `p` in the trade's direction. Null reason = it does. */
export function fullEngulfFailure(t: Bar, p: Bar | undefined, side: SetupSide): string | null {
  if (p === undefined) return 'no previous bar to engulf; the gate cannot be measured';
  const top = Math.max(p.o, p.c);
  const bottom = Math.min(p.o, p.c);
  const body = side === 'LONG'
    ? t.c > t.o && t.o <= bottom && t.c >= top
    : t.c < t.o && t.o >= top && t.c <= bottom;
  const range = t.l <= p.l && t.h >= p.h;
  if (body && range) return null;
  const what = [!body ? `body ${t.o}→${t.c} does not engulf ${side === 'LONG' ? 'up over' : 'down over'} ${p.o}→${p.c}` : '',
    !range ? `range ${t.l}–${t.h} does not cover ${p.l}–${p.h}` : ''].filter(Boolean).join('; ');
  return `trigger bar ${barId(t)}: ${what}`;
}

export function runSweepReclaimFullEngulf(input: MachineInput): VariantResult {
  const a = runSweepReclaim(input);
  const index = new Map(input.bars.map((b, i) => [barId(b), i]));
  const ledger = { version: 1 as const, used: { ...a.ledger.used } };
  const ideas: VariantIdea[] = a.ideas.map((idea) => {
    const at = idea.history.findIndex((t) => t.state === 'TRIGGER_CONFIRMED');
    if (at < 0) return idea as VariantIdea;
    const trig = idea.history[at]!;
    const i = index.get(trig.bar);
    const failure = i === undefined
      ? `trigger bar ${trig.bar} is not in the series`
      : fullEngulfFailure(input.bars[i]!, i > 0 ? input.bars[i - 1] : undefined, idea.side);
    if (failure === null) return idea as VariantIdea;
    const decided = idea.history[at + 1];
    const reason = { code: 'NO_FULL_ENGULF' as const, detail: failure };
    if (decided?.state === 'BLOCKED') {
      // A already blocked it at the trigger; every failing gate is listed.
      const history = idea.history.slice(0, at + 2) as VariantTransition[];
      history[at + 1] = { ...decided, reasons: [...decided.reasons, reason] };
      return { ...idea, history };
    }
    // A admitted it: B withholds it, at the same bar, and takes back the
    // attempt A recorded — unless the caller's ledger already held it.
    if (decided?.state === 'ACTIONABLE' && !(idea.ideaId in input.ledger.used)) delete ledger.used[idea.ideaId];
    const blocked: VariantTransition = {
      state: 'BLOCKED', knownAt: trig.knownAt, bar: trig.bar, events: [], reasons: [reason],
      ...(decided?.gates ? { gates: decided.gates } : {}),
    };
    return { ...idea, history: [...(idea.history.slice(0, at + 1) as VariantTransition[]), blocked] };
  });
  return {
    methodVersion: `${FULL_ENGULF_RULES_VERSION}+${a.methodVersion}`,
    baselineMethodVersion: a.methodVersion,
    ideas,
    ledger,
  };
}

/** B's method version for the default parameters, beside A's `SETUP_METHOD_VERSION`. */
export const FULL_ENGULF_METHOD_VERSION =
  `${FULL_ENGULF_RULES_VERSION}+${setupMethodVersionOf(DEFAULT_SETUP_PARAMS, STRUCTURE_METHOD_VERSION)}`;
