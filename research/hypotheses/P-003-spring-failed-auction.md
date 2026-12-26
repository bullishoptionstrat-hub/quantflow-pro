# P-003 — Wyckoff spring / AMT failed auction, as a hypothesis

Registered: 2026-12-24. Status: **FROZEN / UNTESTED**. No detector exists for it beyond the sweep detector it reuses.
Any change to a definition below after any outcome is viewed is P-003-v2, recorded in `research/SEARCH_LEDGER.csv`; this file is not edited. Pinned by hash in `backend/test/playbookHypotheses.test.ts`.

## Source, and what it does and does not establish

Wyckoff's "spring" and auction market theory's "failed auction" both describe price trading through a prior extreme, finding no follow-through, and returning inside. `docs/RESEARCH_2026-11-18.md` found **no peer-reviewed evidence of an edge** for Wyckoff or AMT. This file exists so the rule is written down before anyone looks at data, not because there is a reason to expect it to work.

## Rule (fixed here)

- Level: the prior session's value-area low (for a spring, LONG) or value-area high (for an upthrust, SHORT), from `structure/profile.ts` on COMPLETE days only.
- Event: the `SWEEP` event from `structure/` against that level, reclaimed within the sweep detector's own window at its shipped parameters.
- Entry: the close of the reclaim bar.
- Stop: the sweep's extreme.
- Target: the prior session's POC.
- Costs are supplied by the run; there is no default.

## Measurement

As P-001: net R per trade, n ≥ 30 before any rate, walk-forward and PBO/DSR, GAPs counted and never graded.

## What this is not

Not a trading rule. A null result is the expected outcome.
