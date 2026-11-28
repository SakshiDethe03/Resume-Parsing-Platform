import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SupportedMimeType } from '@resume-platform/contracts';
import mammoth from 'mammoth';
import { Piscina } from 'piscina';
import { extractText as extractPdfText, getDocumentProxy } from 'unpdf';

export interface ExtractWorkerInput {
  bytes: Uint8Array;
  mimeType: SupportedMimeType;
}

export interface ExtractWorkerOutput {
  contentHash: string;
  text: string;
  method: 'pdf' | 'docx' | 'image';
}

export function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pure CPU-bound extraction + SHA-256 hashing function executed inside worker_threads.
 */
export async function extractTextFromBytes(input: ExtractWorkerInput): Promise<ExtractWorkerOutput> {
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
  const contentHash = createHash('sha256').update(bytes).digest('hex');

  if (input.mimeType === 'application/pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const { text } = await extractPdfText(pdf, { mergePages: true });
      return {
        contentHash,
        text: normalizeExtractedText(typeof text === 'string' ? text : ''),
        method: 'pdf',
      };
    } finally {
      await pdf.destroy();
    }
  }

  if (
    input.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const result = await mammoth.extractRawText({ buffer });
    return {
      contentHash,
      text: normalizeExtractedText(result.value ?? ''),
      method: 'docx',
    };
  }

  // Image files (png/jpeg) require OCR fallback.
  return {
    contentHash,
    text: '',
    method: 'image',
  };
}

export interface TextExtractor {
  extract: (buffer: Buffer, mimeType: SupportedMimeType) => Promise<ExtractWorkerOutput>;
  destroy: () => Promise<void>;
}

/**
 * Offloads CPU-heavy PDF/DOCX extraction and SHA-256 hashing to a Piscina worker_threads pool
 * so the Node.js event loop stays responsive.
 */
export class WorkerPoolTextExtractor implements TextExtractor {
  private readonly pool?: Piscina;

  constructor(options: { maxThreads?: number; workerUrl?: URL } = {}) {
    const defaultWorkerUrl = new URL('./extract-worker.js', import.meta.url);
    const workerUrl = options.workerUrl ?? defaultWorkerUrl;
    const workerPath = fileURLToPath(workerUrl);

    if (existsSync(workerPath)) {
      this.pool = new Piscina({
        filename: workerPath,
        minThreads: 1,
        maxThreads: options.maxThreads ?? 4,
      });
    }
  }

  async extract(buffer: Buffer, mimeType: SupportedMimeType): Promise<ExtractWorkerOutput> {
    if (!this.pool) {
      return extractTextFromBytes({ bytes: buffer, mimeType });
    }
    return (await this.pool.run({
      bytes: new Uint8Array(buffer),
      mimeType,
    })) as ExtractWorkerOutput;
  }

  async destroy(): Promise<void> {
    if (this.pool) {
      await this.pool.destroy();
    }
  }
}
