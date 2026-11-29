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
  const protectedTokens: string[] = [];
  const maskToken = (match: string): string => {
    const idx = protectedTokens.length;
    protectedTokens.push(match);
    return `__PROTECTED_${idx}__`;
  };

  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');

  // Protect URLs, mailto links, and email addresses from punctuation rewriting.
  text = text.replace(/(?:https?:\/\/|mailto:)[^\s,;]+/gi, (match) => {
    const trailing = /[,:;]+$/.exec(match)?.[0] ?? '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    return `${maskToken(core)}${trailing}`;
  });
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, maskToken);

  // Rejoin lowercase words split by PDF line-wrap hyphenation.
  text = text.replace(/([a-z]{2,})-\n([a-z]{2,})/g, '$1$2');

  const cleanedLines: string[] = [];
  for (const rawLine of text.split('\n')) {
    let line = rawLine
      .replace(/^\s*[•▪◦‣●■□]+\s*/g, '- ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    if (!line) {
      cleanedLines.push('');
      continue;
    }

    // Strip leading stray punctuation (preserving optional bullet prefix).
    line = line.replace(/^([-*])\s*[,:;]+\s*/g, '$1 ').replace(/^[,:;]+\s*/g, '');

    // Remove spaces before commas, colons, and semicolons.
    line = line.replace(/[ \t]+([,:;])/g, '$1');

    // Collapse repeated punctuation like ",,", "::", ";;".
    line = line
      .replace(/,{2,}/g, ',')
      .replace(/:{2,}/g, ':')
      .replace(/;{2,}/g, ';');

    // Clean mixed adjacent punctuation such as "Skills: , TypeScript" or "Name, : Alice".
    line = line
      .replace(/:\s*[,;]+/g, ':')
      .replace(/[,;]\s*:+/g, ',');

    // Ensure one space after comma/colon/semicolon when immediately followed by a letter.
    line = line
      .replace(/([,;])([A-Za-z])/g, '$1 $2')
      .replace(/:([A-Za-z])/g, ': $1');

    // Strip any remaining leading/trailing stray commas, colons, and semicolons on the line.
    line = line
      .replace(/^([-*])\s*[,:;]+\s*/g, '$1 ')
      .replace(/^[,:;]+\s*/g, '')
      .replace(/[,:;]+\s*$/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    // Drop lines that only contain orphan separators/punctuation.
    if (!line || /^[-|•*.,:;]+$/.test(line)) {
      continue;
    }

    cleanedLines.push(line);
  }

  let result = cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  result = result.replace(/__PROTECTED_(\d+)__/g, (_m, idx) => protectedTokens[Number(idx)] ?? '');
  return result;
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
