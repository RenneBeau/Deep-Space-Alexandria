export type Compression = "none" | "gzip";

export interface WorkMetadata {
  title: string;
  authors: string[];
  language: string | null;
  publication_date: string | null;
  topics: string[];
  description: string | null;
  source: string | null;
  format_disclosures: string[];
  media_type: string;
}

export interface BlobManifest {
  blob_id: string;
  content_hash: string;
  original_hash: string;
  merkle_root: string;
  stored_size: number;
  original_size: number;
  chunk_count: number;
  compression: Compression;
}

export interface MerkleStep {
  sibling: string;
  sibling_on_left: boolean;
}

export interface PreparedChunk {
  index: number;
  data: Uint8Array;
  proof: MerkleStep[];
}

export interface PreparedUpload {
  manifest: BlobManifest;
  chunks: PreparedChunk[];
}

export interface Work {
  id: number;
  publisher: string;
  manifest: BlobManifest;
  storage_work_id: number;
  metadata: WorkMetadata;
  previous_work_id: number | null;
  created_height: number;
  published_height: number | null;
  catalog_position: number | null;
  status: "uploading" | "ready" | "published";
}

export interface ContractQueryClient {
  query<T>(message: Record<string, unknown>): Promise<T>;
}

export interface ArchiveStats {
  work_count: number;
  published_count: number;
  blob_count: number;
  stored_bytes: number;
  max_chunk_bytes: number;
}

export interface CatalogSyncResult {
  added: number;
  publishedCount: number;
}
