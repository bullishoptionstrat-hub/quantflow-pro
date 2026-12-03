/**
 * DAILY LOCK — the trade ticket's daily-lock rule (`frontend/lib/tradeTicket.ts`
 * `dailyLockReasons`) as a pre-trade check the paper OMS can run.
 *
 * The rule, unchanged from the ticket: the day locks when losing trades reach
 * `STOP_OUT_LOCK`, when the day's realized loss reaches the written loss limit
 * (`>=`), or when attempts reach the written maximum (`>=`). A limit that is
 * not written (null) adds no check, as on the ticket. The backend cannot import
 * the frontend, so `test/omsDailyLock.test.ts` holds the constant and the
 * comparisons to the ticket's source.
 *
 * Two things the OMS adds, and both only tighten:
 * - an unknown day (the caller cannot say what today holds) refuses every
 *   entry, because an unmeasured lock is not an open one;
 * - an unknown realized loss refuses entries while a loss limit is written.
 * Exits are never refused: a check that kept a position open would loosen risk.
 */
import type { OrderRequest, RiskCheck } from './paperOms';

export const STOP_OUT_LOCK = 2;

export interface DayState {
  /** Losing trades decided today. */
  stopOuts: number;
  /** Realized loss today as a positive amount; null when it cannot be measured. */
  realizedLoss: number | null;
  /** Entries taken today. */
  attempts: number;
}

export interface DailyLimits {
  lossLimit: number | null;
  maxAttempts: number | null;
}

export function dailyLockReasons(day: DayState | null, limits: DailyLimits): string[] {
  if (day === null) return ['DAILY_LOCK: today\'s trades cannot be measured, so the lock is not known to be clear'];
  const out: string[] = [];
  if (day.stopOuts >= STOP_OUT_LOCK) out.push(`DAILY_LOCK: ${day.stopOuts} losing trades today; ${STOP_OUT_LOCK} stop-outs lock the day`);
  if (limits.lossLimit !== null) {
    if (day.realizedLoss === null) out.push('DAILY_LOCK: a loss limit is written and today\'s realized loss cannot be measured');
    else if (day.realizedLoss >= limits.lossLimit) out.push(`DAILY_LOCK: realized loss ${day.realizedLoss} reaches the written limit ${limits.lossLimit}`);
  }
  if (limits.maxAttempts !== null && day.attempts >= limits.maxAttempts) {
    out.push(`DAILY_LOCK: ${day.attempts} attempts today reach the written maximum ${limits.maxAttempts}`);
  }
  return out;
}

/**
 * A RiskCheck refusing entries while the day is locked. `isEntry` says which
 * orders open risk; every other order passes this check untouched.
 */
export function dailyLockRiskCheck(
  dayAt: (at: number) => DayState | null,
  limits: DailyLimits,
  isEntry: (req: OrderRequest) => boolean,
): RiskCheck {
  return (req, at) => (isEntry(req) ? dailyLockReasons(dayAt(at), limits) : []);
}
