import { describe, expect, it, vi } from 'vitest';
import { resolveMimeType, runBatchUpload } from '../lib/upload-engine';

describe('apps/web upload engine', () => {
  it('resolves supported resume mime types by MIME or extension', () => {
    const pdf = new File(['%PDF'], 'alice.pdf', { type: 'application/pdf' });
    const docx = new File(['PK'], 'bob.docx', { type: '' });
    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    expect(resolveMimeType(pdf)).toBe('application/pdf');
    expect(resolveMimeType(docx)).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(resolveMimeType(txt)).toBeNull();
  });

  it('hashes files, requests signed URLs, uploads to GCS, and completes batch', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/uploads')) {
        const body = JSON.parse(String(init?.body)) as {
          files: Array<{ clientFileId: string; fileName: string }>;
        };
        return new Response(
          JSON.stringify({
            batchId: 'b-1',
            items: body.files.map((f, idx) => ({
              clientFileId: f.clientFileId,
              resumeId: `00000000-0000-4000-8000-00000000000${idx + 1}`,
              fileKey: `k/${f.fileName}`,
              uploadUrl: `https://gcs.local/put/${idx}`,
              expiresAt: new Date().toISOString(),
              deduped: false,
            })),
          }),
          { status: 201 },
        );
      }
      if (url.startsWith('https://gcs.local/put/')) {
        return new Response('', { status: 200 });
      }
      if (url.endsWith('/uploads/complete')) {
        return new Response(JSON.stringify({ batchId: 'b-1', accepted: 2 }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const f1 = new File(['pdf-bytes-1'], 'one.pdf', { type: 'application/pdf' });
    const f2 = new File(['pdf-bytes-2'], 'two.pdf', { type: 'application/pdf' });
    const phases: string[] = [];

    const result = await runBatchUpload({
      batchId: 'b-1',
      files: [f1, f2],
      concurrency: 2,
      onProgress: (snap) => phases.push(snap.phase),
    });

    vi.unstubAllGlobals();

    expect(result.total).toBe(2);
    expect(result.uploaded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.phase).toBe('done');
    expect(phases).toContain('uploading');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
