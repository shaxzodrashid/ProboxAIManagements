import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { measure, type MediaFile } from "./library-stream";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { TemplateStorageService } from "../configuration-templates/template-storage.service";
import { hash } from "./library-policy";
import { MAX_BYTES } from "./library.dto";

@Injectable()
export class LibraryStorage extends TemplateStorageService {
  override bucket() {
    return process.env.MINIO_LIBRARY_BUCKET ?? "proboxai-library";
  }
  async openStream(key: string) {
    const result = await this.s3().send(
      new GetObjectCommand({ Bucket: this.bucket(), Key: key }),
    );
    if (!(result.Body instanceof Readable))
      throw new ServiceUnavailableException("Object stream unavailable");
    return result.Body;
  }
  async createFile(key: string, file: MediaFile) {
    await this.ensureBucket();
    const stream = createReadStream(file.path);
    try {
      await this.s3().send(
        new PutObjectCommand({
          Bucket: this.bucket(),
          Key: key,
          ContentLength: file.size,
          Body: stream,
          ContentType: "application/octet-stream",
          IfNoneMatch: "*",
          Metadata: { sha256: file.sha256 },
        }),
      );
    } catch (err) {
      if (
        (err as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode !== 412
      )
        throw err;
    } finally {
      stream.destroy();
    }
    const actual = await measure(await this.openStream(key));
    if (actual.size !== file.size || actual.sha256 !== file.sha256)
      throw new ServiceUnavailableException(
        "Stored object checksum does not match",
      );
  }
  async createVerified(key: string, bytes: Buffer, digest: string) {
    if (bytes.length > MAX_BYTES || hash(bytes) !== digest)
      throw new Error("Object checksum mismatch");
    await this.ensureBucket();
    try {
      await this.s3().send(
        new PutObjectCommand({
          Bucket: this.bucket(),
          Key: key,
          IfNoneMatch: "*",
          ContentLength: bytes.length,
          ContentType: "application/octet-stream",
          Metadata: { sha256: digest },
          Body: bytes,
        }),
      );
    } catch (e) {
      if (
        (e as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode !== 412
      )
        throw new ServiceUnavailableException(
          "Private object storage unavailable",
        );
    }
    await this.verified(key, digest, bytes.length);
  }
  async verified(key: string, digest: string, size: number) {
    if (size < 0 || size > MAX_BYTES) throw new Error("Invalid object size");
    const head = await this.headObject(key);
    if (head.ContentLength !== size)
      throw new ServiceUnavailableException(
        "Stored object size does not match",
      );
    const bytes = await this.getObject(key);
    if (bytes.length !== size || hash(bytes) !== digest)
      throw new ServiceUnavailableException(
        "Stored object checksum does not match",
      );
    return bytes;
  }
}
