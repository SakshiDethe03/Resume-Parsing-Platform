import type {
  BatchSummary,
  ClientSettingsView,
  ParsedResumePayload,
  ResumeDetailRecord,
  ResumeListItem,
  SignedUploadUrlItem,
} from './types';

const API_KEY_STORAGE_KEY = 'resume_platform_api_key';

export function getStoredApiKey(): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(API_KEY_STORAGE_KEY);
}

export function setStoredApiKey(key: string): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(API_KEY_STORAGE_KEY, key.trim());
}

export function clearStoredApiKey(): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(API_KEY_STORAGE_KEY);
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}, apiKeyOverride?: string): Promise<T> {
  const apiKey = apiKeyOverride ?? getStoredApiKey();
  const headers = new Headers(init.headers);
  if (apiKey) {
    headers.set('x-api-key', apiKey);
  }
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;

  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Request failed with status ${res.status}`;
    throw new ApiError(errMsg, res.status);
  }

  return data as T;
}

export const api = {
  verifyAuth: (apiKey: string) =>
    apiFetch<{ clientId: string; name: string }>('/api/v1/auth/me', {}, apiKey),

  listBatches: (limit = 50, offset = 0) =>
    apiFetch<{ items: BatchSummary[]; total: number }>(
      `/api/v1/batches?limit=${limit}&offset=${offset}`,
    ),

  createBatch: (payload: {
    sector: string;
    roleTitle: string;
    templateId: string;
    delivery: string;
    settings: { language: string; durationMinutes: number };
  }) =>
    apiFetch<BatchSummary>('/api/v1/batches', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  requestUploadUrls: (
    batchId: string,
    files: Array<{
      clientFileId: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      contentHash?: string;
    }>,
  ) =>
    apiFetch<{ batchId: string; items: SignedUploadUrlItem[] }>(
      `/api/v1/batches/${encodeURIComponent(batchId)}/uploads`,
      {
        method: 'POST',
        body: JSON.stringify({ files }),
      },
    ),

  completeUploads: (
    batchId: string,
    items: Array<{ resumeId: string; contentHash?: string; sizeBytes?: number }>,
  ) =>
    apiFetch<{ batchId: string; accepted: number }>(
      `/api/v1/batches/${encodeURIComponent(batchId)}/uploads/complete`,
      {
        method: 'POST',
        body: JSON.stringify({ items }),
      },
    ),

  getBatchSummary: (batchId: string) =>
    apiFetch<BatchSummary>(`/api/v1/batches/${encodeURIComponent(batchId)}/summary`),

  listBatchResumes: (
    batchId: string,
    params: { status?: string; q?: string; limit?: number; offset?: number } = {},
  ) => {
    const search = new URLSearchParams();
    if (params.status) search.set('status', params.status);
    if (params.q) search.set('q', params.q);
    search.set('limit', String(params.limit ?? 500));
    search.set('offset', String(params.offset ?? 0));
    return apiFetch<{ items: ResumeListItem[]; total: number }>(
      `/api/v1/batches/${encodeURIComponent(batchId)}/resumes?${search.toString()}`,
    );
  },

  getResumeDetail: (resumeId: string) =>
    apiFetch<ResumeDetailRecord>(`/api/v1/resumes/${encodeURIComponent(resumeId)}`),

  updateResume: (resumeId: string, parsedData: ParsedResumePayload, deliverNow = true) =>
    apiFetch<{ resumeId: string; status: string; deliveryTriggered: boolean }>(
      `/api/v1/resumes/${encodeURIComponent(resumeId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ parsedData, deliverNow }),
      },
    ),

  listFailures: (batchId?: string) => {
    const query = batchId ? `?batchId=${encodeURIComponent(batchId)}` : '';
    return apiFetch<{ items: ResumeListItem[]; total: number }>(`/api/v1/failures${query}`);
  },

  retryFailures: (resumeIds: string[]) =>
    apiFetch<{ count: number; results: Array<{ resumeId: string; action: string }> }>(
      '/api/v1/failures/retry',
      {
        method: 'POST',
        body: JSON.stringify({ resumeIds }),
      },
    ),

  getSettings: () => apiFetch<ClientSettingsView>('/api/v1/settings'),

  updateSettings: (payload: {
    evaloraApiKey?: string;
    defaults?: Partial<ClientSettingsView['defaults']>;
  }) =>
    apiFetch<ClientSettingsView>('/api/v1/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
};

export interface BatchSseEvent {
  type: 'snapshot' | 'progress';
  data: unknown;
}

/**
 * Connects to /api/v1/batches/:batchId/events using fetch() ReadableStream so x-api-key
 * remains in request headers rather than query strings.
 */
export function subscribeBatchSse(
  batchId: string,
  onEvent: (ev: BatchSseEvent) => void,
  onStatusChange?: (connected: boolean) => void,
): () => void {
  const controller = new AbortController();
  const apiKey = getStoredApiKey();

  void (async () => {
    try {
      const response = await fetch(`/api/v1/batches/${encodeURIComponent(batchId)}/events`, {
        headers: apiKey ? { 'x-api-key': apiKey } : undefined,
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        onStatusChange?.(false);
        return;
      }
      onStatusChange?.(true);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          let eventName: 'snapshot' | 'progress' = 'progress';
          const dataLines: string[] = [];

          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) {
              const name = line.slice(6).trim();
              if (name === 'snapshot' || name === 'progress') {
                eventName = name;
              }
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }

          if (dataLines.length > 0) {
            try {
              onEvent({
                type: eventName,
                data: JSON.parse(dataLines.join('\n')),
              });
            } catch {
              // ignore malformed chunk
            }
          }

          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        onStatusChange?.(false);
      }
    }
  })();

  return () => {
    controller.abort();
  };
}
