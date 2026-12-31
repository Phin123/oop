import { z } from 'zod';
import { CONTENT_TYPES } from '../schemas.ts';

/** What the AI provider must return. There is deliberately no field for advice or suitability. */
export const Understanding = z.strictObject({
  content_type: z.enum(CONTENT_TYPES),
  title: z.string().nullable(),
  organisation: z.string().nullable(),
  description: z.string().nullable(),
  key_information: z.array(z.string()),
  extracted_actions: z.array(z.string()),
  deadline: z.strictObject({ date: z.string(), evidence: z.string() }).nullable(),
});
export type Understanding = z.infer<typeof Understanding>;

export interface ContentUnderstander {
  readonly model: string;
  describe(input: { text: string; savedOn: string }): Promise<Understanding>;
  suggestTasks(input: { intention: string; title: string; description: string | null }): Promise<string[]>;
}
export interface TextRecogniser {
  recognise(file: Buffer, mimeType: string): Promise<string>;
}
export interface PageExtractor {
  /** Returns null when this provider cannot read the page either. */
  extract(url: string): Promise<{ title: string | null; text: string } | null>;
}

const flat = (s: string) => s.toLowerCase().replace(/[\s\u00a0]+/g, ' ').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').trim();
const clean = (s: string, max: number) => s.replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

const ADVICE = new RegExp([
  String.raw`\byou (are|may be|might be|would be|seem|appear|could be|should|qualify|don't qualify|do not qualify|meet|lack)\b`,
  String.raw`\b(good|great|perfect|strong|ideal|poor) (fit|match|candidate) for you\b`,
  String.raw`\bsuitable for you\b`, String.raw`\b(i|we) (recommend|suggest|advise)\b`, String.raw`\byour (qualifications|eligibility|chances|experience|skills)\b`,
].join('|'), 'i');

/** Numbers are where invention does the most harm, and they are easy to check. */
function numbersAreSourced(statement: string, source: string): boolean {
  const known = new Set(source.match(/\d+/g) ?? []);
  return (statement.match(/\d+/g) ?? []).every((n) => known.has(n) || known.has(n.replace(/^0+/, '')) || known.has(n.padStart(2, '0')));
}
const acceptable = (s: string, source: string) => !ADVICE.test(s) && numbersAreSourced(s, source);

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october',
  'november', 'december'];

/** The quoted words must be in the source, and must themselves state this date without ambiguity. */
export function deadlineIsSupported(deadline: { date: string; evidence: string }, source: string): boolean {
  if (!z.iso.date().safeParse(deadline.date).success) return false;
  const evidence = flat(deadline.evidence);
  if (evidence.length < 4 || !flat(source).includes(evidence)) return false;
  const [year, month, day] = deadline.date.split('-').map(Number) as [number, number, number];

  if (new RegExp(`(^|\\D)${year}-0?${month}-0?${day}(\\D|$)`).test(evidence)) return true;

  const years = evidence.match(/\b(19|20)\d\d\b/g);
  if (years && !years.includes(String(year))) return false;
  // "12:30" and "2027" are not days of the month
  const numbers = (evidence.replace(/\b\d{1,2}:\d\d\b/g, ' ').replace(/\b(19|20)\d\d\b/g, ' ').match(/\d+/g) ?? []).map(Number);
  const words = evidence.match(/[a-z]+/g) ?? [];
  const months = MONTHS.filter((m) => words.some((w) => w === m || w === m.slice(0, 3) || (w === 'sept' && m === 'september')));
  if (months.length > 0) return months.includes(MONTHS[month - 1]!) && numbers.includes(day);
  // Only numbers, such as 03/04/2027: accept only when day and month cannot be swapped.
  return numbers.includes(day) && numbers.includes(month) && (day > 12 || day === month);
}

/** Drops anything in the AI's answer that the source does not support. */
export function verify(raw: Understanding, source: string): Understanding {
  const lines = (list: string[], count: number) =>
    list.map((s) => clean(s, 300)).filter((s) => s && acceptable(s, source)).slice(0, count);
  const description = raw.description && clean(raw.description, 1000)
    .split(/(?<=[.!?])\s+/).filter((s) => acceptable(s, source)).join(' ').slice(0, 600);
  const title = raw.title && clean(raw.title, 300);
  const organisation = raw.organisation && clean(raw.organisation, 200);
  return {
    content_type: raw.content_type,
    title: title && acceptable(title, source) ? title : null,
    organisation: organisation && flat(source).includes(flat(organisation)) ? organisation : null,
    description: description || null,
    key_information: lines(raw.key_information, 8),
    extracted_actions: lines(raw.extracted_actions, 8),
    deadline: raw.deadline && deadlineIsSupported(raw.deadline, source)
      ? { date: raw.deadline.date, evidence: clean(raw.deadline.evidence, 300) } : null,
  };
}
