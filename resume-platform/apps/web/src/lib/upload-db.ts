export interface PersistedUploadRecord {
  key: string;
  batchId: string;
  fileName: string;
  sizeBytes: number;
  contentHash: string;
  resumeId?: string;
  status: 'hashed' | 'uploaded' | 'failed';
  updatedAt: number;
}

const DB_NAME = 'resume-platform-uploads';
const STORE_NAME = 'files';
const DB_VERSION = 1;

function openUploadDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('batchId', 'batchId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveUploadRecord(record: PersistedUploadRecord): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openUploadDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function getUploadedHashesForBatch(batchId: string): Promise<Set<string>> {
  if (typeof indexedDB === 'undefined') return new Set();
  const db = await openUploadDb();
  const records = await new Promise<PersistedUploadRecord[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const index = tx.objectStore(STORE_NAME).index('batchId');
    const req = index.getAll(IDBKeyRange.only(batchId));
    req.onsuccess = () => resolve((req.result as PersistedUploadRecord[]) ?? []);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return new Set(records.filter((r) => r.status === 'uploaded').map((r) => r.contentHash));
}
