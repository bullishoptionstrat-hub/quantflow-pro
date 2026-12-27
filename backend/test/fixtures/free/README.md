Recorded 2026-12-03 via Firecrawl from api.fiscaldata.treasury.gov and publicreporting.cftc.gov (trimmed to fields read). Not hand-written values.

## eia_v2_series.json

**Constructed, not recorded.** api.eia.gov is refused by this container's
network policy and no EIA key is held here, so this body is built from the
response shape in EIA's API v2 documentation (`response.data[]` rows with
`period`, `series`, `value`, `units`), keyed by series id. The values are
illustrative. Re-record it from the live API (four requests, `length=2`) once
a key and network access exist, and delete this note.

## alpaca_bars_spy.json

**Constructed, not recorded.** data.alpaca.markets is refused by this
container's network policy and no Alpaca key is held here, so the two pages are
built from the response shape in Alpaca's historical-bars reference
(`bars[]` with `t,o,h,l,c,v,n,vw`, `symbol`, `next_page_token`). The second page
deliberately skips 09:33 ET and sends one bar with no `v`, so the gap report and
the null-volume path are exercised. Re-record it from the live API (two pages of
SPY, `feed=iex`, `limit` small enough to paginate) once a key and network access
exist, and delete this note.
