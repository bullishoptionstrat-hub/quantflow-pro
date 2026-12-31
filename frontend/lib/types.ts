/**
 * Signal kinds emitted by the backend flow engine.
 *  SWEEP     — one order filled across multiple venues (or ISO-flagged)
 *  BLOCK     — a single print clearing the size/premium threshold
 *  SPLIT     — repeated prints on one contract+side inside a rolling window
 *  MULTI_LEG — legs of one structure printing together (see `legs`)
 *  LARGE     — single-venue cluster that still clears the premium threshold
 */
export type OrderType = 'SWEEP' | 'BLOCK' | 'SPLIT' | 'MULTI_LEG' | 'LARGE'

/**
 * Quote-rule side inference. AMBIGUOUS means the NBBO was missing or stale —
 * the engine reports no direction rather than guessing one.
 */
export type InferredSide =
  | 'BUY' | 'SELL' | 'BUY_LEAN' | 'SELL_LEAN' | 'AMBIGUOUS'

export interface FlowEventLeg {
  underlying: string
  expiry: string
  strike: number
  option_type: 'C' | 'P'
  side: InferredSide
  total_size: number
  total_premium: number
  avg_price: number
  prints: number
  exchanges: string[]
}

export interface FlowEvent {
  id: string
  underlying: string
  expiry: string
  strike: number
  option_type: 'C' | 'P'
  order_type: OrderType
  total_size: number
  total_premium: number
  heat_score: number
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  /**
   * `heat_score >= 75`, decided by the backend.
   *
   * `isPowerAlert` used to read `e.is_unusual && e.heat_score >= 75` — a
   * conjunction whose second term is implied by the first, restating the
   * backend's threshold here while looking like an independent condition.
   * Read this field; the threshold lives in `flowEngineAdapter.ts`.
   */
  is_unusual: boolean
  /**
   * The threshold `is_unusual` was decided against, published by the backend
   * with the event. Optional: a backend older than the field does not send
   * it, and an alert raised from such an event says the threshold was not
   * published rather than assuming one.
   */
  unusual_threshold?: number
  exchange_count: number
  /**
   * Every venue the contributing records named, and whether the size at each
   * was separately observed.
   *
   * `exchange_count` counts venues on the engine's own trade events, which is
   * one per upstream record. When a source declares several venues on ONE
   * record it is saying the order touched them — not that it saw a fill at
   * each — so the allocation is `UNKNOWN` and `venue_evidence` is longer than
   * the observed count. The adapter used to resolve that by splitting the
   * record into one fabricated execution per venue, which manufactured the
   * exact venue diversity the SWEEP label is built on.
   */
  venue_evidence: string[]
  venue_allocation: 'OBSERVED' | 'UNKNOWN'
  avg_price: number
  /**
   * Contract greeks and chain figures as the source reported them, or null.
   *
   * These were `?? 0` on the wire, so a print arriving without a chain
   * snapshot published `iv: 0`, `delta: 0`, `open_interest: 0` and
   * `spot_price: 0`. Nothing renders them yet — which is the hazard, not the
   * consolation: a field carrying a fabricated default is one binding away
   * from showing a zero as a fact. That is what `ml_score` was.
   */
  iv: number | null
  delta: number | null
  open_interest: number | null
  days_to_expiry: number | null
  /** `UNKNOWN` where the underlying's price was not known — it used to say OTM. */
  moneyness: 'ITM' | 'ATM' | 'OTM' | 'UNKNOWN'
  spot_price: number | null
  created_at: string
  source: string

  // ── Engine-native fields ──
  side?: InferredSide
  /** Per-component score contributions — why the signal scored what it did. */
  score_breakdown?: Record<string, number>
  /** Present on MULTI_LEG: the full structure. The event is the dominant leg. */
  legs?: FlowEventLeg[]
  /**
   * The structure two legs form. `RISK_REVERSAL` and `STRADDLE_STRANGLE` are
   * both a call and a put at one expiry and are told apart by whether the legs
   * oppose each other — a directional bet financed by the other wing, versus a
   * bet on movement either way. `UNKNOWN` when a leg's side is AMBIGUOUS.
   */
  spread_guess?:
    | 'VERTICAL'
    | 'CALENDAR'
    | 'STRADDLE_STRANGLE'
    | 'RISK_REVERSAL'
    | 'UNKNOWN'
  /** Audit trail: the print ids that formed this signal. */
  print_ids?: string[]
  /** True when the source was simulated, replayed, or chain-derived. */
  synthetic?: boolean
  /**
   * Provenance that travels with the row (F-16). `datasets` is every dataset
   * that contributed a print — plural, because a cluster can span sources —
   * and `rights_display` is the **weakest** DISPLAY class among them.
   *
   * The DISPLAY axis, deliberately not the PERSIST one: the same dataset can
   * be permitted to show and prohibited to store. The CSV export carries both
   * columns, because a spreadsheet leaving the building with no attribution is
   * the gap this closed.
   */
  datasets?: string[]
  rights_display?: 'PERMITTED' | 'PROHIBITED' | 'UNVERIFIED' | 'UNKNOWN_DATASET'
}

/**
 * `GET /api/darkpool` → `data[]`. The wire shape, not a convenient one.
 *
 * This declared `created_at`, `condition`, `is_block` and `repeat_count`, none
 * of which the backend sends — it sends `timestamp` and `source`. The type was
 * satisfied by `generateDarkPool()`, a client-side fabricator, so nothing ever
 * compared it against the API. Wiring the fetch without fixing this would have
 * rendered `undefined` down the whole table, the same way `StooqQuote` would
 * have thrown on `q.price.toFixed(2)`.
 */
export interface DarkPoolPrint {
  id: string
  symbol: string
  price: number
  size: number
  notional: number
  exchange: string
  timestamp: string
  /** `'simulation'` when the print came from the backend's generator. */
  source: string
}

/** `GET /api/darkpool` — the envelope, whose notices the page must render. */
export interface DarkPoolResponse {
  data: DarkPoolPrint[]
  total: number
  notice: string
  disclaimer: string
}

export interface PowerAlert {
  id: string
  underlying: string
  /**
   * The kind of order that raised it — the signal's own `order_type`.
   *
   * This declared `'SWEEP' | 'BLOCK' | 'DARK_POOL' | 'GEX_FLIP' | 'ML_SIGNAL'`
   * while `useFlowFeed` assigned `event.order_type as any`. Three of those
   * five were produced by nothing (`ML_SIGNAL` was the deleted ML service's
   * slot, the sibling of `ml_score`), and three of the values actually
   * arriving — SPLIT, MULTI_LEG, LARGE — were not in the union at all. The
   * cast was the only reason it typechecked.
   */
  alert_type: OrderType
  message: string
  heat_score: number
  created_at: string
  flow_event_id?: string
  /**
   * True when the signal that raised it was simulated, replayed or built from
   * aggregate volume — carried through from `FlowEvent.synthetic`.
   *
   * The alert did not have this field, so a keyless deployment's simulated
   * prints raised alerts that were rendered, spoken aloud and pushed to the
   * desktop with nothing marking them. The flow feed marks such rows and the
   * demo banner is all-or-nothing; neither reaches an alert.
   */
  synthetic?: boolean
  /**
   * Why the signal scored what it did — `FlowEvent.score_breakdown`.
   *
   * The page renders `heat_score` at 22px with no provenance. The engine has
   * published the per-component contributions all along, and showing them is
   * the resolution `ml_score` got: an opaque number is the thing to avoid.
   */
  score_breakdown?: Record<string, number>
  /**
   * The rule that raised this alert, and the channels it actually reached
   * (ROADMAP 5.3).
   *
   * The page once described a trigger the code did not implement and credited
   * a model that did not exist; the answer to that is not better prose about
   * the rule but the rule itself on every row. Required, so an alert cannot
   * be constructed without saying why it exists.
   */
  trigger: AlertTrigger
}

/** Why an alert was raised and where it went — recorded when it fired. */
export interface AlertTrigger {
  /** The score that crossed the line. */
  heat_score: number
  /**
   * The backend's unusual threshold as published on the event, or `null`
   * when the event did not carry one. Never filled in by the browser: the
   * threshold's home is the backend, and a guessed number here is a second
   * copy that is right until it is not.
   */
  unusual_threshold: number | null
  /** Spoken aloud — voice on and heat above `speak_above`. */
  spoken: boolean
  speak_above: number
  /**
   * A desktop notification was created — heat above `push_above` **and** the
   * browser granted permission. Recorded as what happened, not what was
   * eligible: a row claiming a push the OS never showed is the same defect
   * as a status claiming more than it checked.
   */
  pushed: boolean
  push_above: number
}

/**
 * `GET /api/gex` → `levels[]`.
 *
 * `net_gex`/`call_gex`/`put_gex`/`level_type` were the old client-side shape.
 * The backend sends `gex` plus the open interest and per-side gamma it was
 * computed from, and it does not label a strike SUPPORT or RESISTANCE — the
 * chart made that up with `Math.random() > 0.5`.
 */
export interface GEXLevel {
  strike: number
  gex: number
  /**
   * Open-interest-weighted dollar delta. **No sign convention is applied** —
   * delta already carries its own, unlike gamma, so this is what the open
   * interest is long or short rather than "dealer delta exposure".
   */
  dex: number
  /** Contracts here with open interest and gamma but no delta, excluded above. */
  dexMissing: number
  callOI: number
  putOI: number
  callGamma: number
  putGamma: number
  callDelta: number
  putDelta: number
}

/** `GET /api/gex` — the envelope. `realData` is the field that matters. */
export interface GEXResponse {
  symbol: string
  levels: GEXLevel[]
  /**
   * Same aggregation, contracts expiring on the chain's own date only.
   * `null` is the ordinary answer — only the index products and a few names
   * run daily expiries.
   */
  zeroDte: { expiry: string; levels: GEXLevel[]; contractCount: number } | null
  /**
   * Always `null` now, with `flipUnavailable` saying why.
   *
   * The old value was the first per-strike sign change in a strike-sorted
   * array — on a real AAPL chain with spot at 331.75 that returned 80, a
   * strike carrying $1,420 of the chain's $1.45bn. Three candidate methods
   * give three different answers and none is established here, so nothing is
   * published. The chart already handled a null: it falls back to the largest
   * |gex| for centring and every flip marker is null-guarded.
   */
  flipStrike: number | null
  flipUnavailable?: string
  keyLevels: {
    gex: { maxStrike: number | null; max: number | null; minStrike: number | null; min: number | null }
    dex: { maxStrike: number | null; max: number | null; minStrike: number | null; min: number | null }
    totalGex: number | null
    totalDex: number | null
  }
  /** What a reader has to know to read these numbers. See the route. */
  assumptions?: Record<string, string>
  /**
   * The chain's own as-of: Cboe's `last_trade_time` for the underlying, read
   * as New York time and sent as an ISO instant. `null` when the chain carried
   * no readable time — the backend never puts its own clock here.
   *
   * Optional, like the four below, because the recorded `gex.json` predates
   * them and a backend older than the field answers without it. Absent and
   * `null` both read as unknown.
   */
  asOf?: string | null
  /** The vendor's timestamp string exactly as sent. */
  asOfVendor?: string | null
  /** The underlying price the same chain carried. Never a live quote, never 0. */
  spot?: number | null
  /** Which chain field supplied `spot`. */
  spotField?: 'current_price' | 'close' | null
  /** The rights registry's DISPLAY class for this chain's dataset, in the running mode. */
  rights?: { datasetId: string; display: string; mode: string } | null
  /** When the backend built the response — its clock, not the chain's. */
  updatedAt: string
  /** `'cboe'`, or `null` when no chain has been received. */
  source: 'cboe' | null | string
  /**
   * Whether these levels came from a real chain. The route's own comment:
   * "The UI must be able to tell them apart — a fabricated gamma flip looks
   * exactly like a real one." There is no longer a fabricated path to tell it
   * apart *from* — `generateSyntheticGEX` is deleted — so this is now always
   * true when there are levels at all.
   */
  realData: boolean
  /** Why there is nothing, when there is nothing. */
  unavailableReason?: string | null
  realtime: boolean
  delayedMinutes: number | null
}

/** One expiry on the ATM IV curve. Mirrors `TermPoint` in `backend/src/ingestion/termStructure.ts`. */
export interface TermPoint {
  expiry: string
  dte: number | null
  atmStrike: number | null
  /** (atmStrike - spot) / spot, as a fraction. */
  distancePct: number | null
  callIv: number | null
  putIv: number | null
  atmIv: number | null
  ivMissing: number
  contracts: number
}

/**
 * `GET /api/gex/vol` — ROADMAP 5.4.
 *
 * `ivRank` and `ivPercentile` are always `null`, with `ivRankUnavailable`
 * saying why: they need a year of stored history, and the only chain here
 * (`CBOE_CDN_DELAYED_CHAIN`) is UNVERIFIED for PERSIST. They are declared so
 * the refusal is part of the contract rather than an absence a later reader
 * fills in with a guess.
 *
 * IV values are passed through as Cboe publishes them. The per-contract
 * `iv` is a fraction (0.1443 is 14.43%) and `iv30` is already a percentage
 * (14.023); both were read off a captured SPY chain
 * (`backend/test/fixtures/vol.json`) and `termStructure.test.ts` holds the
 * factor of 100 between them to that fixture. The panel multiplies the
 * fraction by 100 once, at render, and shows `%` on both.
 */
/** One side of the risk reversal. Mirrors `SkewLeg` in `backend/src/ingestion/skew.ts`. */
export interface SkewLeg {
  strike: number
  /** The delta Cboe published on the chosen row — not 0.25 by fiat. */
  delta: number
  /** A fraction, like every per-contract IV on this payload. */
  iv: number
}

/** One expiry's 25-delta risk reversal. Mirrors `SkewPoint` in the backend. */
export interface SkewPoint {
  expiry: string
  dte: number | null
  put: SkewLeg | null
  call: SkewLeg | null
  /** put.iv - call.iv, as a fraction, only when both legs exist. */
  riskReversal: number | null
  /** The same in vol points (×100). */
  riskReversalPct: number | null
  ivMissing: number
  deltaMissing: number
  contracts: number
}

/**
 * ROADMAP 5.5 — the skew block on `GET /api/gex/vol`. A selection among rows
 * Cboe sent, by its published delta; nothing interpolated. `targetDelta` is on
 * the payload so the column header and the selection cannot disagree.
 */
export interface SkewBlock {
  targetDelta: 0.25
  points: SkewPoint[]
  ivUnits: 'FRACTION'
  basis: string
}

export interface VolResponse {
  symbol: string
  realData: boolean
  unavailableReason: string | null
  source: 'cboe' | null
  spot: number | null
  iv30: number | null
  tradeDate: string | null
  asOf: string | null
  delayedMinutes: number | null
  termStructure: {
    points: TermPoint[]
    ivUnits: 'FRACTION'
    iv30Units: 'PERCENT'
    basis: string
  } | null
  /** `null` when there is no chain; otherwise the block, possibly with no points. */
  skew: SkewBlock | null
  ivRank: null
  ivPercentile: null
  ivRankUnavailable: string
}

export interface FlowFilters {
  ticker: string
  minPremium: number
  optionType: 'ALL' | 'C' | 'P'
  orderType: 'ALL' | OrderType
  sentiment: 'ALL' | 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  minHeat: number
  unusualOnly: boolean
  /**
   * Show only signals the backend published with `synthetic: false`: prints a
   * vendor reported as trades. A signal with no `synthetic` field is not shown
   * under this filter, because a missing flag is not evidence of observation.
   */
  observedOnly: boolean
}

export interface StrategyLeg {
  optionType: 'C' | 'P'
  action: 'BUY' | 'SELL'
  strike: number
  expiry: string
  iv: number
  entryPrice: number
  qty: number
}

export interface BSResult {
  price: number
  delta: number
  gamma: number
  theta: number
  vega: number
  rho: number
  /**
   * Risk-neutral probability the option finishes in the money at expiry:
   * `N(d2)` for a call, `N(-d2)` for a put, under the `sigma` and `r` passed in.
   *
   * A model quantity, not a market fact, and not a probability of *profit* —
   * it ignores the premium paid. It exists because the optimizer was reading
   * `delta` as a probability, which is an approximation for a call and an
   * arithmetic error for a put: put delta is negative here, so `1 - delta`
   * returned 1.42 and the strategy ranking was driven by it.
   */
  probItm: number
}

/**
 * `GET /api/macro/quotes` → `{ quotes: SpotQuote[] }`.
 *
 * This replaces `MarketSnapshot`, which nothing imported and which no endpoint
 * has ever sent: it declared `ticker`, and the wire's key is `symbol`. It was
 * a slot waiting for the next reader to bind to it and silently render
 * `undefined` — the same shape of hazard as `PowerAlert.ml_score`.
 *
 * `timestamp` is milliseconds and is the quote's own clock, not receipt time,
 * so a tape can say how old its prices are. See `quoteTimestamp()` in the
 * connector for why that took a fix.
 */
export interface SpotQuote {
  clock?: 'vendor' | 'receipt'
  changeBasis?: 'close' | 'vendor' | 'conflict'
  previousClose?: number | null
  volumeBasis?: 'daily' | 'unspecified'
  symbol: string
  /**
   * Always a real price. Both connectors drop a row they cannot price rather
   * than publishing a null, so a quote on this board is a quote.
   */
  price: number
  /**
   * `null` where the source did not send one — not zero.
   *
   * These were `number`, so neither connector could say "not sent" and both
   * wrote a zero: Finnhub returns `d`/`dp` as null for any symbol with no
   * previous close, and the tape rendered that as a definite `+0.00%` in flat
   * styling. Absence and "unchanged" are different readings and the tape now
   * shows `—` for the first.
   */
  change: number | null
  changePct: number | null
  /**
   * `null` where the source does not report one.
   *
   * Finnhub's `/quote` carries current, change, percent change, high, low,
   * open and previous close — and no volume. Zero there would claim none
   * traded, which is a different statement from "this source does not say".
   */
  volume: number | null
  timestamp: number
  /** Which board this symbol came from. Twelve Data wins where both have it. */
  source: 'twelvedata' | 'finnhub'
}

/**
 * `GET /api/sentiment/news/headlines` → `{ headlines: NewsItem[], total }`.
 *
 * One shape whichever connector carried the story. The route used to send
 * NewsAPI's records and FMP's concatenated under this key, and they agree on
 * almost nothing: FMP has `symbol` where NewsAPI has `symbols[]`,
 * `publishedDate` where NewsAPI has `publishedAt`, no id at all, and the
 * literal `'fmp'` in the `source` field where NewsAPI puts the outlet's name.
 *
 * The page's old interface described only the NewsAPI half, so `symbols` was
 * `undefined` on every FMP item and `symbols.length` a TypeError — a page
 * crash waiting on an `FMP_API_KEY`, not on a code change. `publisher` and
 * `provider` are separate fields because the old single `source` meant two
 * different things depending on which half of the array you had read.
 */
export interface NewsItem {
  id: string
  title: string
  /** null when the vendor's value was not an http(s) URL; render no link. */
  url: string | null
  /** The outlet that ran it. FMP's feed names none, so: null. */
  publisher: string | null
  /** Which connector carried it. */
  provider: 'newsapi' | 'fmp' | 'eventregistry'
  publishedAt: string
  symbols: string[]
  /** The classification. See `sentimentBasis` for whose it is. */
  sentiment: 'bullish' | 'bearish' | 'neutral'
  /**
   * Who produced `sentiment` — never the outlet, either way.
   *
   * `keyword` is this service's own term list run over the headline, because
   * newsapi.org and FMP supply no score. `vendor` is Event Registry's own
   * article score, thresholded by us. Two provenances behind one field name is
   * what `source` meant before it was split into `publisher` and `provider`;
   * naming the basis stops the same conflation happening to the value.
   */
  sentimentBasis: 'keyword' | 'vendor'
}

/**
 * `GET /api/sentiment` → `{ scores, reddit: RedditSentiment[], newsCount, updatedAt }`.
 *
 * **`sentimentScore` runs -100…+100**, not -1…+1. The page previously declared
 * a `sentiment` field on this record — a name the wire has never carried — and
 * every consumer of it was calibrated for the smaller scale: a gauge computing
 * `((score + 1) / 2) * 100` and labels thresholded at ±0.2. Binding those to
 * the real field without rescaling would have typechecked, rendered a
 * confident colour, and called a score of 30 "VERY BULLISH" at 1550% width.
 *
 * `bullishMentions` / `bearishMentions` are **keyword hits summed over posts**,
 * not counts of posts and not shares of `mentions` — the connector adds a
 * whole post's term hits to both tallies, so they can exceed `mentions` and
 * cannot be turned into percentages of it. `sentimentScore` is already their
 * normalized difference, and is the only ratio here that means anything.
 */
export interface RedditSentiment {
  symbol: string
  mentions: number
  bullishMentions: number
  bearishMentions: number
  /** -100…+100. See the note above before rendering this. */
  sentimentScore: number
  topPosts: { title: string; score: number; url: string }[]
  updatedAt: string
  source: 'reddit'
}

/**
 * `GET /api/sentiment/earnings/calendar` → `{ earnings: EarningsEvent[] }`.
 *
 * FMP's calendar carries no company name and no session marker. The page used
 * to declare both — rendering a `BMO`/`AMC` badge that decided its own colour
 * off an `undefined` — and only ever displayed them from a hardcoded fallback
 * array that supplied what the wire does not.
 *
 * `date` is a calendar date in the issuer's local terms, not an instant.
 */
export interface EarningsEvent {
  symbol: string
  date: string
  /** Reported figures, present only after the release. */
  eps: number | null
  revenue: number | null
  epsEstimated: number | null
  revenueEstimated: number | null
  source: 'fmp'
}

/**
 * `POST /api/backtest` — how the signals a scanner filter selected actually
 * performed, read back through the same sample-gated, honesty-flagged tally
 * that answers `/api/track-record`. A backtest grades nothing: grading
 * happened once, when the outcome was recorded. Backend: `persistence/backtest.ts`.
 *
 * These types mirror the wire exactly, including the optional fields that carry
 * the honesty. `hitRate` is **absent, not zero**, when a bucket has fewer than
 * `minSample` graded outcomes — a suppressed rate and a 0% rate are different
 * facts, and binding `hitRate ?? 0` would erase the distinction the whole
 * endpoint exists to preserve. Read `suppressionReason` before `hitRate`.
 */
export interface ScannerFilter {
  kinds?: string[]
  underlyings?: string[]
  sides?: string[]
  minPremium?: number
  minSize?: number
  minScore?: number
  isoOnly?: boolean
  /** Epoch ms, inclusive. */
  from?: number
  /** Epoch ms, inclusive. */
  to?: number
}

/** The interval a bucket's outcomes were measured over, beside its horizon. */
export interface MeasuredInterval {
  n: number
  nUndated: number
  medianMs?: number
  minMs?: number
  maxMs?: number
  /** The horizon's nominal length. Absent for EXPIRY, which has none. */
  nominalMs?: number
}

export interface BacktestRow {
  kind: string
  horizon: 'M15' | 'H1' | 'D1' | 'EXPIRY'
  nTotal: number
  nGraded: number
  nUngraded: number
  /** Absent — never rendered as 0 — when the sample is below minSample. */
  hitRate?: number
  /** Median of the bucket's directional return AT THE HORIZON ENDPOINT.
   * Renamed from `medianExcursion` on 2026-09-23: nothing here observes a
   * path, so no field may be called an excursion. See F-9. */
  medianDirectionalReturn?: number
  /** `INCOMPLETE_POPULATION`: the backend could not show it read every row
   * the database counted, so it withheld the rate. Not a sample-size verdict. */
  suppressionReason?: 'INSUFFICIENT_SAMPLE' | 'INCOMPLETE_POPULATION'
  measuredInterval?: MeasuredInterval
}

export interface BacktestResponse {
  generatedAt: string
  /** The filter exactly as applied — never a silently dropped constraint. */
  filter: ScannerFilter
  /** Signals matching the filter before any exclusion. */
  matched: number
  rows: BacktestRow[]
  excluded: {
    synthetic: number
    eventTimeOnlyBasis: number
    rightsRefused: number
  }
  minSample: number
  notes: string[]
  storeKind: 'memory' | 'supabase'
  disclaimer: string
}

/**
 * `GET /api/track-record` — the deployment's whole measured record, through
 * the same tally `/api/backtest` uses. Rows are `BacktestRow`s: the backend
 * publishes one `TrackRecordRow` type for both routes.
 *
 * `counts.real` is the line that matters. On this deployment it is 0 — no
 * licensed feed, so every recorded signal is synthetic — and the morning view
 * says that in words rather than letting an empty table imply it.
 */
export interface TrackRecordResponse {
  generatedAt: string
  rows: BacktestRow[]
  excluded: {
    synthetic: number
    eventTimeOnlyBasis: number
    rightsRefused: number
  }
  minSample: number
  notes: string[]
  counts: { total: number; synthetic: number; real: number }
  storeKind: 'memory' | 'supabase'
  disclaimer: string
}

/**
 * `GET /api/flow/overnight` — buffered flow between the exchange's last
 * published regular close and its next open (ROADMAP 5.2).
 *
 * The window is the backend's, derived from the session calendar
 * (`backend/src/market/overnight.ts`). The browser never computes one: a
 * "since yesterday at 16:00" here would be wrong on every Monday, after every
 * holiday and after every half day.
 */
export interface OvernightWindow {
  authority: 'EXCHANGE_REGULAR_SESSION'
  /** `UNKNOWN` when the calendar would not answer for a date the walk touched. */
  state: 'ESTABLISHED' | 'UNKNOWN'
  from: string | null
  to: string | null
  /** True when `to` is today's published open rather than "now". */
  closedBySessionOpen: boolean
  basis: string
}

export interface OvernightFlowResponse {
  window: OvernightWindow
  data: FlowEvent[]
  count: number
  /** Rows with `synthetic: true` — not observed prints. */
  synthetic: number
  coverage: {
    buffered: number
    cap: number
    oldestBufferedAt: string | null
    processStartedAt: string
    /** False whenever any of the window could have been missed. */
    complete: boolean
    basis: string
  }
}
