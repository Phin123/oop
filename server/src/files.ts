import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileTypeFromFile } from 'file-type';
import { supabaseKeyHeaders } from './config.ts';
import { ApiError } from './errors.ts';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ALLOWED: Record<string, 'image' | 'document'> = {
  'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'image/heic': 'image', 'image/heif': 'image',
  'application/pdf': 'document', [DOCX]: 'document', 'text/plain': 'document',
};

export interface FileStore {
  put(path: string, localPath: string, mimeType: string): Promise<void>;
  read(path: string): Promise<Buffer>;
  remove(path: string): Promise<void>;
  signedUrl(path: string, seconds: number): Promise<string>;
}

export class SupabaseFileStore implements FileStore {
  readonly #base: string;
  readonly #headers: Record<string, string>;
  readonly #bucket = 'originals';

  constructor(storageUrl: string, serviceKey: string) {
    this.#base = storageUrl;
    this.#headers = supabaseKeyHeaders(serviceKey);
  }

  async #request(method: string, path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(`${this.#base}${path}`, {
      method, signal: AbortSignal.timeout(120_000), ...init, headers: { ...this.#headers, ...init.headers },
    });
    if (!res.ok) throw new Error(`Storage ${method} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  }

  async put(path: string, localPath: string, mimeType: string) {
    const { size } = await stat(localPath);
    await this.#request('POST', `/object/${this.#bucket}/${path}`, {
      headers: { 'content-type': mimeType, 'content-length': String(size), 'x-upsert': 'true' },
      body: Readable.toWeb(createReadStream(localPath)) as BodyInit,
      duplex: 'half',
    } as RequestInit);
  }

  async read(path: string) {
    return Buffer.from(await (await this.#request('GET', `/object/${this.#bucket}/${path}`)).arrayBuffer());
  }

  /** Succeeds if the file is already gone. */
  async remove(path: string) {
    await this.#request('DELETE', `/object/${this.#bucket}`, {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: [path] }),
    });
  }

  async signedUrl(path: string, seconds: number) {
    const res = await this.#request('POST', `/object/sign/${this.#bucket}/${path}`, {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expiresIn: seconds }),
    });
    return this.#base + ((await res.json()) as { signedURL: string }).signedURL;
  }
}

/** Keeps files in a local folder. For tests only. */
export class LocalFileStore implements FileStore {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  async put(path: string, localPath: string) {
    const target = join(this.dir, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(localPath, target);
  }
  read(path: string) { return readFile(join(this.dir, path)); }
  remove(path: string) { return rm(join(this.dir, path), { force: true }); }
  async signedUrl(path: string) { return `file://${join(this.dir, path)}`; }
}

export interface ReceivedFile {
  localPath: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'document';
  discard(): Promise<void>;
}

/** Streams an upload to a temporary file and works out what it really is, ignoring the claimed type. */
export async function receiveFile(stream: Readable & { truncated?: boolean }): Promise<ReceivedFile> {
  const dir = await mkdtemp(join(tmpdir(), 'oop-upload-'));
  const discard = () => rm(dir, { recursive: true, force: true });
  try {
    const localPath = join(dir, 'file');
    await pipeline(stream, createWriteStream(localPath, { mode: 0o600 }));
    if (stream.truncated) throw new ApiError(413, 'file_too_large', 'Files can be up to 25 MB.');
    const { size } = await stat(localPath);
    if (size === 0) throw new ApiError(422, 'empty_file', 'That file is empty.');
    const mimeType = (await fileTypeFromFile(localPath))?.mime ?? (await looksLikeText(localPath) ? 'text/plain' : '');
    const kind = ALLOWED[mimeType];
    if (!kind) throw new ApiError(415, 'unsupported_file', 'Oop can save images, PDFs, Word (.docx) and text files.');
    return { localPath, mimeType, size, kind, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

async function looksLikeText(path: string): Promise<boolean> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(65536), 0, 65536, 0);
    const sample = buffer.subarray(0, bytesRead);
    if (sample.includes(0)) return false;
    // stream: a character cut off at the end of the sample is not an error
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  } finally {
    await file.close();
  }
}
