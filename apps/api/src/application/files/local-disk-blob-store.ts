import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { BlobStore, PutBlobResult } from './blob-store.port.js';

export class LocalDiskBlobStore implements BlobStore {
  constructor(private readonly basePath: string) {
    if (!fs.existsSync(this.basePath)) {
      fs.mkdirSync(this.basePath, { recursive: true });
    }
  }

  private resolvePath(storageKey: string): string {
    // Sanitizar storageKey contra path traversal
    const safeKey = storageKey.replace(/\.\./g, '').replace(/[\\/]/g, '_');
    return path.join(this.basePath, safeKey);
  }

  async put(storageKey: string, data: Readable | Buffer): Promise<PutBlobResult> {
    const dest = this.resolvePath(storageKey);
    const dir = path.dirname(dest);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (Buffer.isBuffer(data)) {
      await fs.promises.writeFile(dest, data);
      return {
        storageKey,
        sizeBytes: data.length
      };
    }

    const writeStream = fs.createWriteStream(dest);
    await pipeline(data, writeStream);
    const stats = await fs.promises.stat(dest);
    return {
      storageKey,
      sizeBytes: stats.size
    };
  }

  async get(storageKey: string): Promise<Buffer> {
    const filePath = this.resolvePath(storageKey);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Blob no encontrado en almacenamiento: ${storageKey}`);
    }
    return fs.promises.readFile(filePath);
  }

  async exists(storageKey: string): Promise<boolean> {
    const filePath = this.resolvePath(storageKey);
    return fs.existsSync(filePath);
  }

  async delete(storageKey: string): Promise<void> {
    const filePath = this.resolvePath(storageKey);
    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
  }
}
