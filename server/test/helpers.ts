import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import pg from 'pg';
import { type AppDeps, buildApp } from '../src/app.ts';
import { supabaseVerifier } from '../src/auth.ts';
import type { ContentDeps } from '../src/content/jobs.ts';
import { PageFetcher } from '../src/content/fetch.ts';
import type { Understanding } from '../src/content/understand.ts';
import { Db } from '../src/db.ts';
import { LocalFileStore } from '../src/files.ts';
import type { PushMessage, PushSender, SendResult } from '../src/reminders/sender.ts';

export const SECRET = 'test-secret-test-secret-test-secret-1234';
export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

/** A private copy of the migrated database, so test files can run side by side. */
export async function testDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const host = process.env.TEST_DATABASE_HOST;
  if (!host) throw new Error('Run tests with: npm test');
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ host, user: 'postgres', database: 'postgres' });
  await admin.connect();
  // Copies of one template must be made one at a time.
  await admin.query('select pg_advisory_lock(1)');
  await admin.query(`create database ${name} template oop`);
  await admin.query('select pg_advisory_unlock(1)');
  await admin.end();
  const db = new Db({ host, user: 'postgres', database: name });
  return { db, close: () => db.pool.end() };
}

export const token = (userId: string, claims: object = {}, secret = SECRET, expires = '1h') =>
  new SignJWT({ role: 'authenticated', ...claims }).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
    .setAudience('authenticated').setExpirationTime(expires).sign(new TextEncoder().encode(secret));

export interface TestUser { id: string; headers: { authorization: string } }

export async function createUser(db: Db, options: { consent?: boolean; timezone?: string } = {}): Promise<TestUser> {
  const id = randomUUID();
  await db.pool.query('insert into auth.users (id, email) values ($1, $2)', [id, `${id}@example.test`]);
  await db.pool.query('update public.user_preferences set timezone = $2, ai_processing_consent_at = case when $3 then now() end where user_id = $1',
    [id, options.timezone ?? 'UTC', options.consent ?? false]);
  return { id, headers: { authorization: `Bearer ${await token(id)}` } };
}

export async function testApp(db: Db, options: Partial<AppDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oop-files-'));
  const files = new LocalFileStore(dir);
  const app = await buildApp({
    db, files, verifyToken: supabaseVerifier({ SUPABASE_URL: 'http://unused.test', SUPABASE_JWT_SECRET: SECRET }),
    limits: { perAddress: 100_000, perUser: 100_000 }, ...options,
  });
  await app.ready();
  return { app, files, close: async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); } };
}

export async function call(app: FastifyInstance, user: { headers: Record<string, string> }, method: string, path: string, body?: unknown) {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${path}`, headers: user.headers, ...(body !== undefined && { payload: body as object }) });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as any, headers: res.headers };
}

export function form(details: unknown, file: Buffer, filename = 'upload') {
  const boundary = 'x-test-boundary';
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="details"\r\n\r\n${JSON.stringify(details)}\r\n`),
      Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\ncontent-type: application/octet-stream\r\n\r\n`),
      file, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

export async function upload(app: FastifyInstance, user: TestUser, path: string, details: unknown, file: Buffer) {
  const f = form(details, file);
  const res = await app.inject({ method: 'POST', url: `/api/v1${path}`, headers: { ...user.headers, ...f.headers }, payload: f.payload });
  return { status: res.statusCode, body: res.json() as any };
}

export const captureUrl = (extra: object = {}) =>
  ({ client_capture_id: randomUUID(), kind: 'url', url: 'https://example.com/job', ...extra });

export async function serve(listener: RequestListener): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createServer(listener);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}

/** Lets a test server on this machine stand in for the public internet. */
export const localFetcher = () => new PageFetcher({ isAllowedAddress: () => true, isAllowedPort: () => true });

export class FakeAi {
  model = 'fake-1';
  described: string[] = [];
  suggested: unknown[] = [];
  recognised: string[] = [];
  answer: Partial<Understanding> = {};
  ocrText = '';
  tasks: string[] = ['Prepare CV', 'Submit application'];
  error: Error | null = null;
  async describe({ text }: { text: string }): Promise<Understanding> {
    this.described.push(text);
    if (this.error) throw this.error;
    return { content_type: 'other', title: null, organisation: null, description: null, key_information: [], extracted_actions: [], deadline: null, ...this.answer };
  }
  async suggestTasks(input: unknown) { this.suggested.push(input); if (this.error) throw this.error; return this.tasks; }
  async recognise(_file: Buffer, mime: string) { this.recognised.push(mime); return this.ocrText; }
}

export const contentDeps = (db: Db, files: LocalFileStore, ai: FakeAi | null, extra: Partial<ContentDeps> = {}): ContentDeps =>
  ({ db, files, ai, fetcher: localFetcher(), pageFallback: null, aiDailyLimit: 100, ...extra });

export class FakeSender implements PushSender {
  sent: PushMessage[] = [];
  respond: (m: PushMessage) => SendResult | Promise<SendResult> = () => ({ ok: true, providerId: 'p1' });
  async send(m: PushMessage) { this.sent.push(m); return this.respond(m); }
}

export async function openapi(): Promise<string> {
  const app = await buildApp({ db: null as unknown as Db, files: null as never, verifyToken: null as never });
  await app.ready();
  const doc = JSON.stringify(app.swagger(), null, 2);
  await app.close();
  return `${doc}\n`;
}
