import { Storage } from '@google-cloud/storage';
import { request as undiciRequest } from 'undici';

export interface TextBlobReader {
  readText: (rawTextRef: string) => Promise<string>;
}

export function parseGsUri(rawTextRef: string, defaultBucket: string): { bucket: string; objectKey: string } {
  if (rawTextRef.startsWith('gs://')) {
    const withoutScheme = rawTextRef.slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx > 0) {
      return {
        bucket: withoutScheme.slice(0, slashIdx),
        objectKey: withoutScheme.slice(slashIdx + 1),
      };
    }
  }
  return { bucket: defaultBucket, objectKey: rawTextRef };
}

export class GcsTextBlobReader implements TextBlobReader {
  private readonly emulatorHost?: string;
  private readonly defaultBucket: string;
  private readonly storage?: Storage;

  constructor(options: { bucketName: string; projectId: string; emulatorHost?: string }) {
    this.defaultBucket = options.bucketName;
    this.emulatorHost = options.emulatorHost?.replace(/\/$/, '');
    if (!this.emulatorHost) {
      this.storage = new Storage({ projectId: options.projectId });
    }
  }

  async readText(rawTextRef: string): Promise<string> {
    const { bucket, objectKey } = parseGsUri(rawTextRef, this.defaultBucket);

    if (this.emulatorHost) {
      const url = `${this.emulatorHost}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectKey)}?alt=media`;
      const res = await undiciRequest(url, { method: 'GET' });
      const text = await res.body.text();
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`GCS emulator readText failed (${res.statusCode}): ${text}`);
      }
      return text;
    }

    if (!this.storage) {
      throw new Error('GCS Storage client not initialized');
    }
    const [buf] = await this.storage.bucket(bucket).file(objectKey).download();
    return buf.toString('utf8');
  }
}

export class InMemoryTextBlobReader implements TextBlobReader {
  public readonly blobs = new Map<string, string>();

  async readText(rawTextRef: string): Promise<string> {
    const text = this.blobs.get(rawTextRef);
    if (text === undefined) {
      throw new Error(`Text blob not found: ${rawTextRef}`);
    }
    return text;
  }
}
