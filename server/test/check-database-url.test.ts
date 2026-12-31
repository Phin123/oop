import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseUrlProblem } from '../scripts/check-database-url.ts';

const HOST = 'aws-0-eu-central-1.pooler.supabase.com';
const url = (password: string, host = `${HOST}:5432`) => `postgresql://postgres.abc:${password}@${host}/postgres`;

test('each common pasting mistake is named, without repeating the value', () => {
  for (const ok of [url('Secret123'), url('Secret%21')]) assert.equal(databaseUrlProblem(ok), null);
  const cases: [string, RegExp][] = [
    ['', /empty/], [`DATABASE_URL=${url('Secret123')}`, /equals sign/], [`psql '${url('Secret123')}'`, /psql/], [`"${url('Secret123')}"`, /quotation/],
    [url('[YOUR-PASSWORD]'), /still contains/], ['https://Secret123.supabase.co', /web address/], ['sb_secret_Secret123', /API key/],
    ['Secret123', /does not start/], [`host: x\nSecret123`, /more than one line/], [` ${url('Secret123')}`, /space/], ['postgresql://postgres@h:5432/x', /no password/],
    [url('[Secret123]'), /square brackets/], [url('Secret123@#'), /symbol/], [url('Secret123/x'), /symbol/], [url('Secret123%'), /symbol/],
    [url('Secret123', `${HOST}:6543`), /Transaction/], [url('Secret123', 'db.abc.supabase.co:5432'), /Direct/], [url('Secret123', 'h.example:5432'), /not a Supabase/],
  ];
  for (const [value, expected] of cases) {
    const problem = databaseUrlProblem(value) ?? '';
    assert.match(problem, expected);
    assert.doesNotMatch(problem, /Secret123|abc/);
  }
});
