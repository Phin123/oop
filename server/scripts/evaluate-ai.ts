/** Checks the configured OpenAI model against fixed examples. Costs a few real API calls. */
import { readFileSync } from 'node:fs';
import { OpenAiProvider } from '../src/content/providers.ts';
import { verify } from '../src/content/understand.ts';

const { OPENAI_API_KEY: apiKey, OPENAI_MODEL: model } = process.env;
if (!apiKey || !model) throw new Error('Set OPENAI_API_KEY and OPENAI_MODEL');
interface Case { name: string; text: string; type?: string; organisation?: string | null; deadline?: string | null }
const cases = JSON.parse(readFileSync(new URL('../test/evaluation/cases.json', import.meta.url), 'utf8')) as Case[];
const ai = new OpenAiProvider({ apiKey, model });

const failures = await Promise.all(cases.map(async (c) => {
  const problems: string[] = [];
  try {
    const raw = await ai.describe({ text: c.text, savedOn: '2027-01-10' });
    const v = verify(raw, c.text);
    if (c.type && v.content_type !== c.type) problems.push(`type ${v.content_type}, expected ${c.type}`);
    if (c.organisation !== undefined && v.organisation !== c.organisation) problems.push(`organisation ${v.organisation}, expected ${c.organisation}`);
    if (c.deadline !== undefined && (v.deadline?.date ?? null) !== c.deadline) problems.push(`deadline ${v.deadline?.date}, expected ${c.deadline}`);
    if (!v.description && c.text.length > 80) problems.push('no usable description');
    console.log(`\n${problems.length ? 'FAIL' : 'ok'} - ${c.name}\n  ${v.title} | ${v.description}\n  ${v.key_information.join(' | ')}`);
    if (JSON.stringify(raw) !== JSON.stringify(v)) console.log('  (our checks removed or trimmed something from the raw answer)');
  } catch (error) {
    problems.push((error as Error).message);
    console.log(`\nFAIL - ${c.name}`);
  }
  for (const p of problems) console.log(`  problem: ${p}`);
  return problems.length;
}));
const failed = failures.filter(Boolean).length;
console.log(`\n${cases.length - failed} of ${cases.length} passed. Read the descriptions above too: tone is not checked automatically.`);
process.exitCode = failed ? 1 : 0;
