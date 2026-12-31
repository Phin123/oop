import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';

const base = { SUPABASE_URL: 'https://x.supabase.co/', SUPABASE_SERVICE_KEY: 'k', DATABASE_URL: 'postgres://u:p@db.example.com/x?sslmode=verify-full' };
test('configuration mistakes stop the server from starting', () => {
  assert.equal(loadConfig(base).SUPABASE_URL, 'https://x.supabase.co');
  assert.equal(loadConfig({ ...base, OPENAI_API_KEY: '' }).OPENAI_API_KEY, undefined);
  for (const bad of [{ DATABASE_URL: 'postgres://u:p@db.example.com/x' }, { DATABASE_URL: 'postgres://u:p@db.example.com/x?sslmode=disable' }, { DATABASE_URL: undefined }, { SUPABASE_SERVICE_KEY: '' }, { OPENAI_API_KEY: 'k' }]) {
    assert.throws(() => loadConfig({ ...base, ...bad }), /Invalid configuration/, JSON.stringify(bad));
  }
});
