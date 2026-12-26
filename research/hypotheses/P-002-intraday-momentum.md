# P-002 — Intraday momentum: the first half hour predicts the last half hour

Registered: 2026-12-24. Status: **FROZEN / UNTESTED**. A detector exists (`backend/src/playbooks/intradayMomentum.ts`); no real bar file has been run through it.
Any change to a definition below after any outcome is viewed is P-002-v2, recorded in `research/SEARCH_LEDGER.csv`; this file is not edited. Pinned by hash in `backend/test/playbookHypotheses.test.ts`.

## Source, and what it does and does not establish

Gao, Han, Li and Zhou, *Journal of Financial Economics* 2018: SPY's return over the first half hour (from the previous close) predicts its return over the last half hour, with an R² of about 1.6%. The edge per trade is small and cost-sensitive. The claim under test: **is the sign of the first half-hour return a better-than-chance predictor of the sign of the last half-hour return on SPY and QQQ, and is the strategy's mean return positive net of stated costs?**

## Definitions (fixed here)

Rules version: `intraday-momentum-rules/1`. Parameters: none are tuned; the instants below come from the paper and the market calendar.

- Session bounds come from the market calendar. A half day closes at 13:00, so its last half hour is 12:30–13:00.
- **Previous close**: the close of the 1-minute bar whose `closedAt` equals the previous session's published close. Weekends and holidays are skipped by the calendar. A date the calendar cannot answer for makes the session UNMEASURABLE.
- **First half-hour return** r1 = close of the bar whose `closedAt` is open + 30 minutes, divided by the previous close, minus 1. Known at open + 30 minutes.
- **Signal**: r1 > 0 is LONG; r1 < 0 is SHORT; r1 = 0 is NO_SIGNAL.
- **Entry**: the close of the bar whose `closedAt` is the published close minus 30 minutes.
- **Exit**: the close of the bar whose `closedAt` is the published close.
- **Outcome** (known at the close): gross directional return = side × (exit / entry − 1), in basis points. Net = gross − the round-trip cost in basis points supplied by the run. There is no default cost.
- A required bar that is absent makes the session UNMEASURABLE with the missing instant named. It is never filled. It is known at the `closedAt` of the first bar after that instant, or not at all if none follows.

## Measurement

- Hit rate (sign of last half hour equals the signal) and mean net return, each published only at n ≥ 30 measured sessions per symbol, with a Wilson interval for the hit rate.
- NO_SIGNAL and UNMEASURABLE sessions are counted and excluded.
- Every event carries `knownAt`. A run over a prefix of the bars must equal the full run cut at the prefix's last close.

## What this is not

Not a trading rule and not evidence of an edge until the measurement above is run on imported bars and passes the walk-forward and overfitting checks in `research/`.
