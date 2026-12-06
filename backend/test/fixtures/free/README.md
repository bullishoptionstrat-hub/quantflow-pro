Recorded 2026-12-03 via Firecrawl from api.fiscaldata.treasury.gov and publicreporting.cftc.gov (trimmed to fields read). Not hand-written values.

## eia_v2_series.json

**Constructed, not recorded.** api.eia.gov is refused by this container's
network policy and no EIA key is held here, so this body is built from the
response shape in EIA's API v2 documentation (`response.data[]` rows with
`period`, `series`, `value`, `units`), keyed by series id. The values are
illustrative. Re-record it from the live API (four requests, `length=2`) once
a key and network access exist, and delete this note.
