# Setting up staging

Staging is a private test copy of the backend. You need a web browser and about five values to copy. Nothing here needs a terminal.

**Cost, as far as we could check in December 2026:** the background worker on Render starts at about $7 a month. The API runs on Render's free plan and Supabase has a free plan. OpenAI charges for use. Check the prices shown when you sign up.

**Keep these values private.** Paste them only into the pages named below. Never put them in a chat, an email or this repository, which is public.

## Step 1: Supabase (database, sign-in, files)

1. Create an account at [supabase.com](https://supabase.com) and a new project called `oop-staging`.
2. For the database password, use **letters and numbers only**, at least 24 of them. Symbols break the address you will copy next. Save it in a password manager.
3. For the region, choose **Central EU (Frankfurt)**, next to the servers in step 4.
4. When the project is ready, collect three values:

| Value | Where to find it |
|---|---|
| `DATABASE_URL` | **Connect** button, then **Session pooler**. Copy the address and replace `[YOUR-PASSWORD]` with your password. It must contain `:5432`. |
| `SUPABASE_URL` | Project settings, looks like `https://abcdefgh.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Project settings, **API keys**, the **secret** key, starting `sb_secret_`. Not the publishable one. |

## Step 2: GitHub (permission to update and test staging)

1. Open the repository on GitHub, then **Settings**, **Environments**, **New environment**. Name it exactly `staging`.
2. Under **Environment secrets**, add `DATABASE_URL` and `SUPABASE_SERVICE_KEY`.
3. Under **Environment variables**, add `SUPABASE_URL`.

## Step 3: Create the tables

1. In the repository, open **Actions**, then **1. Update staging database**.
2. Press **Run workflow**, then the green button. Wait for a green tick.

If it goes red, open it: the message says which value to correct.

## Step 4: OpenAI and Render (the running service)

1. At [platform.openai.com](https://platform.openai.com), create a project for staging, add a small amount of credit, **set a monthly spending limit**, and create an API key.
2. Choose a model that accepts images and PDFs and supports structured outputs. A small one such as `gpt-5-mini` is a sensible first try; check it is still offered. Step 5 tests your choice.
3. At [render.com](https://render.com), sign up with GitHub and allow it to see this repository.
4. Choose **New**, then **Blueprint**, and select the repository. Render reads `render.yaml` and asks for five values: the three from step 1, plus `OPENAI_API_KEY` and `OPENAI_MODEL`.
5. Press **Apply** and wait until `oop-staging-api` and `oop-staging-worker` both show as live.
6. Copy the address of `oop-staging-api`, which looks like `https://oop-staging-api.onrender.com`.

## Step 5: Check that it works

1. Back in GitHub, in the `staging` environment, add the variables `API_URL` (the address from step 4) and `OPENAI_MODEL`, and the secret `OPENAI_API_KEY`.
2. Open **Actions**, then **2. Check staging**, and press **Run workflow**.

It creates a temporary account, saves a link, a screenshot and a PDF, waits for their descriptions and a reminder, then deletes the account. It also runs 12 AI examples. A green tick completes Phase 1. If it goes red, the message names the part that failed.

## Afterwards

- **Code changes** go live on staging by themselves once the automated checks pass. When a change includes a new file in `supabase/migrations`, run **1. Update staging database** first.
- **To change a value on Render**, edit it on `oop-staging-api`, then check that `oop-staging-worker` shows the new one too.
- **The first request after a quiet spell is slow**, because the free API goes to sleep. The worker does not sleep, so reminders are unaffected.
- **Supabase may pause a free project** that is not used for a while. Reopen it from their dashboard.
- **To stop paying**, suspend or delete `oop-staging-worker` on Render.

Production will be a separate project with separate values. See `DEPLOYMENT.md`.
