import type { SupportedMimeType } from '@resume-platform/contracts';

export interface OcrInput {
  buffer: Buffer;
  mimeType: SupportedMimeType;
  fileName: string;
  fileKey: string;
}

export interface OcrResult {
  text: string;
  provider: string;
}

export interface OcrProvider {
  extractText: (input: OcrInput) => Promise<OcrResult>;
}

/**
 * Default OCR fallback hook when native PDF/DOCX extraction yields near-empty text
 * or when an image resume is uploaded. Plug in Google Document AI or Tesseract worker here.
 */
export class DisabledOcrProvider implements OcrProvider {
  async extractText(_input: OcrInput): Promise<OcrResult> {
    return {
      text: '',
      provider: 'disabled',
    };
  }
}

export class MockOcrProvider implements OcrProvider {
  constructor(
    private readonly resolver?: (input: OcrInput) => string | Promise<string>,
  ) {}

  async extractText(input: OcrInput): Promise<OcrResult> {
    const text = this.resolver
      ? await this.resolver(input)
      : `OCR extracted resume content for ${input.fileName}. Candidate: OCR Sample User, email: ocr.user@example.com, Skills: TypeScript, Node.js, PostgreSQL.`;
    return {
      text,
      provider: 'mock-ocr',
    };
  }
}
