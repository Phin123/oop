import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { databaseOptions, loadConfig } from './config.ts';
import { PageFetcher } from './content/fetch.ts';
import { runNextJob } from './content/jobs.ts';
import { FirecrawlExtractor, OpenAiProvider } from './content/providers.ts';
import { Db, one } from './db.ts';
import { SupabaseFileStore } from './files.ts';
import { housekeep, supabaseRemoveUser } from './housekeeping.ts';
import { LogSender } from './reminders/sender.ts';
import { collectDue, repairSchedules, sendNext } from './reminders/worker.ts';

const CONTENT_LANES = 4;

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const db = new Db(databaseOptions(config));
const files = new SupabaseFileStore(`${config.SUPABASE_URL}/storage/v1`, config.SUPABASE_SERVICE_KEY);
const fetcher = new PageFetcher();
const ai = config.OPENAI_API_KEY ? new OpenAiProvider({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL!, baseUrl: config.OPENAI_BASE_URL }) : null;
const pageFallback = config.FIRECRAWL_API_KEY ? new FirecrawlExtractor({ apiKey: config.FIRECRAWL_API_KEY }) : null;
const sender = new LogSender((fields, message) => log.info(fields, message));
if (!ai) log.warn('OPENAI_API_KEY is not set: items will have no descriptions');
log.warn('No push provider is connected yet: reminders are logged, not delivered');

const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());

const describeError = (error: unknown) => ({ error: (error as Error)?.name, code: (error as { code?: string })?.code, message: (error as Error)?.message?.slice(0, 200) });

/** Repeats a task until shutdown. One failure never ends the loop. */
async function loop(name: string, everyMs: number, work: () => Promise<unknown>) {
  while (!stop.signal.aborted) {
    try { await work(); } catch (error) { log.error({ loop: name, ...describeError(error) }, 'loop error'); }
    await sleep(everyMs, undefined, { signal: stop.signal }).catch(() => {});
  }
}

await Promise.all([
  loop('reminders', 15_000, async () => {
    await collectDue(db, new Date());
    while (!stop.signal.aborted && await sendNext(db, sender, new Date()));
  }),
  ...Array.from({ length: CONTENT_LANES }, () => loop('content', 2_000, async () => {
    while (!stop.signal.aborted && await runNextJob({
      db, files, fetcher, ai, pageFallback, aiDailyLimit: config.AI_DAILY_LIMIT_PER_USER,
      onError: (error, jobId) => log.warn({ jobId, ...describeError(error) }, 'content job failed'),
    }));
  })),
  loop('upkeep', 60_000, async () => {
    const repaired = await repairSchedules(db, new Date());
    if (repaired) log.warn({ repaired }, 'schedules were missing their next reminder');
    await housekeep({ db, files, removeUser: supabaseRemoveUser(`${config.SUPABASE_URL}/auth/v1`, config.SUPABASE_SERVICE_KEY),
      onError: (error) => log.warn(describeError(error), 'cleanup failed') });
    // Alert on these.
    log.info(await db.server((tx) => one(tx, `select
      (select coalesce(extract(epoch from now() - min(run_after)), 0)::int from public.processing_jobs where status = 'queued' and run_after <= now()) as oldest_job_seconds,
      (select coalesce(extract(epoch from now() - min(next_reminder_at)), 0)::int from public.reminder_schedules where is_enabled and next_reminder_at <= now()) as oldest_reminder_seconds`)), 'health');
  }),
]);
await fetcher.close();
await db.pool.end();
