#!/usr/bin/env node
/**
 * Synthetic Resume Generator for k6 load tests and local E2E testing.
 * Generates valid parseable PDF and DOCX resumes with zero external dependencies.
 *
 * Usage:
 *   node loadtest/fixtures/generate-resumes.mjs --count 1000 --format mixed --out loadtest/fixtures/generated
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const FIRST_NAMES = [
  'Aarav', 'Priya', 'Rohan', 'Ananya', 'Vikram', 'Neha', 'Kabir', 'Meera',
  'Arjun', 'Divya', 'Siddharth', 'Kavya', 'Aditya', 'Sneha', 'Rahul', 'Ishita',
];
const LAST_NAMES = [
  'Sharma', 'Patel', 'Verma', 'Nair', 'Kulkarni', 'Reddy', 'Gupta', 'Iyer',
  'Deshmukh', 'Joshi', 'Mehta', 'Kapoor', 'Rao', 'Menon', 'Bose', 'Chopra',
];
const ROLES = [
  'Backend Engineer', 'Fullstack Developer', 'Platform Engineer', 'Staff Software Engineer',
  'Data Engineer', 'Site Reliability Engineer', 'Cloud Architect', 'Frontend Engineer',
];
const SKILLS_POOL = [
  'TypeScript', 'Node.js', 'React', 'PostgreSQL', 'Redis', 'Docker',
  'Kubernetes', 'Terraform', 'GCP', 'Python', 'Go', 'GraphQL',
];

export function buildSyntheticResumeText(index, options = {}) {
  const first = FIRST_NAMES[index % FIRST_NAMES.length];
  const last = LAST_NAMES[Math.floor(index / FIRST_NAMES.length) % LAST_NAMES.length];
  const role = ROLES[index % ROLES.length];
  const years = 2 + (index % 10);
  const omitEmail = Boolean(options.omitEmail);
  const email = `${first.toLowerCase()}.${last.toLowerCase()}.${index}@example.com`;
  const skills = [
    SKILLS_POOL[index % SKILLS_POOL.length],
    SKILLS_POOL[(index + 2) % SKILLS_POOL.length],
    SKILLS_POOL[(index + 4) % SKILLS_POOL.length],
    SKILLS_POOL[(index + 6) % SKILLS_POOL.length],
  ];

  const lines = [
    `${first} ${last} - ${role}`,
    omitEmail ? `Phone: +91 98000 ${String(10000 + (index % 89999))}` : `Email: ${email} | Phone: +91 98000 ${String(10000 + (index % 89999))}`,
    `Summary: ${years} years experience building distributed systems and cloud APIs using ${skills.join(', ')}.`,
    `Experience: Senior ${role} at Acme Tech (2021 - Present) - Scaled ingestion services to 5000 req/s.`,
    `Education: B.Tech in Computer Science, National Institute of Technology (2019).`,
    `Skills: ${skills.join(', ')}`,
  ];

  return {
    fullName: `${first} ${last}`,
    email: omitEmail ? null : email,
    text: lines.join('\n'),
  };
}

export function buildPdfBuffer(lines) {
  const safeLines = Array.isArray(lines) ? lines : String(lines).split(/\r?\n/);
  const ops = ['BT', '/F1 11 Tf', '50 740 Td', '16 TL'];
  for (let i = 0; i < safeLines.length; i += 1) {
    const escaped = safeLines[i]
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    ops.push(i === 0 ? `(${escaped}) Tj` : `T* (${escaped}) Tj`);
  }
  ops.push('ET');
  const stream = `${ops.join('\n')}\n`;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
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

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildDocxBuffer(lines) {
  const safeLines = Array.isArray(lines) ? lines : String(lines).split(/\r?\n/);
  const paragraphs = safeLines
    .map((line) => {
      const escaped = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `<w:p><w:r><w:t>${escaped}</w:t></w:r></w:p>`;
    })
    .join('');

  return buildZipBuffer([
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
      content: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}</w:body></w:document>`,
    },
  ]);
}

export async function generateFixtureDataset({
  count = 100,
  format = 'mixed',
  outDir = resolve(process.cwd(), 'loadtest/fixtures/generated'),
  missingEmailRate = 0.05,
  duplicateRate = 0.1,
}) {
  await mkdir(outDir, { recursive: true });
  const manifest = [];
  const samplePool = [];

  for (let i = 0; i < count; i += 1) {
    const isDuplicate = i > 0 && samplePool.length > 0 && (i % Math.max(1, Math.round(1 / Math.max(0.001, duplicateRate)))) === 0;
    if (isDuplicate && duplicateRate > 0) {
      const source = samplePool[i % samplePool.length];
      const ext = source.mimeType === 'application/pdf' ? 'pdf' : 'docx';
      const fileName = `resume-${String(i).padStart(5, '0')}-dup.${ext}`;
      const filePath = resolve(outDir, fileName);
      await writeFile(filePath, source.buffer);
      manifest.push({
        fileName,
        filePath,
        mimeType: source.mimeType,
        sizeBytes: source.buffer.length,
        contentHash: source.contentHash,
        hasEmail: source.hasEmail,
        duplicateOf: source.fileName,
      });
      continue;
    }

    const omitEmail = missingEmailRate > 0 && i % Math.max(1, Math.round(1 / missingEmailRate)) === 0;
    const candidate = buildSyntheticResumeText(i, { omitEmail });
    const useDocx = format === 'docx' || (format === 'mixed' && i % 4 === 3);
    const ext = useDocx ? 'docx' : 'pdf';
    const mimeType = useDocx
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf';
    const buffer = useDocx ? buildDocxBuffer(candidate.text) : buildPdfBuffer(candidate.text);
    const contentHash = createHash('sha256').update(buffer).digest('hex');
    const fileName = `resume-${String(i).padStart(5, '0')}.${ext}`;
    const filePath = resolve(outDir, fileName);

    await writeFile(filePath, buffer);
    const entry = {
      fileName,
      filePath,
      mimeType,
      sizeBytes: buffer.length,
      contentHash,
      hasEmail: Boolean(candidate.email),
    };
    manifest.push(entry);
    if (samplePool.length < 25) {
      samplePool.push({ ...entry, buffer });
    }
  }

  const manifestPath = resolve(outDir, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify({ generatedAt: new Date().toISOString(), count, items: manifest }, null, 2));
  return { outDir, manifestPath, count: manifest.length };
}

function parseCliArgs(argv) {
  const args = { count: 100, format: 'mixed', outDir: resolve(process.cwd(), 'loadtest/fixtures/generated'), missingEmailRate: 0.05, duplicateRate: 0.1 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--count' && val) args.count = Number(val);
    if (key === '--format' && val) args.format = val;
    if (key === '--out' && val) args.outDir = resolve(process.cwd(), val);
    if (key === '--missing-email-rate' && val) args.missingEmailRate = Number(val);
    if (key === '--duplicate-rate' && val) args.duplicateRate = Number(val);
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('generate-resumes.mjs')) {
  const opts = parseCliArgs(process.argv.slice(2));
  generateFixtureDataset(opts)
    .then((res) => {
      console.log(`[fixtures] generated ${res.count} synthetic resumes -> ${res.manifestPath}`);
    })
    .catch((err) => {
      console.error('[fixtures] generation failed:', err);
      process.exitCode = 1;
    });
}
