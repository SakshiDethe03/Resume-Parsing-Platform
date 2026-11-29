import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildDocxBuffer,
  buildPdfBuffer,
  buildSyntheticResumeText,
  generateFixtureDataset,
} from './generate-resumes.mjs';

test('generates valid synthetic PDF, DOCX, and manifest with duplicates and missing emails', async () => {
  const candidate = buildSyntheticResumeText(1);
  assert.ok(candidate.email?.includes('@example.com'));

  const pdf = buildPdfBuffer(candidate.text);
  assert.equal(pdf.subarray(0, 8).toString('utf8'), '%PDF-1.4');

  const docx = buildDocxBuffer(candidate.text);
  assert.equal(docx.readUInt32LE(0), 0x04034b50);

  const tmpDir = await mkdtemp(join(tmpdir(), 'resume-fixtures-'));
  try {
    const res = await generateFixtureDataset({
      count: 20,
      format: 'mixed',
      outDir: tmpDir,
      missingEmailRate: 0.2,
      duplicateRate: 0.2,
    });
    assert.equal(res.count, 20);
    const manifest = JSON.parse(await readFile(res.manifestPath, 'utf8'));
    assert.equal(manifest.items.length, 20);
    assert.ok(manifest.items.some((i) => i.duplicateOf));
    assert.ok(manifest.items.some((i) => !i.hasEmail));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
