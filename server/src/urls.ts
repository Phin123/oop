const TRACKING = /^(utm_.*|fbclid|gclid|msclkid|mc_cid|mc_eid|igsh|igshid|si|trk|trackingid|refid|lipi|midtoken|midsig|trkemail)$/i;
const NAMES: Record<string, string> = {
  'linkedin.com': 'LinkedIn', 'lnkd.in': 'LinkedIn', 'youtube.com': 'YouTube', 'youtu.be': 'YouTube',
  'x.com': 'X', 'twitter.com': 'X', 'facebook.com': 'Facebook', 'instagram.com': 'Instagram',
  'tiktok.com': 'TikTok', 'medium.com': 'Medium', 'github.com': 'GitHub', 'indeed.com': 'Indeed',
  'wikipedia.org': 'Wikipedia', 'reddit.com': 'Reddit',
};

/** Only used to hint that a link may already be saved. The submitted URL is stored untouched. */
export function normaliseUrl(raw: string): string {
  const url = new URL(raw);
  url.protocol = 'https:';
  url.hash = '';
  url.username = url.password = '';
  url.hostname = url.hostname.replace(/^(www|m)\./, '');
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.toString().replace(/\/$/, '');
}

export function sourceName(raw: string): string {
  const host = new URL(raw).hostname.replace(/^www\./, '');
  const known = Object.keys(NAMES).find((d) => host === d || host.endsWith(`.${d}`));
  return known ? NAMES[known]! : host;
}

/** The single web link in shared text, if there is exactly one. Many apps share "Title https://link". */
export function onlyLink(text: string): string | undefined {
  const links = new Set((text.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((l) => l.replace(/[).,;!?\]]+$/, '')));
  const [link] = links;
  return links.size === 1 && link && URL.canParse(link) && link.length <= 4000 ? link : undefined;
}

export const withoutLinks = (text: string) => text.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
