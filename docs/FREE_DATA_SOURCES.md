# Free data sources

Checked 2026-12-03. This container's network policy refuses every one of these
hosts directly, so every page below was read through Firecrawl. A source marked
**SEARCH_ONLY** was seen only in search results. **NOT RE-READ** means an
earlier pass on the same date summarised it, but its wording was not re-read
here, so no quote from it appears in this file or in `rights.ts`. Only the
quotes in the "Verbatim" column were matched against the page text in this pass.

"Free" is a price, not a licence. Some of these are free only for
non-commercial use, and this program publishes derived results (the track
record) to anyone who can reach the backend.

## No free source offers real-time OPRA options trades

OPRA licenses real-time options data per display and, separately, for
non-display use (see `docs/PROVIDER_DECISION_RECORD.md`). The free sources here
give delayed chains (Cboe CDN, already connected), cleared-volume totals (OCC),
weekly positioning (CFTC) and macro series. None of them is an options tape.
Adding them does not change the fact that this deployment observes no options
flow without a paid, entitled feed.

## Table

| Source | Data | Key | Terms status | Verbatim (read 2026-12-03) | Decision |
|---|---|---|---|---|---|
| U.S. Treasury FiscalData | Debt to the Penny (daily) | none | READ — fiscaldata.treasury.gov/about-us/ | "The data on this site is available to copy, adapt, redistribute, or otherwise use for non-commercial and commercial purposes." | **ADDED** (`treasury`, `TREASURY_FISCALDATA`, PERMITTED in both modes and capabilities) |
| CFTC Commitments of Traders (Traders in Financial Futures, futures only) | Weekly positioning by trader class: E-mini S&P 500, Nasdaq mini, VIX futures | none | READ — cftc.gov/WebPolicy/index.htm | "Government information at the CFTC website is in the public domain. Public domain information may be freely distributed and copied, but it is requested that in any subsequent use the CFTC be given appropriate acknowledgement." | **ADDED** (`cftc`, `CFTC_COT`, PERMITTED). The macro page names the CFTC. |
| BLS | CPI, payrolls, unemployment | v1 none; v2 free key | READ — bls.gov/bls/linksite.htm | "You are free to use our public domain material without specific permission, although we do ask that you cite the Bureau of Labor Statistics as the source." | Not added. Permitted, but FRED already carries the same series. A second path to the same numbers is a second thing to keep correct. |
| EIA | Energy prices, inventories | free key | READ — eia.gov/about/copyrights_reuse.php | "You may use and/or distribute any of our data, files, databases, reports, graphs, charts, and other information products that are on our website…" | **ADDED** (`eia`, `EIA_OPEN_DATA`, PERMITTED in both modes; needs `EIA_API_KEY`). Weekly crude stocks ex-SPR, WTI and Brent spot, Henry Hub spot. No body recorded from the live API: the host is refused here and no key is held, so the parser fixture is constructed from EIA's documented v2 shape. |
| Alpha Vantage (free key) | Quotes, fundamentals, indicators | free key | READ — alphavantage.co/terms_of_service/ | The licence is "for personal, non-commercial use"; commercial use includes when "You are using the Alpha Vantage Platform as or on behalf of a corporation, firm, partnership, trust or any other association and not as an individual." | **Refused.** It is permitted only for an individual's private research, which code cannot establish, and prohibited for any deployment shown to others. Twelve Data already supplies quotes. |
| SEC EDGAR | Filings, submissions, XBRL facts | none; a User-Agent naming the requester is required | NOT RE-READ | — | Not added. Fair access requires a User-Agent that names the operator and a contact address. This repo must not invent that identity or send it for the operator. It needs its own variable and a connector that refuses to run without it. |
| BEA | GDP, PCE, income | free key | NOT RE-READ; the API terms PDF was never read | — | Not added. UNVERIFIED. FRED carries the headline series. |
| Federal Register | Rules, notices | none | NOT RE-READ | — | Not added. Not market data. |
| ECB Data Portal | EUR reference FX rates | none | NOT RE-READ | — | Not added. UNVERIFIED. |
| World Bank | Development indicators | none | NOT READ | — | Not added. Annual series; low value here. |
| FINRA short sale volume | Daily off-exchange short volume | none | Existing registry entry `FINRA_SHORT_VOLUME` (UNVERIFIED, quote already in `rights.ts`) | see `rights.ts` | Not connected. The quoted terms in the registry restrict predictive-analytics use. |
| Tiingo (free) | EOD prices, IEX quotes | free key | NOT READ (no terms page reached) | — | Not added. Cannot classify without the terms. |
| Nasdaq Data Link (free sets) | Assorted | free key | NOT READ | — | Not added. Each dataset carries its own licence. |
| Binance public market data | Crypto books, trades | none | SEARCH_ONLY | — | Not added. Terms not read. |
| Kraken public market data | Crypto books, trades | none | SEARCH_ONLY | — | Not added. Terms not read. |

## What was added

- **`treasury`**: `backend/src/ingestion/connectors/treasury.ts`. Keyless. Debt
  to the Penny, polled hourly (the data updates once per business day). Served
  at `/api/macro/treasury` and shown on the macro page.
- **`cftc`**: `backend/src/ingestion/connectors/cftc.ts`. Keyless. Traders in
  Financial Futures for three markets, polled every six hours (the report is
  weekly). Served at `/api/macro/cot` and shown on the macro page. The report
  date is the Tuesday the positions are as of, not the release day, and the
  page says so.

Both are registered in `rights.ts` with the quoted terms. Both report health
every cycle and appear on the Settings page with their state and rights class.
Parsers are tested against responses recorded from the real APIs
(`backend/test/fixtures/free/`). Neither connector has run from this container,
because the hosts are refused here.

## Keys the operator must obtain

None for the two sources added here. Every other disabled connector names its
enabling variable on the Settings page.

## Alpaca historical 1-minute bars (2026-12-27)

`npm run research:alpaca-bars` (backend) writes SPY/QQQ minute bars as the CSV
`/setups` accepts, plus a `manifest.json`. It is a CLI, not a connector:
nothing is stored in the database. Read through Firecrawl on 2026-12-27; both
`data.alpaca.markets` and `alpaca.markets` are refused by this container.

- **Entitlement (docs page "About Market Data API").** The free Basic plan
  covers US stocks and ETFs with historical data "Since 2016", a "Historical
  data limitation" of "latest 15 minutes", real-time coverage from IEX only,
  and 200 historical calls a minute. Alpaca's FAQ says the historical `feed`
  parameter defaults to `iex`; this tool has no default and records the feed.
- **Terms (Master Market Data Services User Agreement, last updated Oct 19,
  2026).** Section 6(b): an individual may use Market Data "solely for your
  personal, non-commercial purposes", within the uses in the account holder's
  Use Declaration, and "you may not Redistribute Market Data". 20(d): on
  termination, delete stored and historical copies within 5 business days.
  9(i): Market Data may not be made available "through any Machine Context
  Interface or to any AI Tool that may retain, train on or use Market Data for
  its own purposes" unless the Product T&Cs permit it. The Basic plan's Product
  T&Cs were not read.
- **Classification.** `ALPACA_BARS` is UNVERIFIED for DISPLAY and PERSIST in
  `PRIVATE_RESEARCH` (the licence turns on a Use Declaration code cannot read)
  and PROHIBITED for both in `PUBLIC_COMMERCIAL` (redistribution). The CLI
  asks the connector gate first, so it refuses to run in commercial mode.
- **9(i) is why no sample was pulled through an AI tool.** The data host is
  refused here, and fetching bars through an MCP connector into an assistant's
  context to run the playbooks would be the use 9(i) restricts. A person runs
  the CLI on their own machine. No CLI or route runs P-001..P-003 over a file
  yet; the detectors in `src/playbooks/` are called from tests only.
