import { sha256 } from "@noble/hashes/sha2.js";

import type {
  BlobManifest,
  ArchiveStats,
  CatalogSyncResult,
  ContractQueryClient,
  MerkleStep,
  PreparedChunk,
  PreparedUpload,
  Work,
  WorkMetadata,
} from "./types.js";

export const TARGET_CHUNK_BYTES = 250_000;
export const CONTRACT_MAX_CHUNK_BYTES = 256 * 1024;
export const COLUMBUS_5_LCD = "https://terra-classic-lcd.publicnode.com";
export const COLUMBUS_5_ARCHIVE_CONTRACT =
  "terra1dyw4fkerm7lp2537lpg5tcwtk58q5m6lwnp0dc0xrrgk8kl44wcs3k3dtg";

const concat = (...arrays: Uint8Array[]): Uint8Array => {
  const output = new Uint8Array(arrays.reduce((total, item) => total + item.length, 0));
  let offset = 0;
  for (const item of arrays) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
};

const uint32 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
};

const leafHash = (index: number, data: Uint8Array): Uint8Array =>
  sha256(concat(Uint8Array.of(0), uint32(index), data));

const nodeHash = (left: Uint8Array, right: Uint8Array): Uint8Array =>
  sha256(concat(Uint8Array.of(1), left, right));

const toHex = (data: Uint8Array): string =>
  Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");

const toBase64 = (data: Uint8Array): string => {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const utf8ToBase64 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export class LcdContractQueryClient implements ContractQueryClient {
  readonly lcdUrl: string;
  readonly contractAddress: string;
  readonly fetchImpl: typeof fetch;

  constructor(
    contractAddress: string,
    lcdUrl = COLUMBUS_5_LCD,
    fetchImpl?: typeof fetch,
  ) {
    this.contractAddress = contractAddress;
    this.lcdUrl = lcdUrl.replace(/\/$/, "");
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async query<T>(message: Record<string, unknown>): Promise<T> {
    const encoded = encodeURIComponent(utf8ToBase64(JSON.stringify(message)));
    const url = `${this.lcdUrl}/cosmwasm/wasm/v1/contract/${this.contractAddress}/smart/${encoded}`;
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { cache: "no-store" });
      } catch (queryError) {
        lastError = queryError;
        if (attempt === 4) throw queryError;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
        continue;
      }
      if (response.ok) {
        const envelope = (await response.json()) as { data?: T };
        if (envelope.data === undefined) throw new Error("LCD response did not contain data");
        return envelope.data;
      }
      const error = new Error(`LCD query failed with HTTP ${response.status}: ${await response.text()}`);
      if (response.status < 500 || attempt === 4) throw error;
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

export const createColumbus5ArchiveClient = (): LcdContractQueryClient =>
  new LcdContractQueryClient(COLUMBUS_5_ARCHIVE_CONTRACT);

export function prepareUpload(
  bytes: Uint8Array,
  chunkBytes = TARGET_CHUNK_BYTES,
): PreparedUpload {
  if (bytes.length === 0) throw new Error("empty files are not supported");
  if (chunkBytes <= 0 || chunkBytes > CONTRACT_MAX_CHUNK_BYTES) {
    throw new Error(`chunkBytes must be between 1 and ${CONTRACT_MAX_CHUNK_BYTES}`);
  }

  const rawChunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    rawChunks.push(bytes.slice(offset, Math.min(offset + chunkBytes, bytes.length)));
  }

  const levels: Uint8Array[][] = [rawChunks.map((chunk, index) => leafHash(index, chunk))];
  while (levels.at(-1)!.length > 1) {
    const previous = levels.at(-1)!;
    const next: Uint8Array[] = [];
    for (let index = 0; index < previous.length; index += 2) {
      next.push(nodeHash(previous[index], previous[index + 1] ?? previous[index]));
    }
    levels.push(next);
  }

  const chunks: PreparedChunk[] = rawChunks.map((data, index) => {
    const proof: MerkleStep[] = [];
    let position = index;
    for (let level = 0; level < levels.length - 1; level += 1) {
      const nodes = levels[level];
      const siblingPosition = position % 2 === 0 ? position + 1 : position - 1;
      proof.push({
        sibling: toBase64(nodes[siblingPosition] ?? nodes[position]),
        sibling_on_left: position % 2 === 1,
      });
      position = Math.floor(position / 2);
    }
    return { index, data, proof };
  });

  const contentHash = toHex(sha256(bytes));
  const merkleRoot = levels.at(-1)![0];
  const manifest: BlobManifest = {
    blob_id: toHex(merkleRoot),
    content_hash: contentHash,
    original_hash: contentHash,
    merkle_root: toBase64(merkleRoot),
    stored_size: bytes.length,
    original_size: bytes.length,
    chunk_count: chunks.length,
    compression: "none",
  };
  return { manifest, chunks };
}

export function beginUploadMessage(
  upload: PreparedUpload,
  metadata: WorkMetadata,
  previousWorkId: number | null = null,
): Record<string, unknown> {
  return {
    begin_upload: {
      manifest: upload.manifest,
      metadata,
      previous_work_id: previousWorkId,
    },
  };
}

export function storeChunkMessage(
  workId: number,
  chunk: PreparedChunk,
): Record<string, unknown> {
  return {
    store_chunk: {
      work_id: workId,
      index: chunk.index,
      data: toBase64(chunk.data),
      proof: chunk.proof,
    },
  };
}

export function finalizeWorkMessage(workId: number): Record<string, unknown> {
  return { finalize_work: { work_id: workId } };
}

export async function reconstructWork(
  client: ContractQueryClient,
  work: Work,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (let index = 0; index < work.manifest.chunk_count; index += 1) {
    const response = await client.query<{ data: string }>({
      chunk: { work_id: work.id, index },
    });
    chunks.push(fromBase64(response.data));
  }
  const bytes = concat(...chunks);
  if (bytes.length !== work.manifest.stored_size) {
    throw new Error("reconstructed size does not match the manifest");
  }
  if (toHex(sha256(bytes)) !== work.manifest.content_hash) {
    throw new Error("reconstructed SHA-256 does not match the manifest");
  }
  return bytes;
}

export class LocalCatalogIndex {
  readonly works: Work[];

  private constructor(works: Work[]) {
    this.works = works;
  }

  static fromWorks(works: Work[]): LocalCatalogIndex {
    return new LocalCatalogIndex([...works].sort((left, right) => {
      return (left.catalog_position ?? 0) - (right.catalog_position ?? 0);
    }));
  }

  static async build(client: ContractQueryClient, pageSize = 100): Promise<LocalCatalogIndex> {
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new Error("pageSize must be a positive integer");
    }
    pageSize = Math.min(pageSize, 100);
    const works: Work[] = [];
    let startAfter: number | null = null;
    for (;;) {
      const page: { works: Work[] } = await client.query<{ works: Work[] }>({
        list_works: { start_after: startAfter, limit: pageSize },
      });
      works.push(...page.works);
      if (page.works.length < pageSize) break;
      const cursor = page.works.at(-1)!.catalog_position;
      if (cursor === null) throw new Error("published work is missing its catalog position");
      startAfter = cursor;
    }
    return new LocalCatalogIndex(works);
  }

  search(input: string): Work[] {
    const terms = input.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return this.works;
    return this.works.filter((work) => {
      const text = [
        work.metadata.title,
        ...work.metadata.authors,
        ...work.metadata.topics,
        work.metadata.description ?? "",
        work.metadata.source ?? "",
      ]
        .join(" ")
        .toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }
}

export interface CatalogStorage {
  loadWorks(): Promise<Work[]>;
  saveWorks(works: Work[]): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryCatalogStorage implements CatalogStorage {
  private works: Work[];

  constructor(works: Work[] = []) {
    this.works = [...works];
  }

  async loadWorks(): Promise<Work[]> {
    return [...this.works];
  }

  async saveWorks(works: Work[]): Promise<void> {
    const merged = new Map(this.works.map((work) => [work.id, work]));
    for (const work of works) merged.set(work.id, work);
    this.works = [...merged.values()];
  }

  async clear(): Promise<void> {
    this.works = [];
  }
}

export class IndexedDbCatalogStorage implements CatalogStorage {
  readonly databaseName: string;

  constructor(databaseName = `alexandria-${COLUMBUS_5_ARCHIVE_CONTRACT}`) {
    this.databaseName = databaseName;
  }

  async loadWorks(): Promise<Work[]> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("works", "readonly").objectStore("works").getAll();
      request.onsuccess = () => resolve(request.result as Work[]);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB read failed"));
    });
  }

  async saveWorks(works: Work[]): Promise<void> {
    if (works.length === 0) return;
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction("works", "readwrite");
      const store = transaction.objectStore("works");
      for (const work of works) store.put(work);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB write failed"));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB write aborted"));
    });
  }

  async clear(): Promise<void> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("works", "readwrite").objectStore("works").clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("IndexedDB clear failed"));
    });
  }

  private open(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("IndexedDB is unavailable in this environment"));
    }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("works")) {
          request.result.createObjectStore("works", { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    });
  }
}

export class PersistentCatalogIndex {
  private index: LocalCatalogIndex;

  private constructor(
    readonly client: ContractQueryClient,
    readonly storage: CatalogStorage,
    works: Work[],
  ) {
    this.index = LocalCatalogIndex.fromWorks(works);
  }

  static async open(
    client: ContractQueryClient,
    storage: CatalogStorage = new IndexedDbCatalogStorage(),
  ): Promise<PersistentCatalogIndex> {
    return new PersistentCatalogIndex(client, storage, await storage.loadWorks());
  }

  get works(): readonly Work[] {
    return this.index.works;
  }

  search(input: string): Work[] {
    return this.index.search(input);
  }

  async sync(): Promise<CatalogSyncResult> {
    const stats = await this.client.query<ArchiveStats>({ stats: {} });
    let current = [...this.index.works];
    if (current.length > stats.published_count) {
      await this.storage.clear();
      current = [];
    }

    let cursor = current.at(-1)?.catalog_position ?? null;
    const additions: Work[] = [];
    while ((cursor ?? 0) < stats.published_count) {
      const page = await this.client.query<{ works: Work[] }>({
        list_works: { start_after: cursor, limit: 100 },
      });
      if (page.works.length === 0) {
        throw new Error("contract catalog ended before published_count");
      }
      additions.push(...page.works);
      const nextCursor = page.works.at(-1)?.catalog_position;
      if (nextCursor === null || nextCursor === undefined || nextCursor === cursor) {
        throw new Error("contract catalog returned an invalid cursor");
      }
      cursor = nextCursor;
    }

    if (additions.length > 0) {
      await this.storage.saveWorks(additions);
      const merged = new Map(current.map((work) => [work.id, work]));
      for (const work of additions) merged.set(work.id, work);
      this.index = LocalCatalogIndex.fromWorks([...merged.values()]);
    }
    return { added: additions.length, publishedCount: stats.published_count };
  }
}
