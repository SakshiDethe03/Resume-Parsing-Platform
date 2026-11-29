#!/usr/bin/env node
/**
 * Self-contained E2E smoke test: starts run-local.mjs, uploads a synthetic PDF resume
 * through gateway -> fake-gcs -> parse -> AI extract (real OpenRouter or mock) -> delivery -> mock Evalora,
 * verifies final status, and shuts down cleanly.
 */

import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildPdfBuffer, buildSyntheticResumeText } from '../../loadtest/fixtures/generate-resumes.mjs';

const GATEWAY = 'http://127.0.0.1:4000';
const MOCK_EVALORA = 'http://127.0.0.1:4099';
const API_KEY = 'dev-local-api-key';

async function waitForReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const proc = spawn(process.execPath, ['infra/scripts/run-local.mjs'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout.on('data', (d) => process.stdout.write(`[local] ${d}`));
  proc.stderr.on('data', (d) => process.stderr.write(`[local-err] ${d}`));

  try {
    await waitForReady(`${GATEWAY}/readyz`);

    const meRes = await fetch(`${GATEWAY}/api/v1/auth/me`, {
      headers: { 'x-api-key': API_KEY },
    });
    if (!meRes.ok) throw new Error(`auth/me failed: ${meRes.status}`);
    const me = await meRes.json();
    console.log('[smoke] authenticated:', me);

    const batchRes = await fetch(`${GATEWAY}/api/v1/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({
        sector: 'Technology',
        roleTitle: 'Backend Engineer',
        templateId: 'default-swe',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      }),
    });
    if (batchRes.status !== 201) throw new Error(`create batch failed: ${batchRes.status}`);
    const batch = await batchRes.json();
    console.log('[smoke] batch created:', batch.id);

    const candidate = buildSyntheticResumeText(7);
    const pdfBytes = buildPdfBuffer(candidate.text);

    const urlsRes = await fetch(`${GATEWAY}/api/v1/batches/${batch.id}/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({
        files: [
          {
            clientFileId: 'smoke-1',
            fileName: 'smoke-candidate.pdf',
            mimeType: 'application/pdf',
            sizeBytes: pdfBytes.length,
          },
        ],
      }),
    });
    if (urlsRes.status !== 201) throw new Error(`upload urls failed: ${urlsRes.status}`);
    const { items } = await urlsRes.json();
    const item = items[0];

    const putRes = await fetch(item.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf' },
      body: pdfBytes,
    });
    if (!putRes.ok) throw new Error(`PUT to GCS failed: ${putRes.status}`);

    const completeRes = await fetch(`${GATEWAY}/api/v1/batches/${batch.id}/uploads/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({ items: [{ resumeId: item.resumeId }] }),
    });
    if (!completeRes.ok) throw new Error(`complete failed: ${completeRes.status}`);

    const deadline = Date.now() + 60_000;
    let summary;
    while (Date.now() < deadline) {
      const sumRes = await fetch(`${GATEWAY}/api/v1/batches/${batch.id}/summary`, {
        headers: { 'x-api-key': API_KEY },
      });
      summary = await sumRes.json();
      const counts = summary.counts ?? {};
      const terminal =
        (counts.DELIVERED ?? 0) +
        (counts.NEEDS_REVIEW ?? 0) +
        (counts.FAILED_PARSE ?? 0) +
        (counts.FAILED_EXTRACT ?? 0) +
        (counts.FAILED_DELIVERY ?? 0);
      if (terminal >= 1) break;
      await delay(500);
    }

    const detailRes = await fetch(`${GATEWAY}/api/v1/resumes/${item.resumeId}`, {
      headers: { 'x-api-key': API_KEY },
    });
    const detail = await detailRes.json();

    const mockDeliveries = await (await fetch(`${MOCK_EVALORA}/_mock/deliveries`)).json();

    console.log('[smoke] final summary:', JSON.stringify(summary));
    console.log('[smoke] resume status:', detail.status, 'model:', detail.model, 'candidate:', detail.parsedData?.candidate);
    console.log('[smoke] mock evalora deliveries count:', mockDeliveries.count);

    if (detail.status !== 'DELIVERED' || mockDeliveries.count !== 1) {
      throw new Error(`Expected DELIVERED & 1 mock delivery, got status=${detail.status}, count=${mockDeliveries.count}`);
    }
    console.log('[smoke] END-TO-END SMOKE TEST PASSED!');
  } finally {
    proc.kill('SIGTERM');
    await delay(300);
    if (!proc.killed) proc.kill();
  }
}

main().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
