# Oop

Capture anything from the share sheet; get reminded, in context, until you deal with it.

**Status: Phase 1 (backend) built and tested.** Next: deploy to staging, then the iPhone app.

| Path | What it is |
|---|---|
| `docs/ARCHITECTURE.md` | The design, and where it departs from the PRD |
| `docs/IMPLEMENTATION_PLAN.md` | Build order, progress, what we need from you |
| `docs/STAGING.md` | Setting up the test copy, step by step, in a browser |
| `docs/DEPLOYMENT.md` | Deployment reference, including production |
| `docs/openapi.json` | The API contract for the apps |
| `supabase/migrations/` | Database schema and access rules |
| `server/` | API and worker (TypeScript, runs directly on Node 22.19+) |

## Test

Needs Node 22.19+ and PostgreSQL 15+ installed. Uses a temporary database and touches nothing else.

```bash
cd server && npm ci && npm test
```

```bash
supabase/tests/run.sh
```

End to end, with real Supabase components. Needs Docker; downloads several GB the first time.

```bash
cd server && npm run test:supabase
```

## Finding your way around `server/src`

| File | Job |
|---|---|
| `app.ts`, `schemas.ts` | Routes, and the shapes they accept and return |
| `captures.ts`, `items.ts` | Saving, and everything done to saved items |
| `reminders/calc.ts` | When the next reminder is due. All timing rules live here. |
| `reminders/worker.ts` | Finding due reminders and sending them once |
| `content/jobs.ts` | Reading and describing saved content |
| `content/understand.ts` | Checks on what the AI returns |
| `housekeeping.ts` | Erasing deleted items, accounts and files |

After changing a route or shape, run `npm run openapi`. Schema changes go in a new migration file once anything is deployed.
