import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { supabaseVerifier } from '../src/auth.ts';
import { SECRET, call, captureUrl, createUser, fixture, openapi, serve, testApp, testDb, token, upload } from './helpers.ts';

let t: Awaited<ReturnType<typeof testDb>>, a: Awaited<ReturnType<typeof testApp>>;
before(async () => { t = await testDb(); a = await testApp(t.db); });
after(async () => { await a.close(); await t.close(); });
const sql = async (q: string, p: unknown[] = []) => (await t.db.pool.query(q, p)).rows;
const api = (u: { headers: Record<string, string> }, m: string, p: string, b?: unknown) => call(a.app, u, m, p, b);
const save = async (u: Awaited<ReturnType<typeof createUser>>, extra: object = {}) => (await api(u, 'POST', '/captures', captureUrl(extra))).body.item;

test('detailed capture stores each kind of information separately', async () => {
  const u = await createUser(t.db);
  const r = await api(u, 'POST', '/captures', captureUrl({
    url: 'https://www.linkedin.com/jobs/view/1?trk=abc', text: 'Production Technician at OCS Stark https://www.linkedin.com/jobs/view/1?trk=abc',
    intention: 'I want to apply', tasks: ['Review requirements', 'Prepare CV'], reminder: { frequency: 'interval', every_minutes: 120, ignore_quiet_hours: true },
  }));
  assert.equal(r.status, 201);
  assert.equal(r.body.item.title, 'Production Technician at OCS Stark');
  assert.equal(r.body.item.source_name, 'LinkedIn');
  assert.equal(r.body.item.intention, 'I want to apply');
  assert.equal(r.body.item.tasks_total, 2);
  assert.equal(r.body.item.reminder.every_minutes, 120);
  const wait = Date.parse(r.body.item.reminder.next_reminder_at) - Date.now();
  assert.ok(Math.abs(wait - 7_200_000) < 5000);

  const d = (await api(u, 'GET', `/items/${r.body.item.id}`)).body;
  assert.equal(d.original_contents[0].original_url, 'https://www.linkedin.com/jobs/view/1?trk=abc', 'original link untouched');
  assert.equal(d.ai_context.processing_status, 'pending');
  assert.equal(d.ai_context.description, null);
  assert.deepEqual(d.tasks.map((x: any) => [x.task_title, x.origin]), [['Review requirements', 'manual'], ['Prepare CV', 'manual']]);
});

test('quick capture: only the content; the default reminder applies and no intention is invented', async () => {
  const u = await createUser(t.db);
  const item = await save(u);
  assert.equal(item.title, 'Link from example.com');
  assert.equal(item.intention, null);
  assert.equal(item.reminder.frequency, 'daily');
  assert.equal(item.reminder.at, '09:00');
  assert.equal((await save(u, { reminder: null })).reminder, null);
});

test('repeating a capture returns the same item, even ten at once', async () => {
  const u = await createUser(t.db);
  const body = captureUrl({ tasks: ['One'] });
  const results = await Promise.all(Array.from({ length: 10 }, () => api(u, 'POST', '/captures', body)));
  assert.equal(new Set(results.map((r) => r.body.item.id)).size, 1);
  assert.deepEqual(results.map((r) => r.status).sort(), [...Array(9).fill(200), 201]);
  assert.equal((await sql('select 1 from tasks where user_id = $1', [u.id])).length, 1);
});

test('the same link saved twice is hinted, not blocked', async () => {
  const u = await createUser(t.db), other = await createUser(t.db);
  const first = await save(u);
  const again = await api(u, 'POST', '/captures', captureUrl({ url: 'https://www.example.com/job?utm_source=x' }));
  assert.equal(again.status, 201);
  assert.equal(again.body.possible_duplicate_of, first.id);
  assert.equal((await api(other, 'POST', '/captures', captureUrl())).body.possible_duplicate_of, null);
});

test('text: a title with a link becomes a link; a passage stays text', async () => {
  const u = await createUser(t.db);
  const kind = async (text: string) => {
    const r = await api(u, 'POST', '/captures', { client_capture_id: randomUUID(), kind: 'text', text });
    return (await api(u, 'GET', `/items/${r.body.item.id}`)).body.original_contents[0].kind;
  };
  assert.equal(await kind('Great role https://example.com/j'), 'url');
  assert.equal(await kind('Remember to call Ama'), 'text');
  assert.equal(await kind(`${'long passage '.repeat(40)} https://example.com/j`), 'text');
});

test('files: stored unchanged, typed by content, downloadable only by their owner', async () => {
  const u = await createUser(t.db), other = await createUser(t.db);
  for (const [name, mime, kind] of [['notice.png', 'image/png', 'image'], ['notice.heic', 'image/heic', 'image'], ['report.pdf', 'application/pdf', 'document'],
    ['proposal.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document']] as const) {
    const r = await upload(a.app, u, '/captures', { client_capture_id: randomUUID(), kind: 'document' }, fixture(name));
    assert.equal(r.status, 201, name);
    const c = (await api(u, 'GET', `/items/${r.body.item.id}`)).body.original_contents[0];
    assert.deepEqual([c.mime_type, c.kind, c.file_size, c.has_file], [mime, kind, fixture(name).length, true]);
    const link = await api(u, 'GET', `/items/${r.body.item.id}/contents/${c.id}/file`);
    assert.deepEqual(readFileSync(new URL(link.body.url)), fixture(name));
    assert.equal((await api(other, 'GET', `/items/${r.body.item.id}/contents/${c.id}/file`)).status, 404);
  }
  assert.equal((await sql('select 1 from file_cleanup where file_storage_path like $1', [`${u.id}%`])).length, 0);
});

test('files: refused with a clear reason, leaving nothing behind', async () => {
  const u = await createUser(t.db);
  const send = (file: Buffer) => upload(a.app, u, '/captures', { client_capture_id: randomUUID(), kind: 'document' }, file);
  const program = await send(Buffer.concat([Buffer.from('MZ'), randomBytes(500)]));
  assert.deepEqual([program.status, program.body.error.code], [415, 'unsupported_file']);
  const large = await send(Buffer.alloc(25 * 1024 * 1024 + 1, 'a'));
  assert.deepEqual([large.status, large.body.error.code], [413, 'file_too_large']);
  assert.equal((await send(Buffer.alloc(0))).body.error.code, 'empty_file');
  assert.equal((await send(Buffer.alloc(25 * 1024 * 1024, 'a'))).status, 201, 'exactly 25 MB is allowed');
  assert.equal((await sql('select 1 from saved_items where user_id = $1', [u.id])).length, 1);
  const strays = () => readdirSync(tmpdir()).filter((f) => f.startsWith('oop-upload-')).length;
  for (let i = 0; strays() && i < 100; i++) await new Promise((r) => setTimeout(r, 20)); // removed just after the reply
  assert.equal(strays(), 0);
});

test('files: a missing file is reported', async () => {
  const r = await api(await createUser(t.db), 'POST', '/captures', { client_capture_id: randomUUID(), kind: 'image' });
  assert.deepEqual([r.status, r.body.error.code], [422, 'file_missing']);
});

test('invalid requests name the field', async () => {
  const u = await createUser(t.db);
  for (const [body, field] of [[captureUrl({ url: 'javascript:alert(1)' }), 'url'], [captureUrl({ url: 'file:///etc/passwd' }), 'url'], [captureUrl({ url: undefined }), 'url'],
    [captureUrl({ client_capture_id: 'x' }), 'client_capture_id'], [captureUrl({ intention: 'a\0b' }), 'intention'], [captureUrl({ reminder: { frequency: 'interval', every_minutes: 1 } }), 'reminder.every_minutes']] as const) {
    const r = await api(u, 'POST', '/captures', body);
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.match(r.body.error.message, new RegExp(field));
    assert.ok(r.body.error.request_id);
  }
});

test("another user's data does not exist, on every route", async () => {
  const u = await createUser(t.db), thief = await createUser(t.db);
  const item = await save(u, { intention: 'Apply', tasks: ['One'] });
  const task = (await api(u, 'GET', `/items/${item.id}`)).body.tasks[0];
  const [sug] = await sql(`insert into task_suggestions (saved_item_id, user_id, intention_id, task_title) select saved_item_id, user_id, id, 'x' from user_intentions where saved_item_id = $1 returning id`, [item.id]);
  const before = await sql('select * from saved_items where id = $1', [item.id]);
  const attempts: [string, string, unknown?][] = [
    ['GET', `/items/${item.id}`], ['PATCH', `/items/${item.id}`, { title: 'x' }], ['DELETE', `/items/${item.id}`],
    ['POST', `/items/${item.id}/contents`, { kind: 'text', text: 'x' }], ['POST', `/items/${item.id}/process`],
    ['PUT', `/items/${item.id}/intention`, { intention: 'x' }], ['DELETE', `/items/${item.id}/intention`],
    ['POST', `/items/${item.id}/tasks`, { task_title: 'x' }], ['PATCH', `/tasks/${task.id}`, { status: 'completed' }], ['DELETE', `/tasks/${task.id}`],
    ['POST', `/items/${item.id}/suggestions`], ['POST', `/suggestions/${sug.id}/approve`], ['POST', `/suggestions/${sug.id}/reject`],
    ['PUT', `/items/${item.id}/reminder`, { frequency: 'daily', at: '10:00' }], ['DELETE', `/items/${item.id}/reminder`],
    ['POST', `/items/${item.id}/snooze`, { minutes: 60 }],
  ];
  for (const [m, p, b] of attempts) assert.equal((await api(thief, m, p, b)).status, 404, `${m} ${p}`);
  assert.deepEqual((await api(thief, 'GET', '/items')).body.items, []);
  assert.deepEqual((await api(thief, 'GET', '/tasks')).body.tasks, []);
  assert.deepEqual(await sql('select * from saved_items where id = $1', [item.id]), before);
});

test('sign-in: bad, expired, anonymous and foreign tokens are refused', async () => {
  const u = await createUser(t.db);
  const status = async (h: Record<string, string>) => (await api({ headers: h }, 'GET', '/items')).status;
  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: 'Bearer nonsense' }), 401);
  assert.equal(await status({ authorization: `Bearer ${await token(u.id, {}, 'another-secret-another-secret-1234')}` }), 401);
  assert.equal(await status({ authorization: `Bearer ${await token(u.id, { role: 'anon' })}` }), 401);
  assert.equal(await status({ authorization: `Bearer ${await token(u.id, {}, SECRET, '-1 minute')}` }), 401, 'expired');
  assert.equal(await status(u.headers), 200);
  assert.equal(await status({ authorization: `Bearer ${await token(randomUUID())}` }), 401, 'no such account');
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: u.id, aud: 'authenticated', role: 'authenticated', exp: 9e9 })).toString('base64url')}.`;
  assert.equal(await status({ authorization: `Bearer ${none}` }), 401);
});

test('sign-in: published keys work, and an unreachable key server is not blamed on the user', async () => {
  const u = await createUser(t.db);
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const keys = await serve((_q, s) => { void exportJWK(publicKey).then((k) => s.end(JSON.stringify({ keys: [{ ...k, alg: 'ES256', kid: '1' }] }))); });
  const jwt = await new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid: '1' }).setSubject(u.id).setAudience('authenticated').setExpirationTime('1h').sign(privateKey);
  const get = async (url: string) => {
    const other = await testApp(t.db, { verifyToken: supabaseVerifier({ SUPABASE_URL: url, SUPABASE_JWT_SECRET: undefined }) });
    const r = await call(other.app, { headers: { authorization: `Bearer ${jwt}` } }, 'GET', '/items');
    await other.close();
    return r.status;
  };
  assert.equal(await get(keys.url), 200);
  await keys.close();
  assert.equal(await get(keys.url), 503);
});

test('the capture token can only save, is replaced on reissue and ends at sign-out', async () => {
  const u = await createUser(t.db);
  const device = '/devices/install-0001';
  assert.equal((await api(u, 'POST', `${device}/capture-token`)).status, 404, 'device first');
  await api(u, 'PUT', device, { platform: 'ios', push_token: null, notification_permission_status: 'denied' });
  const issue = async () => ({ headers: { authorization: `Bearer ${(await api(u, 'POST', `${device}/capture-token`)).body.capture_token}` } });
  const first = await issue();
  assert.equal((await api(first, 'POST', '/captures', captureUrl())).status, 201);
  for (const [m, p] of [['GET', '/items'], ['GET', '/preferences'], ['DELETE', '/account'], ['POST', `${device}/capture-token`]] as const) {
    assert.equal((await api(first, m, p)).body.error.code, 'capture_only', p);
  }
  const second = await issue();
  assert.equal((await api(first, 'POST', '/captures', captureUrl())).status, 401);
  assert.equal((await api(second, 'POST', '/captures', captureUrl())).status, 201);
  await api(u, 'DELETE', device);
  assert.equal((await api(second, 'POST', '/captures', captureUrl())).status, 401);
});

test('a push token follows the phone to its new owner', async () => {
  const a1 = await createUser(t.db), b1 = await createUser(t.db);
  const body = { platform: 'android', push_token: 'shared-phone', notification_permission_status: 'granted' };
  await api(a1, 'PUT', '/devices/install-000a', body);
  assert.equal((await api(b1, 'PUT', '/devices/install-000b', body)).status, 204);
  assert.deepEqual(await sql(`select user_id from devices where push_token = 'shared-phone'`), [{ user_id: b1.id }]);
});

test('lifecycle: tasks never complete an item; finishing stops reminders; reopening restarts them', async () => {
  const u = await createUser(t.db);
  const item = await save(u, { tasks: ['Only task'] });
  const [task] = (await api(u, 'GET', `/items/${item.id}`)).body.tasks;
  assert.ok((await api(u, 'PATCH', `/tasks/${task.id}`, { status: 'completed' })).body.completed_at);
  let now = (await api(u, 'GET', `/items/${item.id}`)).body.item;
  assert.deepEqual([now.status, now.tasks_completed, !!now.reminder.next_reminder_at], ['active', 1, true]);
  for (const status of ['completed', 'archived']) {
    now = (await api(u, 'PATCH', `/items/${item.id}`, { status })).body;
    assert.deepEqual([now.status, now.reminder.next_reminder_at], [status, null]);
    assert.equal((await api(u, 'POST', `/items/${item.id}/snooze`, { minutes: 60 })).status, 409);
    now = (await api(u, 'PATCH', `/items/${item.id}`, { status: 'active' })).body;
    assert.ok(now.reminder.next_reminder_at);
    assert.equal(now.completed_at, null);
  }
});

test('deleted items vanish, and can be restored', async () => {
  const u = await createUser(t.db);
  const body = captureUrl({ tasks: ['Hidden'] });
  const { item } = (await api(u, 'POST', '/captures', body)).body;
  assert.equal((await api(u, 'DELETE', `/items/${item.id}`)).status, 204);
  assert.equal((await api(u, 'GET', `/items/${item.id}`)).status, 404);
  assert.equal((await api(u, 'PATCH', `/items/${item.id}`, { title: 'x' })).status, 404);
  assert.equal((await api(u, 'POST', '/captures', body)).status, 410, 'a late retry does not bring it back');
  assert.deepEqual((await api(u, 'GET', '/items')).body.items, []);
  assert.deepEqual((await api(u, 'GET', '/tasks')).body.tasks, []);
  assert.equal((await api(u, 'GET', '/items?status=deleted')).body.items.length, 1);
  assert.equal((await api(u, 'PATCH', `/items/${item.id}`, { status: 'active' })).body.status, 'active');
});

test('tasks: create, order, edit, delete', async () => {
  const u = await createUser(t.db);
  const item = await save(u);
  const make = async (task_title: string, extra = {}) => (await api(u, 'POST', `/items/${item.id}/tasks`, { task_title, ...extra })).body;
  const one = await make('One'), two = await make('Two', { due_date: '2027-02-01' });
  assert.deepEqual([one.sort_order, two.sort_order, two.due_date], [0, 1, '2027-02-01']);
  await api(u, 'PATCH', `/tasks/${two.id}`, { sort_order: -1, task_title: 'Two!' });
  assert.deepEqual((await api(u, 'GET', `/items/${item.id}`)).body.tasks.map((x: any) => x.task_title), ['Two!', 'One']);
  assert.deepEqual((await api(u, 'GET', '/tasks')).body.tasks.map((x: any) => [x.task_title, x.item_title]), [['Two!', item.title], ['One', item.title]]);
  assert.equal((await api(u, 'DELETE', `/tasks/${one.id}`)).status, 204);
  assert.equal((await api(u, 'PATCH', `/tasks/${two.id}`, { origin: 'ai_approved' })).status, 422, 'origin cannot be set');
});

test('suggestions need an intention and permission, and are not tasks until approved', async () => {
  const u = await createUser(t.db);
  const item = await save(u);
  const ask = () => api(u, 'POST', `/items/${item.id}/suggestions`);
  assert.equal((await ask()).body.error.code, 'intention_required');
  await api(u, 'PUT', `/items/${item.id}/intention`, { intention: 'Apply' });
  assert.equal((await ask()).body.error.code, 'ai_permission_required');
  await api(u, 'PATCH', '/preferences', { ai_processing_allowed: true });
  assert.equal((await ask()).status, 202);
  assert.equal((await api(u, 'GET', `/items/${item.id}`)).body.suggestions_in_progress, true);

  const rows = await sql(`insert into task_suggestions (saved_item_id, user_id, intention_id, task_title)
    select saved_item_id, user_id, id, x from user_intentions, unnest(array['Yes', 'No', 'Later']) x where saved_item_id = $1 returning id, task_title`, [item.id]);
  const id = (title: string) => rows.find((r) => r.task_title === title)!.id;
  assert.equal((await api(u, 'GET', `/items/${item.id}`)).body.tasks.length, 0);
  assert.equal((await api(u, 'POST', `/suggestions/${id('Yes')}/approve`)).body.origin, 'ai_approved');
  assert.equal((await api(u, 'POST', `/suggestions/${id('Yes')}/approve`)).status, 404, 'only once');
  await api(u, 'POST', `/suggestions/${id('No')}/reject`);
  await api(u, 'PUT', `/items/${item.id}/intention`, { intention: 'Something else' });
  const d = (await api(u, 'GET', `/items/${item.id}`)).body;
  assert.deepEqual([d.tasks.map((x: any) => x.task_title), d.task_suggestions], [['Yes'], []], 'stale ideas go, approved task stays');
});

test('search finds items by title, source, intention, task, organisation and category', async () => {
  const u = await createUser(t.db);
  const item = await save(u, { title: 'Water engineer 100%', url: 'https://linkedin.com/x', intention: 'Ask Kofi about it', tasks: ['Update portfolio'] });
  await save(u, { title: 'Unrelated', url: 'https://example.org/y' });
  await sql(`update ai_contexts set organisation = 'Volta Basin', key_information = '["Location: Tema"]' where saved_item_id = $1`, [item.id]);
  await api(u, 'PATCH', `/items/${item.id}`, { content_type: 'job_opportunity' });
  const find = async (q: string) => (await api(u, 'GET', `/items?${q}`)).body.items.map((i: any) => i.id);
  for (const q of ['q=water', 'q=linkedin', 'q=kofi', 'q=portfolio', 'q=volta', 'q=tema', 'q=job', 'q=water%20kofi', 'q=100%25', 'source=linkedin', 'category=job_opportunity']) {
    assert.deepEqual(await find(q), [item.id], q);
  }
  assert.deepEqual(await find('q=water%20nothing'), []);
  assert.deepEqual(await find('q=_____________'), [], 'wildcards are literal');
  assert.deepEqual(await find('to=2020-01-01'), []);
  assert.equal((await find('due_within_hours=48')).length, 2);
  assert.equal((await find('due_within_hours=0')).length, 0);
});

test('paging visits every item once', async () => {
  const u = await createUser(t.db);
  await sql(`insert into saved_items (user_id, client_capture_id, title, created_at) select $1, gen_random_uuid(), n::text, now() - (n / 3) * interval '1 microsecond' from generate_series(1, 25) n`, [u.id]);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const r: any = (await api(u, 'GET', `/items?limit=4${cursor ? `&cursor=${cursor}` : ''}`)).body;
    seen.push(...r.items.map((i: any) => i.id));
    cursor = r.next_cursor;
  } while (cursor);
  assert.deepEqual([seen.length, new Set(seen).size], [25, 25]);
  assert.equal((await api(u, 'GET', '/items?cursor=zzz')).status, 422);
});

test('preferences: changes move existing reminders', async () => {
  const u = await createUser(t.db);
  const item = await save(u);
  const hour = async () => new Date((await api(u, 'GET', `/items/${item.id}`)).body.item.reminder.next_reminder_at).getUTCHours();
  assert.equal(await hour(), 9);
  assert.equal((await api(u, 'PATCH', '/preferences', { timezone: 'Asia/Kolkata' })).body.timezone, 'Asia/Kolkata');
  assert.equal(await hour(), 3);
  await api(u, 'PATCH', '/preferences', { timezone: 'UTC', quiet_hours: { start: '20:00', end: '11:00' } });
  assert.equal(await hour(), 11);
  assert.equal((await api(u, 'PATCH', '/preferences', { quiet_hours: null })).body.quiet_hours_start, null);
  assert.equal(await hour(), 9);
  for (const bad of [{ timezone: 'Mars/Base' }, { quiet_hours: { start: '09:00', end: '09:00' } }, { daily_notification_limit: 0 }, {}]) {
    assert.equal((await api(u, 'PATCH', '/preferences', bad)).status, 422, JSON.stringify(bad));
  }
  await api(u, 'PATCH', '/preferences', { default_reminder: { frequency: 'interval', every_minutes: 240 } });
  assert.equal((await save(u)).reminder.every_minutes, 240);
});

test('reminders: set, change, turn off; the past is refused, but a late upload is kept', async () => {
  const u = await createUser(t.db);
  const item = await save(u);
  const set = (b: object) => api(u, 'PUT', `/items/${item.id}/reminder`, b);
  assert.deepEqual((await set({ frequency: 'weekly', at: '10:30', weekdays: [5, 1, 5] })).body.reminder.weekdays, [1, 5]);
  assert.equal((await set({ frequency: 'once', at: '2020-01-01T00:00:00Z' })).body.error.code, 'time_in_past');
  assert.equal((await api(u, 'DELETE', `/items/${item.id}/reminder`)).status, 204);
  assert.equal((await api(u, 'GET', `/items/${item.id}`)).body.item.reminder.is_enabled, false);
  assert.equal((await api(u, 'POST', `/items/${item.id}/snooze`, { minutes: 60 })).body.error.code, 'no_active_reminder');
  const snoozed = (await set({ frequency: 'daily', at: '10:00' }), await api(u, 'POST', `/items/${item.id}/snooze`, { minutes: 30 })).body;
  assert.deepEqual([snoozed.is_snoozed, snoozed.status], [true, 'active']);
  assert.equal((await api(u, 'POST', '/captures', captureUrl({ reminder: { frequency: 'once', at: '2020-01-01T00:00:00Z' } }))).status, 201);
});

test('rate limits answer 429 with Retry-After', async () => {
  const u = await createUser(t.db), v = await createUser(t.db);
  const small = await testApp(t.db, { limits: { perAddress: 100, perUser: 2 } });
  await call(small.app, u, 'GET', '/items'); await call(small.app, u, 'GET', '/items');
  const r = await call(small.app, u, 'GET', '/items');
  assert.deepEqual([r.status, r.body.error.code, !!r.headers['retry-after']], [429, 'too_many_requests', true]);
  assert.equal((await call(small.app, v, 'GET', '/items')).status, 200, 'other users are unaffected');
  await small.close();
  const shared = await testApp(t.db, { limits: { perAddress: 1, perUser: 100 } });
  await call(shared.app, u, 'GET', '/items');
  assert.equal((await call(shared.app, { headers: { authorization: 'Bearer guess' } }, 'GET', '/items')).status, 429, 'guessing tokens is limited by address');
  await shared.close();
});

test('logs contain no private text', async () => {
  const u = await createUser(t.db);
  let out = '';
  const logged = await testApp(t.db, { logger: { level: 'trace', stream: { write: (s: string) => { out += s; } } } });
  await call(logged.app, u, 'POST', '/captures', captureUrl({ url: 'https://private.example/PRIVATE', intention: 'PRIVATE' }));
  await call(logged.app, u, 'GET', '/items?q=PRIVATE');
  await call(logged.app, u, 'POST', '/captures', { intention: 'PRIVATE' });
  await logged.close();
  assert.match(out, /"route":"\/api\/v1\/items"/);
  assert.doesNotMatch(out, /PRIVATE|Bearer/);
});

test('docs/openapi.json is up to date', async () => {
  const path = new URL('../../docs/openapi.json', import.meta.url);
  assert.ok(existsSync(path) && readFileSync(path, 'utf8') === await openapi(), 'run: npm run openapi');
});
