import { randomUUID } from 'node:crypto';
import { enqueue } from './content/jobs.ts';
import { type Db, isUniqueViolation, logActivity, one, type Tx } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import type { FileStore, ReceivedFile } from './files.ts';
import { defaultReminder, getPreferences, setReminder } from './reminders/service.ts';
import type { CaptureDetails, ContentDetails } from './schemas.ts';
import { normaliseUrl, onlyLink, sourceName, withoutLinks } from './urls.ts';

export const MAX_CAPTURES_PER_DAY = 500;

interface Content { kind: 'url' | 'text' | 'image' | 'document'; url: string | null; text: string | null; metadata: Record<string, string>; file: ReceivedFile | null }

function resolveContent(details: ContentDetails, file: ReceivedFile | null): Content {
  const { metadata } = details;
  const text = details.text ?? null;
  if (file) return { kind: file.kind, url: null, text, metadata, file };
  if (details.kind === 'image' || details.kind === 'document') {
    throw new ApiError(422, 'file_missing', 'The file did not arrive. Please try again.');
  }
  // "Production Technician https://linkedin.com/..." shared as text is really a link.
  // A longer passage that happens to contain a link stays text.
  const link = details.url ?? (text && withoutLinks(text).length <= 300 ? onlyLink(text) : undefined);
  return link ? { kind: 'url', url: link, text, metadata, file: null } : { kind: 'text', url: null, text, metadata, file: null };
}

function firstTitle(content: Content, given: string | undefined): string {
  if (given) return given;
  const words = content.kind === 'url' ? withoutLinks(content.text ?? '') : (content.text ?? '').trim().split('\n')[0]!.trim();
  if (words) return words.length > 120 ? `${words.slice(0, 119)}…` : words;
  if (content.kind === 'url') return `Link from ${sourceName(content.url!)}`;
  return content.kind === 'image' ? 'Saved image' : 'Saved document';
}

/**
 * Stores the file before the database transaction. The path is listed for cleanup first and
 * unlisted inside that transaction, so a crash at any point leaves no stray file.
 */
async function storeFile(db: Db, files: FileStore, userId: string, file: ReceivedFile | null): Promise<string | null> {
  if (!file) return null;
  const path = `${userId}/${randomUUID()}`;
  await db.server((tx) => tx.query(
    `insert into public.file_cleanup (file_storage_path, delete_after) values ($1, now() + interval '1 hour')`, [path]));
  await files.put(path, file.localPath, file.mimeType);
  return path;
}

async function insertContent(tx: Tx, userId: string, itemId: string, c: Content, path: string | null) {
  await tx.query(`insert into public.original_contents (saved_item_id, user_id, kind, original_url, raw_text,
      file_storage_path, mime_type, file_size, source_metadata) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [itemId, userId, c.kind, c.url, c.text, path, c.file?.mimeType ?? null, c.file?.size ?? null, JSON.stringify(c.metadata)]);
  if (path) {
    const kept = await tx.query('delete from public.file_cleanup where file_storage_path = $1', [path]);
    // Cleanup already claimed it: the upload took over an hour. The phone will retry.
    if (kept.rowCount !== 1) throw new ApiError(503, 'upload_too_slow', 'The upload took too long. Please try again.');
  }
}

const findCapture = (tx: Tx, userId: string, captureId: string) => one<{ id: string }>(tx,
  'select id from public.saved_items where user_id = $1 and client_capture_id = $2', [userId, captureId]);

export async function createCapture(
  deps: { db: Db; files: FileStore }, userId: string, details: CaptureDetails, file: ReceivedFile | null, now: Date,
): Promise<{ itemId: string; created: boolean; duplicateOf: string | null }> {
  const { db, files } = deps;
  const content = resolveContent(details, file);
  const existing = await db.server((tx) => findCapture(tx, userId, details.client_capture_id));
  if (existing) return { itemId: existing.id, created: false, duplicateOf: null };

  const path = await storeFile(db, files, userId, content.file);
  try {
    return await db.server(async (tx) => {
      const { today } = (await one<{ today: number }>(tx, `select count(*) as today from public.saved_items
        where user_id = $1 and created_at > now() - interval '24 hours'`, [userId]))!;
      if (today >= MAX_CAPTURES_PER_DAY) throw new ApiError(429, 'daily_limit', "You've reached today's limit for saved items.");

      const link = content.url ? normaliseUrl(content.url) : null;
      const duplicate = link ? await one<{ id: string }>(tx, `select id from public.saved_items
        where user_id = $1 and normalised_url = $2 and status = 'active' order by created_at limit 1`, [userId, link]) : undefined;
      const item = (await one<{ id: string }>(tx, `insert into public.saved_items
          (user_id, client_capture_id, title, source_name, source_url, normalised_url)
        values ($1, $2, $3, $4, $5, $6) returning id`,
        [userId, details.client_capture_id, firstTitle(content, details.title),
          content.url ? sourceName(content.url) : null, content.url, link]))!;
      await insertContent(tx, userId, item.id, content, path);
      await tx.query('insert into public.ai_contexts (saved_item_id, user_id) values ($1, $2)', [item.id, userId]);
      if (details.intention) {
        await tx.query('insert into public.user_intentions (saved_item_id, user_id, intention_text) values ($1, $2, $3)',
          [item.id, userId, details.intention]);
      }
      for (const [order, title] of details.tasks.entries()) {
        await tx.query('insert into public.tasks (saved_item_id, user_id, task_title, sort_order) values ($1, $2, $3, $4)',
          [item.id, userId, title, order]);
      }
      if (details.reminder !== null) {
        let reminder = details.reminder ?? defaultReminder(await getPreferences(tx, userId));
        // Uploaded late, after its chosen moment: keep the capture and remind soon instead of rejecting it.
        if (reminder.frequency === 'once' && new Date(reminder.at) <= now) {
          reminder = { ...reminder, at: new Date(now.getTime() + 60_000).toISOString() };
        }
        await setReminder(tx, userId, item.id, reminder, now);
      }
      await enqueue(tx, userId, item.id, 'understand_content');
      await logActivity(tx, userId, item.id, 'item_captured', { kind: content.kind });
      return { itemId: item.id, created: true, duplicateOf: duplicate?.id ?? null };
    });
  } catch (error) {
    // The same capture arrived twice at once: both callers get the one that won.
    const winner = isUniqueViolation(error) && await db.server((tx) => findCapture(tx, userId, details.client_capture_id));
    if (winner) return { itemId: winner.id, created: false, duplicateOf: null };
    throw error;
  }
}

/** Adds, say, a screenshot to a link whose page could not be read. */
export async function addContent(
  deps: { db: Db; files: FileStore }, userId: string, itemId: string, details: ContentDetails, file: ReceivedFile | null,
) {
  const { db, files } = deps;
  const content = resolveContent(details, file);
  const count = await db.user(userId, (tx) => one<{ n: number }>(tx, `select count(c.id) as n from public.saved_items i
    left join public.original_contents c on c.saved_item_id = i.id where i.id = $1 and i.status <> 'deleted' group by i.id`, [itemId]));
  if (!count) throw notFound();
  if (count.n >= 10) throw new ApiError(409, 'too_many_contents', 'An item can hold up to 10 pieces of content.');
  const path = await storeFile(db, files, userId, content.file);
  await db.server(async (tx) => {
    const item = await one(tx, `select id from public.saved_items where id = $1 and user_id = $2 and status <> 'deleted' for share`, [itemId, userId]);
    if (!item) throw notFound();
    await insertContent(tx, userId, itemId, content, path);
    await tx.query(`update public.ai_contexts set processing_status = 'pending' where saved_item_id = $1`, [itemId]);
    await enqueue(tx, userId, itemId, 'understand_content');
    await logActivity(tx, userId, itemId, 'content_added', { kind: content.kind });
  });
}
