import { parentPort, workerData } from 'node:worker_threads';

const MAX_TEXT = 60_000;
const MAX_PAGES = 50;
const { task, file } = workerData as { task: string; file: Uint8Array };

async function run(): Promise<string | Uint8Array> {
  switch (task) {
    case 'html': {
      const { readHtml } = await import('./page.ts');
      return JSON.stringify(readHtml(new TextDecoder().decode(file)));
    }
    case 'pdf_text': {
      const { getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(file));
      let text = '';
      for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES) && text.length < MAX_TEXT; n++) {
        const { items } = await (await pdf.getPage(n)).getTextContent();
        for (const item of items) if ('str' in item) text += item.str + (item.hasEOL ? '\n' : ' ');
        text += '\n';
      }
      return text.slice(0, MAX_TEXT);
    }
    case 'docx_text': {
      const { default: mammoth } = await import('mammoth');
      return (await mammoth.extractRawText({ buffer: Buffer.from(file) })).value.slice(0, MAX_TEXT);
    }
    case 'heic_to_jpeg': {
      // @ts-expect-error: the package has no types
      const { default: convert } = await import('heic-convert');
      return new Uint8Array(await convert({ buffer: Buffer.from(file), format: 'JPEG', quality: 0.85 }));
    }
    default: throw new Error(`Unknown task ${task}`);
  }
}

run().then(
  (value) => parentPort!.postMessage({ ok: true, value }),
  (error: Error) => parentPort!.postMessage({ ok: false, error: String(error.message).slice(0, 300) }),
);
