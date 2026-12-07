# QCaller Enterprise

A web CRM for real-estate sales teams that works with the QCaller Android app.

- The owner adds or imports leads and assigns them to reps.
- Leads appear in each rep's QCaller under **Today's calls**.
- Calls are recorded on the phone and uploaded. Gemini transcribes them.
- While a project is in **learning mode**, calls build a playbook for it. After the owner stops learning, each call is scored with tips, and the owner gets a daily per-rep summary.

It is one Cloudflare Worker: an API, the web app (`web/`, React + Vite), D1 for data, Workers KV for recordings (kept 14 days, up to 25 MB each; no card needed on the free plan), and cron for AI jobs and reports.

| Path | What |
|---|---|
| `worker/src/` | API (`api/`), Gemini pipeline (`ai/`), auth, jobs |
| `web/src/` | CRM screens (glass style, `glass.css` + `app.css`) |
| `shared/domain.ts` | Stages, scoring criteria, phone masking, Today priority, CSV import, used by both |
| `migrations/` | D1 schema |
| `knowledge/` | Researched starting knowledge for The Clermont and One City Rohtak. It's loaded as project sources the first time the owner signs in. |
| `docs/device-api.md` | Phone API contract used by QCaller |

## Run locally

```powershell
npm install
Copy-Item .dev.vars.example .dev.vars   # then fill GEMINI_API_KEY and OWNER_EMAIL; DEV_LOGIN=1 allows email sign-in
npm run db:migrate:local
npm run build
npm run dev:worker                      # http://127.0.0.1:8787
```

For live UI editing, run `npm run dev` too: Vite serves on 5173 and sends `/api` to the Worker. On a phone, run `adb reverse tcp:8787 tcp:8787` and pair QCaller with server `http://127.0.0.1:8787`.

Checks: `npm run typecheck` and `npm test`.

Locally there is no cron. Uploads start their AI job straight away when `DEV_LOGIN=1`. To run the cron by hand:
`curl "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"`

## Deploy (Cloudflare)

1. `npx wrangler login`
2. `npx wrangler d1 create qcaller-enterprise`, then put the printed `database_id` in `wrangler.jsonc`.
3. `npx wrangler kv namespace create RECORDINGS`, then put the printed `id` in `wrangler.jsonc`.
4. `npm run db:migrate:remote`
5. Secrets. Each command asks for the value, so it never appears on the command line:
   - `npx wrangler secret put GEMINI_API_KEY` (a key with billing on)
   - `npx wrangler secret put GOOGLE_CLIENT_ID` (Google Cloud › OAuth client, type Web, with your Worker URL as an authorised JavaScript origin)
   - `npx wrangler secret put OWNER_EMAIL` (one or more Google emails, comma-separated; each becomes an owner)
   - `npx wrangler secret put COMPANY_NAME`
   - **Never** set `DEV_LOGIN` in production.
6. `npm run deploy`
7. Open the Worker URL and sign in with Google as an `OWNER_EMAIL` address. The first owner to sign in creates the company and the two seeded projects.

Optional: report email through Cloudflare Email Routing. Add a `send_email` binding named `EMAIL` and set `REPORT_FROM_EMAIL`.

The Workers free plan allows 10 ms CPU per request. Long AI work waits on the network, but a paid Workers plan ($5/month) gives headroom if you see "exceeded CPU" errors.
