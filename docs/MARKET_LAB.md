# Market Lab

Open **Market Lab** in the desk sidebar, **Markets** on mobile or press **g** then **i**. The page lives at `/markets/` behind the same middleware as the watchlist. The global command palette accepts `SPY CHART`, `ES SCEN`, `QQQ ALERT`, `NVDA BRIEF`, `SCAN`, `PORTFOLIO` and `WIDGETS`. An ordinary ticker in the lab opens a chart. Company names are a small local directory. Commands only navigate.

## First session

1. Choose **Data**. Load daily CSV history or use the optional private feed for a US stock or ETF. Select a ticker before uploading a file without a symbol column.
2. In **Monitor**, use **Edit lists** to add loaded symbols or copy the existing flow watchlist. Pin up to four symbols. **Widgets** combines board quotes, daily futures, candles, analyst mix, a 90-bar simulation and model risk. These are web panels.
3. Use **Chart** to inspect each bar, toggle indicators or compare close-to-close returns starting on the first shared date. Ranges use 7, 14, 30, 90, 252 and 1,260 bars. The cone begins at the final completed close, even when the cursor inspects an older candle.
4. **Scenarios** controls the horizon and volatility window used on the chart and in **Brief**. The research brief keeps the daily close, its change, its percentage and the indicator values on the same series. With imported history, use daily CSV or the browser print dialog to save a PDF.
5. **Portfolio** tracks manual long USD shares and ETFs. Use a single average cost per symbol. Fresh quotes or same-date daily closes price the book. Missing marks suppress totals, P&L percentages and weights. Loss flags omit lots, taxes, trading costs and wash-sale rules. There is no order placement.

## Inputs

Use UTF-8, comma-separated headers, plain decimals and YYYY-MM-DD dates. Imports are atomic. File limit is 4 MB. The daily chart does not accept the one-minute replay format.

| File | Header | Requirements |
| --- | --- | --- |
| Bars | `symbol,date,open,high,low,close,volume` | Symbol and volume optional. One complete daily bar per date strictly before today in New York. Maximum 3,000 bars per instrument, 80 series and 60,000 bars in memory. |
| Analysts | `symbol,date,firm,rating,target` | Buy, hold or sell. The most recent dated observation from each firm contributes equally. Different target horizons are possible. |
| Valuations | `symbol,date,market_cap,pe` | One snapshot per instrument. Positive USD market cap and optional positive trailing P/E. |
| Positions | `ticker,shares,cost,sector` | Sector optional. Cost is per share. A file replaces the ledger after confirmation. |

Supply consecutive trading days with a consistent session definition and adjustment method. The app checks dates, duplicates, price ordering, positivity and missing volume. It cannot verify market holidays, missing sessions, corporate actions, contract rolls or the accuracy of supplied data. Futures symbols here are research labels. The app never substitutes ETFs for futures. Rates and price-unit risks use 252 sessions per year.

## Reading the results

- RSI uses Wilder smoothing over 14 changes. MACD uses 12 and 26 EMAs with a 9 EMA signal. Bands use 20 daily closes and two population standard deviations. Rolling VWAP is a daily typical-price proxy. RVOL uses 20 preceding sessions, excluding the observation being scored.
- Golden and death crosses refer to a new 50/200 SMA crossover. A squeeze means the 20-day relative band width is at or below the sixth-smallest of the previous 60 widths.
- The five checks are close above SMA20, SMA50 above SMA200, RSI at least 50, MACD above signal and RVOL at least 1.5. Missing inputs suppress the score. A score of four or five enters an exploratory long study at the next open and exits at the fifth close. No overlapping positions. A configurable round-trip cost starts at five basis points. The test describes the supplied sample and does not validate a strategy.
- Zero price drift in geometric Brownian motion keeps the mean at the last close. Log returns have a drift adjustment of minus half the variance. The 95% pointwise interval uses the 2.5th and 97.5th percentiles. A path can cross either boundary before the horizon. The separate block model draws 2,000 reproducible paths using five consecutive daily log returns per block with replacement. It retains historical drift.
- One-sided 95% VaR is the starting price minus the fifth percentile. Expected shortfall uses the mean of the worst 5% of outcomes. Risk is per long unit, before contract multipliers. The 10% statistic is the probability of finishing more than 10% away in either direction. Historical GBM coverage uses preceding information only and advances by a full horizon. Both historical checks use the application's minimum sample threshold.

## Deployment and privacy

The regular board reads the existing `/api/macro/quotes` cache every 30 seconds. Adding a ticker does not extend provider subscriptions. Supported changes are recalculated from the same provider's previous close. Contradictory fields without that close are withheld. Alerts and fresh portfolio marks require a provider timestamp no more than five minutes old. A timestamp alone cannot certify a real-time entitlement.

Rule monitoring runs in a visible Market Lab tab. The first valid observation after an interruption or feed switch only arms the rule. Crossings require a newer quote and enforce a five-minute cooldown. Enable audio and browser notifications in each tab. Quiet hours use New York time. The latest 100 notices stay in memory. A closed or suspended browser offers no delivery guarantee.

CSV mode requires no new keys. Optional `GET /api/macro/daily?symbol=SPY` needs private research mode, a real authenticated session, a matching Supabase user ID in `MARKET_HISTORY_USER_ID` and a dedicated server-side Twelve Data credential in `MARKET_HISTORY_KEY`. Confirm plan and display rights before setting these. The key must differ from the spot poller's key. Each manual fetch consumes provider credits. The route is limited to eight requests per minute per IP, requests up to 1,500 bars ending before today ET, skips redirects, and rejects malformed or mismatched data. The response is private and uncached. There is no automated polling for history. The application's export buttons exclude provider history.

Lists, pins, notes, rules, preferences and holdings use account-scoped, unencrypted browser storage. Demo mode uses the local device namespace. Avoid shared devices. JSON backup and restore cover only that local workspace. Account backup is a manual opt-in snapshot of lists and pins in the existing Supabase `saved_filters` table. It requires the owner-only policies in `supabase/schema.sql`. The latest snapshot is used for restore. Quotes, imported market data, analyst observations, valuations and fired alerts are excluded. Leave the page or refresh to discard session data.

This web feature adds no subscription gates, native Android widgets, background monitoring service, brokerage connection or automatic trading.
