import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { extract, UnreadableFile } from '../src/content/extract.ts';
import { isPublicAddress, PageFetcher, PageUnavailable } from '../src/content/fetch.ts';
import { fixture, localFetcher, serve } from './helpers.ts';

let site: Awaited<ReturnType<typeof serve>>;
let hits: string[] = [];
before(async () => {
  site = await serve((req, res) => {
    hits.push(req.url!);
    const [, route, arg] = req.url!.split('/');
    if (route === 'status') { res.statusCode = Number(arg); return res.end('no'); }
    if (route === 'to-private') return res.writeHead(302, { location: 'http://10.0.0.1/' }).end();
    if (route === 'loop') return res.writeHead(302, { location: '/loop' }).end();
    if (route === 'hop') return res.writeHead(301, { location: '/ok' }).end();
    if (route === 'to-file') return res.writeHead(302, { location: 'file:///etc/passwd' }).end();
    if (route === 'bomb') return res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' }).end(gzipSync(Buffer.alloc(50 * 1024 * 1024)));
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<p>hello</p>');
  });
});
after(() => site.close());

const unavailable = (reason: string) => (e: unknown) => e instanceof PageUnavailable && e.message === reason;

test('only public internet addresses count as public', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '2002:7f00:1::', 'nonsense']) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(a), true, a);
});

test('internal addresses are refused however they are written', async () => {
  const fetcher = new PageFetcher({ isAllowedPort: () => true });
  hits = [];
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '2130706433', '0x7f.1', '0177.0.0.1', '127.1', '0']) {
    await assert.rejects(fetcher.fetch(`http://${host}:${site.port}/ok`), unavailable('address_not_allowed'), host);
  }
  assert.deepEqual(hits, [], 'no request got through');
  await assert.rejects(fetcher.fetch('http://169.254.169.254/latest/meta-data/'), unavailable('address_not_allowed'));
  await fetcher.close();
});
test('unusual ports are refused', async () => {
  await assert.rejects(new PageFetcher().fetch('http://example.com:6379/'), unavailable('address_not_allowed'));
});
test('a redirect to an internal address or another scheme is refused', async () => {
  const fetcher = new PageFetcher({ isAllowedAddress: (a) => a === '127.0.0.1', isAllowedPort: () => true });
  await assert.rejects(fetcher.fetch(`${site.url}/to-private`), unavailable('address_not_allowed'));
  await assert.rejects(fetcher.fetch(`${site.url}/to-file`), unavailable('address_not_allowed'));
  await fetcher.close();
});

test('redirects are followed, within reason', async () => {
  const fetcher = localFetcher();
  const page = await fetcher.fetch(`${site.url}/hop`);
  assert.equal(page.finalUrl, `${site.url}/ok`);
  assert.equal(page.body.toString(), '<p>hello</p>');
  await assert.rejects(fetcher.fetch(`${site.url}/loop`), unavailable('too_many_redirects'));
});
test('refusals are final; server errors may be retried', async () => {
  const fetcher = localFetcher();
  for (const code of [403, 404, 999]) await assert.rejects(fetcher.fetch(`${site.url}/status/${code}`), unavailable(`http_${code}`));
  await assert.rejects(fetcher.fetch(`${site.url}/status/503`), (e) => !(e instanceof PageUnavailable));
});
test('a small response that expands hugely is stopped', async () => {
  await assert.rejects(localFetcher().fetch(`${site.url}/bomb`), unavailable('page_too_large'));
});

test('text is extracted from PDF and Word files, and HEIC becomes JPEG', async () => {
  const [pdf, docx, jpeg] = await Promise.all([extract('pdf_text', fixture('report.pdf')), extract('docx_text', fixture('proposal.docx')), extract('heic_to_jpeg', fixture('notice.heic'))]);
  assert.match(pdf, /Quarterly Water Quality Report[\s\S]*30 April 2027/);
  assert.match(docx, /Kente Logistics/);
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
});
test('damaged files and files that take too long are reported, not fatal', async () => {
  await assert.rejects(extract('pdf_text', Buffer.from('%PDF-1.7 nonsense')), UnreadableFile);
  await assert.rejects(extract('docx_text', Buffer.from('PK nonsense')), UnreadableFile);
  await assert.rejects(extract('heic_to_jpeg', fixture('notice.heic'), 1), UnreadableFile);
});
