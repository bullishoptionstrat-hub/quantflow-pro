# Deploying the backend to Fly.io

The backend moves from Render (suspended for billing) to Fly.io, into the Fly
organization `alex-morhan`. Run these commands on your own machine. Nothing here
has been run against Fly: this repository's sandbox cannot reach fly.io.

Files: `backend/Dockerfile`, `backend/.dockerignore`, `backend/fly.toml`.
`backend/test/flyConfig.test.ts` checks `fly.toml` against the code. The root
`render.yaml` stays and is still the authoritative list of variable names.

## 1. Install flyctl and sign in

```bash
# macOS:   brew install flyctl
# Linux:   curl -L https://fly.io/install.sh | sh
# Windows: pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"
fly auth login
```

## 2. Create the app

```bash
cd backend
fly apps create quantflow-pro-backend --org alex-morhan
```

If the name is taken, choose another and change `app = ...` in `fly.toml` to
match. (`fly launch --no-deploy --org alex-morhan --copy-config` from `backend/`
also works; answer "no" to any offer to create databases.)

## 3. Set secrets

Replace each `<...>` with the real value. Never commit these. Leave out any
connector you do not use; it reports `disabled` on `/api/health`.

**Rotate first.** Keys were committed to this public repository in the past
(see `docs/SECURITY_ROTATION.md`). Use freshly rotated keys here, not old ones.

```bash
fly secrets set \
  FRONTEND_URL="https://<your-app>.vercel.app" \
  SUPABASE_URL="https://<project-ref>.supabase.co" \
  SUPABASE_SERVICE_KEY="<service-role-key>" \
  TWELVE_DATA_API_KEY="<key>" \
  TRADIER_TOKEN="<token>" \
  POLYGON_API_KEY="<key>" \
  FINNHUB_API_KEY="<key>" \
  EVENT_REGISTRY_API_KEY="<key>" \
  FRED_API_KEY="<key>" \
  FLASHALPHA_API_KEY="<key>" \
  MARKETDATA_TOKEN="<token>" \
  FMP_API_KEY="<key>" \
  NEWS_API_KEY="<key>" \
  COINGECKO_API_KEY="<key>" \
  REDDIT_CLIENT_ID="<id>" \
  REDDIT_CLIENT_SECRET="<secret>" \
  REDDIT_USER_AGENT="QuantFlowPro/1.0" \
  SCHWAB_APP_KEY="<key>" \
  SCHWAB_APP_SECRET="<secret>" \
  SCHWAB_REFRESH_TOKEN="<token>" \
  TASTYTRADE_USER="<user>" \
  TASTYTRADE_PASS="<password>" \
  FIRECRAWL_API_KEY="<key>"
```

Optional switches (`sync: false` in `render.yaml`, so they have no default):
`STOOQ_ENABLED`, `DEMO_MODE` (only with the frontend's `NEXT_PUBLIC_DEMO_MODE=1`).
`SIMULATION_MODE` is `off` in `render.yaml`; set it with `fly secrets set` or add
it to `[env]` if you want the same. Non-secret settings (`NODE_ENV`, `PORT`,
`BUSINESS_MODE`, `TRUST_PROXY_HOPS`, `AUTH_CACHE_TTL_SECONDS`,
`TRADIER_UNIVERSE_*`) are already in `fly.toml [env]`.

`supabase/schema.sql` and every file in `supabase/migrations/` must already be
applied to that Supabase project (see CLAUDE.md).

## 4. Deploy and verify

```bash
fly deploy
curl https://quantflow-pro-backend.fly.dev/api/health
fly logs
```

`fly.toml` keeps one machine running (`min_machines_running = 1`,
`auto_stop_machines = "off"`). The grader needs a running process to take exit
marks at the M15/H1/D1 checkpoints; a stopped machine grades nothing. That may
cost money. To trade grading for cost, set `min_machines_running = 0` and
`auto_stop_machines = "stop"`.

## 5. Point the frontend at Fly (Vercel)

In the Vercel project (root directory `frontend`), Settings → Environment
Variables, for Production:

- `BACKEND_URL` = `https://quantflow-pro-backend.fly.dev`
- `NEXT_PUBLIC_WS_URL` = `https://quantflow-pro-backend.fly.dev`

Then redeploy the frontend (Deployments → Redeploy). `NEXT_PUBLIC_*` values are
built in, so a redeploy is required.

`FRONTEND_URL` on the backend (step 3) must be the exact Vercel URL (scheme,
no trailing slash): `server.ts` builds its CORS allow-list from it
(`[FRONTEND_URL, http://localhost:3000]`), so the browser's direct socket
connection is refused otherwise. There is no separate `CORS_ORIGINS` variable.
Change it with `fly secrets set FRONTEND_URL=...`; that restarts the machine.

## 6. Retire Render

Once `/api/health` answers on Fly and the frontend works, delete the suspended
Render service in the Render dashboard, or leave it suspended. `render.yaml`
stays in the repo either way.
