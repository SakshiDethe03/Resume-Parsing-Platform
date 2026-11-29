import { api } from './api';
import { getUploadedHashesForBatch, saveUploadRecord } from './upload-db';

export interface UploadProgressSnapshot {
  total: number;
  hashed: number;
  uploaded: number;
  deduped: number;
  failed: number;
  phase: 'hashing' | 'requesting_urls' | 'uploading' | 'completing' | 'done';
}

const SUPPORTED_EXTENSIONS: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

export function resolveMimeType(file: File): string | null {
  if (file.type && Object.values(SUPPORTED_EXTENSIONS).includes(file.type)) {
    return file.type;
  }
  const lower = file.name.toLowerCase();
  for (const [ext, mime] of Object.entries(SUPPORTED_EXTENSIONS)) {
    if (lower.endsWith(ext)) return mime;
  }
  return null;
}

async function computeSha256InWorker(file: File, worker: Worker | null): Promise<string> {
  const buffer = await file.arrayBuffer();
  if (!worker) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  const id = crypto.randomUUID();
  return new Promise<string>((resolve, reject) => {
    const handleMessage = (ev: MessageEvent<{ id: string; hash: string }>) => {
      if (ev.data.id === id) {
        worker.removeEventListener('message', handleMessage);
        resolve(ev.data.hash);
      }
    };
    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', (err) => reject(err), { once: true });
    worker.postMessage({ id, buffer }, [buffer]);
  });
}

async function putWithRetry(url: string, file: File, mimeType: string, maxAttempts = 3): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': mimeType },
      body: file,
    });
    if (res.ok) return;

    if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
      const retryAfter = Number(res.headers.get('retry-after') ?? 0);
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : 250 * 2 ** (attempt - 1);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(`Upload PUT failed with HTTP ${res.status}`);
  }
}

/**
 * Executes chunked signed-URL requests (max 500/call), Web Worker SHA-256 hashing,
 * bounded parallel direct-to-GCS PUT uploads, IndexedDB persistence, and completion registration.
 */
export async function runBatchUpload(options: {
  batchId: string;
  files: File[];
  concurrency?: number;
  onProgress: (snapshot: UploadProgressSnapshot) => void;
}): Promise<UploadProgressSnapshot> {
  const concurrency = Math.max(1, Math.min(100, options.concurrency ?? 50));
  const validFiles = options.files
    .map((file) => ({ file, mimeType: resolveMimeType(file) }))
    .filter((item): item is { file: File; mimeType: string } => item.mimeType !== null);

  const snapshot: UploadProgressSnapshot = {
    total: validFiles.length,
    hashed: 0,
    uploaded: 0,
    deduped: 0,
    failed: 0,
    phase: 'hashing',
  };
  options.onProgress({ ...snapshot });

  const alreadyUploaded = await getUploadedHashesForBatch(options.batchId);
  const worker =
    typeof Worker !== 'undefined'
      ? new Worker(new URL('../workers/sha256.worker.ts', import.meta.url), { type: 'module' })
      : null;

  try {
    const prepared: Array<{
      clientFileId: string;
      file: File;
      mimeType: string;
      contentHash: string;
    }> = [];

    for (const item of validFiles) {
      const contentHash = await computeSha256InWorker(item.file, worker);
      snapshot.hashed += 1;
      options.onProgress({ ...snapshot });

      if (!alreadyUploaded.has(contentHash)) {
        prepared.push({
          clientFileId: crypto.randomUUID(),
          file: item.file,
          mimeType: item.mimeType,
          contentHash,
        });
      } else {
        snapshot.uploaded += 1;
      }
    }

    const CHUNK_SIZE = 500;
    for (let offset = 0; offset < prepared.length; offset += CHUNK_SIZE) {
      const chunk = prepared.slice(offset, offset + CHUNK_SIZE);
      snapshot.phase = 'requesting_urls';
      options.onProgress({ ...snapshot });

      const signed = await api.requestUploadUrls(
        options.batchId,
        chunk.map((c) => ({
          clientFileId: c.clientFileId,
          fileName: c.file.name,
          mimeType: c.mimeType,
          sizeBytes: c.file.size,
          contentHash: c.contentHash,
        })),
      );

      const byClientId = new Map(chunk.map((c) => [c.clientFileId, c]));
      const completedItems: Array<{ resumeId: string; contentHash: string; sizeBytes: number }> = [];

      snapshot.phase = 'uploading';
      options.onProgress({ ...snapshot });

      let cursor = 0;
      const workerCount = Math.min(concurrency, signed.items.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < signed.items.length) {
            const idx = cursor;
            cursor += 1;
            const urlItem = signed.items[idx]!;
            const source = byClientId.get(urlItem.clientFileId);
            if (!source) continue;

            if (urlItem.deduped) {
              snapshot.deduped += 1;
            }

            try {
              await putWithRetry(urlItem.uploadUrl, source.file, source.mimeType);
              completedItems.push({
                resumeId: urlItem.resumeId,
                contentHash: source.contentHash,
                sizeBytes: source.file.size,
              });
              await saveUploadRecord({
                key: `${options.batchId}:${source.contentHash}`,
                batchId: options.batchId,
                fileName: source.file.name,
                sizeBytes: source.file.size,
                contentHash: source.contentHash,
                resumeId: urlItem.resumeId,
                status: 'uploaded',
                updatedAt: Date.now(),
              });
              snapshot.uploaded += 1;
            } catch {
              snapshot.failed += 1;
              await saveUploadRecord({
                key: `${options.batchId}:${source.contentHash}`,
                batchId: options.batchId,
                fileName: source.file.name,
                sizeBytes: source.file.size,
                contentHash: source.contentHash,
                resumeId: urlItem.resumeId,
                status: 'failed',
                updatedAt: Date.now(),
              });
            }
            options.onProgress({ ...snapshot });
          }
        }),
      );

      if (completedItems.length > 0) {
        snapshot.phase = 'completing';
        options.onProgress({ ...snapshot });
        await api.completeUploads(options.batchId, completedItems);
      }
    }

    snapshot.phase = 'done';
    options.onProgress({ ...snapshot });
    return snapshot;
  } finally {
    worker?.terminate();
  }
}
