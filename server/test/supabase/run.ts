/**
 * End-to-end check with the real API and worker processes against real Supabase Postgres, Auth
 * and Storage. Only the AI provider and the web page are stand-ins. Needs Docker.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { SignJWT } from 'jose';
import pg from 'pg';
import { promisify } from 'node:util';
import { fixture, form, serve } from '../helpers.ts';

const here = import.meta.dirname;
const secret = 'e2e-secret-e2e-secret-e2e-secret-1234567';
const key = (role: string) => new SignJWT({ role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer('supabase').setIssuedAt().setExpirationTime('1d').sign(new TextEncoder().encode(secret));
const [ANON_KEY, SERVICE_KEY] = [await key('anon'), await key('service_role')];
const composeEnv = { ...process.env, JWT_SECRET: secret, ANON_KEY, SERVICE_KEY };
const compose = (...args: string[]) => execFileSync('docker', ['compose', '-f', `${here}/compose.yml`, ...args], { env: composeEnv, stdio: ['ignore', 'pipe', 'inherit'] }).toString();
const connectionString = 'postgres://postgres:postgres@127.0.0.1:54422/postgres';

async function until<T>(what: string, check: () => Promise<T | undefined | false>, seconds = 60): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last: unknown;
  while (Date.now() < end) {
    try { const r = await check(); if (r) return r; } catch (e) { last = e; }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}
const step = (name: string) => console.log(`ok - ${name}`);

// Stands in for Supabase's gateway: one address, with /auth/v1 and /storage/v1 beneath it.
const gateway = createServer((req, res) => {
  const [, service, path] = /^\/(auth|storage)\/v1(\/.*)$/.exec(req.url!) ?? [];
  if (!service) return void res.writeHead(404).end();
  req.pipe(request({ host: '127.0.0.1', port: service === 'auth' ? 54423 : 54424, path, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode!, r.headers); r.pipe(res);
  }).on('error', () => res.writeHead(502).end()));
});
await new Promise<void>((r) => gateway.listen(54421, '127.0.0.1', r));
const SUPABASE_URL = 'http://127.0.0.1:54421';

const openai = await serve((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; }).on('end', () => {
    const answer = JSON.parse(raw).response_format
      ? JSON.stringify({ content_type: 'other', title: 'Stand-in title', organisation: null, description: 'A stand-in description.', key_information: [], extracted_actions: [], deadline: null })
      : 'Text that a real provider would have read in the picture';
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: answer } }] }));
  });
});

const children: ChildProcess[] = [];
let output = '';
const start = (script: string) => {
  const child = spawn(process.execPath, [`${here}/../../src/${script}`], { env: { ...process.env, DATABASE_URL: connectionString, SUPABASE_URL, SUPABASE_SERVICE_KEY: SERVICE_KEY, SUPABASE_JWT_SECRET: secret, PORT: '54430', OPENAI_API_KEY: 'k', OPENAI_MODEL: 'stand-in', OPENAI_BASE_URL: openai.url } });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { output += d; });
  children.push(child);
  return child;
};

try {
  compose('down', '-v');
  compose('up', '-d');
  const db = new pg.Pool({ connectionString });
  db.on('error', () => {});
  await until('auth', async () => (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok);
  await until('storage', async () => (await fetch(`${SUPABASE_URL}/storage/v1/status`)).ok);
  await until('storage tables', async () => (await db.query(`select to_regclass('storage.buckets') t`)).rows[0].t);

  for (const file of ['20261231000000_initial_schema.sql', '20261231000100_storage.sql']) {
    await db.query(readFileSync(`${here}/../../../supabase/migrations/${file}`, 'utf8'));
  }
  assert.equal((await db.query(`select public from storage.buckets where id = 'originals'`)).rows[0].public, false);
  step('migrations apply to Supabase PostgreSQL as its non-superuser owner');

  const [api, worker] = [start('api.ts'), start('worker.ts')];
  const base = 'http://127.0.0.1:54430';
  await until('api', async () => (await fetch(`${base}/healthz`)).ok);

  const signUp = async () => {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: ANON_KEY }, body: JSON.stringify({ email: `${randomUUID()}@example.com`, password: randomUUID() }) });
    const body = await res.json() as any;
    assert.ok(body.access_token, JSON.stringify(body));
    return { id: body.user.id as string, authorization: `Bearer ${body.access_token}` };
  };
  const call = async (u: { authorization: string }, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: { authorization: u.authorization, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? null : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const [ama, kofi] = [await signUp(), await signUp()];
  assert.equal((await call(ama, 'GET', '/preferences')).body.timezone, 'UTC');
  step('sign-up through Supabase Auth creates the account, and its token is accepted');

  const f = form({ client_capture_id: randomUUID(), kind: 'document', intention: 'Comment on it', reminder: { frequency: 'interval', every_minutes: 60, ignore_quiet_hours: true } }, fixture('report.pdf'));
  const upload = await fetch(`${base}/api/v1/captures`, { method: 'POST', headers: { authorization: ama.authorization, ...f.headers }, body: f.payload });
  const { item } = await upload.json() as any;
  assert.equal(upload.status, 201);
  const detail = (await call(ama, 'GET', `/items/${item.id}`)).body;
  const link = (await call(ama, 'GET', `/items/${item.id}/contents/${detail.original_contents[0].id}/file`)).body.url;
  assert.deepEqual(Buffer.from(await (await fetch(link)).arrayBuffer()), fixture('report.pdf'));
  const { file_storage_path: path } = (await db.query('select file_storage_path from original_contents')).rows[0];
  assert.ok(!(await fetch(`${SUPABASE_URL}/storage/v1/object/public/originals/${path}`)).ok);
  assert.ok(!(await fetch(`${SUPABASE_URL}/storage/v1/object/originals/${path}`, { headers: { authorization: ama.authorization, apikey: ANON_KEY } })).ok);
  step('a PDF is stored unchanged; only the signed link can fetch it');

  assert.equal((await call(kofi, 'GET', `/items/${item.id}`)).status, 404);
  step("another signed-up user cannot see it");

  await until('processing', async () => (await call(ama, 'GET', `/items/${item.id}`)).body.ai_context.processing_status === 'skipped_no_consent');
  step('the worker processes it, and stops where AI permission is missing');

  const check = await promisify(execFile)(process.execPath, [`${here}/../../scripts/check-deployment.ts`],
    { env: { ...process.env, API_URL: base, SUPABASE_URL, SUPABASE_SERVICE_KEY: SERVICE_KEY, CHECK_LINK: 'https://example.com/' } }).catch((e) => e);
  assert.match(`${check.stdout}${check.stderr}`, /deleting the account ended its access|The link was not described: inaccessible/);
  if (process.env.CI) assert.equal(check.stderr, '', check.stdout + check.stderr);
  if (!check.stderr) step('the staging check passes');
  else console.log(`skipped - staging check stopped where this machine cannot open web pages:\n${check.stdout}${check.stderr}`);

  await call(ama, 'PUT', '/devices/install-0001', { platform: 'ios', push_token: 'fake', notification_permission_status: 'granted' });
  await db.query(`update reminder_schedules set next_reminder_at = now() where saved_item_id = $1`, [item.id]);
  const note = await until('reminder', async () => (await db.query(`select id from notification_history where delivery_status = 'submitted' and user_id = $1`, [ama.id])).rows[0], 40);
  assert.equal((await call(ama, 'POST', `/notifications/${note.id}/interaction`, { action: 'done' })).status, 204);
  const done = (await call(ama, 'GET', `/items/${item.id}`)).body.item;
  assert.deepEqual([done.status, done.reminder.next_reminder_at], ['completed', null]);
  step('the reminder falls due, is sent (to the log), and Done completes the item');

  assert.equal((await call(ama, 'DELETE', '/account')).status, 202);
  const second = start('worker.ts'); // a new worker does its upkeep at once; also proves two can run together
  await until('erasure', async () => (await db.query('select 1 from auth.users where id <> $1', [kofi.id])).rowCount === 0 // and the staging check's account
    && (await db.query('select 1 from public.file_cleanup')).rowCount === 0, 70);
  assert.equal((await db.query('select 1 from storage.objects')).rowCount, 0);
  assert.equal((await db.query('select 1 from public.saved_items')).rowCount, 0);
  assert.equal((await db.query('select 1 from auth.users where id = $1', [kofi.id])).rowCount, 1);
  step('deleting the account removes the sign-in, the records and the file, and nobody else');

  for (const c of [api, worker, second]) c.kill('SIGTERM');
  await until('shutdown', async () => [api, worker, second].every((c) => c.exitCode === 0), 15);
  step('all processes shut down cleanly');
  await db.end();
} catch (error) {
  console.error(output.split('\n').filter((l) => !l.includes('"level":30')).slice(-25).join('\n'));
  throw error;
} finally {
  for (const c of children) c.kill('SIGKILL');
  gateway.closeAllConnections(); gateway.close(); await openai.close();
  if (!process.env.KEEP) compose('down', '-v');
}
