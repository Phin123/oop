import { supabaseKeyHeaders } from './config.ts';
import { type Db, many, one } from './db.ts';
import type { FileStore } from './files.ts';

/** Deletes the sign-in record. The database then removes everything that belonged to it. */
export type RemoveUser = (userId: string) => Promise<void>;

export function supabaseRemoveUser(authUrl: string, serviceKey: string): RemoveUser {
  return async (userId) => {
    const res = await fetch(`${authUrl}/admin/users/${userId}`, {
      method: 'DELETE', signal: AbortSignal.timeout(30_000),
      headers: supabaseKeyHeaders(serviceKey),
    });
    if (!res.ok && res.status !== 404) throw new Error(`Auth delete user failed: ${res.status}`);
  };
}

export const RETENTION_DAYS = 30;

export async function housekeep(deps: { db: Db; files: FileStore; removeUser: RemoveUser; onError?: (e: unknown) => void }) {
  const { db, files, removeUser, onError } = deps;

  for (const { id } of await db.server((tx) => many<{ id: string }>(tx,
    `select id from public.profiles where account_status = 'pending_deletion' limit 50`))) {
    await removeUser(id).catch((e) => onError?.(e));
  }

  await db.server((tx) => tx.query(`delete from public.saved_items
    where status = 'deleted' and deleted_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]));

  // Each file is erased inside the transaction that unlists it, so a failure leaves it listed.
  // Those that fail are pushed back an hour so they cannot block the rest.
  for (let i = 0; i < 1000; i++) {
    const more = await db.server(async (tx) => {
      const row = await one<{ file_storage_path: string }>(tx, `select file_storage_path from public.file_cleanup
        where delete_after <= now() order by delete_after limit 1 for update skip locked`);
      if (!row) return false;
      try {
        await files.remove(row.file_storage_path);
        await tx.query('delete from public.file_cleanup where file_storage_path = $1', [row.file_storage_path]);
      } catch (error) {
        onError?.(error);
        await tx.query(`update public.file_cleanup set delete_after = now() + interval '1 hour' where file_storage_path = $1`, [row.file_storage_path]);
      }
      return true;
    });
    if (!more) break;
  }

  await db.server((tx) => tx.query(`delete from public.processing_jobs where status in ('succeeded', 'failed') and updated_at < now() - interval '30 days'`));
}
