import { z } from 'zod';

const blankIsUnset = (v: unknown) => (v === '' ? undefined : v);
const optional = z.preprocess(blankIsUnset, z.string().optional());

/** The driver connects unencrypted unless told otherwise, and hosted databases may allow it. */
const encryptedUnlessLocal = (raw: string) => {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.searchParams.get('sslmode') === 'verify-full';
};

const Env = z.object({
  DATABASE_URL: z.string().refine(encryptedUnlessLocal, 'Must be a URL; for a remote database add ?sslmode=verify-full'),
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
  FIRECRAWL_API_KEY: optional,
  AI_DAILY_LIMIT_PER_USER: z.coerce.number().int().min(0).default(100),
}).refine((e) => !e.OPENAI_API_KEY || e.OPENAI_MODEL, 'OPENAI_MODEL is required when OPENAI_API_KEY is set');

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
