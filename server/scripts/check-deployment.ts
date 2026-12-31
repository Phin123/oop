/**
 * Uses a running deployment the way the apps will: saves a link, a screenshot and a PDF, waits for
 * their descriptions and a reminder, then deletes its temporary account. Never use on production.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { supabaseKeyHeaders } from '../src/config.ts';

const setting = (name: string) => {
  const value = process.env[name]?.trim().replace(/\/$/, '');
  if (!value) throw new Error(`${name} is not set (docs/STAGING.md)`);
  return value;
};
const [API, SUPABASE, KEY] = [setting('API_URL'), setting('SUPABASE_URL'), setting('SUPABASE_SERVICE_KEY')];
const LINK = process.env.CHECK_LINK ?? 'https://en.wikipedia.org/wiki/Mangrove';
const ok = (message: string) => console.log(`ok - ${message}`);
const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));

async function until<T>(what: string, seconds: number, check: () => Promise<T | false | undefined>): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last = '';
  while (Date.now() < end) {
    try { const result = await check(); if (result) return result; } catch (error) { last = ` (${(error as Error).message})`; }
    await sleep(2000);
  }
  throw new Error(`Waited ${seconds} seconds for ${what}${last}`);
}
async function auth(method: string, path: string, body?: object) {
  const res = await fetch(`${SUPABASE}/auth/v1${path}`, { method, signal: AbortSignal.timeout(30_000),
    headers: { ...supabaseKeyHeaders(KEY), 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) throw new Error(`Supabase sign-in service answered ${res.status}: ${data.msg ?? data.message ?? 'check SUPABASE_URL and SUPABASE_SERVICE_KEY'}`);
  return data;
}

await until('the API to start', 180, async () => (await fetch(`${API}/healthz`, { signal: AbortSignal.timeout(90_000) })).ok);
ok('the API is running and can reach the database');

const [email, password] = [`staging-check-${randomUUID()}@example.com`, randomBytes(24).toString('base64url')];
const { id: userId } = await auth('POST', '/admin/users', { email, password, email_confirm: true });
try {
  const { access_token } = await auth('POST', '/token?grant_type=password', { email, password });
  const call = async (method: string, path: string, body?: object | FormData) => {
    const isForm = body instanceof FormData;
    const res = await fetch(`${API}/api/v1${path}`, { method, signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${access_token}`, ...(body && !isForm && { 'content-type': 'application/json' }) },
      ...(body && { body: isForm ? body : JSON.stringify(body) }) });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw Object.assign(new Error(`${method} ${path} answered ${res.status}: ${data?.error?.message}`), { status: res.status });
    return data;
  };
  await call('PATCH', '/preferences', { ai_processing_allowed: true });
  ok('sign-in works');
  await call('PUT', '/devices/staging-check', { platform: 'ios', push_token: `staging-check-${randomUUID()}`, notification_permission_status: 'granted' });

  const save = async (details: object, file?: string) => {
    const full = { client_capture_id: randomUUID(), intention: 'Check that staging works', reminder: null, ...details };
    if (!file) return (await call('POST', '/captures', full)).item.id as string;
    const form = new FormData();
    form.append('details', JSON.stringify(full));
    form.append('file', new Blob([fixture(file)]), file);
    return (await call('POST', '/captures', form)).item.id as string;
  };
  const reminder = { frequency: 'once', at: new Date(Date.now() + 20_000).toISOString(), ignore_quiet_hours: true };
  const saved = { link: await save({ kind: 'url', url: LINK, reminder }), screenshot: await save({ kind: 'image' }, 'notice.png'), PDF: await save({ kind: 'document' }, 'report.pdf') };
  ok('a link, a screenshot and a PDF were saved');

  const original = (await call('GET', `/items/${saved.PDF}`)).original_contents[0];
  const { url } = await call('GET', `/items/${saved.PDF}/contents/${original.id}/file`);
  const copy = Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(60_000) })).arrayBuffer());
  if (!copy.equals(fixture('report.pdf'))) throw new Error('The stored PDF differs from the one sent');
  ok('the original file comes back unchanged');

  for (const [name, id] of Object.entries(saved)) {
    const { ai_context: c } = await until(`the ${name} to be described; look at the worker's log`, 240, async () => {
      const d = await call('GET', `/items/${id}`);
      return !['pending', 'processing'].includes(d.ai_context.processing_status) && d;
    });
    if (c.processing_status !== 'completed' || !c.description) throw new Error(`The ${name} was not described: ${c.processing_status}, ${c.processing_error}`);
    ok(`${name}: ${c.generated_title} | ${c.description}${c.deadline ? ` | Deadline ${c.deadline.date}` : ''}`);
  }

  await until("the reminder; look at the worker's log", 120, async () => (await call('GET', `/items/${saved.link}`)).item.reminder.reminder_count > 0);
  ok('the reminder fell due (logged by the worker, not sent to a phone)');
  const done = await call('PATCH', `/items/${saved.link}`, { status: 'completed' });
  if (done.reminder.next_reminder_at !== null) throw new Error('Completing the item did not stop its reminders');
  ok('completing the item stopped its reminders');

  await call('DELETE', '/account');
  const status = await call('GET', '/items').then(() => 200, (e) => e.status);
  if (status !== 403) throw new Error(`The deleted account still has access (${status})`);
  ok('deleting the account ended its access');
} catch (error) {
  await auth('DELETE', `/admin/users/${userId}`).catch(() => console.error(`Could not remove the temporary account ${email}`));
  console.error(`\nFAILED: ${(error as Error).message}`);
  process.exit(1);
}
