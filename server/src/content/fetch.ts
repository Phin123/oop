import { lookup as dnsLookup } from 'node:dns';
import ipaddr from 'ipaddr.js';
import { Agent, fetch } from 'undici';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;

/** The page cannot be read, and trying again will not help. */
export class PageUnavailable extends Error {}

/** True only for ordinary public internet addresses. */
export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  // process() unwraps IPv4 addresses hidden inside IPv6 ones
  const ip = ipaddr.process(address);
  return ip.range() === 'unicast';
}

export interface FetchedPage {
  finalUrl: string;
  contentType: string;
  body: Buffer;
}
export interface PageFetcherOptions {
  isAllowedAddress?: (address: string) => boolean;
  isAllowedPort?: (port: string) => boolean;
}

/**
 * Fetches a page a user shared, refusing anything that could reach our own network.
 * The address check runs inside the connection's DNS lookup, so the address checked is the
 * address used, on every redirect too.
 */
export class PageFetcher {
  readonly #allowed: (address: string) => boolean;
  readonly #allowedPort: (port: string) => boolean;
  readonly #agent: Agent;

  constructor(options: PageFetcherOptions = {}) {
    this.#allowed = options.isAllowedAddress ?? isPublicAddress;
    this.#allowedPort = options.isAllowedPort ?? ((port) => port === '');
    this.#agent = new Agent({
      connections: 4,
      connect: {
        timeout: 10_000,
        lookup: (host, opts, done) => {
          dnsLookup(host, { ...opts, all: true }, (error, addresses) => {
            if (error) return done(error, '', 0);
            const [first] = addresses;
            if (!first || !addresses.every((a) => this.#allowed(a.address))) {
              return done(new PageUnavailable('address_not_allowed'), '', 0);
            }
            if (opts.all) (done as (e: null, a: typeof addresses) => void)(null, addresses);
            else done(null, first.address, first.family);
          });
        },
      },
    });
  }

  #check(url: URL) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new PageUnavailable('address_not_allowed');
    if (!this.#allowedPort(url.port)) throw new PageUnavailable('address_not_allowed');
    // Literal IP addresses skip DNS, so they are checked here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (ipaddr.isValid(host) && !this.#allowed(host)) throw new PageUnavailable('address_not_allowed');
  }

  async fetch(rawUrl: string): Promise<FetchedPage> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let url = new URL(rawUrl);
    url.username = url.password = '';
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.#check(url);
      const res = await fetch(url, {
        dispatcher: this.#agent, redirect: 'manual', signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; OopBot/1.0; fetches links its users save)',
          accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
          'accept-language': 'en;q=0.9,*;q=0.5',
        },
      }).catch((error: Error & { cause?: { code?: string } }) => {
        if (error.cause instanceof PageUnavailable) throw error.cause;
        if (error.cause?.code === 'ENOTFOUND') throw new PageUnavailable('site_not_found');
        throw error;
      });

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (!URL.canParse(location, url)) throw new PageUnavailable('bad_redirect');
        url = new URL(location, url);
        continue;
      }
      if (res.status >= 500 && res.status !== 999) {
        await res.body?.cancel();
        throw new Error(`Site returned ${res.status}`); // may recover: retried
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new PageUnavailable(`http_${res.status}`);
      }
      return { finalUrl: url.href, contentType: res.headers.get('content-type') ?? '', body: await read(res.body) };
    }
    throw new PageUnavailable('too_many_redirects');
  }

  close() { return this.#agent.close(); }
}

/** Counts bytes after decompression, so a small compressed response cannot expand without limit. */
async function read(body: AsyncIterable<Uint8Array> | null): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new PageUnavailable('page_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
