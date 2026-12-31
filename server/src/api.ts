import { buildApp } from './app.ts';
import { supabaseVerifier } from './auth.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import { SupabaseFileStore } from './files.ts';

const config = loadConfig();
const db = new Db({ connectionString: config.DATABASE_URL });
const app = await buildApp({
  db,
  files: new SupabaseFileStore(`${config.SUPABASE_URL}/storage/v1`, config.SUPABASE_SERVICE_KEY),
  verifyToken: supabaseVerifier(config),
  logger: { level: config.LOG_LEVEL },
  trustProxyHops: config.TRUST_PROXY_HOPS,
});
await app.listen({ port: config.PORT, host: '0.0.0.0' });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void app.close().then(() => db.pool.end()));
}
