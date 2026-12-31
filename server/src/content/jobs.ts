import { type Db, logActivity, many, one, type Tx } from '../db.ts';
import type { FileStore } from '../files.ts';
import { withoutLinks } from '../urls.ts';
import { extract, extractPage, UnreadableFile } from './extract.ts';
import { type FetchedPage, type PageFetcher, PageUnavailable } from './fetch.ts';
import { looksBlocked } from './page.ts';
import { ProviderRejected } from './providers.ts';
import { type ContentUnderstander, type PageExtractor, type TextRecogniser, type Understanding, verify } from './understand.ts';

const LEASE_MINUTES = 5;
const MAX_ATTEMPTS = 5;
const PAGE_ATTEMPTS = 3;
/** Less than this is not enough to describe honestly. */
const MIN_TEXT = 15;

export interface ContentDeps {
  db: Db;
  files: FileStore;
  fetcher: PageFetcher;
  /** Null when no AI provider is configured: items are then kept without a description. */
  ai: (ContentUnderstander & TextRecogniser) | null;
  pageFallback: PageExtractor | null;
  aiDailyLimit: number;
  onError?: (error: unknown, jobId: string) => void;
}

interface Job {
  id: string; saved_item_id: string; user_id: string; attempts: number;
  kind: 'understand_content' | 'suggest_tasks';
}
interface Content {
  kind: string; original_url: string | null; raw_text: string | null;
  file_storage_path: string | null; mime_type: string | null; captured_at: string;
}

/** Server privileges required. Queues work, or marks a running job to go again. */
export function enqueue(tx: Tx, userId: string, itemId: string, kind: Job['kind']) {
  return tx.query(
    `insert into public.processing_jobs as j (saved_item_id, user_id, kind) values ($1, $2, $3)
     on conflict (saved_item_id, kind) where status in ('queued', 'running')
     do update set run_again = (j.status = 'running'), run_after = least(j.run_after, now())`, [itemId, userId, kind]);
}

/** Runs one waiting job. Returns false when there is nothing to do. */
export async function runNextJob(deps: ContentDeps): Promise<boolean> {
  const { db } = deps;
  const job = await db.server((tx) => one<Job>(tx,
    `update public.processing_jobs set status = 'running', attempts = attempts + 1,
       lease_until = now() + interval '${LEASE_MINUTES} minutes'
     where id = (select id from public.processing_jobs
       where (status = 'queued' and run_after <= now()) or (status = 'running' and lease_until <= now())
       order by run_after limit 1 for update skip locked) returning *`));
  if (!job) return false;

  try {
    const consent = (await db.server((tx) => one<{ ok: boolean }>(tx,
      'select ai_processing_consent_at is not null as ok from public.user_preferences where user_id = $1', [job.user_id])))?.ok ?? false;
    if (consent && deps.ai && !(await reserveAi(deps, job))) return true;
    if (job.kind === 'understand_content') await understand(deps, job, consent);
    else await suggest(deps, job, consent);
  } catch (error) {
    deps.onError?.(error, job.id);
    await fail(db, job, error);
  }
  return true;
}

/** Over the daily allowance, the job waits instead of failing. */
async function reserveAi({ db, aiDailyLimit }: ContentDeps, job: Job): Promise<boolean> {
  return db.server(async (tx) => {
    await tx.query('select 1 from public.user_preferences where user_id = $1 for update', [job.user_id]);
    const { used } = (await one<{ used: number }>(tx, `select count(*) as used from public.processing_jobs
      where user_id = $1 and used_ai_at > now() - interval '24 hours' and id <> $2`, [job.user_id, job.id]))!;
    const allowed = used < aiDailyLimit;
    await tx.query(allowed ? 'update public.processing_jobs set used_ai_at = now() where id = $1'
      : `update public.processing_jobs set status = 'queued', attempts = attempts - 1, lease_until = null,
           run_after = now() + interval '1 hour', last_error = 'daily_ai_limit' where id = $1`, [job.id]);
    return allowed;
  });
}

/** Saves results only if this worker still owns the job, then closes it or sends it round again. */
function finish(db: Db, job: Job, save: (tx: Tx) => Promise<void>) {
  return db.server(async (tx) => {
    const mine = await one<{ run_again: boolean }>(tx, `select run_again from public.processing_jobs
      where id = $1 and status = 'running' and attempts = $2 for update`, [job.id, job.attempts]);
    if (!mine) return;
    await save(tx);
    await tx.query(mine.run_again
      ? `update public.processing_jobs set status = 'queued', run_again = false, attempts = 0, lease_until = null, run_after = now() where id = $1`
      : `update public.processing_jobs set status = 'succeeded', lease_until = null, last_error = null where id = $1`, [job.id]);
  });
}

function fail(db: Db, job: Job, error: unknown) {
  const message = (error as Error).message.slice(0, 500);
  const final = error instanceof ProviderRejected || job.attempts >= MAX_ATTEMPTS;
  return db.server(async (tx) => {
    const updated = await one(tx, `update public.processing_jobs set last_error = $3, lease_until = null,
        status = $4, run_after = now() + make_interval(secs => 30 * power(4, attempts - 1))
      where id = $1 and status = 'running' and attempts = $2 returning id`,
      [job.id, job.attempts, message, final ? 'failed' : 'queued']);
    if (updated && final && job.kind === 'understand_content') {
      await tx.query(`update public.ai_contexts set processing_status = 'failed', processing_error = 'temporarily_unavailable'
        where saved_item_id = $1`, [job.saved_item_id]);
    }
  });
}

interface Gathered { text: string; pageTitle: string | null; siteName: string | null; problem: string | null }

async function understand(deps: ContentDeps, job: Job, consent: boolean) {
  const { db } = deps;
  const ai = consent ? deps.ai : null;
  const contents = await db.server(async (tx) => {
    await tx.query(`update public.ai_contexts set processing_status = 'processing' where saved_item_id = $1`, [job.saved_item_id]);
    return many<Content>(tx, 'select * from public.original_contents where saved_item_id = $1 order by captured_at, id', [job.saved_item_id]);
  });

  const parts: Gathered[] = [];
  for (const content of contents) parts.push(await gather(deps, job, content, ai, consent));
  const text = parts.map((p) => p.text.trim()).filter(Boolean).join('\n\n');
  const pageTitle = parts.find((p) => p.pageTitle)?.pageTitle ?? null;
  const siteName = parts.find((p) => p.siteName)?.siteName ?? null;
  const problem = parts.find((p) => p.problem)?.problem ?? null;

  if (!ai) {
    // The page's own title is read by us, not by AI, so it can still be used.
    const status = consent ? 'failed' : 'skipped_no_consent';
    return finish(db, job, (tx) => saveContext(tx, job, { status, error: consent ? 'ai_not_configured' : problem, title: pageTitle, siteName }));
  }
  if (text.length < MIN_TEXT) {
    return finish(db, job, (tx) => saveContext(tx, job, { status: 'inaccessible', error: problem ?? 'no_readable_text', title: null, siteName }));
  }
  const result = verify(await ai.describe({ text, savedOn: contents[0]!.captured_at.slice(0, 10) }), text);
  return finish(db, job, async (tx) => {
    await saveContext(tx, job, { status: 'completed', error: problem, title: result.title ?? pageTitle, siteName, result, model: ai.model });
    await logActivity(tx, job.user_id, job.saved_item_id, 'context_generated');
  });
}

async function gather(deps: ContentDeps, job: Job, content: Content, ai: ContentDeps['ai'], consent: boolean): Promise<Gathered> {
  const none = { pageTitle: null, siteName: null };
  const shared = content.raw_text ?? '';
  if (content.kind === 'text') return { ...none, text: shared, problem: null };

  if (content.kind === 'url') {
    const page = await readPage(deps, job, content.original_url!, ai, consent);
    // Many apps share a title along with the link. It may be all we get.
    const words = withoutLinks(shared);
    return { ...page, text: [words.length >= MIN_TEXT && `Shared with the link: ${words}`, page.text].filter(Boolean).join('\n') };
  }

  const file = await deps.files.read(content.file_storage_path!);
  try {
    return { ...none, text: `${shared}\n${await readFileText(file, content.mime_type!, ai)}`, problem: null };
  } catch (error) {
    if (!(error instanceof UnreadableFile)) throw error;
    return { ...none, text: shared, problem: 'file_unreadable' };
  }
}

export async function readFileText(file: Buffer, mimeType: string, ocr: TextRecogniser | null): Promise<string> {
  if (mimeType === 'text/plain') return new TextDecoder().decode(file).slice(0, 60_000);
  if (mimeType.includes('wordprocessingml')) return extract('docx_text', file);
  if (mimeType === 'application/pdf') {
    const text = await extract('pdf_text', file);
    // Little or no text usually means a scan.
    return text.replace(/\s/g, '').length >= 50 || !ocr ? text : ocr.recognise(file, mimeType);
  }
  if (!ocr) return '';
  if (mimeType === 'image/heic' || mimeType === 'image/heif') return ocr.recognise(await extract('heic_to_jpeg', file), 'image/jpeg');
  return ocr.recognise(file, mimeType);
}

async function readPage(deps: ContentDeps, job: Job, url: string, ai: ContentDeps['ai'], consent: boolean): Promise<Gathered> {
  let problem: string;
  try {
    const page = await deps.fetcher.fetch(url);
    if (page.body.subarray(0, 5).toString('latin1') === '%PDF-') {
      return { text: await readFileText(page.body, 'application/pdf', ai), pageTitle: null, siteName: null, problem: null };
    }
    if (/html|xml|text\/plain/i.test(page.contentType)) {
      const read = await extractPage(decode(page));
      if (!looksBlocked(page.finalUrl, read)) return { text: read.text, pageTitle: read.title, siteName: read.siteName, problem: null };
      problem = 'page_needs_sign_in';
    } else problem = 'unsupported_page_type';
  } catch (error) {
    if (error instanceof PageUnavailable) problem = error.message;
    else if (error instanceof UnreadableFile) problem = 'file_unreadable';
    else if (job.attempts < PAGE_ATTEMPTS) throw error; // may be a passing problem
    else problem = 'page_not_responding';
  }
  // The fallback is an outside service, so it needs the same permission as AI. It must never
  // be handed an address we refused as unsafe.
  if (consent && deps.pageFallback && problem !== 'address_not_allowed') {
    const page = await deps.pageFallback.extract(url);
    if (page && !looksBlocked(url, { ...page, siteName: null })) {
      return { text: page.text, pageTitle: page.title, siteName: null, problem: null };
    }
  }
  return { text: '', pageTitle: null, siteName: null, problem };
}

function decode({ body, contentType }: FetchedPage): string {
  const declared = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1];
  try { return new TextDecoder(declared ?? 'utf-8').decode(body); } catch { return new TextDecoder().decode(body); }
}

interface Context {
  status: string; error: string | null; title: string | null; siteName: string | null; result?: Understanding; model?: string;
}

async function saveContext(tx: Tx, job: Job, c: Context) {
  await tx.query(
    `update public.ai_contexts set processing_status = $2, processing_error = $3, generated_title = $4, organisation = $5,
       description = $6, key_information = $7, extracted_metadata = $8, extracted_deadline = $9, deadline_evidence = $10,
       model_version = $11 where saved_item_id = $1`,
    [job.saved_item_id, c.status, c.error, c.title, c.result?.organisation ?? null, c.result?.description ?? null,
      JSON.stringify(c.result?.key_information ?? []), JSON.stringify({ actions: c.result?.extracted_actions ?? [] }),
      c.result?.deadline?.date ?? null, c.result?.deadline?.evidence ?? null, c.model ?? null]);
  await tx.query(
    `update public.saved_items set
       title = case when title_edited_by_user then title else coalesce(left($2, 500), title) end,
       content_type = case when content_type_edited_by_user then content_type else coalesce($3, content_type) end,
       source_name = coalesce(source_name, $4) where id = $1`,
    [job.saved_item_id, c.title, c.result?.content_type ?? null, c.siteName]);
}

async function suggest({ db, ai }: ContentDeps, job: Job, consent: boolean) {
  const item = await db.server((tx) => one<{ intention_id: string; intention: string; title: string; description: string | null }>(tx,
    `select n.id as intention_id, n.intention_text as intention, i.title, a.description from public.saved_items i
     join public.user_intentions n on n.saved_item_id = i.id left join public.ai_contexts a on a.saved_item_id = i.id
     where i.id = $1`, [job.saved_item_id]));
  // No stated intention, or permission withdrawn since asking: nothing may be suggested.
  if (!item || !ai || !consent) return finish(db, job, async () => {});
  const { intention_id, ...input } = item;
  const tasks = (await ai.suggestTasks(input)).map((t) => t.replace(/[\s\0]+/g, ' ').trim().slice(0, 300)).filter(Boolean);
  return finish(db, job, async (tx) => {
    // Skipped if the user reworded or removed the intention while we were thinking.
    const current = await one(tx, 'select 1 from public.user_intentions where id = $1 and intention_text = $2 for share', [intention_id, item.intention]);
    if (!current) return;
    await tx.query(`delete from public.task_suggestions where saved_item_id = $1 and status = 'proposed'`, [job.saved_item_id]);
    for (const task of [...new Set(tasks)].slice(0, 5)) {
      await tx.query('insert into public.task_suggestions (saved_item_id, user_id, intention_id, task_title) values ($1, $2, $3, $4)',
        [job.saved_item_id, job.user_id, intention_id, task]);
    }
  });
}
