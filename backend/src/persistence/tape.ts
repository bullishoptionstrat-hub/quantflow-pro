/**
 * THE RAW TAPE RECORDER — our own Tradier options history, one print at a time.
 *
 * The signal history keeps what the engine *concluded*. This keeps what the
 * engine *saw*: every Tradier print that passed the adapter seam, with the
 * quote that arrived with it and that quote's own stamp, the contract's full
 * identity (root, expiry, strike, right), the trade time, the receipt time and
 * the source. A study like H-001 needs exactly that, and no vendor sells it to
 * this project for free; recording it ourselves is the only $0 path.
 *
 * **Rules, each a refusal rather than a default.**
 * - Source: `tradier` only, and only while `TRADIER_STREAM` is PERMITTED for
 *   PERSIST in the running business mode. Anything short of PERMITTED records
 *   nothing (fail closed, the registry's own rule).
 * - Validation: nothing is recorded while the Tradier validator holds that
 *   source — the same `heldSources()` rule the signal recorder obeys. A
 *   mapping that is wrong must not leave a day of wrong prints behind it.
 * - Durability: with no Supabase store the recorder is off and says so. An
 *   in-memory tape would grow the heap and vanish on restart.
 * - Size: writes stop when the stored payload would pass `TAPE_MAX_BYTES`,
 *   and the refusal is the recorder's state on `/api/health` — never a silent
 *   stop. Usage is read from the database at start; if it cannot be read, no
 *   write is made, because an unmeasured cap is not a cap.
 *
 * **Storage shape.** Prints are buffered and written as one row per batch:
 * gzip-compressed NDJSON in a `bytea`, with the batch's ET trade date, first
 * and last trade time, print count, raw and compressed byte counts, and the
 * SHA-256 of the compressed payload. A narrow row per print would cost ~150
 * bytes of tuple plus index per print — ~5 MB a day at 35k prints, against a
 * 500 MB free tier that already holds the signal history. One row a batch is
 * also one request a batch, which matters to the same tier.
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { SupabaseClient } from '@supabase/supabase-js';
import { marketDateOf } from '../market/civil';
import { BusinessMode, classify } from '../provenance/rights';
import type { AcceptedPrint } from '../ingestion/flowEngineAdapter';
import { trackWrite, isShuttingDown } from '../lifecycle';
import { redactSecrets } from '../ingestion/httpError';

export const TAPE_FORMAT = 'tape-ndjson-gzip/1';
export const TAPE_SOURCE = 'tradier';
export const TAPE_DATASET = 'TRADIER_STREAM';
/** Flush when this many prints are buffered … */
export const TAPE_FLUSH_PRINTS = 2_000;
/** … or when the oldest buffered print has waited this long. */
export const TAPE_FLUSH_MS = 60_000;
/** Prints held across failed writes before the oldest are dropped (and counted). */
export const TAPE_MAX_BUFFER = 20_000;
/** Default cap on stored compressed payload: 150 MB of a 500 MB free tier. */
export const TAPE_DEFAULT_MAX_BYTES = 150_000_000;

/** One print, compact keys. A quote side the vendor did not send is null. */
export interface TapeRow {
  id: string;
  src: string;
  /** Underlying, root, ISO expiry, strike, right. */
  u: string; r: string; e: string; k: number; c: 'C' | 'P';
  /** Price per contract and size in contracts. */
  p: number; s: number;
  x: string | null;
  /** Trade time (vendor), receipt time (this process), epoch ms. */
  t: number; rt: number | null;
  /** The quote that came with the print, and its own stamp. */
  b: number | null; a: number | null; qt: number | null;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function tapeRowOf(a: AcceptedPrint): TapeRow {
  const p = a.print;
  return {
    id: p.id ?? `${p.source}-${p.root ?? p.symbol}-${p.expiry}-${p.right}${p.strike}-${a.ts}`,
    src: p.source,
    u: p.symbol, r: p.root ?? p.symbol, e: p.expiry, k: p.strike, c: p.right,
    p: p.price, s: p.size,
    x: p.exchange ?? null,
    t: a.ts, rt: a.receivedAt ?? null,
    b: fin(p.bid) ? p.bid : null,
    a: fin(p.ask) ? p.ask : null,
    qt: fin(p.quoteTs) ? p.quoteTs : null,
  };
}

export interface TapeBatch {
  trade_date: string;
  first_trade_at: string;
  last_trade_at: string;
  print_count: number;
  raw_bytes: number;
  payload_bytes: number;
  sha256: string;
  format: string;
  source: string;
  /** gzip(NDJSON of TapeRow), as bytes. */
  payload: Buffer;
}

export function encodeBatch(tradeDate: string, rows: readonly TapeRow[]): TapeBatch {
  const raw = Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const payload = gzipSync(raw, { level: 9 });
  const ts = rows.map((r) => r.t);
  return {
    trade_date: tradeDate,
    first_trade_at: new Date(Math.min(...ts)).toISOString(),
    last_trade_at: new Date(Math.max(...ts)).toISOString(),
    print_count: rows.length,
    raw_bytes: raw.length,
    payload_bytes: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'),
    format: TAPE_FORMAT,
    source: TAPE_SOURCE,
    payload,
  };
}

/** Rows of a batch, after checking the hash and the count. Throws on a mismatch. */
export function decodeBatch(b: Pick<TapeBatch, 'payload' | 'sha256' | 'print_count' | 'format'>): TapeRow[] {
  if (b.format !== TAPE_FORMAT) throw new Error(`unknown tape format ${b.format}`);
  const sha = createHash('sha256').update(b.payload).digest('hex');
  if (sha !== b.sha256) throw new Error(`tape batch hash mismatch: stored ${b.sha256}, computed ${sha}`);
  const rows = gunzipSync(b.payload).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TapeRow);
  if (rows.length !== b.print_count) throw new Error(`tape batch holds ${rows.length} prints, row says ${b.print_count}`);
  return rows;
}

export interface TapeUsage { batches: number; prints: number; payloadBytes: number }

/** One ET trade date of stored tape: sums of the batch metadata, never a payload. */
export interface TapeDay {
  tradeDate: string;
  batches: number;
  prints: number;
  payloadBytes: number;
  rawBytes: number;
  firstTradeAt: string;
  lastTradeAt: string;
}

/** One stored batch, without its payload. */
export interface TapeBatchMeta {
  tradeDate: string;
  firstTradeAt: string;
  lastTradeAt: string;
  printCount: number;
  rawBytes: number;
  payloadBytes: number;
  sha256: string;
  format: string;
}

export interface TapeStore {
  readonly kind: 'supabase' | 'memory';
  insertBatch(b: TapeBatch): Promise<void>;
  usage(): Promise<TapeUsage>;
  batchesFor(tradeDate: string): Promise<TapeBatch[]>;
  /** Every stored trade date, oldest first. */
  days(): Promise<TapeDay[]>;
  /** One date's batches in trade-time order, without payloads. */
  batchMetaFor(tradeDate: string): Promise<TapeBatchMeta[]>;
}

const metaOf = (b: TapeBatch): TapeBatchMeta => ({
  tradeDate: b.trade_date, firstTradeAt: b.first_trade_at, lastTradeAt: b.last_trade_at, printCount: b.print_count,
  rawBytes: b.raw_bytes, payloadBytes: b.payload_bytes, sha256: b.sha256, format: b.format,
});

/** Group batch metadata by trade date, oldest first. The memory store's `days`, and the view's definition in TS. */
export function tapeDaysOf(meta: readonly TapeBatchMeta[]): TapeDay[] {
  const by = new Map<string, TapeDay>();
  for (const m of meta) {
    const d = by.get(m.tradeDate);
    if (!d) {
      by.set(m.tradeDate, { tradeDate: m.tradeDate, batches: 1, prints: m.printCount, payloadBytes: m.payloadBytes, rawBytes: m.rawBytes, firstTradeAt: m.firstTradeAt, lastTradeAt: m.lastTradeAt });
      continue;
    }
    d.batches++; d.prints += m.printCount; d.payloadBytes += m.payloadBytes; d.rawBytes += m.rawBytes;
    if (Date.parse(m.firstTradeAt) < Date.parse(d.firstTradeAt)) d.firstTradeAt = m.firstTradeAt;
    if (Date.parse(m.lastTradeAt) > Date.parse(d.lastTradeAt)) d.lastTradeAt = m.lastTradeAt;
  }
  return [...by.values()].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
}

/** A count PostgREST sent that is not a finite non-negative integer is refused, never read as zero. */
function countOf(x: unknown, what: string): number {
  const v = Number(x);
  if (x === null || x === undefined || x === '' || !Number.isInteger(v) || v < 0) throw new Error(`tape ${what} did not answer a count`);
  return v;
}
function stampOf(x: unknown, what: string): string {
  if (typeof x !== 'string' || Number.isNaN(Date.parse(x))) throw new Error(`tape ${what} did not answer a timestamp`);
  return new Date(Date.parse(x)).toISOString();
}

export class MemoryTapeStore implements TapeStore {
  readonly kind = 'memory' as const;
  readonly rows: TapeBatch[] = [];
  async insertBatch(b: TapeBatch): Promise<void> { this.rows.push(b); }
  async usage(): Promise<TapeUsage> {
    return this.rows.reduce((u, b) => ({ batches: u.batches + 1, prints: u.prints + b.print_count, payloadBytes: u.payloadBytes + b.payload_bytes }),
      { batches: 0, prints: 0, payloadBytes: 0 });
  }
  async batchesFor(d: string): Promise<TapeBatch[]> { return this.rows.filter((b) => b.trade_date === d); }
  async days(): Promise<TapeDay[]> { return tapeDaysOf(this.rows.map(metaOf)); }
  async batchMetaFor(d: string): Promise<TapeBatchMeta[]> {
    return this.rows.filter((b) => b.trade_date === d).map(metaOf)
      .sort((a, b) => Date.parse(a.firstTradeAt) - Date.parse(b.firstTradeAt) || a.sha256.localeCompare(b.sha256));
  }
}

const T_TAPE = 'tradier_tape_batches';
const V_TAPE_USAGE = 'tradier_tape_usage';
const V_TAPE_DAYS = 'tradier_tape_days';
const META_COLUMNS = 'trade_date,first_trade_at,last_trade_at,print_count,raw_bytes,payload_bytes,sha256,format';

/** `bytea` crosses PostgREST as `\x<hex>`. */
export function byteaToBuffer(v: unknown): Buffer {
  if (typeof v !== 'string' || !v.startsWith('\\x')) throw new Error('bytea did not arrive as \\x-hex');
  return Buffer.from(v.slice(2), 'hex');
}

export class SupabaseTapeStore implements TapeStore {
  readonly kind = 'supabase' as const;
  constructor(private readonly db: SupabaseClient) {}

  async insertBatch(b: TapeBatch): Promise<void> {
    const { error } = await this.db.from(T_TAPE).insert({ ...b, payload: `\\x${b.payload.toString('hex')}` });
    if (error) throw new Error(`tape insert: ${error.message}`);
  }

  async usage(): Promise<TapeUsage> {
    const { data, error } = await this.db.from(V_TAPE_USAGE).select('batches,prints,payload_bytes').single();
    if (error) throw new Error(`tape usage: ${error.message}`);
    const n = (x: unknown) => { const v = Number(x); if (!Number.isFinite(v)) throw new Error('tape usage did not answer a number'); return v; };
    const d = data as Record<string, unknown>;
    return { batches: n(d.batches), prints: n(d.prints), payloadBytes: n(d.payload_bytes) };
  }

  async batchesFor(tradeDate: string): Promise<TapeBatch[]> {
    const out: TapeBatch[] = [];
    for (let from = 0; ; from += 100) {
      const { data, error } = await this.db.from(T_TAPE).select('*').eq('trade_date', tradeDate)
        .order('first_trade_at', { ascending: true }).range(from, from + 99);
      if (error) throw new Error(`tape read: ${error.message}`);
      const rows = (data ?? []) as Record<string, unknown>[];
      for (const r of rows) out.push({ ...(r as unknown as TapeBatch), payload: byteaToBuffer(r.payload), print_count: Number(r.print_count) });
      if (rows.length < 100) return out;
    }
  }

  async days(): Promise<TapeDay[]> {
    const { data, error } = await this.db.from(V_TAPE_DAYS).select('*').order('trade_date', { ascending: true });
    if (error) throw new Error(`tape days: ${error.message}`);
    return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
      tradeDate: String(r.trade_date),
      batches: countOf(r.batches, 'days.batches'),
      prints: countOf(r.prints, 'days.prints'),
      payloadBytes: countOf(r.payload_bytes, 'days.payload_bytes'),
      rawBytes: countOf(r.raw_bytes, 'days.raw_bytes'),
      firstTradeAt: stampOf(r.first_trade_at, 'days.first_trade_at'),
      lastTradeAt: stampOf(r.last_trade_at, 'days.last_trade_at'),
    }));
  }

  async batchMetaFor(tradeDate: string): Promise<TapeBatchMeta[]> {
    const out: TapeBatchMeta[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await this.db.from(T_TAPE).select(META_COLUMNS).eq('trade_date', tradeDate)
        .order('first_trade_at', { ascending: true }).order('sha256', { ascending: true }).range(from, from + 999);
      if (error) throw new Error(`tape batches: ${error.message}`);
      const rows = (data ?? []) as unknown as Record<string, unknown>[];
      for (const r of rows) {
        out.push({
          tradeDate: String(r.trade_date),
          firstTradeAt: stampOf(r.first_trade_at, 'batch.first_trade_at'),
          lastTradeAt: stampOf(r.last_trade_at, 'batch.last_trade_at'),
          printCount: countOf(r.print_count, 'batch.print_count'),
          rawBytes: countOf(r.raw_bytes, 'batch.raw_bytes'),
          payloadBytes: countOf(r.payload_bytes, 'batch.payload_bytes'),
          sha256: String(r.sha256),
          format: String(r.format),
        });
      }
      if (rows.length < 1000) return out;
    }
  }
}

export type TapeState =
  | 'RECORDING'
  /** No durable store configured. */
  | 'DISABLED_NO_STORE'
  /** The tape cap is malformed. */
  | 'DISABLED_CONFIG'
  /** TRADIER_STREAM is not PERMITTED for PERSIST in this mode. */
  | 'REFUSED_RIGHTS'
  /** Usage could not be read at start, so the cap cannot be enforced. */
  | 'REFUSED_USAGE_UNKNOWN'
  /** The stored payload reached TAPE_MAX_BYTES. */
  | 'REFUSED_SIZE_CAP'
  /** Waiting on the validator, or on the first usage read. */
  | 'HELD'
  | 'STARTING';

export function tapeMaxBytes(env: NodeJS.ProcessEnv): number | null {
  const raw = env.TAPE_MAX_BYTES;
  if (raw === undefined || raw.trim() === '') return TAPE_DEFAULT_MAX_BYTES;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export interface TapeRecorderOptions {
  mode: BusinessMode;
  /** null = the env value was malformed. */
  maxBytes: number | null;
  /** True while the validator holds the Tradier source. */
  isHeld: () => boolean;
  now?: () => number;
}

export interface TapeStatus {
  state: TapeState;
  reason: string;
  source: string;
  datasetId: string;
  mode: BusinessMode;
  store: 'supabase' | 'memory' | 'none';
  format: string;
  recorded: { batches: number; prints: number };
  stored: TapeUsage | null;
  capBytes: number | null;
  /** Compressed payload per print over everything this process wrote. Null before the first write. */
  bytesPerPrint: number | null;
  buffered: number;
  held: number;
  refusedRights: number;
  refusedCap: number;
  dropped: number;
  writeFailures: number;
  lastWriteAt: string | null;
  lastError: string | null;
}

/**
 * Buffers accepted Tradier prints and writes them in batches. `observe` is the
 * adapter's print observer; `flush` is called by the timer, by a full buffer,
 * by a new trade date, and once at shutdown.
 */
export class TapeRecorder {
  private buffer: TapeRow[] = [];
  /** Batches whose write failed, retried whole on the next tick; never merged into a newer batch. */
  private retry: Array<{ date: string; rows: TapeRow[] }> = [];
  private bufferDate: string | null = null;
  private bufferSince = 0;
  private usage: TapeUsage | null = null;
  private usageFailed = false;
  private lastInitAt = -Infinity;
  /** Compressed bytes of batches sent and not yet answered, counted against the cap. */
  private inFlightBytes = 0;
  /** Set once a batch is refused for size; the state stays REFUSED_SIZE_CAP until restart. */
  private capHit = false;
  private readonly now: () => number;
  private readonly s = {
    batches: 0, prints: 0, held: 0, refusedRights: 0, refusedCap: 0, dropped: 0, writeFailures: 0,
    payloadWritten: 0, lastWriteAt: null as string | null, lastError: null as string | null,
  };

  constructor(private readonly store: TapeStore | null, private readonly opts: TapeRecorderOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  /** Read stored usage. Until this answers, nothing is written. */
  async init(): Promise<void> {
    if (!this.store) return;
    this.lastInitAt = this.now();
    try { this.usage = await this.store.usage(); this.usageFailed = false; } catch (err) {
      this.usageFailed = true;
      this.s.lastError = redactSecrets((err as Error).message);
    }
  }

  private permitted(): boolean { return classify(TAPE_DATASET, 'PERSIST', this.opts.mode).allowed; }

  state(): { state: TapeState; reason: string } {
    if (!this.store) return { state: 'DISABLED_NO_STORE', reason: 'No Supabase store is configured; the tape is not kept in memory.' };
    if (this.opts.maxBytes === null) return { state: 'DISABLED_CONFIG', reason: 'TAPE_MAX_BYTES is not a positive integer; no write is made without a cap.' };
    if (!this.permitted()) return { state: 'REFUSED_RIGHTS', reason: `${TAPE_DATASET} is not PERMITTED for PERSIST in ${this.opts.mode}.` };
    if (this.usageFailed) return { state: 'REFUSED_USAGE_UNKNOWN', reason: 'Stored tape size could not be read, so the cap cannot be enforced; no write is made.' };
    if (this.usage === null) return { state: 'STARTING', reason: 'Reading stored tape size.' };
    if (this.capHit || this.usage.payloadBytes >= this.opts.maxBytes) {
      return { state: 'REFUSED_SIZE_CAP', reason: `Stored tape is ${this.usage.payloadBytes} bytes, at or over TAPE_MAX_BYTES ${this.opts.maxBytes}; writes are refused until TAPE_MAX_BYTES is raised. Batches are write-once; removing any is an operator act outside this service.` };
    }
    if (this.opts.isHeld()) return { state: 'HELD', reason: 'The Tradier validator does not read VALIDATED; prints are displayed, not recorded.' };
    return { state: 'RECORDING', reason: 'Recording Tradier prints that pass the adapter seam.' };
  }

  observe(a: AcceptedPrint): void {
    if (a.print.source !== TAPE_SOURCE || a.print.synthetic === true || a.print.replay === true) return;
    const st = this.state().state;
    if (st === 'REFUSED_RIGHTS') { this.s.refusedRights++; return; }
    if (st === 'REFUSED_SIZE_CAP') { this.s.refusedCap++; return; }
    if (st !== 'RECORDING') { this.s.held++; return; }
    const row = tapeRowOf(a);
    const date = marketDateOf(row.t);
    if (date === null) { this.s.dropped++; return; }
    if (this.bufferDate !== null && date !== this.bufferDate) void this.flush();
    if (this.buffer.length === 0) { this.bufferDate = date; this.bufferSince = this.now(); }
    this.buffer.push(row);
    if (this.buffer.length >= TAPE_FLUSH_PRINTS) void this.flush();
  }

  /** The timer's check: flush a buffer that has waited long enough. */
  tick(): Promise<void> {
    const work: Promise<void>[] = [];
    // An unanswered usage read is retried, at most every five minutes.
    if (this.usage === null && this.store && this.now() - this.lastInitAt >= 5 * 60_000) work.push(this.init());
    if (this.retry.length > 0 && this.store && !isShuttingDown()) work.push(this.retryFailed());
    if (this.buffer.length > 0 && this.now() - this.bufferSince >= TAPE_FLUSH_MS) work.push(this.flush());
    return Promise.all(work).then(() => undefined);
  }

  private retryFailed(): Promise<void> {
    const queued = this.retry;
    this.retry = [];
    return trackWrite(Promise.all(queued.map((q) => this.write(q.date, q.rows))).then(() => undefined));
  }

  /** Write the buffer as one batch. Registered with the shutdown drain. */
  flush(opts: { atShutdown?: boolean } = {}): Promise<void> {
    if (!this.store) return Promise.resolve();
    if (isShuttingDown() && !opts.atShutdown) return Promise.resolve();
    if (opts.atShutdown && this.retry.length > 0) void this.retryFailed();
    if (this.buffer.length === 0) return Promise.resolve();
    const rows = this.buffer;
    const date = this.bufferDate!;
    this.buffer = []; this.bufferDate = null;
    return trackWrite(this.write(date, rows));
  }

  private async write(date: string, rows: TapeRow[]): Promise<void> {
    const batch = encodeBatch(date, rows);
    const cap = this.opts.maxBytes;
    if (this.usage === null || cap === null || this.usage.payloadBytes + this.inFlightBytes + batch.payload_bytes > cap) {
      this.s.refusedCap += rows.length;
      this.capHit = true;
      this.s.lastError = `batch of ${rows.length} prints refused: it would take the stored tape past TAPE_MAX_BYTES`;
      console.error(`[tape] ${this.s.lastError}`);
      return;
    }
    this.inFlightBytes += batch.payload_bytes;
    try {
      await this.store!.insertBatch(batch);
      this.s.batches++; this.s.prints += rows.length; this.s.payloadWritten += batch.payload_bytes;
      this.usage = { batches: this.usage.batches + 1, prints: this.usage.prints + rows.length, payloadBytes: this.usage.payloadBytes + batch.payload_bytes };
      this.s.lastWriteAt = new Date(this.now()).toISOString();
    } catch (err) {
      this.s.writeFailures++;
      this.s.lastError = redactSecrets((err as Error).message);
      // Kept whole for the next tick, bounded: past TAPE_MAX_BUFFER prints the
      // oldest failed batches are dropped and counted, never silently.
      this.retry.push({ date, rows });
      let held = this.retry.reduce((n, q) => n + q.rows.length, 0);
      while (held > TAPE_MAX_BUFFER && this.retry.length > 0) {
        const old = this.retry.shift()!;
        this.s.dropped += old.rows.length;
        held -= old.rows.length;
      }
    } finally {
      this.inFlightBytes -= batch.payload_bytes;
    }
  }

  /** The store the recorder writes to, for read-only listings; null when there is none. */
  readStore(): TapeStore | null { return this.store; }

  status(): TapeStatus {
    const { state, reason } = this.state();
    return {
      state, reason,
      source: TAPE_SOURCE, datasetId: TAPE_DATASET, mode: this.opts.mode,
      store: this.store ? this.store.kind : 'none',
      format: TAPE_FORMAT,
      recorded: { batches: this.s.batches, prints: this.s.prints },
      stored: this.usage,
      capBytes: this.opts.maxBytes,
      bytesPerPrint: this.s.prints > 0 ? Math.round((this.s.payloadWritten / this.s.prints) * 10) / 10 : null,
      buffered: this.buffer.length + this.retry.reduce((n, q) => n + q.rows.length, 0),
      held: this.s.held,
      refusedRights: this.s.refusedRights,
      refusedCap: this.s.refusedCap,
      dropped: this.s.dropped,
      writeFailures: this.s.writeFailures,
      lastWriteAt: this.s.lastWriteAt,
      lastError: this.s.lastError,
    };
  }
}

export function supabaseTapeStore(db: SupabaseClient | undefined): TapeStore | null {
  return db ? new SupabaseTapeStore(db) : null;
}
