import type { PoolConfig } from 'pg';
import { z } from 'zod';
import { SUPABASE_ROOT_CERTIFICATES } from './supabase-ca.ts';

const blankIsUnset = (v: unknown) => (v === '' ? undefined : v);
const optional = z.preprocess(blankIsUnset, z.string().optional());

const isLocal = (databaseUrl: string) => URL.canParse(databaseUrl) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname);

const onSupabase = (databaseUrl: string) => URL.canParse(databaseUrl) && /\.supabase\.(com|co)$/.test(new URL(databaseUrl).hostname);

const Env = z.object({
  DATABASE_URL: z.string().refine((u) => URL.canParse(u) && /^postgres(ql)?:$/.test(new URL(u).protocol), 'Must start with postgresql://')
    .refine((u) => !u.includes('[YOUR-PASSWORD]'), 'Replace [YOUR-PASSWORD] with the database password')
    .refine((u) => !URL.canParse(u) || new URL(u).port !== '6543', 'Use the session pooler (port 5432), not the transaction pooler (6543)'),
  /** Root certificate as text, for a database that is not on supabase.com or supabase.co. */
  DATABASE_CA_CERT: z.preprocess(blankIsUnset, z.string().includes('-----BEGIN CERTIFICATE-----').optional())
    .transform((pem) => pem?.replaceAll('\\n', '\n')),
  PORT: z.coerce.number().default(8080),
  LOG_LEVEL: z.string().default('info'),
  /** Number of proxies in front of the API, so rate limits see the real client address. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  SUPABASE_URL: z.url().transform((u) => u.replace(/\/$/, '')),
  SUPABASE_SERVICE_KEY: z.string().min(1),
  /** Only for Supabase projects still using the older shared JWT secret. */
  SUPABASE_JWT_SECRET: optional,
  OPENAI_API_KEY: optional,
  OPENAI_MODEL: optional,
  /** For another provider with the same API. */
  OPENAI_BASE_URL: optional,
  FIRECRAWL_API_KEY: optional,
  AI_DAILY_LIMIT_PER_USER: z.coerce.number().int().min(0).default(100),
}).refine((e) => isLocal(e.DATABASE_URL) || onSupabase(e.DATABASE_URL) || e.DATABASE_CA_CERT, 'DATABASE_CA_CERT is required for a remote database outside Supabase')
  .refine((e) => !e.OPENAI_API_KEY || e.OPENAI_MODEL, 'OPENAI_MODEL is required when OPENAI_API_KEY is set');

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * Encrypts and verifies every remote connection. Any sslmode in the URL is dropped, because the
 * driver would let it override, and weaken, these settings.
 */
export function databaseOptions(config: Pick<Config, 'DATABASE_URL' | 'DATABASE_CA_CERT'>): PoolConfig {
  const url = new URL(config.DATABASE_URL);
  for (const key of [...url.searchParams.keys()]) if (key.startsWith('ssl')) url.searchParams.delete(key);
  const local = isLocal(config.DATABASE_URL) && !config.DATABASE_CA_CERT;
  return { connectionString: url.toString(), ...(!local && { ssl: { ca: config.DATABASE_CA_CERT ?? SUPABASE_ROOT_CERTIFICATES, rejectUnauthorized: true } }) };
}

/** Newer secret keys (sb_secret_...) are not tokens and are refused in the Authorization header. */
export const supabaseKeyHeaders = (key: string): Record<string, string> =>
  (key.startsWith('sb_') ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` });
