import { Parser } from 'htmlparser2';

export interface PageText {
  title: string | null;
  siteName: string | null;
  /** Everything the page itself says, structured facts first. */
  text: string;
}

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'footer', 'form', 'iframe', 'select', 'button']);
const BREAK = new Set(['p', 'div', 'li', 'br', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'td', 'dd', 'dt', 'header', 'main']);
const MAX_TEXT = 60_000;

const tidy = (s: string) => s.replace(/[^\S\n]+/g, ' ').replace(/ ?\n\s*/g, '\n').trim();
const stripTags = (html: string) => {
  let out = '';
  const parser = new Parser({
    ontext: (t) => { out += t; },
    onopentagname: (name) => { if (BREAK.has(name)) out += '\n'; },
  }, { decodeEntities: true });
  parser.end(html);
  return out;
};

/** Reads HTML as a stream of tags, without building a document tree. Call through extractPage(). */
export function readHtml(html: string): PageText {
  const meta: Record<string, string> = {};
  const jsonLd: string[] = [];
  let pageTitle = '', text = '', skipped = 0, capture: 'title' | 'jsonld' | null = null, buffer = '';

  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'meta') {
        const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
        if (key && attrs.content && !(key in meta)) meta[key] = attrs.content.slice(0, 2000);
      } else if (name === 'title' && !pageTitle && skipped === 0) {
        capture = 'title'; buffer = '';
      } else if (name === 'script' && attrs.type?.toLowerCase() === 'application/ld+json') {
        capture = 'jsonld'; buffer = '';
      }
      if (SKIP.has(name)) skipped++;
      else if (BREAK.has(name)) text += '\n';
    },
    ontext(chunk) {
      if (capture) buffer += chunk;
      else if (skipped === 0 && text.length < MAX_TEXT) text += chunk;
    },
    onclosetag(name) {
      if (name === 'title' && capture === 'title') { pageTitle = buffer; capture = null; }
      if (name === 'script' && capture === 'jsonld') { jsonLd.push(buffer); capture = null; }
      if (SKIP.has(name) && skipped > 0) skipped--;
    },
  }, { decodeEntities: true });
  parser.end(html);

  const facts = jsonLd.flatMap(readJsonLd);
  const title = tidy(facts.find((f) => f.name === 'Title')?.value ?? meta['og:title'] ?? pageTitle) || null;
  const description = meta['og:description'] ?? meta.description;
  return {
    title,
    siteName: meta['og:site_name'] ? tidy(meta['og:site_name']) : null,
    text: [
      title && `Title: ${title}`,
      ...facts.filter((f) => f.name !== 'Title').map((f) => `${f.name}: ${tidy(f.value)}`),
      description && `Summary: ${tidy(description)}`,
      tidy(text),
    ].filter(Boolean).join('\n').slice(0, MAX_TEXT),
  };
}

interface Fact { name: string; value: string }

/** Facts sites publish for search engines. Often present even when the visible page is thin. */
function readJsonLd(raw: string): Fact[] {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return []; }
  const root = data as Record<string, unknown>;
  const nodes = (Array.isArray(data) ? data : Array.isArray(root?.['@graph']) ? root['@graph'] : [data]) as unknown[];
  const facts: Fact[] = [];
  for (const node of nodes.slice(0, 50)) {
    if (!node || typeof node !== 'object') continue;
    const n = node as Record<string, unknown>;
    const type = ([] as unknown[]).concat(n['@type']).join(' ');
    if (!/JobPosting|Event|Article|Product|Course|Report/.test(type)) continue;
    const add = (name: string, value: unknown) => {
      const v = value && typeof value === 'object' ? (value as { name?: unknown }).name : value;
      if (typeof v === 'string' && v.trim()) facts.push({ name, value: stripTags(v).slice(0, 20_000) });
    };
    add('Title', n.title ?? n.headline ?? n.name);
    add('Organisation', n.hiringOrganization ?? n.publisher ?? n.organizer ?? n.provider ?? n.brand);
    add('Closing date', n.validThrough);
    add('Starts', n.startDate);
    add('Published', n.datePosted ?? n.datePublished);
    add('Location', n.location);
    add('Description', n.description);
  }
  return facts;
}

/** Pages that load but only say "sign in" or "prove you are human". */
export function looksBlocked(finalUrl: string, page: PageText): boolean {
  const url = new URL(finalUrl);
  const wallPath = /\/(authwall|login|signin|sign-in|uas\/login|checkpoint|captcha)(\/|$)/i.test(url.pathname);
  const wallTitle = /^(just a moment|attention required|access denied|sign in|log ?in|sign up|are you a robot|verify you are|security check|robot check|page not found|404)\b/i
    .test(page.title ?? '');
  return wallPath || wallTitle || page.text.length < 40;
}
