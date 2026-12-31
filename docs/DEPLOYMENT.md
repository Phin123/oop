# Deploying the backend

**For staging, follow `STAGING.md`**, which needs no terminal. This page is the reference, and covers production.

You need a Supabase project, a host that runs containers continuously, and an OpenAI key. Do everything twice: once for **development/staging** and once for **production**, with separate projects and keys.

## 1. Supabase

1. Create the project. Choose a region close to your users.
2. Apply the database changes, using the Supabase CLI:

   ```bash
   supabase link --project-ref YOUR_PROJECT_REF
   ```

   ```bash
   supabase db push
   ```

3. In **Storage**, check that the bucket `originals` exists and is private.
4. In **Authentication**, keep email sign-in on, require email confirmation, and set up your own SMTP sender. The built-in sender is only for testing.
5. In the **Data API** settings, turn the API off if the apps will only use ours. Access rules protect the data either way.

## 2. Settings

Give both processes the same settings. Store them as secrets on the host. `server/.env.example` lists them all.

| Setting | Where it comes from |
|---|---|
| `DATABASE_URL` | Supabase, Connect. Use the direct connection or **session** pooler, not the transaction pooler. Connections are always encrypted and checked against Supabase's certificate, which is built in. |
| `SUPABASE_URL` | Supabase, project settings |
| `SUPABASE_SERVICE_KEY` | Supabase, API keys: the secret key (`sb_secret_...`). It bypasses all access rules; never put it in an app. |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | OpenAI. The model must support structured outputs, image input and PDF input. |
| `FIRECRAWL_API_KEY` | Optional |
| `TRUST_PROXY_HOPS` | How many proxies your host puts in front of the API, usually 1. If it is wrong, all users share one rate limit. |

The server will not start with a setting missing. A database hosted outside Supabase also needs `DATABASE_CA_CERT`.

## 3. Check the AI model

Run this before first use and whenever you change `OPENAI_MODEL`. It makes 12 paid requests.

```bash
cd server && npm ci && npm run evaluate-ai
```

## 4. Run

Build one image:

```bash
docker build -t oop-server server
```

Run it as two services:

| Service | Command | Notes |
|---|---|---|
| API | `node src/api.ts` | Port 8080. Health check: `/healthz`. Serve over HTTPS only. |
| Worker | `node src/worker.ts` | No port. Must run continuously: hosts that sleep when idle will stop reminders. |

Start with one of each and 1 GB of memory for the worker. Several workers can run together. API rate limits are kept per process, so two API copies allow twice the rate.

## 5. Watch

Logs are JSON and contain no saved content, intentions or links. Set alerts on:

| Signal | Alert when |
|---|---|
| Worker `health` line, `oldest_reminder_seconds` | Over 120 |
| Worker `health` line, `oldest_job_seconds` | Over 600 |
| No worker `health` line | For 5 minutes |
| API `request` lines with status 500 or above | Over 1% |

## 6. Update and recover

- **Update:** apply database changes first, then deploy the worker and API. Stopping a process mid-task is safe: its work is picked up when its claim expires.
- **Undo:** redeploy the previous image. Never edit a database change that production already has; add a new one.
- **Backups:** Supabase backs up the database on paid plans, but **not the stored files**. Decide on a file backup before launch, and practise a restore.

## Not connected yet

Reminders are calculated, recorded and logged, but **not delivered to phones**. Apple delivery comes in Phase 2 and Android in Phase 4. Until then `notification_history` rows marked `submitted` have a message id starting `log:`.
