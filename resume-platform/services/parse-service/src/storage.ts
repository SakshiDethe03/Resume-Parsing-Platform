import { Storage } from '@google-cloud/storage';
import { request as undiciRequest } from 'undici';

export interface ObjectStorageClient {
  downloadBuffer: (fileKey: string) => Promise<Buffer>;
  uploadText: (fileKey: string, text: string) => Promise<string>;
  exists: (fileKey: string) => Promise<boolean>;
}

export interface GcsObjectStorageOptions {
  bucketName: string;
  projectId: string;
  emulatorHost?: string;
}

/**
 * Reads raw resume objects and writes extracted UTF-8 text blobs to GCS
 * (or fake-gcs-server over HTTP when GCS_EMULATOR_HOST is configured).
 */
export class GcsObjectStorageClient implements ObjectStorageClient {
  private readonly bucketName: string;
  private readonly emulatorHost?: string;
  private readonly storage?: Storage;

  constructor(options: GcsObjectStorageOptions) {
    this.bucketName = options.bucketName;
    this.emulatorHost = options.emulatorHost?.replace(/\/$/, '');
    if (!this.emulatorHost) {
      this.storage = new Storage({ projectId: options.projectId });
    }
  }

  async downloadBuffer(fileKey: string): Promise<Buffer> {
    if (this.emulatorHost) {
      const url = `${this.emulatorHost}/storage/v1/b/${encodeURIComponent(
        this.bucketName,
      )}/o/${encodeURIComponent(fileKey)}?alt=media`;
      const res = await undiciRequest(url, { method: 'GET' });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const body = await res.body.text();
        throw new Error(`GCS emulator download failed (${res.statusCode}): ${body}`);
      }
      const arrayBuf = await res.body.arrayBuffer();
      return Buffer.from(arrayBuf);
    }

    if (!this.storage) {
      throw new Error('GCS Storage client not initialized');
    }
    const [buffer] = await this.storage.bucket(this.bucketName).file(fileKey).download();
    return buffer;
  }

  async uploadText(fileKey: string, text: string): Promise<string> {
    if (this.emulatorHost) {
      const url = `${this.emulatorHost}/upload/storage/v1/b/${encodeURIComponent(
        this.bucketName,
      )}/o?uploadType=media&name=${encodeURIComponent(fileKey)}`;
      const res = await undiciRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: text,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const body = await res.body.text();
        throw new Error(`GCS emulator upload failed (${res.statusCode}): ${body}`);
      }
      return `gs://${this.bucketName}/${fileKey}`;
    }

    if (!this.storage) {
      throw new Error('GCS Storage client not initialized');
    }
    await this.storage.bucket(this.bucketName).file(fileKey).save(text, {
      contentType: 'text/plain; charset=utf-8',
      resumable: false,
    });
    return `gs://${this.bucketName}/${fileKey}`;
  }

  async exists(fileKey: string): Promise<boolean> {
    if (this.emulatorHost) {
      const url = `${this.emulatorHost}/storage/v1/b/${encodeURIComponent(
        this.bucketName,
      )}/o/${encodeURIComponent(fileKey)}`;
      const res = await undiciRequest(url, { method: 'GET' });
      await res.body.dump();
      return res.statusCode === 200;
    }

    if (!this.storage) {
      throw new Error('GCS Storage client not initialized');
    }
    const [found] = await this.storage.bucket(this.bucketName).file(fileKey).exists();
    return found;
  }
}

export class InMemoryObjectStorageClient implements ObjectStorageClient {
  public readonly objects = new Map<string, Buffer>();
  private readonly bucketName: string;

  constructor(bucketName = 'raw-resumes') {
    this.bucketName = bucketName;
  }

  async downloadBuffer(fileKey: string): Promise<Buffer> {
    const buf = this.objects.get(fileKey);
    if (!buf) {
      throw new Error(`Object not found in memory storage: ${fileKey}`);
    }
    return buf;
  }

  async uploadText(fileKey: string, text: string): Promise<string> {
    this.objects.set(fileKey, Buffer.from(text, 'utf8'));
    return `gs://${this.bucketName}/${fileKey}`;
  }

  async exists(fileKey: string): Promise<boolean> {
    return this.objects.has(fileKey);
  }
}
