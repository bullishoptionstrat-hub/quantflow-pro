import axios from 'axios';
import { addDays, marketDateOf } from './civil';
import { classifySource, resolveBusinessMode } from '../provenance/rights';
function numeric(raw: unknown): number | null {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw))) return null;
  return Number.isFinite(Number(raw)) ? Number(raw) : null;
}

export interface ResearchBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

// Private, on-demand and separate from the spot poller's credit budget.
// Never request the current ET date. Its daily candle can still change.
export function historyAccess(userId: string | undefined, env = process.env): boolean {
  const mode = resolveBusinessMode(env);
  return (
    mode === 'PRIVATE_RESEARCH' &&
    classifySource('twelvedata', 'DISPLAY', mode).allowed &&
    !!userId &&
    env.MARKET_HISTORY_USER_ID === userId &&
    !!env.MARKET_HISTORY_KEY?.trim() &&
    env.MARKET_HISTORY_KEY.trim() !== env.TWELVE_DATA_API_KEY?.trim()
  );
}

// The terminal treats these roots as futures. A matching US equity ticker
// (ES, for example) would silently chart the wrong instrument.
export function eligibleDailySymbol(symbol: unknown): symbol is string {
  return (
    typeof symbol === 'string' &&
    /^[A-Z][A-Z0-9.]{0,9}$/.test(symbol) &&
    !['ES', 'NQ', 'GC', 'SI', 'MES', 'MNQ', 'CL'].includes(symbol)
  );
}
const MAX_BARS = 1500;
const unavailable = () => new Error('Daily series unavailable or invalid');

export function validateHistory(body: unknown, symbol: string, end: string): ResearchBar[] {
  const data = body as {
    meta?: { symbol?: string; interval?: string; currency?: string; exchange_timezone?: string };
    values?: Record<string, unknown>[];
  } | null;
  const meta = data?.meta;
  if (
    !meta ||
    meta.symbol !== symbol ||
    meta.interval !== '1day' ||
    meta.currency !== 'USD' ||
    meta.exchange_timezone !== 'America/New_York' ||
    !Array.isArray(data?.values) ||
    !data.values.length ||
    data.values.length > MAX_BARS
  )
    throw unavailable();
  let last = '';
  return data.values
    .slice()
    .reverse()
    .map((row) => {
      const date = row?.datetime;
      const [open, high, low, close, volume] = [row?.open, row?.high, row?.low, row?.close, row?.volume].map(
        numeric,
      );
      if (
        typeof date !== 'string' ||
        addDays(date, 0) !== date ||
        date <= last ||
        date > end ||
        open === null ||
        high === null ||
        low === null ||
        close === null ||
        low <= 0 ||
        high < Math.max(open, close) ||
        low > Math.min(open, close) ||
        (row.volume != null && (volume === null || volume < 0))
      )
        throw unavailable();
      last = date;
      return { date, open, high, low, close, volume };
    });
}

export async function getResearchHistory(symbol: string, now = Date.now()): Promise<ResearchBar[]> {
  const date = marketDateOf(now);
  const end = date && addDays(date, -1);
  if (!end) throw unavailable();
  const response = await axios.get('https://api.twelvedata.com/time_series', {
    timeout: 10_000,
    maxRedirects: 0,
    maxContentLength: 1_000_000,
    headers: { Authorization: 'apikey ' + process.env.MARKET_HISTORY_KEY?.trim() },
    params: {
      symbol,
      interval: '1day',
      outputsize: MAX_BARS,
      end_date: end,
      order: 'desc',
      country: 'United States',
    },
  });
  return validateHistory(response.data, symbol, end);
}
