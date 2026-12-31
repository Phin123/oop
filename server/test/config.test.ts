import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { databaseOptions, loadConfig, supabaseKeyHeaders } from '../src/config.ts';

const PEM = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----';
const base = { SUPABASE_URL: 'https://x.supabase.co/', SUPABASE_SERVICE_KEY: 'k', DATABASE_URL: 'postgresql://u:p@db.example.com:5432/x', DATABASE_CA_CERT: PEM };

test('configuration mistakes stop the server from starting', () => {
  assert.equal(loadConfig(base).SUPABASE_URL, 'https://x.supabase.co');
  assert.equal(loadConfig({ ...base, OPENAI_API_KEY: '' }).OPENAI_API_KEY, undefined);
  assert.equal(loadConfig({ ...base, DATABASE_CA_CERT: PEM.replaceAll('\n', '\\n') }).DATABASE_CA_CERT, PEM, 'line breaks lost in pasting');
  for (const bad of [{ DATABASE_URL: undefined }, { DATABASE_URL: 'db.example.com' }, { DATABASE_CA_CERT: '' }, { DATABASE_CA_CERT: 'nope' },
    { DATABASE_URL: 'postgresql://u:[YOUR-PASSWORD]@db.example.com:5432/x' }, { DATABASE_URL: 'postgresql://u:p@db.example.com:6543/x' },
    { SUPABASE_SERVICE_KEY: '' }, { OPENAI_API_KEY: 'k' }]) {
    assert.throws(() => loadConfig({ ...base, ...bad }), /Invalid configuration/, JSON.stringify(bad));
  }
});

test('remote databases are always encrypted and verified, whatever the URL says', () => {
  for (const mode of ['', '?sslmode=disable', '?sslmode=no-verify']) {
    const o = databaseOptions({ DATABASE_URL: base.DATABASE_URL + mode, DATABASE_CA_CERT: PEM });
    assert.deepEqual([o.connectionString, o.ssl], [base.DATABASE_URL, { ca: PEM, rejectUnauthorized: true }]);
  }
  assert.equal(databaseOptions({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x', DATABASE_CA_CERT: undefined }).ssl, undefined);
});

test('Supabase databases need no certificate; lookalike addresses do', () => {
  const url = (host: string) => ({ ...base, DATABASE_CA_CERT: undefined, DATABASE_URL: `postgresql://u:p@${host}:5432/x` });
  const o = databaseOptions(loadConfig(url('aws-0-eu-west-1.pooler.supabase.com')));
  assert.equal((o.ssl as { ca: string[] }).ca.length, 2);
  for (const pem of (o.ssl as { ca: string[] }).ca) assert.match(new X509Certificate(pem).subject, /Supabase/);
  assert.throws(() => loadConfig(url('evilsupabase.com')));
  assert.throws(() => loadConfig(url('x.supabase.com.evil.test')));
});

test('each kind of Supabase key is sent the way Supabase accepts it', () => {
  assert.deepEqual(supabaseKeyHeaders('sb_secret_x'), { apikey: 'sb_secret_x' });
  assert.deepEqual(supabaseKeyHeaders('eyJ.x.y'), { apikey: 'eyJ.x.y', authorization: 'Bearer eyJ.x.y' });
});
