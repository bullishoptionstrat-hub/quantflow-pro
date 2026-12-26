# Decisions — 2026-12-24

The operator delegated four decisions. Each is recorded here with the alternatives considered, the evidence and the reasoning, and then what was done. Nothing here was purchased, no Render plan or service was changed, and no live trading was enabled.

## A. Playbook sign-off (MASTER_PLAN Phase 3)

**Decision.** Adopt the three Phase 3 playbooks as pre-registered, versioned **hypotheses**, frozen before any data is examined:

- **P-001** Opening-range breakout (Zarattini and Aziz, 2023).
- **P-002** Intraday momentum: the first half hour predicts the last half hour (Gao, Han, Li and Zhou, *JFE* 2018).
- **P-003** Wyckoff spring / AMT failed auction, built on the existing sweep detector.

They are written in `research/hypotheses/` and pinned by hash. Then build the next Phase 3 deliverable: the P-002 detector.

**Alternatives considered.**
1. *Sign them off as trading rules.* Rejected. `docs/RESEARCH_2026-11-18.md` found no peer-reviewed evidence of an edge for ICT, SMC, AMT or Wyckoff, and ORB's published edge is gross of costs (one replication found it near zero net). Calling any of these a rule would assert what has not been measured.
2. *Freeze full sensitivity-grid pre-registrations* (`research/preregistrations/*.json`). Rejected for now. `validatePreregistration` requires the analysis and holdout datasets named by SHA-256, and no bar file exists yet. A FROZEN plan with invented dataset hashes would be a fabricated record. The grid plans are written when the data is.
3. *Build ORB first* (it is listed first in the plan). Rejected in favour of P-002 because P-002 has the strongest evidence of the three (a peer-reviewed journal paper on SPY), uses only two fixed instants per session, and needs no parameter the paper does not fix. ORB has an opening-range length and a stop rule that need more care.

**Evidence.** `docs/RESEARCH_2026-11-18.md` lines 90–92; MASTER_PLAN §3 Phase 3 ("Each has a pre-registration written before any replay").

**Outcome.** See the Phase 3 PR: three frozen hypothesis files, search-ledger rows, hash pins, and `backend/src/playbooks/intradayMomentum.ts` with a look-ahead (prefix) test. No real bars have been run through it.

## B. Journal migration (#171, per-user RLS)

**Decision.** Apply `20261206150000_journal_entries.sql` to production.

**Review.** Additive only (one new table, one function, two triggers on that table; nothing existing is altered or dropped). RLS is enabled and forced; the three policies are scoped to `authenticated` and `auth.uid() = user_id`; there is no anon policy and no delete policy. The table did not exist before, so no data could be lost. The trigger function pins `search_path = ''`.

**Alternative considered.** Leave it unapplied until `test-pg/journalEntries.pg.test.ts` runs. Rejected: that suite needs a PostgREST binary this container does not have, and the same policies can be probed directly in SQL on the live project inside a transaction that rolls back.

**Outcome.** Applied on 2026-12-26 (production version `20261226014439`). A rolled-back probe confirmed: own row readable, cross-user insert refused, frozen field edit refused, editable field edit allowed, delete affects 0 rows, other user and anon read 0 rows. 0 rows remain. Recorded in `docs/MIGRATION_READINESS.md` §3.

## C. Data providers

**Decision.** The single next spend is **ThetaData Options Standard, about $80/month** (price SEARCH_ONLY). Nothing was purchased. The full comparison is in `docs/PROVIDER_DECISION_RECORD.md` §8.

**Reasoning.** Live OPRA trades are already covered by the validated Tradier stream. What blocks the research program is *history* (H-001-v2's confirmatory window, playbook backtests), and ThetaData Standard is the cheapest listed tier with tick trades and NBBO back to 2012. Databento ($199/mo) and Massive (around $199/mo) cost more than twice as much for a need Tradier already meets live.

**Licensing.** OPRA separately licenses non-display use, and this system's engine, scorer and grader are non-display processing. The operator must confirm their OPRA category with the vendor in writing before buying.

**Free improvement identified, not implemented.** Read equity quotes from Tradier's REST API (already entitled through the brokerage account) as a second mark source for the grader (ROADMAP 1.3). Not done here: no Tradier quote has been read from this container, and this repo does not register a mark source that has never returned a price.

## D. Use the live Tradier data (MASTER_PLAN Phase 10)

**Brainstorm** (only fields already on the `FlowEvent` wire):

| Idea | Value | Risk of a fabricated metric | Verdict |
|---|---|---|---|
| Per-underlying call/put premium timeline | Shows when money moved and on which side, which the tape and leaders panels cannot | Low: sums of published `total_premium` by minute; side taken from `sentiment`, never inferred | **Build** |
| Sweep/block tape with dominant-leg direction | Readable list of the big prints | Low, but /flow already filters by order type and shows the dominant leg's contract | Later |
| Unusual ranking vs a published baseline | High, if the baseline were real | High: no persisted per-contract baseline exists (the chain is not persistable here), so the baseline would be the browser's last 500 signals, which is not a baseline | Refuse for now |

**Decision.** Build the per-underlying premium timeline on /flow. It is labelled with its window (the signals this browser holds since page load), counts constructed (`synthetic`) signals separately, splits a signal whose direction is NEUTRAL or unknown into its own series rather than assigning it a side, and shows no rate.

**Outcome.** See the Phase 10 PR.
