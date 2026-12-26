/**
 * Stooq — Free global quotes via CSV (no API key needed)
 * Good for: International indices, commodities, futures
 * Endpoint: https://stooq.com/q/d/l/?s={symbol}&i=d
 */
import axios from 'axios';
import { singleFlight } from '../singleFlight';

const ENABLED = process.env.STOOQ_ENABLED !== 'false';

// Stooq symbol format: lowercase with ^ prefix for indices
const SYMBOLS: Record<string, string> = {
  '^spx': 'SPX',
  '^ndx': 'NDX',
  '^dji': 'DJIA',
  '^vix': 'VIX',
  '^tnx': 'TNX', // 10Y yield
  '^fvx': 'FVX', // 5Y yield
  '^tyx': 'TYX', // 30Y yield
  'gc.f': 'GOLD',
  'si.f': 'SILVER',
  'cl.f': 'OIL',
  'ng.f': 'NATGAS',
  'dx.f': 'DXY',
};

export interface StooqQuote {
  stooqSymbol: string;
  symbol: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: 'stooq';
}

const stooqCache = new Map<string, StooqQuote>();
let onStooqUpdate: ((q: StooqQuote) => void) | null = null;

/** Health of the last fetch cycle, reported to /api/health via `onStooqHealth`. */
export interface StooqHealth {
  ok: boolean;
  /** Operator-facing, and public: this reaches the unauthenticated /api/health. */
  reason?: string;
}

let onHealth: ((h: StooqHealth) => void) | null = null;

export function onStooqQuote(handler: (q: StooqQuote) => void): void { onStooqUpdate = handler; }
export function onStooqHealth(handler: (h: StooqHealth) => void): void { onHealth = handler; }
export function getStooqQuotes(): Map<string, StooqQuote> { return stooqCache; }

/**
 * Thrown when the endpoint answers with something that is not the CSV it is
 * supposed to return.
 *
 * Stooq now serves a JavaScript proof-of-work anti-bot challenge in place of
 * the data — HTTP **200**, an HTML body, four lines long. The old parser's
 * only guard was `lines.length < 2`, which that page clears, after which
 * `headers.indexOf('date')` returned -1, every field read as `''`, and
 * `parseFloat('' || '0')` produced a quote with `close: 0` that went straight
 * into the cache. Twelve of them, every ten minutes, with `/api/health`
 * reporting stooq `connected` — SPX, NDX, DJIA and the whole yield curve
 * priced at zero and indistinguishable from data.
 *
 * The challenge is an access control. Solving it is not on the table, and it
 * is not a rights classification either: we have not read Stooq's terms, and
 * an anti-bot page is evidence about access, not a quoted restriction. It is
 * recorded as a source that is down, which is what it is.
 */
class StooqParseError extends Error {
  /** True when the request got no HTTP response at all (timeout, refused, reset). */
  noResponse = false;
}

/**
 * After this many requests in a row get no response, the rest of the cycle is
 * skipped. Twelve 6-second timeouts plus the 800 ms spacing took ~80 s per
 * cycle against a host that was not answering (seen on Render, 2026-12-24),
 * and the first cycle runs inside `start()`, so it held up the connector
 * summary for that long. Three silent requests in a row is a statement about
 * reachability, not about three symbols.
 */
export const MAX_CONSECUTIVE_NO_RESPONSE = 3;

/** One failure per symbol, as recorded by a cycle. */
export interface StooqFailure { symbol: string; reason: string; noResponse: boolean }

/**
 * The health reason for a cycle, grouped by actual cause.
 *
 * This used to print the first failure and "(+N more, same cause)", asserting
 * the other N shared it without checking. Now each distinct reason is counted,
 * and symbols the cycle did not try are reported as not attempted, never as
 * failed for a reason they were not given.
 */
export function summarizeStooqFailures(failures: StooqFailure[], total: number, skipped: number): string {
  // First-seen order, so the summary reads in the order the cycle hit them.
  const reasons = [...new Set(failures.map((f) => f.reason))];
  const groups = reasons.map((reason) => `${failures.filter((f) => f.reason === reason).length}× ${reason}`);
  let out = `${failures.length}/${total} symbols failed: ${groups.join('; ')}`;
  if (skipped > 0) {
    out += `. ${skipped} not attempted after ${MAX_CONSECUTIVE_NO_RESPONSE} consecutive requests ` +
      `got no response — stooq.com is not answering this host.`;
  }
  return out;
}

async function fetchQuote(stooqSym: string): Promise<void> {
  try {
    const { data } = await axios.get(
      `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`,
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 6000,
        responseType: 'text',
      }
    );

    const lines = (data as string).trim().split('\n');
    if (lines.length < 2) {
      throw new StooqParseError(
        `${stooqSym}: response had ${lines.length} line(s), expected a CSV header plus rows.`,
      );
    }

    const headers = lines[0].split(',').map((h: string) => h.trim().toLowerCase());
    // The header row is what distinguishes the CSV from the challenge page.
    // Nothing is cached when it is absent: a quote priced at 0 is worse than
    // no quote, because a panel renders it as a number.
    if (!headers.includes('date') || !headers.includes('close')) {
      const looksLikeHtml = /^\s*<(!doctype|html)/i.test(data as string);
      throw new StooqParseError(
        looksLikeHtml
          ? `${stooqSym}: endpoint returned an HTML page, not CSV — Stooq is serving a ` +
            `browser-verification challenge. No quote was cached; a zero price would ` +
            `render as data.`
          : `${stooqSym}: CSV header had no date/close column (got: ${headers.join(', ') || 'nothing'}).`,
      );
    }

    const latest = lines[lines.length - 1].split(',');
    const get = (field: string) => {
      const idx = headers.indexOf(field);
      return idx >= 0 ? latest[idx]?.trim() : '';
    };

    const quote: StooqQuote = {
      stooqSymbol: stooqSym,
      symbol: SYMBOLS[stooqSym] ?? stooqSym.toUpperCase(),
      date: get('date'),
      open: parseFloat(get('open') || '0'),
      high: parseFloat(get('high') || '0'),
      low: parseFloat(get('low') || '0'),
      close: parseFloat(get('close') || '0'),
      volume: parseInt(get('volume') || '0'),
      source: 'stooq',
    };

    if (!(quote.close > 0)) {
      throw new StooqParseError(
        `${stooqSym}: parsed a close of ${quote.close}. Not cached — a zero price is ` +
        `not a price.`,
      );
    }

    stooqCache.set(quote.symbol, quote);
    onStooqUpdate?.(quote);
  } catch (err: any) {
    // Re-thrown so the cycle can report it. The old bare `catch {}` is how a
    // dead source stayed invisible.
    if (err instanceof StooqParseError) throw err;
    // A status means the server answered; no status means nothing came back.
    const answered = err?.response?.status !== undefined;
    const e = new StooqParseError(
      answered
        ? `${stooqSym}: HTTP ${err.response.status} — ${err?.message ?? 'request failed'}`
        : `${stooqSym}: no response from stooq.com — ${err?.message || err?.code || 'request failed'}`,
    );
    e.noResponse = !answered;
    throw e;
  }
}

export async function startStooq(): Promise<void> {
  if (!ENABLED) { console.log('[stooq] Disabled'); return; }

  async function fetchAll(): Promise<void> {
    const failures: StooqFailure[] = [];
    const symbols = Object.keys(SYMBOLS);
    let attempted = 0;
    let silentInARow = 0;
    for (const sym of symbols) {
      attempted++;
      try {
        await fetchQuote(sym);
        silentInARow = 0;
      } catch (err: any) {
        const msg: string = err?.message ?? String(err);
        const noResponse = err instanceof StooqParseError && err.noResponse;
        // The symbol prefix is dropped so the same cause groups as one.
        const prefix = `${sym}: `;
        failures.push({ symbol: sym, reason: msg.startsWith(prefix) ? msg.slice(prefix.length) : msg, noResponse });
        silentInARow = noResponse ? silentInARow + 1 : 0;
        if (silentInARow >= MAX_CONSECUTIVE_NO_RESPONSE) break;
      }
      await new Promise(r => setTimeout(r, 800)); // 800ms between requests
    }

    const total = symbols.length;
    const skipped = total - attempted;
    if (failures.length === 0 && skipped === 0) {
      onHealth?.({ ok: true });
    } else {
      onHealth?.({ ok: false, reason: summarizeStooqFailures(failures, total, skipped) });
    }
  }

  await fetchAll();
  // Reported on every cycle, not just the first. `startConnector` records what
  // `start()` returned and never looks again, so a source that dies an hour
  // after boot would otherwise keep reporting `connected`.
  // `unref` so a poll timer is never the reason a process cannot exit. The
  // server is held open by its HTTP listener; a test or a one-shot script that
  // starts this connector should be free to finish.
  setInterval(singleFlight('stooq', fetchAll), 10 * 60_000).unref(); // every 10 min
  console.log('[stooq] Started — global indices, commodities, futures (no key required)');
}
