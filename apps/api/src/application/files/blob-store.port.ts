import type { Readable } from 'node:stream';

export interface PutBlobResult {
  storageKey: string;
  sizeBytes: number;
}

export interface BlobStore {
  /**
   * Guarda un stream de datos cifrados en el medio de almacenamiento subyacente.
   */
  put(storageKey: string, stream: Readable | Buffer): Promise<PutBlobResult>;

  /**
   * Obtiene un stream o buffer del blob almacenado.
   */
  get(storageKey: string): Promise<Buffer>;

  /**
   * Verifica la existencia de un blob.
   */
  exists(storageKey: string): Promise<boolean>;

  /**
   * Elimina un blob del almacenamiento.
   */
  delete(storageKey: string): Promise<void>;
}
