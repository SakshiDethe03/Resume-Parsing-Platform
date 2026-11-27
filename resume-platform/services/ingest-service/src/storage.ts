import { Storage } from '@google-cloud/storage';

export interface SignedPutUrlRequest {
  fileKey: string;
  mimeType: string;
  expiresInSeconds?: number;
}

export interface SignedPutUrlResult {
  uploadUrl: string;
  expiresAt: string;
}

export interface StorageUrlProvider {
  getSignedPutUrl: (req: SignedPutUrlRequest) => Promise<SignedPutUrlResult>;
}

export interface GcsStorageOptions {
  bucketName: string;
  projectId: string;
  emulatorHost?: string;
}

/**
 * Generates direct-to-GCS V4 signed PUT URLs in production, or fake-gcs-server
 * compatible media upload URLs in local development.
 */
export class GcsStorageUrlProvider implements StorageUrlProvider {
  private readonly bucketName: string;
  private readonly emulatorHost?: string;
  private readonly storage?: Storage;

  constructor(options: GcsStorageOptions) {
    this.bucketName = options.bucketName;
    this.emulatorHost = options.emulatorHost?.replace(/\/$/, '');
    if (!this.emulatorHost) {
      this.storage = new Storage({ projectId: options.projectId });
    }
  }

  async getSignedPutUrl(req: SignedPutUrlRequest): Promise<SignedPutUrlResult> {
    const ttlSeconds = req.expiresInSeconds ?? 15 * 60;
    const expiresAtDate = new Date(Date.now() + ttlSeconds * 1000);

    if (this.emulatorHost) {
      const encodedName = encodeURIComponent(req.fileKey);
      const uploadUrl = `${this.emulatorHost}/upload/storage/v1/b/${encodeURIComponent(
        this.bucketName,
      )}/o?uploadType=media&name=${encodedName}`;
      return {
        uploadUrl,
        expiresAt: expiresAtDate.toISOString(),
      };
    }

    if (!this.storage) {
      throw new Error('GCS Storage client not initialized');
    }

    const [url] = await this.storage
      .bucket(this.bucketName)
      .file(req.fileKey)
      .getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: expiresAtDate,
        contentType: req.mimeType,
      });

    return {
      uploadUrl: url,
      expiresAt: expiresAtDate.toISOString(),
    };
  }
}
