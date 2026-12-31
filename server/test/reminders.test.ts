import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { collectDue, repairSchedules, sendNext } from '../src/reminders/worker.ts';
import { call, captureUrl, createUser, FakeSender, testApp, testDb, type TestUser } from './helpers.ts';

let t: Awaited<ReturnType<typeof testDb>>, a: Awaited<ReturnType<typeof testApp>>, sender: FakeSender;
let now = new Date();
before(async () => { t = await testDb(); a = await testApp(t.db, { now: () => now }); });
after(async () => { await a.close(); await t.close(); });
beforeEach(async () => { sender = new FakeSender(); await t.db.pool.query('delete from auth.users'); now = new Date('2027-01-04T10:00:00Z'); });

const sql = async (q: string, p: unknown[] = []) => (await t.db.pool.query(q, p)).rows;
const at = (iso: string) => { now = new Date(iso); };
const minutes = (n: number) => { now = new Date(now.getTime() + n * 60_000); };
const run = async () => { await collectDue(t.db, now); while (await sendNext(t.db, sender, now)); };
const device = (u: TestUser, id = 'install-0001', extra: object = {}) =>
  call(a.app, u, 'PUT', `/devices/${id}`, { platform: 'ios', push_token: `token-${u.id}-${id}`, notification_permission_status: 'granted', ...extra });
const user = async (options = {}) => { const u = await createUser(t.db, options); await device(u); return u; };
const HOURLY = { frequency: 'interval', every_minutes: 60 };
const save = async (u: TestUser, extra: object = {}) => (await call(a.app, u, 'POST', '/captures', captureUrl({ reminder: HOURLY, ...extra }))).body.item.id as string;
const next = async (id: string) => (await sql('select next_reminder_at from reminder_schedules where saved_item_id = $1', [id]))[0].next_reminder_at;

test('reminds on time, with context, until the user acts', async () => {
  const u = await user();
  const id = await save(u, { title: 'Production Technician', intention: 'I want to apply' });
  await run(); assert.equal(sender.sent.length, 0, 'not early');
  minutes(60); await run(); await run();
  assert.equal(sender.sent.length, 1, 'once only');
  assert.deepEqual([sender.sent[0]!.title, sender.sent[0]!.body], ['Production Technician', 'You wrote: “I want to apply”']);
  for (let i = 0; i < 5; i++) { minutes(60); await run(); }
  assert.equal(sender.sent.length, 6, 'keeps going');
  await call(a.app, u, 'PATCH', `/items/${id}`, { status: 'completed' });
  minutes(180); await run();
  assert.equal(sender.sent.length, 6);
});

test('notification actions: open and dismiss change nothing, snooze delays, done completes', async () => {
  const u = await user(), stranger = await user();
  const id = await save(u);
  minutes(60); await run();
  const note = sender.sent[0]!.notificationId!;
  const act = (body: object, who = u) => call(a.app, who, 'POST', `/notifications/${note}/interaction`, body);
  const status = async () => (await call(a.app, u, 'GET', `/items/${id}`)).body.item;
  const scheduled = await next(id);

  assert.equal((await act({ action: 'done' }, stranger)).status, 404);
  for (const action of ['opened', 'dismissed']) {
    assert.equal((await act({ action })).status, 204);
    assert.equal((await status()).status, 'active');
    assert.equal(await next(id), scheduled);
  }
  await act({ action: 'snoozed', snooze: { minutes: 180 } });
  assert.equal(await next(id), '2027-01-04T14:00:00.000Z');
  minutes(120); await run(); assert.equal(sender.sent.length, 1, 'quiet while snoozed');
  minutes(60); await run(); assert.equal(sender.sent.length, 2);
  assert.equal(await next(id), '2027-01-04T15:00:00.000Z', 'normal pattern resumes');
  await act({ action: 'done' });
  assert.equal((await status()).status, 'completed');
  assert.equal((await act({ action: 'done' })).status, 204, 'repeating is harmless');
  assert.equal(await next(id), null);
});

test('quiet hours hold reminders and release one in the morning', async () => {
  const u = await user();
  await save(u);
  at('2027-01-04T21:00:00Z'); await run();
  const before = sender.sent.length;
  for (let h = 0; h < 9; h++) { minutes(60); await run(); }
  assert.equal(sender.sent.length, before);
  at('2027-01-05T07:00:00Z'); await run();
  assert.equal(sender.sent.length, before + 1);
});
test('a worker that wakes up inside quiet hours does not send late reminders', async () => {
  const u = await user();
  const id = await save(u);
  at('2027-01-04T23:30:00Z'); await run();
  assert.equal(sender.sent.length, 0);
  assert.equal(await next(id), '2027-01-05T07:00:00.000Z');
});

test('an outage produces one catch-up reminder', async () => {
  const u = await user();
  await save(u);
  at('2027-01-04T18:25:00Z'); await run(); await run();
  assert.equal(sender.sent.length, 1);
});

test('the daily limit covers all items; the rest wait until tomorrow, longest-waiting first', async () => {
  const u = await user();
  await call(a.app, u, 'PATCH', '/preferences', { daily_notification_limit: 3 });
  const ids = [await save(u), await save(u)];
  for (let i = 0; i < 8; i++) { minutes(60); await run(); }
  assert.equal(sender.sent.length, 3);
  assert.deepEqual(await Promise.all(ids.map(next)), Array(2).fill('2027-01-05T09:00:00.000Z'));
  const today = sender.sent.map((m) => m.itemId);
  const fewer = ids.find((id) => today.filter((x) => x === id).length === 1)!;
  at('2027-01-05T09:00:00Z'); await run();
  assert.equal(sender.sent[3]!.itemId, fewer);
});

test('four or more together arrive as one summary, counted once', async () => {
  const u = await user();
  for (let i = 0; i < 5; i++) await save(u, { title: `Item ${i}` });
  minutes(60); await run();
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0]!.title, '5 saved things are waiting');
  assert.deepEqual([sender.sent[0]!.notificationId, sender.sent[0]!.itemId], [null, null]);
  assert.equal((await sql('select 1 from reminder_batches')).length, 1);
  assert.equal((await sql(`select 1 from notification_history where delivery_status = 'submitted' and notification_type = 'digest'`)).length, 5);
});

test('every permitted device gets it; others do not; an expired token is dropped', async () => {
  const u = await user();
  await device(u, 'install-0002', { platform: 'android' });
  await device(u, 'install-0003', { notification_permission_status: 'denied' });
  await save(u);
  sender.respond = (m) => (m.platform === 'android' ? { ok: false, reason: 'invalid_token', error: 'gone' } : { ok: true, providerId: 'x' });
  minutes(60); await run();
  assert.deepEqual(sender.sent.map((m) => m.platform).sort(), ['android', 'ios']);
  minutes(60); await run();
  assert.equal(sender.sent.length, 3);
});

test('with no permitted device, it is recorded and does not use up the daily limit', async () => {
  const u = await createUser(t.db);
  await save(u);
  minutes(60); await run();
  assert.deepEqual(await sql('select status, status_reason from reminder_batches'), [{ status: 'suppressed', status_reason: 'no_permitted_device' }]);
  await call(a.app, u, 'PATCH', '/preferences', { daily_notification_limit: 1 });
  await device(u);
  minutes(60); await run();
  assert.equal(sender.sent.length, 1);
});

test('a passing failure is retried on that device only, with the same replacement key', async () => {
  const u = await user();
  await device(u, 'install-0002', { platform: 'android' });
  await save(u);
  let failing = true;
  sender.respond = (m) => (m.platform === 'android' && failing ? { ok: false, reason: 'temporary', error: '503' } : { ok: true, providerId: 'x' });
  minutes(60); await run();
  assert.equal(sender.sent.length, 2);
  failing = false; minutes(1); await run(); await run();
  assert.deepEqual(sender.sent.map((m) => m.platform).slice(2), ['android']);
  assert.equal(new Set(sender.sent.map((m) => m.replacementKey)).size, 1);
});
test('it gives up after five attempts', async () => {
  const u = await user();
  await save(u, { reminder: { frequency: 'daily', at: '10:30' } });
  sender.respond = () => { throw new Error('network'); };
  minutes(30);
  for (let i = 0; i < 12; i++) { await run(); minutes(5); }
  assert.equal(sender.sent.length, 5);
  assert.deepEqual((await sql('select b.status, h.delivery_status from reminder_batches b, notification_history h')), [{ status: 'failed', delivery_status: 'failed' }]);
});

test('done, snoozed, or switched off between falling due and sending: not sent', async () => {
  const u = await user();
  const ids = [await save(u), await save(u), await save(u)];
  minutes(60); await collectDue(t.db, now);
  await call(a.app, u, 'PATCH', `/items/${ids[0]}`, { status: 'completed' });
  await call(a.app, u, 'POST', `/items/${ids[1]}/snooze`, { minutes: 60 });
  await call(a.app, u, 'DELETE', `/items/${ids[2]}/reminder`);
  while (await sendNext(t.db, sender, now));
  assert.equal(sender.sent.length, 0);
});

test('paused and switched-off notifications', async () => {
  const u = await user();
  const id = await save(u);
  await call(a.app, u, 'PATCH', '/preferences', { paused_until: '2027-01-04T15:30:00Z' });
  for (let i = 0; i < 5; i++) { minutes(60); await run(); }
  assert.equal(sender.sent.length, 0);
  minutes(60); await run(); assert.equal(sender.sent.length, 1);
  await call(a.app, u, 'PATCH', '/preferences', { notification_enabled: false });
  minutes(120); await run(); assert.equal(sender.sent.length, 1);
  assert.ok(await next(id), 'the schedule is kept for when they come back');
  await call(a.app, u, 'PATCH', '/preferences', { notification_enabled: true });
  minutes(60); await run(); assert.equal(sender.sent.length, 2);
});

test('a one-time reminder continues daily; a maximum is respected', async () => {
  const u = await user();
  const id = await save(u, { reminder: { frequency: 'once', at: '2027-01-04T12:00:00Z' } });
  const limited = await save(u, { reminder: { ...HOURLY, max_reminders: 1 } });
  minutes(120); await run();
  assert.equal(await next(id), '2027-01-05T12:00:00.000Z');
  assert.equal(await next(limited), null);
});

test('many workers, some killed mid-send: every reminder recorded once and every user reached', async () => {
  const users = await Promise.all(Array.from({ length: 30 }, () => user()));
  for (const u of users) { await save(u); await save(u); }
  minutes(60);
  let sends = 0;
  sender.respond = () => { if (++sends % 5 === 0) return new Promise(() => {}); return { ok: true, providerId: 'x' }; };
  const worker = async () => { await collectDue(t.db, now); while (await sendNext(t.db, sender, now)); };
  // A send that never returns stands in for a killed worker: its claim is never closed.
  await Promise.race([Promise.all(Array.from({ length: 24 }, worker)), new Promise((r) => setTimeout(r, 1500))]);
  assert.equal((await sql('select 1 from reminder_occurrences')).length, 60);
  assert.ok((await sql(`select 1 from reminder_batches where status = 'sending'`)).length > 0, 'some were interrupted');

  sender.respond = () => ({ ok: true, providerId: 'x' });
  minutes(2);
  await Promise.all(Array.from({ length: 4 }, async () => { while (await sendNext(t.db, sender, now)); }));
  assert.equal((await sql('select 1 from reminder_occurrences')).length, 60, 'none repeated');
  assert.equal((await sql(`select 1 from notification_history where delivery_status = 'submitted'`)).length, 60);
  assert.equal(new Set(sender.sent.map((m) => m.replacementKey)).size, 60, 'a repeat reuses its key, so the phone shows one');
});

test('a schedule that lost its next reminder is repaired', async () => {
  const u = await user();
  const id = await save(u);
  await sql('update reminder_schedules set next_reminder_at = null');
  assert.equal(await repairSchedules(t.db, now), 1);
  assert.ok(await next(id));
  assert.equal(await repairSchedules(t.db, now), 0);
});
