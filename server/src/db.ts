import pg from 'pg';

export type Tx = pg.PoolClient;

// Timestamps as ISO strings, dates and times as plain strings, bigint as number.
const parseTimestamp = pg.types.getTypeParser(1184);
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === 1184) return (v: string) => (parseTimestamp(v) as Date).toISOString();
    if (oid === 1082) return (v: string) => v;
    if (oid === 20) return Number;
    return pg.types.getTypeParser(oid, format as 'text');
  },
};

export class Db {
  readonly pool: pg.Pool;

  constructor(config: pg.PoolConfig) {
    this.pool = new pg.Pool({ max: 20, ...config, types: types as pg.CustomTypesConfig });
    // A dropped idle connection must not crash the process; the pool replaces it.
    this.pool.on('error', () => {});
  }

  /** A transaction with server privileges. Every statement must filter by user itself. */
  async server<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin');
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch((e: Error) => { broken = e; });
      throw error;
    } finally {
      client.release(broken);
    }
  }

  /** A transaction in which row-level security limits every statement to this user. */
  user<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.server(async (tx) => {
      await tx.query(
        `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`,
        [userId, JSON.stringify({ sub: userId, role: 'authenticated' })],
      );
      await tx.query('set local role authenticated');
      return fn(tx);
    });
  }
}

/** Leaves the user role for the rest of the transaction, for writes only the server may make. */
export const elevate = (tx: Tx) => tx.query('reset role');

export async function one<T>(tx: Tx, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await tx.query(sql, params)).rows[0] as T | undefined;
}

export async function many<T>(tx: Tx, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await tx.query(sql, params)).rows as T[];
}

export const isUniqueViolation = (error: unknown) => (error as { code?: string })?.code === '23505';

/** Server privileges required. */
export function logActivity(tx: Tx, userId: string, itemId: string | null, type: string, metadata: object = {}) {
  return tx.query(
    'insert into public.activity_history (user_id, saved_item_id, activity_type, metadata) values ($1, $2, $3, $4)',
    [userId, itemId, type, JSON.stringify(metadata)],
  );
}
