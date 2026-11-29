import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import { TOPICS, buildEventEnvelope } from '@resume-platform/contracts';
import { InMemoryQueueClient } from '@resume-platform/queue';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createParseHealthApp } from '../app.js';
import { WorkerPoolTextExtractor, normalizeExtractedText } from '../extractor.js';
import { DisabledOcrProvider, MockOcrProvider } from '../ocr.js';
import { ParseProcessor } from '../processor.js';
import { InMemoryParseRepository } from '../repository.js';
import { InMemoryObjectStorageClient } from '../storage.js';

const CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '11111111-1111-4111-8111-111111111111';

function createSilentLogger() {
  return createLogger({
    service: 'parse-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
}

function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // store (no compression)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildMinimalDocx(text: string): Buffer {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return buildMinimalZip([
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'word/document.xml',
      content:
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${escaped}</w:t></w:r></w:p></w:body></w:document>`,
    },
  ]);
}

describe('parse-service', () => {
  it('extracts text from real PDF and DOCX files and emits resume.text_extracted', async () => {
    const repository = new InMemoryParseRepository();
    const storage = new InMemoryObjectStorageClient();
    const queue = new InMemoryQueueClient();
    const extractor = new WorkerPoolTextExtractor();
    const processor = new ParseProcessor({
      logger: createSilentLogger(),
      repository,
      storage,
      extractor,
      ocrProvider: new DisabledOcrProvider(),
      queue,
    });

    const pdfResumeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdfKey = 'clients/c1/batches/b1/alice.pdf';
    const pdfText =
      'Alice Developer - Senior Backend Engineer with 6 years experience in TypeScript, Node.js, Postgres, alice@example.com';
    storage.objects.set(pdfKey, buildMinimalPdf(pdfText));
    repository.resumes.set(pdfResumeId, {
      id: pdfResumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: null,
    });

    await processor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: pdfResumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: pdfKey,
        fileName: 'alice.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1000,
      }),
    );

    const docxResumeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const docxKey = 'clients/c1/batches/b1/bob.docx';
    const docxText =
      'Bob Architect - Cloud Platform Lead experienced in GCP, Kubernetes, Terraform, and Go, bob@example.com';
    storage.objects.set(docxKey, buildMinimalDocx(docxText));
    repository.resumes.set(docxResumeId, {
      id: docxResumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: null,
    });

    await processor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: docxResumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: docxKey,
        fileName: 'bob.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 1200,
      }),
    );

    await extractor.destroy();

    const extractedEvents = queue.published.get(TOPICS.RESUME_TEXT_EXTRACTED) ?? [];
    expect(extractedEvents).toHaveLength(2);
    expect(extractedEvents[0]?.eventType).toBe(TOPICS.RESUME_TEXT_EXTRACTED);
    if (extractedEvents[0]?.eventType === TOPICS.RESUME_TEXT_EXTRACTED) {
      expect(extractedEvents[0].payload.extractionMethod).toBe('pdf');
      expect(extractedEvents[0].payload.deduped).toBe(false);
    }
    if (extractedEvents[1]?.eventType === TOPICS.RESUME_TEXT_EXTRACTED) {
      expect(extractedEvents[1].payload.extractionMethod).toBe('docx');
      expect(extractedEvents[1].payload.deduped).toBe(false);
    }
    expect(repository.resumes.get(pdfResumeId)?.status).toBe('TEXT_EXTRACTED');
    expect(repository.resumes.get(docxResumeId)?.status).toBe('TEXT_EXTRACTED');
  });

  it('deduplicates against TEXT_EXTRACTED and PARSED resumes for the same client', async () => {
    const repository = new InMemoryParseRepository();
    const storage = new InMemoryObjectStorageClient();
    const queue = new InMemoryQueueClient();
    const extractor = new WorkerPoolTextExtractor();
    const processor = new ParseProcessor({
      logger: createSilentLogger(),
      repository,
      storage,
      extractor,
      ocrProvider: new DisabledOcrProvider(),
      queue,
    });

    const pdfBuf = buildMinimalPdf(
      'Carol Engineer - Fullstack React and Node.js developer carol@example.com with 4 years experience',
    );
    const hash = createHash('sha256').update(pdfBuf).digest('hex');

    // Existing resume in TEXT_EXTRACTED state
    const originalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    repository.resumes.set(originalId, {
      id: originalId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'TEXT_EXTRACTED',
      contentHash: hash,
    });
    repository.rawTextRefs.set(originalId, {
      rawTextRef: `gs://raw-resumes/clients/${CLIENT_ID}/extracted-text/${hash}.txt`,
      charCount: 95,
    });

    const dupTextId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    repository.resumes.set(dupTextId, {
      id: dupTextId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: hash,
    });

    await processor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: dupTextId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: 'not-even-downloaded.pdf',
        fileName: 'carol-copy.pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdfBuf.length,
        contentHash: hash,
      }),
    );

    const textEvents = queue.published.get(TOPICS.RESUME_TEXT_EXTRACTED) ?? [];
    expect(textEvents).toHaveLength(1);
    if (textEvents[0]?.eventType === TOPICS.RESUME_TEXT_EXTRACTED) {
      expect(textEvents[0].payload.deduped).toBe(true);
      expect(textEvents[0].payload.extractionMethod).toBe('dedupe');
    }

    // Upgrade original to PARSED and verify second duplicate skips LLM entirely
    repository.resumes.get(originalId)!.status = 'PARSED';
    repository.parsedResumes.set(originalId, {
      rawTextRef: `gs://raw-resumes/clients/${CLIENT_ID}/extracted-text/${hash}.txt`,
      parsedData: {
        candidate: { name: 'Carol Engineer', email: 'carol@example.com' },
        resume: {
          headline: 'Fullstack Engineer',
          yearsExperience: 4,
          summary: 'Experienced engineer',
          skills: ['React', 'Node.js'],
          experience: [],
          education: [],
          projects: [],
          certifications: [],
        },
        confidence: 0.95,
      },
      model: 'google/gemini-2.0-flash-001',
      confidence: 0.95,
      schemaVersion: '1.0.0',
    });

    const dupParsedId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    repository.resumes.set(dupParsedId, {
      id: dupParsedId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: hash,
    });

    await processor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: dupParsedId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: 'still-not-downloaded.pdf',
        fileName: 'carol-copy2.pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdfBuf.length,
        contentHash: hash,
      }),
    );

    await extractor.destroy();

    const parsedEvents = queue.published.get(TOPICS.RESUME_PARSED) ?? [];
    expect(parsedEvents).toHaveLength(1);
    if (parsedEvents[0]?.eventType === TOPICS.RESUME_PARSED) {
      expect(parsedEvents[0].payload.tokensIn).toBe(0);
      expect(parsedEvents[0].payload.tokensOut).toBe(0);
      expect(parsedEvents[0].payload.model).toContain('#dedupe');
    }
    expect(repository.resumes.get(dupParsedId)?.status).toBe('PARSED');
  });

  it('uses OCR fallback hook for images and marks FAILED_PARSE when text remains empty', async () => {
    const repository = new InMemoryParseRepository();
    const storage = new InMemoryObjectStorageClient();
    const queue = new InMemoryQueueClient();
    const extractor = new WorkerPoolTextExtractor();

    const imgId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    storage.objects.set('img/scan.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    repository.resumes.set(imgId, {
      id: imgId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: null,
    });

    const ocrProcessor = new ParseProcessor({
      logger: createSilentLogger(),
      repository,
      storage,
      extractor,
      ocrProvider: new MockOcrProvider(),
      queue,
    });

    await ocrProcessor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: imgId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: 'img/scan.png',
        fileName: 'scan.png',
        mimeType: 'image/png',
        sizeBytes: 4,
      }),
    );

    const extracted = queue.published.get(TOPICS.RESUME_TEXT_EXTRACTED) ?? [];
    expect(extracted).toHaveLength(1);
    if (extracted[0]?.eventType === TOPICS.RESUME_TEXT_EXTRACTED) {
      expect(extracted[0].payload.extractionMethod).toBe('ocr');
    }

    // Now test disabled OCR on empty PDF -> FAILED_PARSE
    const emptyPdfId = '99999999-9999-4999-8999-999999999999';
    storage.objects.set('empty.pdf', buildMinimalPdf(''));
    repository.resumes.set(emptyPdfId, {
      id: emptyPdfId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'UPLOADED',
      contentHash: null,
    });

    const disabledProcessor = new ParseProcessor({
      logger: createSilentLogger(),
      repository,
      storage,
      extractor,
      ocrProvider: new DisabledOcrProvider(),
      queue,
    });

    await disabledProcessor.handleResumeUploaded(
      buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
        resumeId: emptyPdfId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        fileKey: 'empty.pdf',
        fileName: 'empty.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 300,
      }),
    );

    await extractor.destroy();

    expect(repository.resumes.get(emptyPdfId)?.status).toBe('FAILED_PARSE');
    const failedEvents = queue.published.get(TOPICS.RESUME_FAILED) ?? [];
    expect(failedEvents).toHaveLength(1);
    if (failedEvents[0]?.eventType === TOPICS.RESUME_FAILED) {
      expect(failedEvents[0].payload.errorCode).toBe('EMPTY_TEXT');
      expect(failedEvents[0].payload.retryable).toBe(false);
    }
  });

  it('serves /healthz and /readyz probes', async () => {
    const app = createParseHealthApp({
      repository: new InMemoryParseRepository(),
      queue: new InMemoryQueueClient(),
    });

    const health = await request(app).get('/healthz');
    const ready = await request(app).get('/readyz');

    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ database: true, queue: true });
  });

  it('cleans unnecessary commas, colons, bullets, and spacing while preserving URLs, emails, and numbers', () => {
    const raw = [
      'Alice  Sharma  ,  ,',
      'Email : : alice@example.com ,  Portfolio : https://github.com/alice:443,',
      'Skills : , TypeScript,Node.js, , PostgreSQL ,',
      ': , :',
      '• , Built  micro-\nservices handling 1,000 req/s:',
      'Experience :',
      ', Senior Engineer , Acme Corp',
    ].join('\n');

    const cleaned = normalizeExtractedText(raw);

    expect(cleaned).toBe(
      [
        'Alice Sharma',
        'Email: alice@example.com, Portfolio: https://github.com/alice:443',
        'Skills: TypeScript, Node.js, PostgreSQL',
        '- Built microservices handling 1,000 req/s',
        'Experience',
        'Senior Engineer, Acme Corp',
      ].join('\n'),
    );
  });
});
