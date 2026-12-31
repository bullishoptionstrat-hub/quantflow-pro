/**
 * QuantFlow Pro — durable signal history: record shapes and the store contract
 *
 * The store is an interface with two implementations (in-memory for tests and
 * for running without a database; Supabase for deployment) so that the
 * persistence *policy* — what may be written, under what identity, with what
 * timestamps — is testable without credentials, and is identical in both.
 */
import type { DecisionBasis, WriteVerdict } from './identity';
import type { RightsClass } from '../provenance/rights';

// ─── Signals ────────────────────────────────────────────────────────────────

export interface StoredLeg {
  contractSymbol: string;
  underlying: string;
  right: 'C' | 'P';
  strike: number;
  expiry: string;
  side: string;
  totalSize: number;
  totalPremium: number;
  vwap: number;
  prints: number;
  exchanges: string[];
}

export interface SignalRecord {
  /** Content hash. The identity — stable across process restarts and replays. */
  signalKey: string;
  /** Same value; carried separately so reconciliation reads unambiguously. */
  contentHash: string;
  /**
   * The engine's own id (`sig_<seq>_<ts>`). Ephemeral: the sequence restarts
   * at 1 on every boot, so it is bookkeeping, never identity. Kept to join
   * back to logs from the same process lifetime.
   */
  engineId: string;

  kind: string;
  underlying: string;
  side: string;
  totalPremium: number;
  totalSize: number;
  iso: boolean;
  score: number;
  scoreBreakdown: Record<string, number>;
  legs: StoredLeg[];
  spreadGuess?: string;

  // ── Time ──
  firstEventAt: number;
  lastEventAt: number;
  /** The measurement timestamp. See identity.computeDecisionAt. */
  decisionAt: number;
  decisionBasis: DecisionBasis;
  latencyMs: number;

  // ── Provenance ──
  source: string;
  datasetId: string;
  rightsClass: RightsClass | 'UNKNOWN_DATASET';
  /** True when any forming print came from the simulator or a replay. */
  synthetic: boolean;
  /** Wall clock at insert. Storage bookkeeping, never a measurement input. */
  recordedAt: number;
}

/** A rejected or conflicting write, kept as evidence about the pipeline. */
export interface WriteIncident {
  signalKey: string;
  incidentType: 'HISTORY_COLLISION';
  existingContentHash: string;
  incomingContentHash: string;
  detectedAt: number;
  note: string;
}

// ─── Outcomes ───────────────────────────────────────────────────────────────

export type OutcomeHorizon = 'M15' | 'H1' | 'D1' | 'EXPIRY';

export type OutcomeLabelValue =
  | 'POSITIVE'
  | 'NEGATIVE'
  | 'FLAT'
  /** Could not be graded. Reported, never dropped — see the note below. */
  | 'UNGRADED';

export interface OutcomeRecord {
  signalKey: string;
  horizon: OutcomeHorizon;
  label: OutcomeLabelValue;
  /**
   * Return of the underlying in the signal's implied direction, at the
   * horizon's endpoint, or undefined.
   *
   * Named for what `grade()` computes: `(exitMark - entryMark) / entryMark`,
   * signed by direction. It was called `excursion` until 2026-09-23, and an
   * excursion is a property of the *path* — the furthest the underlying
   * travelled between the two marks. Nothing here observes a path: two marks
   * are taken, one at each end, and everything between them is unseen. The two
   * quantities coincide only when the move is monotone, and the difference is
   * always in the flattering direction, because a maximum favourable excursion
   * is by construction at least as large as the endpoint return.
   *
   * So the name mattered more than a name usually does: the category's
   * characteristic lie is quoting a best-moment measure as though a position
   * had been held, and this field's old name asserted exactly that about
   * arithmetic that never did it.
   */
  directionalReturnAtHorizon?: number;
  /** Mark used at entry, and at the checkpoint. Absent when not observable. */
  entryMark?: number;
  exitMark?: number;
  /**
   * Which source priced each mark. Present exactly when the mark is.
   *
   * Recorded because the grader now resolves its mark from a ranked registry
   * rather than one hard-wired vendor, so "where did this price come from?"
   * stopped being answerable from the deployment's configuration alone. The two
   * can differ: a vendor can drop out between registration and a checkpoint.
   */
  entryMarkSource?: string;
  exitMarkSource?: string;
  /**
   * When each mark was true, on the vendor's clock. Present exactly when the
   * mark is.
   *
   * The horizon on this row is a *scheduling* label — when the checkpoint fell
   * due — and these two are what was actually measured between. They are
   * persisted rather than collapsed into a duration for the same reason
   * `directionalReturnAtHorizon` is named for its endpoint rather than left as
   * `excursion`: a reader months later should be able to see that an `M15` row
   * spanned nineteen minutes, not take the label's word for it.
   *
   * (This comment named `MAX_EXCURSION` as though that rule travelled on the
   * row. It does not, and never did — `labelRule: 'MAX_EXCURSION'` is set only
   * in `flow-engine/outcome/tracker.ts`, the deprecated standalone tracker that
   * nothing in `src/` imports. The production grader has no max-excursion rule
   * to name.)
   */
  entryMarkAt?: number;
  exitMarkAt?: number;
  /** When the checkpoint fell due, and when it was actually evaluated. */
  dueAt: number;
  evaluatedAt: number;
  /**
   * Why a row is UNGRADED. Required when label is UNGRADED — an ungraded
   * outcome with no stated reason is indistinguishable from a bug.
   */
  ungradedReason?: string;
  /** Append-only: a correction supersedes, it never overwrites. */
  supersedes?: string;
  revision: number;
}

// ─── Collection coverage ────────────────────────────────────────────────────

/**
 * `OBSERVED_EMPTY` and `NOT_OBSERVED` are different facts and the difference
 * is not academic. Outages cluster in volatile sessions, because rate limits
 * bite hardest when volume spikes — exactly the periods where a signal would
 * be tested hardest. Silently dropping them removes the hard cases and makes
 * any hit rate computed over the window flattering.
 */
export type GapKind =
  /** We were collecting and nothing happened. This is data. */
  | 'OBSERVED_EMPTY'
  /** We were not collecting. This is an absence of data. */
  | 'NOT_OBSERVED'
  /** Benign: the market was shut. Does not reduce coverage. */
  | 'MARKET_CLOSED';

export interface CollectionGap {
  id: string;
  kind: GapKind;
  startedAt: number;
  endedAt: number;
  /** Free text, but must be substantive — see memoryStore's guard. */
  reason: string;
  source?: string;
}

// ─── Track record ───────────────────────────────────────────────────────────

/** Below this many graded outcomes, no rate is published. */
export const MIN_PUBLISHABLE_SAMPLE = 30;

/**
 * How long each horizon nominally is, measured from `decisionAt`.
 *
 * Moved here from `grader.ts` (which re-exports it) because it stopped being
 * only the grader's business: `/api/track-record` needs it to say whether the
 * interval a row was *measured* over matches the horizon it is *filed* under.
 * `EXPIRY` has no fixed length and is absent rather than guessed.
 */
export const HORIZON_NOMINAL_MS: Record<Exclude<OutcomeHorizon, 'EXPIRY'>, number> = {
  M15: 15 * 60_000,
  H1: 60 * 60_000,
  D1: 24 * 60 * 60_000,
};

/**
 * Inclusive mark-to-mark tolerance, independent of how late a poll can run.
 * Allow one minute of entry lag and two minutes for quote and grader polls.
 * Version this policy so a reported sample says exactly which rule it used.
 */
export const M15_WINDOW = Object.freeze({
  version: 'm15-window/1',
  minMs: HORIZON_NOMINAL_MS.M15 - 60_000,
  maxMs: HORIZON_NOMINAL_MS.M15 + 2 * 60_000,
});

export function m15TimingIssue(
  entry?: number, exit?: number,
): 'unverifiable' | 'outside' | undefined {
  if (entry === undefined || exit === undefined || !Number.isFinite(entry)
    || !Number.isFinite(exit) || entry <= 0 || exit <= entry) return 'unverifiable';
  const span = exit - entry;
  return span < M15_WINDOW.minMs || span > M15_WINDOW.maxMs ? 'outside' : undefined;
}

/**
 * The horizons the grader actually writes an outcome for.
 *
 * `OutcomeHorizon` has four members; `EXPIRY` is declared but deliberately
 * never graded (see `grader.ts`). Both stores' `listUngraded` used to ask for
 * fewer than **four** live outcomes, so a signal graded at every horizon the
 * grader will ever write still counted as open — the set could never drain.
 *
 * That was inert only because nothing called `listUngraded` outside tests. It
 * stops being inert the moment startup recovery does: every fully-graded
 * signal would be re-registered on every boot, re-graded, and written again as
 * a duplicate outcome row. One list, derived from the horizons the grader
 * schedules, so the two cannot disagree.
 */
export const GRADED_HORIZONS = ['M15', 'H1', 'D1'] as const satisfies
  readonly Exclude<OutcomeHorizon, 'EXPIRY'>[];

export type GradedHorizon = (typeof GRADED_HORIZONS)[number];

/**
 * The nominal length of a horizon named by an arbitrary string, or `undefined`.
 *
 * The table keeps its narrow type, so the grader indexes it with a key the
 * compiler has checked. Callers reading a horizon out of a *row* have only a
 * string — it came from a database column or a bucket key — and widening the
 * table to `Record<string, number>` to serve them would have made
 * `HORIZON_NOMINAL_MS['nonsense']` typecheck as a `number` while returning
 * undefined. That is the shape of every defect in this repo's ledger: a type
 * promising something the value does not.
 *
 * So the widening lives here, in a return type that admits it, and the cast is
 * guarded by the `in` check that makes it sound.
 */
export function nominalHorizonMs(horizon: string): number | undefined {
  // `hasOwnProperty`, not `in`: `in` walks the prototype chain, so
  // `nominalHorizonMs('toString')` answered `Object.prototype.toString` — a
  // **function**, returned through a signature promising `number | undefined`.
  // That is the exact defect the paragraph above claims to have avoided, and it
  // was introduced by the commit that wrote the paragraph. Measured, not
  // reasoned about: 'toString', 'constructor' and 'hasOwnProperty' all came
  // back as functions, and `NaN` in a published note is where it would have
  // surfaced.
  return Object.prototype.hasOwnProperty.call(HORIZON_NOMINAL_MS, horizon)
    ? HORIZON_NOMINAL_MS[horizon as Exclude<OutcomeHorizon, 'EXPIRY'>]
    : undefined;
}

export interface TrackRecordRow {
  kind: string;
  horizon: OutcomeHorizon;
  nTotal: number;
  nGraded: number;
  nUngraded: number;
  /** Omitted entirely when the sample is too small — never rendered as 0. */
  hitRate?: number;
  /** Median of the bucket's `directionalReturnAtHorizon` values. */
  medianDirectionalReturn?: number;
  /**
   * Why the rate is absent. `INCOMPLETE_POPULATION`: the report could not show
   * it read every row the database counted under the same filter and cutoff,
   * so no rate is published from an unknown part of the record.
   */
  suppressionReason?: 'INSUFFICIENT_SAMPLE' | 'INCOMPLETE_POPULATION';
  /**
   * What this bucket's graded rows were actually measured over.
   *
   * Present whenever anything graded, including when the rate itself is
   * suppressed — the sample-size gate is about not publishing a *rate* on thin
   * evidence, not about withholding the evidence's shape.
   */
  measuredInterval?: MeasuredInterval;
  /** M15 only. Both exclusion counts are subsets of nUngraded. */
  m15Window?: typeof M15_WINDOW & { outside: number; unverifiable: number };
}

/**
 * The interval a bucket's outcomes were measured over, beside the horizon they
 * are filed under.
 *
 * The horizon schedules the checkpoint. The mark stamps measure the interval.
 * For M15 these statistics cover only observations inside the published window.
 */
export interface MeasuredInterval {
  /** Graded outcomes carrying both mark stamps. */
  n: number;
  /** Graded outcomes carrying neither, which cannot say what they measured. */
  nUndated: number;
  /**
   * Omitted when `n` is 0 — never a zero standing in for "unknown", which is
   * the rule this file states for every other optional reading.
   */
  medianMs?: number;
  minMs?: number;
  maxMs?: number;
  /** The horizon's nominal length. Absent for `EXPIRY`, which has none. */
  nominalMs?: number;
}

export interface TrackRecordReport {
  generatedAt: string;
  /** Rows computed from real, graded, forward-observed outcomes only. */
  rows: TrackRecordRow[];
  /**
   * Synthetic signals are counted here and NOWHERE else. They never enter
   * `rows`. Reporting the count rather than hiding it is deliberate: a reader
   * seeing "0 real signals, 4,812 synthetic" learns the truth about this
   * deployment immediately.
   */
  excluded: {
    synthetic: number;
    eventTimeOnlyBasis: number;
    rightsRefused: number;
  };
  minSample: number;
  notes: string[];
  /** Whether the report read the whole population it describes. */
  completeness: ReportCompleteness;
}

/**
 * What a report read, against what the database said was there.
 *
 * PostgREST caps every response at `max-rows` (Supabase ships 1,000) and says
 * nothing when it does, so a report that reads its population in one request
 * describes the first page and calls it the record. Both stores publish this
 * block; only one can actually be short. `INCOMPLETE` withholds every rate.
 */
export interface ReportCompleteness {
  status: 'COMPLETE' | 'INCOMPLETE';
  /** Rows recorded after this instant are outside the report. Null where nothing writes concurrently (the in-memory store). */
  cutoff: string | null;
  /** Signal rows the paged scan returned. */
  scanned: number;
  /** Signal rows an independent exact count reported under the same filter and cutoff. */
  counted: number;
  /** Signals left out as synthetic, event-time-only or rights-refused. */
  excluded: number;
  /** Signals in the research population the rows describe. */
  eligible: number;
  /** Live outcome rows tallied. */
  outcomes: number;
  /** Outcomes eligible for rates after any horizon-specific timing exclusions. */
  graded: number;
  /** Why the report is INCOMPLETE; absent when it is not. */
  reason?: string;
}

// ─── Store contract ─────────────────────────────────────────────────────────

export interface WriteResult {
  verdict: WriteVerdict;
  signalKey: string;
}

/** One signal's entry price, persisted when taken. See `signal_entry_marks`. */
export interface EntryMarkRecord {
  signalKey: string;
  price: number;
  source: string;
  /** When the price was true, on the vendor's clock. */
  asOf: number;
}

export interface SignalStore {
  readonly kind: 'memory' | 'supabase';

  /** Reconcile-then-write. Never overwrites differing content. */
  writeSignal(rec: SignalRecord): Promise<WriteResult>;
  getSignal(signalKey: string): Promise<SignalRecord | undefined>;
  /**
   * Real (non-synthetic) signals whose grading is not yet complete.
   *
   * `sinceMs` bounds the search to signals decided at or after that instant.
   * It is optional because the store should not invent a retention policy —
   * the caller that has one is the grader, which knows its own horizons and
   * its own lateness tolerance.
   *
   * It is not a nicety. Without it the Supabase scan reads the OLDEST rows and
   * filters afterwards, so a fully-graded prefix — which is what a long
   * history becomes, since graded signals never leave the table — pushes every
   * pending signal past the window and this returns empty. Measured: 2,000
   * graded signals ahead of 100 pending ones returned 0.
   */
  listUngraded(limit: number, sinceMs?: number): Promise<SignalRecord[]>;
  countSignals(): Promise<{ total: number; synthetic: number; real: number }>;

  writeOutcome(rec: OutcomeRecord): Promise<void>;
  listOutcomes(signalKey: string): Promise<OutcomeRecord[]>;

  /**
   * The entry price a signal is graded from, written when it is taken.
   *
   * Write-once: `EXISTS` when a mark is already stored for the signal, and the
   * stored one is kept — the first observation is the entry, and a later
   * process taking its own mark is not a correction of it.
   */
  writeEntryMark(mark: EntryMarkRecord): Promise<'WRITTEN' | 'EXISTS'>;
  getEntryMark(signalKey: string): Promise<EntryMarkRecord | undefined>;

  recordIncident(inc: WriteIncident): Promise<void>;
  listIncidents(limit: number): Promise<WriteIncident[]>;

  recordGap(gap: CollectionGap): Promise<void>;
  listGaps(sinceMs: number): Promise<CollectionGap[]>;

  trackRecord(): Promise<TrackRecordReport>;

  /**
   * A track record restricted to the signals a scanner filter selects.
   *
   * Same population rules and same arithmetic as `trackRecord` — it reuses the
   * shared tally rather than grading anything a second time — narrowed to the
   * matched signals. The return type lives in `backtest.ts` beside the filter
   * it answers.
   */
  backtest(filter: import('./backtest').ScannerFilter): Promise<import('./backtest').BacktestReport>;
}
