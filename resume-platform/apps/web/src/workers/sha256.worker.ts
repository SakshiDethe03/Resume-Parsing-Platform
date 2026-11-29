/// <reference lib="webworker" />

export interface HashWorkerRequest {
  id: string;
  buffer: ArrayBuffer;
}

export interface HashWorkerResponse {
  id: string;
  hash: string;
}

self.onmessage = async (event: MessageEvent<HashWorkerRequest>) => {
  const { id, buffer } = event.data;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  const response: HashWorkerResponse = { id, hash: hex };
  self.postMessage(response);
};
