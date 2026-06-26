import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface ArchiveS3Config {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  urlTtlSeconds: number;
}

export interface ArchiveStorage {
  bucket: string;
  urlTtlSeconds: number;
  presignPut(objectKey: string): Promise<string>;
  presignGet(objectKey: string): Promise<string>;
  deleteObject(objectKey: string): Promise<void>;
  validate(): Promise<void>;
  /** Build the canonical object key for a chunk. */
  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string;
}

export class S3ArchiveStorage implements ArchiveStorage {
  readonly bucket: string;
  readonly urlTtlSeconds: number;
  private readonly client: S3Client;

  constructor(cfg: ArchiveS3Config) {
    this.bucket = cfg.bucket;
    this.urlTtlSeconds = cfg.urlTtlSeconds;
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async presignPut(objectKey: string): Promise<string> {
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: objectKey }), { expiresIn: this.urlTtlSeconds });
  }

  async presignGet(objectKey: string): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }), { expiresIn: this.urlTtlSeconds });
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }));
  }

  async validate(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string {
    return `ws/${input.workspaceId}/sess/${input.sessionId}/${input.keyId}-${input.index}.bin`;
  }
}

export class NullArchiveStorage implements ArchiveStorage {
  readonly bucket: string = "(none)";
  readonly urlTtlSeconds: number = 0;

  async presignPut(_objectKey: string): Promise<string> {
    throw new Error("archive storage disabled");
  }

  async presignGet(_objectKey: string): Promise<string> {
    throw new Error("archive storage disabled");
  }

  async deleteObject(): Promise<void> {
    // no-op
  }

  async validate(): Promise<void> {
    throw new Error("archive storage disabled");
  }

  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string {
    return `ws/${input.workspaceId}/sess/${input.sessionId}/${input.keyId}-${input.index}.bin`;
  }
}
