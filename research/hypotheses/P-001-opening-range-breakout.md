# P-001 — Opening-range breakout (ORB), as a hypothesis

Registered: 2026-12-24. Status: **FROZEN / UNTESTED**. No bar file has been run through it, and no detector for it exists yet.
Any change to a definition below after any outcome is viewed is P-001-v2, recorded in `research/SEARCH_LEDGER.csv`; this file is not edited. Pinned by hash in `backend/test/playbookHypotheses.test.ts`.

## Source, and what it does and does not establish

Zarattini and Aziz (SSRN 2023, working paper) report a 5-minute opening-range breakout on QQQ. Their reported returns assume no spread or slippage. One independent replication found the gross effect reproduces and the net effect is about zero (`docs/RESEARCH_2026-11-18.md`). So the claim under test is narrow: **does a published ORB rule have a positive return net of stated costs on this deployment's instruments?** The prior is that it does not.

## Rule (fixed here)

- Instruments: SPY and QQQ, 1-minute bars aggregated to the first 5-minute bar of the regular session.
- Opening range: the high and low of the first 5 minutes after the published open (09:30–09:35 ET; the calendar decides the open).
- Direction: the first 5-minute bar's close above its open is LONG; below is SHORT; equal is no trade.
- Entry: the open of the next 1-minute bar (09:35).
- Stop: the opposite end of the opening range.
- Target: none. Exit at the published close (13:00 on a half day) if the stop is not hit.
- One trade per instrument per session.

## Measurement

- Net R per trade, with costs supplied by the run (no default) through `research/costModel.ts`.
- A bar touching the stop is the stop. A missing minute before the exit makes the session a GAP and it is not graded.
- No rate, mean or interval is published below 30 graded sessions per instrument.
- Walk-forward folds and PBO/DSR from `research/` apply as for every playbook.

## What this is not

Not a trading rule. A positive gross result with a non-positive net result is the expected outcome and is reported as such.
