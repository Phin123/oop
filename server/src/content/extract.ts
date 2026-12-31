import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { PageText } from './page.ts';

type Task = 'html' | 'pdf_text' | 'docx_text' | 'heic_to_jpeg';

/** The file is damaged, locked, or too heavy to open. Trying again will not help. */
export class UnreadableFile extends Error {}

/**
 * Opens an untrusted file in its own thread with a memory cap and a time limit, so a hostile
 * document can only stop itself.
 */
export async function extract(task: 'heic_to_jpeg', file: Buffer, timeoutMs?: number): Promise<Buffer>;
export async function extract(task: 'html' | 'pdf_text' | 'docx_text', file: Buffer, timeoutMs?: number): Promise<string>;
export async function extract(task: Task, file: Buffer, timeoutMs = 60_000): Promise<string | Buffer> {
  const worker = new Worker(new URL('./extract-thread.ts', import.meta.url), {
    workerData: { task, file },
    resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    env: {}, // no secrets in reach
    stdout: true, stderr: true,
  });
  const timer = setTimeout(() => void worker.terminate(), timeoutMs);
  try {
    const [message] = await Promise.race([
      once(worker, 'message') as Promise<[{ ok: true; value: string | Uint8Array } | { ok: false; error: string }]>,
      once(worker, 'exit').then(() => { throw new UnreadableFile('File took too long or too much memory to open'); }),
    ]).catch((error: Error) => { throw error instanceof UnreadableFile ? error : new UnreadableFile(error.message); });
    if (!message.ok) throw new UnreadableFile(message.error);
    return typeof message.value === 'string' ? message.value : Buffer.from(message.value);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

/** Page parsing slows down sharply on absurdly nested markup, hence the thread and short limit. */
export const extractPage = async (html: string, timeoutMs = 10_000) =>
  JSON.parse(await extract('html', Buffer.from(html), timeoutMs)) as PageText;
