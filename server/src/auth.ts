import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { Config } from './config.ts';
import { type Db, one } from './db.ts';
import { ApiError } from './errors.ts';

export interface AuthUser {
  id: string;
  /** 'capture' is the Share Extension's token, which may only save things. */
  via: 'session' | 'capture';
}

const CAPTURE_PREFIX = 'oopc_';
const hash = (token: string) => createHash('sha256').update(token).digest();
const unauthorised = () => new ApiError(401, 'unauthorised', 'Please sign in again.');

export type TokenVerifier = (token: string) => Promise<JWTPayload>;

/** Checks Supabase session tokens against the project's published keys, or its older shared secret. */
export function supabaseVerifier(config: Pick<Config, 'SUPABASE_URL' | 'SUPABASE_JWT_SECRET'>): TokenVerifier {
  const claims = { audience: 'authenticated', requiredClaims: ['sub', 'exp'] };
  if (config.SUPABASE_JWT_SECRET) {
    const secret = new TextEncoder().encode(config.SUPABASE_JWT_SECRET);
    return async (t) => (await jwtVerify(t, secret, { ...claims, algorithms: ['HS256'] })).payload;
  }
  const keys = createRemoteJWKSet(new URL(`${config.SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
  return async (t) => (await jwtVerify(t, keys, { ...claims, algorithms: ['ES256', 'RS256'] })).payload;
}

export async function authenticate(db: Db, verify: TokenVerifier, header: string | undefined): Promise<AuthUser> {
  const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  if (!token) throw unauthorised();

  let userId: string | undefined;
  const via = token.startsWith(CAPTURE_PREFIX) ? 'capture' : 'session';
  if (via === 'session') {
    const payload = await verify(token).catch((error: { code?: string }) => {
      // The key server being unreachable is our problem, not a bad token.
      const keyServerDown = ['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC'].includes(error.code ?? '');
      if (error.code?.startsWith('ERR_J') && !keyServerDown) throw unauthorised();
      throw new ApiError(503, 'unavailable', 'Sign-in is temporarily unavailable.');
    });
    // Anonymous and service tokens are not people with an account here.
    if (payload.role !== 'authenticated') throw unauthorised();
    userId = payload.sub;
  }

  const account = await db.server((tx) => via === 'session'
    ? one<{ id: string; account_status: string }>(tx, 'select id, account_status from public.profiles where id = $1', [userId])
    : one<{ id: string; account_status: string }>(tx,
        `select p.id, p.account_status from public.device_credentials c
         join public.devices d on d.id = c.device_id join public.profiles p on p.id = d.user_id
         where c.token_hash = $1 and c.revoked_at is null`, [hash(token)]));
  if (!account) throw unauthorised();
  if (account.account_status !== 'active') {
    throw new ApiError(403, 'account_not_active', 'This account is closed or suspended.');
  }
  return { id: account.id, via };
}

/** Creates the device's capture token, replacing any earlier one. Only the hash is stored. */
export async function issueCaptureToken(db: Db, userId: string, deviceIdentifier: string): Promise<string | undefined> {
  const token = CAPTURE_PREFIX + randomBytes(32).toString('base64url');
  const row = await db.server((tx) => one(tx,
    `insert into public.device_credentials (device_id, token_hash)
     select id, $3 from public.devices where user_id = $1 and device_identifier = $2
     on conflict (device_id) do update set token_hash = excluded.token_hash, created_at = now(), revoked_at = null
     returning device_id`, [userId, deviceIdentifier, hash(token)]));
  return row ? token : undefined;
}
