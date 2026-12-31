/**
 * QuantFlow Pro — Supabase-backed signal store
 *
 * Mirrors `InMemorySignalStore`'s policy against a real database. The policy
 * is also expressed as constraints in
 * `supabase/migrations/20260829120000_signal_history.sql`, so a write that
 * slips past this file still cannot corrupt the record.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { HISTORY_COLLISION_NOTE, reconcileWrite } from './identity';
import {
  emptyTally, tallyOutcome, tallyToRows, reportNotes, completenessOf, withholdIfIncomplete,
  type OutcomeTally,
} from './trackRecordRows';
import {
  assembleBacktest, matchesScanner,
  type BacktestReport, type MatchedSignal, type ScannerFilter,
} from './backtest';
import {
  GRADED_HORIZONS,
  MIN_PUBLISHABLE_SAMPLE,
  type CollectionGap,
  type EntryMarkRecord,
  type OutcomeRecord,
  type SignalRecord,
  type SignalStore,
  type TrackRecordReport,
  type TrackRecordRow,
  type WriteIncident,
  type WriteResult,
} from './types';

const T_SIGNALS = 'signal_history';
const T_OUTCOMES = 'signal_outcomes';
const T_INCIDENTS = 'signal_write_incidents';
const T_GAPS = 'collection_gaps';
const T_ENTRY = 'signal_entry_marks';

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);

/**
 * A `numeric` column, which PostgREST serializes as a **JSON string**.
 *
 * Postgres `numeric` is arbitrary-precision and a JSON number is a float64, so
 * PostgREST sends `"0.023"` rather than `0.023` to avoid deciding for you what
 * to round. `toRecord` has always known this — `Number(d.total_premium)`,
 * `Number(d.total_size)`, `Number(d.score)` — and the outcome read path did
 * not: `directional_return_at_horizon` (then `excursion`), `entry_mark` and
 * `exit_mark` came back as strings through
 * a type declaring `number`.
 *
 * It surfaced when `trackRecord`'s return handling moved into the shared
 * tally, which gates on `typeof === 'number'`. The old inline copy coerced with
 * `Number(o.excursion)`; the refactor dropped the coercion, so every
 * Supabase-backed row would have published a `hitRate` with its median return
 * silently missing. The gate did not create the defect, it *revealed* it —
 * three sibling fields had been strings-as-numbers all along, and nothing had
 * ever compared one against a number.
 *
 * Empty string is `undefined`, not `Number('') === 0`: a blank is not a zero,
 * which is the rule this repo states everywhere else.
 */
const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string' && v.trim() === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Splits a key list into `in.(…)` filters short enough to survive the trip.
 *
 * PostgREST builds the filter into the URL **and echoes the whole URL back**
 * in a `Content-Location` response header, percent-encoded. Measured against
 * PostgREST 12.2.3 through a local stack (`npm run test:pg`): 200 signal keys
 * answer 200; 250 come back with a response header Node's `fetch` refuses to
 * parse (`UND_ERR_HEADERS_OVERFLOW` — its ceiling is 16 KB); 2,000 are
 * refused by the server outright with `400 Bad Request`. A 64-hex key is 67
 * bytes once its comma is encoded, so the client fails at about 240 keys.
 *
 * The chunk size used to be a count — 500 in `trackRecord` and `backtest`,
 * and **no chunking at all** in `listUngraded`, which `recover()` calls with a
 * limit of 500 and so put up to 2,000 keys in one URL. Every one of those
 * paths therefore failed against a real server once the population passed a
 * couple of hundred signals: the track record at about the size where its
 * rates first become publishable, and recovery on any busy day.
 *
 * So the budget is in **bytes**, encoded, and set at 6 KB rather than near
 * the 16 KB that was measured: the client limit is not the only one. Supabase
 * fronts PostgREST with a gateway whose request-line limit has not been
 * measured from here, and nginx's default buffer for one is 8 KB, so the
 * budget stays under the smallest limit that is plausible rather than the
 * largest one observed.
 */
const IN_LIST_BUDGET_BYTES = 6_000;

/**
 * Rows asked for per page. Asked for, not received: PostgREST's `max-rows`
 * can return fewer, and every scan here keeps going until a page is EMPTY.
 */
const SCAN_PAGE_ROWS = 1_000;

export function inListChunks(keys: readonly string[], budget = IN_LIST_BUDGET_BYTES): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let bytes = 0;
  for (const k of keys) {
    // The key plus its encoded separator, which is what the URL carries.
    const cost = encodeURIComponent(k).length + 3;
    if (cur.length > 0 && bytes + cost > budget) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(k);
    bytes += cost;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export class SupabaseSignalStore implements SignalStore {
  readonly kind = 'supabase' as const;

  constructor(private readonly db: SupabaseClient) {}

  async writeSignal(rec: SignalRecord): Promise<WriteResult> {
    const existing = await this.getSignal(rec.signalKey);
    const verdict = reconcileWrite(existing, rec);

    if (verdict === 'HISTORY_COLLISION') {
      await this.recordIncident({
        signalKey: rec.signalKey,
        incidentType: 'HISTORY_COLLISION',
        existingContentHash: existing!.contentHash,
        incomingContentHash: rec.contentHash,
        detectedAt: Date.now(),
        note: HISTORY_COLLISION_NOTE,
      });
      return { verdict, signalKey: rec.signalKey };
    }

    if (verdict === 'IDEMPOTENT_REPLAY') {
      return { verdict, signalKey: rec.signalKey };
    }

    const { error } = await this.db.from(T_SIGNALS).insert(toRow(rec));
    if (error) {
      // 23505 = unique violation: another writer inserted between our read and
      // our write. Re-reconcile against what actually landed rather than
      // assuming our row won.
      if (error.code === '23505') {
        const now = await this.getSignal(rec.signalKey);
        const second = reconcileWrite(now, rec);
        if (second === 'HISTORY_COLLISION') {
          await this.recordIncident({
            signalKey: rec.signalKey,
            incidentType: 'HISTORY_COLLISION',
            existingContentHash: now?.contentHash ?? '(unreadable)',
            incomingContentHash: rec.contentHash,
            detectedAt: Date.now(),
            note: 'Concurrent insert on the same key with different content.',
          });
        }
        return { verdict: second, signalKey: rec.signalKey };
      }
      throw new Error(`signal_history insert failed: ${error.message}`);
    }
    return { verdict: 'INSERT', signalKey: rec.signalKey };
  }

  async getSignal(signalKey: string): Promise<SignalRecord | undefined> {
    const { data, error } = await this.db
      .from(T_SIGNALS).select('*').eq('signal_key', signalKey).maybeSingle();
    if (error) throw new Error(`signal_history read failed: ${error.message}`);
    return data ? fromRow(data) : undefined;
  }

  async listUngraded(limit: number, sinceMs?: number): Promise<SignalRecord[]> {
    // Signals with fewer than the full set of live outcomes, within the window.
    //
    // `sinceMs` keeps the scan proportional to recent history: a graded
    // signal never leaves the table, so without it every boot would read the
    // whole record to find the last hour's pending checkpoints.
    //
    // The window is read IN FULL, page by page. It used to be one request for
    // the oldest `limit * 4` rows, filtered afterwards — and PostgREST caps a
    // request at `max-rows` (1,000 on Supabase) without saying so. A day with
    // more than a page of fully graded signals ahead of the pending ones
    // returned none of them, which is the silent loss recovery exists to end
    // (external audit, 2026-12-31). Only the ungraded rows of each page are
    // kept, so memory is proportional to what is pending, not to the window.
    const shape = (q: any) => {
      let r = q.eq('synthetic', false);
      if (sinceMs !== undefined) r = r.gte('decision_at', iso(sinceMs));
      return r;
    };
    const open: SignalRecord[] = [];
    await this.scanSignals<{ signal_key: string } & Record<string, any>>('*', shape, async (page) => {
      const counts = new Map<string, number>();
      for (const o of await this.readOutcomes(page.map((r) => r.signal_key), 'signal_key')) {
        counts.set(o.signal_key, (counts.get(o.signal_key) ?? 0) + 1);
      }
      // `< GRADED_HORIZONS.length`, not `< 4`: `EXPIRY` is in the union and is
      // never graded, so counting against the union's size meant this filter
      // could never exclude anything.
      for (const r of page) {
        if ((counts.get(r.signal_key) ?? 0) < GRADED_HORIZONS.length) open.push(fromRow(r));
      }
    });
    // Ascending by decision time: the signals nearest their lateness bound
    // are the ones a restart can still grade, so they get the limit first.
    open.sort((a, b) => a.decisionAt - b.decisionAt || (a.signalKey < b.signalKey ? -1 : 1));
    return open.slice(0, limit);
  }

  async countSignals() {
    const total = await this.count(T_SIGNALS, (q) => q);
    const synthetic = await this.count(T_SIGNALS, (q) => q.eq('synthetic', true));
    return { total, synthetic, real: total - synthetic };
  }

  async writeOutcome(rec: OutcomeRecord): Promise<void> {
    if (rec.label === 'UNGRADED' && !rec.ungradedReason?.trim()) {
      throw new Error(
        `Outcome for ${rec.signalKey}/${rec.horizon} is UNGRADED with no reason.`,
      );
    }
    // A correction is refused here, by name, rather than left to fail as a
    // unique violation. The memory store implements supersession and this one
    // never has: it does not write `supersedes`, and retiring the live row and
    // inserting its replacement are two requests that PostgREST cannot make
    // atomic, so a failure between them would leave the horizon with no live
    // outcome at all. Nothing in `src/` writes a correction today, so this
    // closes no live path — it stops a test against the memory store from
    // standing as evidence that corrections work in production.
    if (rec.supersedes !== undefined) {
      throw new Error(
        `Outcome ${rec.signalKey}/${rec.horizon} is a correction (supersedes ${rec.supersedes}), ` +
        'and this store does not implement supersession. Corrections need a single-transaction ' +
        'path (an RPC) that does not exist yet.',
      );
    }
    const { error } = await this.db.from(T_OUTCOMES).insert({
      signal_key: rec.signalKey,
      horizon: rec.horizon,
      label: rec.label,
      directional_return_at_horizon: rec.directionalReturnAtHorizon ?? null,
      entry_mark: rec.entryMark ?? null,
      exit_mark: rec.exitMark ?? null,
      // Null, not a sentinel string, when the mark is absent. The table's
      // CHECK holds the pairing: a mark without a source is not recordable.
      entry_mark_source: rec.entryMarkSource ?? null,
      exit_mark_source: rec.exitMarkSource ?? null,
      // `iso`/`ms`, not the raw epoch: these are `timestamptz` like every other
      // instant in this schema, and a bare number would round-trip as a string
      // the reader has to guess the unit of.
      entry_mark_at: rec.entryMarkAt === undefined ? null : iso(rec.entryMarkAt),
      exit_mark_at: rec.exitMarkAt === undefined ? null : iso(rec.exitMarkAt),
      due_at: iso(rec.dueAt),
      evaluated_at: iso(rec.evaluatedAt),
      ungraded_reason: rec.ungradedReason ?? null,
      revision: rec.revision,
    });
    // The partial unique index is the real guard: it rejects a second live row
    // for the same (signal, horizon) even if this process raced with itself.
    if (error) throw new Error(`signal_outcomes insert failed: ${error.message}`);
  }

  async writeEntryMark(mark: EntryMarkRecord): Promise<'WRITTEN' | 'EXISTS'> {
    const { error } = await this.db.from(T_ENTRY).insert({
      signal_key: mark.signalKey,
      entry_mark: mark.price,
      mark_source: mark.source,
      mark_at: iso(mark.asOf),
    });
    // 23505: a mark is already stored. The first observation is the entry, so
    // the stored row is kept and this is reported rather than overwritten.
    if (error?.code === '23505') return 'EXISTS';
    if (error) throw new Error(`signal_entry_marks insert failed: ${error.message}`);
    return 'WRITTEN';
  }

  async getEntryMark(signalKey: string): Promise<EntryMarkRecord | undefined> {
    const { data, error } = await this.db
      .from(T_ENTRY).select('*').eq('signal_key', signalKey).maybeSingle();
    if (error) throw new Error(`signal_entry_marks read failed: ${error.message}`);
    if (!data) return undefined;
    // `numeric` arrives as a string; see `num`.
    const price = num(data.entry_mark);
    if (price === undefined) return undefined;
    return { signalKey: data.signal_key, price, source: data.mark_source, asOf: ms(data.mark_at) };
  }

  async listOutcomes(signalKey: string): Promise<OutcomeRecord[]> {
    const { data, error } = await this.db
      .from(T_OUTCOMES).select('*').eq('signal_key', signalKey)
      .order('revision', { ascending: true });
    if (error) throw new Error(`signal_outcomes read failed: ${error.message}`);
    return (data ?? []).map((r): OutcomeRecord => ({
      signalKey: r.signal_key,
      horizon: r.horizon,
      label: r.label,
      directionalReturnAtHorizon: num(r.directional_return_at_horizon),
      entryMark: num(r.entry_mark),
      exitMark: num(r.exit_mark),
      entryMarkSource: r.entry_mark_source ?? undefined,
      exitMarkSource: r.exit_mark_source ?? undefined,
      entryMarkAt: r.entry_mark_at ? ms(r.entry_mark_at) : undefined,
      exitMarkAt: r.exit_mark_at ? ms(r.exit_mark_at) : undefined,
      dueAt: ms(r.due_at),
      evaluatedAt: ms(r.evaluated_at),
      ungradedReason: r.ungraded_reason ?? undefined,
      revision: r.revision,
    }));
  }

  async recordIncident(inc: WriteIncident): Promise<void> {
    const { error } = await this.db.from(T_INCIDENTS).insert({
      signal_key: inc.signalKey,
      incident_type: inc.incidentType,
      existing_content_hash: inc.existingContentHash,
      incoming_content_hash: inc.incomingContentHash,
      detected_at: iso(inc.detectedAt),
      note: inc.note,
    });
    if (error) throw new Error(`signal_write_incidents insert failed: ${error.message}`);
  }

  async listIncidents(limit: number): Promise<WriteIncident[]> {
    const { data, error } = await this.db
      .from(T_INCIDENTS).select('*')
      .order('detected_at', { ascending: false }).limit(limit);
    if (error) throw new Error(`signal_write_incidents read failed: ${error.message}`);
    return (data ?? []).map((r): WriteIncident => ({
      signalKey: r.signal_key,
      incidentType: r.incident_type,
      existingContentHash: r.existing_content_hash,
      incomingContentHash: r.incoming_content_hash,
      detectedAt: ms(r.detected_at),
      note: r.note,
    }));
  }

  async recordGap(gap: CollectionGap): Promise<void> {
    const { error } = await this.db.from(T_GAPS).upsert({
      id: gap.id,
      kind: gap.kind,
      started_at: iso(gap.startedAt),
      ended_at: iso(gap.endedAt),
      reason: gap.reason,
      source: gap.source ?? null,
    });
    if (error) throw new Error(`collection_gaps upsert failed: ${error.message}`);
  }

  async listGaps(sinceMs: number): Promise<CollectionGap[]> {
    const { data, error } = await this.db
      .from(T_GAPS).select('*').gte('ended_at', iso(sinceMs))
      .order('started_at', { ascending: false });
    if (error) throw new Error(`collection_gaps read failed: ${error.message}`);
    return (data ?? []).map((r): CollectionGap => ({
      id: r.id,
      kind: r.kind,
      startedAt: ms(r.started_at),
      endedAt: ms(r.ended_at),
      reason: r.reason,
      source: r.source ?? undefined,
    }));
  }

  async trackRecord(): Promise<TrackRecordReport> {
    // One cutoff for every read below: the counts, the scan and the
    // reconciliation all describe the rows recorded by this instant.
    const cutoff = new Date().toISOString();
    const bounded = (q: any) => q.lte('recorded_at', cutoff);
    const excluded = {
      synthetic: await this.count(T_SIGNALS, (q) => bounded(q).eq('synthetic', true)),
      eventTimeOnlyBasis: await this.count(T_SIGNALS, (q) =>
        bounded(q).eq('synthetic', false).eq('decision_basis', 'EVENT_TIME_ONLY')),
      // `OBSERVED` too: the exclusions are applied in order — synthetic, then
      // event-time-only, then rights — so each signal is counted under the
      // first reason that removes it, as the memory store counts. Without it a
      // replayed signal from an unverified source was counted twice, and the
      // notes explaining what the report left out added up to more signals
      // than it had dropped. Found against a real database (`npm run test:pg`).
      rightsRefused: await this.count(T_SIGNALS, (q) =>
        bounded(q).eq('synthetic', false).eq('decision_basis', 'OBSERVED').neq('rights_class', 'PERMITTED')),
    };

    // The research population: real, permitted, observed. Matches the partial
    // index in the migration.
    const population = (q: any) => bounded(q)
      .eq('synthetic', false)
      .eq('rights_class', 'PERMITTED')
      .eq('decision_basis', 'OBSERVED');
    const counted = await this.count(T_SIGNALS, population);
    const kindByKey = new Map<string, string>();
    await this.scanSignals<{ signal_key: string; kind: string }>('signal_key, kind', population, (page) => {
      for (const s of page) kindByKey.set(s.signal_key, s.kind);
    });

    const tallies = new Map<string, OutcomeTally>();
    const outs = await this.readOutcomes(
      [...kindByKey.keys()],
      'signal_key, horizon, label, directional_return_at_horizon, entry_mark_at, exit_mark_at',
    );
    for (const o of outs) {
      const kind = kindByKey.get(o.signal_key);
      if (!kind) continue;
      const key = `${kind}|${o.horizon}`;
      const t = tallies.get(key) ?? emptyTally(kind, o.horizon);
      // The stamps arrive as `timestamptz`; `ms` is the same conversion
      // the read path uses, and a column the database left NULL stays
      // undefined rather than becoming a zero the tally would believe.
      tallyOutcome(t, {
        label: o.label,
        directionalReturnAtHorizon: num(o.directional_return_at_horizon),
        entryMarkAt: o.entry_mark_at ? ms(o.entry_mark_at) : undefined,
        exitMarkAt: o.exit_mark_at ? ms(o.exit_mark_at) : undefined,
      });
      tallies.set(key, t);
    }

    // Rows and prose are shared with the memory store — see the header of
    // `trackRecordRows.ts` for why keeping two copies stopped being viable.
    const rows = tallyToRows(tallies.values());
    const notes = reportNotes(rows, excluded);
    const completeness = completenessOf(
      { cutoff, scanned: kindByKey.size, counted },
      excluded.synthetic + excluded.eventTimeOnlyBasis + excluded.rightsRefused,
      kindByKey.size,
      tallies.values(),
    );
    withholdIfIncomplete(rows, notes, completeness);

    return {
      generatedAt: new Date().toISOString(),
      rows, excluded, minSample: MIN_PUBLISHABLE_SAMPLE,
      notes, completeness,
    };
  }

  /**
   * A scanner backtest over the durable record.
   *
   * Unlike `trackRecord`, this must *not* pre-filter synthetic / event-time /
   * rights-refused signals out at the database, because `assembleBacktest`
   * counts them as scoped exclusions — a reader wants to know how much of each
   * their filter selected. So the candidate read applies only the constraints
   * that are exact as SQL (numeric bounds, the time window, the ISO flag), and
   * the string set-membership and case-insensitivity are applied in process by
   * the *same* `matchesScanner` the in-memory store uses. Two stores, one
   * predicate: the alternative — `ilike`/`in` gymnastics in PostgREST — would
   * be a second copy of the matcher free to disagree with the first.
   *
   * Grading is not repeated. The outcomes are read back exactly as
   * `trackRecord` reads them, through the shared tally.
   */
  async backtest(filter: ScannerFilter): Promise<BacktestReport> {
    const cutoff = new Date().toISOString();
    // Only the exact-as-SQL constraints go to the database. `iso` is pushed
    // only when the filter demands ISO — `isoOnly: false`/absent is not a
    // constraint, and `.eq('iso', false)` would wrongly exclude ISO prints.
    const constrained = (q0: any) => {
      let q = q0.lte('recorded_at', cutoff);
      if (filter.minPremium !== undefined) q = q.gte('total_premium', filter.minPremium);
      if (filter.minSize !== undefined) q = q.gte('total_size', filter.minSize);
      if (filter.minScore !== undefined) q = q.gte('score', filter.minScore);
      if (filter.isoOnly === true) q = q.eq('iso', true);
      if (filter.from !== undefined) q = q.gte('decision_at', iso(filter.from));
      if (filter.to !== undefined) q = q.lte('decision_at', iso(filter.to));
      return q;
    };
    const counted = await this.count(T_SIGNALS, constrained);
    const sigs: ({ signal_key: string } & Record<string, any>)[] = [];
    await this.scanSignals<{ signal_key: string } & Record<string, any>>(
      'signal_key, kind, underlying, side, total_premium, total_size, score, iso, decision_at, synthetic, decision_basis, rights_class',
      constrained,
      (page) => { sigs.push(...page); },
    );

    // The string constraints and case-insensitivity, applied by the shared
    // predicate against the same shape the memory store matches on.
    const candidates = sigs.filter((s) =>
      matchesScanner(
        {
          kind: s.kind,
          underlying: s.underlying,
          side: s.side,
          totalPremium: Number(s.total_premium),
          totalSize: Number(s.total_size),
          score: Number(s.score),
          iso: s.iso,
          decisionAt: ms(s.decision_at),
        } as SignalRecord,
        filter,
      ),
    );

    const signalByKey = new Map<string, MatchedSignal>(
      candidates.map((s) => [
        s.signal_key,
        {
          signal: {
            kind: s.kind,
            synthetic: s.synthetic,
            decisionBasis: s.decision_basis,
            rightsClass: s.rights_class,
          },
          outcomes: [],
        },
      ]),
    );

    const outs = await this.readOutcomes(
      [...signalByKey.keys()],
      'signal_key, horizon, label, directional_return_at_horizon, entry_mark_at, exit_mark_at',
    );
    for (const o of outs) {
      const m = signalByKey.get(o.signal_key);
      if (!m) continue;
      m.outcomes.push({
        horizon: o.horizon,
        label: o.label,
        directionalReturnAtHorizon: num(o.directional_return_at_horizon),
        entryMarkAt: o.entry_mark_at ? ms(o.entry_mark_at) : undefined,
        exitMarkAt: o.exit_mark_at ? ms(o.exit_mark_at) : undefined,
      });
    }

    // No store-specific note here: the Supabase table has no cap, so the
    // eviction warning the memory store adds would be false.
    return assembleBacktest(filter, [...signalByKey.values()], [], {
      cutoff, scanned: sigs.length, counted,
    });
  }

  /**
   * Every `signal_history` row `shape` selects, in pages, handed to `onPage`.
   *
   * Keyset on `signal_key` — the primary key, unique and indexed — rather than
   * offset: a page boundary cannot move under a concurrent insert, and no
   * timestamp has to be quoted into an `or=` filter. The loop ends on an EMPTY
   * page, never on a short one: PostgREST's `max-rows` returns fewer rows than
   * asked without saying so, so "short" and "last" are indistinguishable from
   * here, and stopping on short is the defect this replaced.
   */
  private async scanSignals<T extends { signal_key: string }>(
    cols: string,
    shape: (q: any) => any,
    onPage: (rows: T[]) => void | Promise<void>,
  ): Promise<void> {
    let after: string | null = null;
    for (;;) {
      let q = shape(this.db.from(T_SIGNALS).select(cols));
      if (after !== null) q = q.gt('signal_key', after);
      const { data, error } = await q.order('signal_key', { ascending: true }).limit(SCAN_PAGE_ROWS);
      if (error) throw new Error(`signal_history scan failed: ${error.message}`);
      const rows = (data ?? []) as T[];
      if (rows.length === 0) return;
      const last = rows[rows.length - 1]!.signal_key;
      if (after !== null && !(last > after)) {
        throw new Error(`signal_history scan did not advance past ${after}; refusing to loop`);
      }
      await onPage(rows);
      after = last;
    }
  }

  /**
   * Every live outcome row for `keys`, paged by `id` within each key chunk.
   *
   * A chunk of ~90 keys holds up to three live outcomes each, so one request
   * stayed under 1,000 rows by arithmetic, not by design — any smaller
   * `max-rows` truncated it silently, the same way the signal scan was.
   */
  private async readOutcomes(keys: readonly string[], cols: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    for (const chunk of inListChunks(keys)) {
      let after: number | null = null;
      for (;;) {
        let q = this.db.from(T_OUTCOMES).select(`id, ${cols}`)
          .is('superseded_at', null).in('signal_key', chunk);
        if (after !== null) q = q.gt('id', after);
        const { data, error } = await q.order('id', { ascending: true }).limit(SCAN_PAGE_ROWS);
        if (error) throw new Error(`signal_outcomes read failed: ${error.message}`);
        const rows = (data ?? []) as Record<string, any>[];
        if (rows.length === 0) break;
        const last = Number(rows[rows.length - 1]!.id);
        if (!Number.isFinite(last) || (after !== null && !(last > after))) {
          throw new Error(`signal_outcomes read did not advance past id ${after}; refusing to loop`);
        }
        out.push(...rows);
        after = last;
      }
    }
    return out;
  }

  /**
   * An exact row count, or a thrown error — never a zero standing in for one.
   *
   * `count` is `number | null` on every PostgREST response: the number is
   * carried in the `Content-Range` header, and a response that arrives without
   * one parses to `null` with **no `error` set**, so the `error` branch above
   * does not catch it. Returning `count ?? 0` turned that into the claim
   * `0 rows` — on `/api/track-record`, the one endpoint whose entire purpose
   * is saying what this deployment has actually measured.
   *
   * Three separate lies came out of the same line. `countSignals()` published
   * `{ total: 0, synthetic: 0, real: 0 }`, which reads as *the recorder is
   * discarding everything* — the failure this module exists to make impossible
   * to have by accident — when what had actually failed was the count. Because
   * `total` and `synthetic` are two round-trips, one answering and the other
   * not gave `real: total - 0`, overstating the research population by exactly
   * the synthetic signals it is supposed to exclude. And in `trackRecord()`
   * all three `excluded` counts feed the `notes[]` that explain the
   * exclusions, so a report that had dropped rows described itself as having
   * dropped none.
   *
   * A count nobody answered is not a count of zero. The caller is
   * `/api/track-record`, which already answers a throw with a 500 naming the
   * failure; that is the honest output, and it matches how the rest of this
   * module resolves uncertainty — to refusal, not to permission.
   */
  private async count(
    table: string,
    shape: (q: any) => any,
  ): Promise<number> {
    const { count, error } = await shape(
      this.db.from(table).select('*', { count: 'exact', head: true }),
    );
    if (error) throw new Error(`${table} count failed: ${error.message}`);
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      throw new Error(
        `${table} count returned no number (got ${JSON.stringify(count)}). ` +
        'The query succeeded without a Content-Range count; reporting 0 here ' +
        'would be indistinguishable from an empty table.',
      );
    }
    return count;
  }
}

// ─── Row mapping ────────────────────────────────────────────────────────────

export function toRow(r: SignalRecord) {
  return {
    signal_key: r.signalKey,
    content_hash: r.contentHash,
    engine_id: r.engineId,
    kind: r.kind,
    underlying: r.underlying,
    side: r.side,
    total_premium: r.totalPremium,
    total_size: r.totalSize,
    iso: r.iso,
    score: r.score,
    score_breakdown: r.scoreBreakdown,
    legs: r.legs,
    spread_guess: r.spreadGuess ?? null,
    first_event_at: iso(r.firstEventAt),
    last_event_at: iso(r.lastEventAt),
    decision_at: iso(r.decisionAt),
    decision_basis: r.decisionBasis,
    latency_ms: r.latencyMs,
    source: r.source,
    dataset_id: r.datasetId,
    rights_class: r.rightsClass,
    // Fail closed. JSON drops an undefined key, and the column defaults to
    // false, so a record missing the flag would be stored as real. Only an
    // explicit `false` is real.
    synthetic: r.synthetic !== false,
    recorded_at: iso(r.recordedAt),
  };
}

function fromRow(d: any): SignalRecord {
  return {
    signalKey: d.signal_key,
    contentHash: d.content_hash,
    engineId: d.engine_id,
    kind: d.kind,
    underlying: d.underlying,
    side: d.side,
    totalPremium: Number(d.total_premium),
    totalSize: Number(d.total_size),
    iso: d.iso,
    score: Number(d.score),
    scoreBreakdown: d.score_breakdown ?? {},
    legs: d.legs ?? [],
    spreadGuess: d.spread_guess ?? undefined,
    firstEventAt: ms(d.first_event_at),
    lastEventAt: ms(d.last_event_at),
    decisionAt: ms(d.decision_at),
    decisionBasis: d.decision_basis,
    latencyMs: d.latency_ms ?? 0,
    source: d.source,
    datasetId: d.dataset_id,
    rightsClass: d.rights_class,
    synthetic: d.synthetic,
    recordedAt: ms(d.recorded_at),
  };
}
