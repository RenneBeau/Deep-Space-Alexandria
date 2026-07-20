use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::Binary;

#[cw_serde]
pub struct InstantiateMsg {}

#[cw_serde]
pub enum Compression {
    None,
    Gzip,
}

#[cw_serde]
pub struct WorkMetadata {
    pub title: String,
    pub authors: Vec<String>,
    pub language: Option<String>,
    pub publication_date: Option<String>,
    pub topics: Vec<String>,
    pub description: Option<String>,
    pub source: Option<String>,
    pub format_disclosures: Vec<String>,
    pub media_type: String,
}

#[cw_serde]
pub struct BlobManifest {
    pub blob_id: String,
    pub content_hash: String,
    pub original_hash: String,
    pub merkle_root: Binary,
    pub stored_size: u64,
    pub original_size: u64,
    pub chunk_count: u32,
    pub compression: Compression,
}

#[cw_serde]
pub struct MerkleStep {
    pub sibling: Binary,
    pub sibling_on_left: bool,
}

#[cw_serde]
pub enum ExecuteMsg {
    BeginUpload {
        manifest: BlobManifest,
        metadata: Box<WorkMetadata>,
        previous_work_id: Option<u64>,
    },
    StoreChunk {
        work_id: u64,
        index: u32,
        data: Binary,
        proof: Vec<MerkleStep>,
    },
    FinalizeWork {
        work_id: u64,
    },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(StatsResponse)]
    Stats {},
    #[returns(WorkResponse)]
    Work { work_id: u64 },
    #[returns(BlobResponse)]
    Blob { work_id: u64 },
    #[returns(ChunkResponse)]
    Chunk { work_id: u64, index: u32 },
    #[returns(ListWorksResponse)]
    ListWorks {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    #[returns(ListUploadsResponse)]
    ListUploads {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
}

#[cw_serde]
pub enum WorkStatus {
    Uploading,
    Ready,
    Published,
}

#[cw_serde]
pub struct WorkResponse {
    pub id: u64,
    pub publisher: String,
    pub manifest: BlobManifest,
    pub storage_work_id: u64,
    pub metadata: WorkMetadata,
    pub previous_work_id: Option<u64>,
    pub created_height: u64,
    pub published_height: Option<u64>,
    pub catalog_position: Option<u64>,
    pub status: WorkStatus,
}

#[cw_serde]
pub struct BlobResponse {
    pub storage_work_id: u64,
    pub manifest: BlobManifest,
    pub received_chunks: u32,
    pub received_bytes: u64,
    pub complete: bool,
}

#[cw_serde]
pub struct ChunkResponse {
    pub storage_work_id: u64,
    pub index: u32,
    pub data: Binary,
}

#[cw_serde]
pub struct ListWorksResponse {
    pub works: Vec<WorkResponse>,
}

#[cw_serde]
pub struct ListUploadsResponse {
    pub works: Vec<WorkResponse>,
}

#[cw_serde]
pub struct StatsResponse {
    pub work_count: u64,
    pub published_count: u64,
    pub blob_count: u64,
    pub stored_bytes: u64,
    pub max_chunk_bytes: u32,
}
