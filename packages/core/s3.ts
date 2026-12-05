import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CreateBucketCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from './config';
import { logger } from './logger';

/**
 * Object storage for sheet images, photos and admit card PDFs.
 * Default: any S3-compatible store (SeaweedFS locally).
 * OBJECT_STORE_DIR set: files on a mounted volume instead (used by the
 * single-container cloud deployment, which has no S3 service next to it).
 */
export class ObjectStore {
  private readonly client: S3Client | null;
  private readonly dir: string | null;
  private ready = false;

  constructor(readonly bucket = env('S3_BUCKET', 'parikshahub')) {
    this.dir = process.env.OBJECT_STORE_DIR ?? null;
    this.client = this.dir
      ? null
      : new S3Client({
          endpoint: env('S3_ENDPOINT', 'http://localhost:8333'),
          region: 'us-east-1',
          forcePathStyle: true,
          credentials: { accessKeyId: env('S3_ACCESS_KEY', 'ph'), secretAccessKey: env('S3_SECRET_KEY', 'ph-secret') },
        });
  }

  private file(key: string): string {
    const safe = key.replace(/\.\./g, '_');
    return path.join(this.dir!, this.bucket, safe);
  }

  private async ensureBucket(): Promise<void> {
    if (this.ready || !this.client) return;
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      const name = (err as { name?: string }).name ?? '';
      if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(name)) logger.debug({ err: String(err) }, 'create bucket');
    }
    this.ready = true;
  }

  /** Writes are idempotent: same key, same bytes. */
  async put(key: string, body: Buffer | string, contentType = 'application/octet-stream'): Promise<void> {
    if (this.dir) {
      const f = this.file(key);
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, body);
      return;
    }
    await this.ensureBucket();
    await this.client!.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async get(key: string): Promise<Buffer> {
    if (this.dir) return readFile(this.file(key));
    await this.ensureBucket();
    const out = await this.client!.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await out.Body!.transformToByteArray());
  }

  async exists(key: string): Promise<boolean> {
    if (this.dir) return stat(this.file(key)).then(() => true, () => false);
    await this.ensureBucket();
    try {
      await this.client!.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
}
