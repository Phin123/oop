import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractPage, UnreadableFile } from '../src/content/extract.ts';
import { looksBlocked, readHtml } from '../src/content/page.ts';
import { deadlineIsSupported, type Understanding, verify } from '../src/content/understand.ts';
import { reminderMessage, type MessageItem } from '../src/reminders/message.ts';
import { normaliseUrl, onlyLink, sourceName } from '../src/urls.ts';

const answer = (a: Partial<Understanding>): Understanding => ({
  content_type: 'job_opportunity', title: null, organisation: null, description: null, key_information: [], extracted_actions: [], deadline: null, ...a,
});
const SOURCE = `Production Technician. OCS Stark Integrated Services, Tema. Applications close on 14 March 2027. 3 years' experience needed.`;

test('deadline: kept only when quoted from the source and stating that date', () => {
  const ok = (date: string, evidence: string, source = SOURCE) => deadlineIsSupported({ date, evidence }, source);
  assert.ok(ok('2027-03-14', 'Applications close on 14 March 2027'));
  assert.ok(ok('2027-03-14', 'applications  close on 14 MARCH 2027'));
  assert.ok(!ok('2027-03-15', 'Applications close on 14 March 2027'), 'wrong day');
  assert.ok(!ok('2027-04-14', 'Applications close on 14 March 2027'), 'wrong month');
  assert.ok(!ok('2028-03-14', 'Applications close on 14 March 2027'), 'wrong year');
  assert.ok(!ok('2027-03-14', 'Deadline: 14 March 2027'), 'not in the source');
  assert.ok(!ok('2027-03-14', 'Applications close'), 'quote does not state the date');
  assert.ok(!ok('soon', 'Applications close on 14 March 2027'));
  assert.ok(ok('2027-01-31', '2027-01-31T23:59', 'Closing date: 2027-01-31T23:59'));
  assert.ok(!ok('2027-01-03', '2027-01-31', 'Closing date: 2027-01-31'));
  assert.ok(ok('2027-01-31', 'by 31/01/2027', 'Apply by 31/01/2027'));
  assert.ok(!ok('2027-03-04', 'by 04/03/2027', 'Apply by 04/03/2027'), 'could be 3 April');
  assert.ok(!ok('2027-03-05', 'market opens 5 2027', 'market opens 5 2027'), '"market" is not March');
  assert.ok(ok('2027-06-05', '5th June', 'Send it by 5th June'));
});

test('facts the source does not support are dropped', () => {
  const v = verify(answer({
    organisation: 'Invented Holdings', description: 'A technician job in Tema. It pays 9000 a month.',
    key_information: ['Location: Tema', 'Salary: 9000', "Experience: 3 years"], title: 'Production Technician',
  }), SOURCE);
  assert.equal(v.organisation, null);
  assert.equal(v.description, 'A technician job in Tema.');
  assert.deepEqual(v.key_information, ['Location: Tema', 'Experience: 3 years']);
  assert.equal(v.title, 'Production Technician');
  assert.equal(verify(answer({ organisation: 'ocs stark integrated services' }), SOURCE).organisation, 'ocs stark integrated services');
});

test('advice and eligibility statements are dropped', () => {
  for (const s of ['You are qualified for this role.', 'This is a great fit for you.', 'You should apply soon.', 'We recommend applying.', 'It matches your experience.', 'You may be eligible.']) {
    assert.equal(verify(answer({ description: `A technician job in Tema. ${s}` }), SOURCE).description, 'A technician job in Tema.', s);
  }
});

test('page: structured job data is read before visible text', () => {
  const page = readHtml(`<html><head><title>Careers | Site</title><meta property="og:site_name" content="JobSite">
    <script type="application/ld+json">{"@context":"x","@type":"JobPosting","title":"Production Technician","hiringOrganization":{"name":"OCS Stark"},"validThrough":"2027-03-14","description":"&lt;p&gt;Run the line&lt;/p&gt;<b>daily</b>"}</script>
    </head><body><nav>Home Jobs</nav><script>var secret=1</script><h1>Production Technician</h1><p>Join us &amp; work</p><footer>Legal</footer></body></html>`);
  assert.equal(page.title, 'Production Technician');
  assert.equal(page.siteName, 'JobSite');
  assert.match(page.text, /Organisation: OCS Stark\nClosing date: 2027-03-14/);
  assert.match(page.text, /Join us & work/);
  assert.doesNotMatch(page.text, /secret|Home Jobs|Legal/);
});
test('page: broken structured data and markup are tolerated', () => {
  assert.equal(readHtml('<title>Hi</title><script type="application/ld+json">{oops</script><p>unclosed').title, 'Hi');
  assert.equal(readHtml('').text, '');
});
test('page: absurdly nested markup is abandoned without holding up other work', async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  await assert.rejects(extractPage('<div>'.repeat(200_000), 500), UnreadableFile);
  clearInterval(timer);
  assert.ok(ticks > 10, `the main thread kept running (${ticks} ticks)`);
  assert.equal((await extractPage('<title>Hi</title>')).title, 'Hi');
});
test('page: sign-in walls and bot checks are recognised', () => {
  const page = (title: string, text = 'x'.repeat(200)) => ({ title, siteName: null, text });
  assert.ok(looksBlocked('https://www.linkedin.com/authwall?x=1', page('LinkedIn')));
  assert.ok(looksBlocked('https://a.test/', page('Just a moment...')));
  assert.ok(looksBlocked('https://a.test/', page('Sign in to continue')));
  assert.ok(looksBlocked('https://a.test/', page('Article', 'short')));
  assert.ok(!looksBlocked('https://a.test/jobs/1', page('Signalling engineer')));
});

test('links: tracking is ignored for the duplicate hint only', () => {
  assert.equal(normaliseUrl('http://www.Example.com/job/?utm_source=x&b=2&a=1#top'), normaliseUrl('https://example.com/job/?a=1&b=2'));
  assert.notEqual(normaliseUrl('https://example.com/job?id=1'), normaliseUrl('https://example.com/job?id=2'));
  assert.equal(sourceName('https://gh.linkedin.com/jobs/1'), 'LinkedIn');
  assert.equal(sourceName('https://www.knust.edu.gh/x'), 'knust.edu.gh');
  assert.equal(sourceName('https://notlinkedin.com/x'), 'notlinkedin.com');
  assert.equal(onlyLink('Look: https://a.test/x.'), 'https://a.test/x');
  assert.equal(onlyLink('https://a.test https://b.test'), undefined);
});

test('message: wording for each situation', () => {
  const item: MessageItem = { title: 'Production Technician', title_edited_by_user: false, content_type: 'job_opportunity', organisation: 'OCS Stark', source_name: 'LinkedIn', intention: null, unreadable: false, saved_on: '12 March' };
  assert.deepEqual(reminderMessage([{ ...item, intention: 'I want to apply' }]), { title: 'Production Technician at OCS Stark', body: 'You wrote: “I want to apply”' });
  assert.deepEqual(reminderMessage([item]), { title: 'Remember this?', body: 'Production Technician at OCS Stark, saved from LinkedIn' });
  assert.deepEqual(reminderMessage([{ ...item, title: 'Link from LinkedIn', unreadable: true, organisation: null }]), { title: 'Remember this link?', body: 'Saved from LinkedIn on 12 March' });
  assert.deepEqual(reminderMessage([item, item, item, item, item]), { title: '5 saved things are waiting', body: 'Production Technician at OCS Stark, and 4 more' });
  assert.ok(reminderMessage([{ ...item, intention: 'x'.repeat(1000) }]).body.length < 170);
});
