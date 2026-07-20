use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Binary};
use cw_storage_plus::{Item, Map};

use crate::msg::{BlobManifest, WorkMetadata};

#[cw_serde]
pub struct Blob {
    pub manifest: BlobManifest,
    pub received_chunks: u32,
    pub received_bytes: u64,
    pub complete: bool,
}

#[cw_serde]
pub struct Work {
    pub id: u64,
    pub publisher: Addr,
    pub manifest: BlobManifest,
    pub storage_work_id: u64,
    pub metadata: WorkMetadata,
    pub previous_work_id: Option<u64>,
    pub created_height: u64,
    pub published_height: Option<u64>,
    pub catalog_position: Option<u64>,
}

pub const NEXT_WORK_ID: Item<u64> = Item::new("next_work_id");
pub const PUBLISHED_COUNT: Item<u64> = Item::new("published_count");
pub const BLOB_COUNT: Item<u64> = Item::new("blob_count");
pub const STORED_BYTES: Item<u64> = Item::new("stored_bytes");

pub const BLOBS: Map<u64, Blob> = Map::new("blobs");
pub const CHUNKS: Map<(u64, u32), Binary> = Map::new("chunks");
pub const COMPLETED_BLOBS: Map<&str, u64> = Map::new("completed_blobs");
pub const WORKS: Map<u64, Work> = Map::new("works");
pub const CATALOG: Map<u64, u64> = Map::new("catalog");
