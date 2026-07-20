use cosmwasm_std::{
    entry_point, to_json_binary, Binary, Deps, DepsMut, Env, MessageInfo, Order, Response,
    StdResult,
};
use cw2::set_contract_version;
use cw_storage_plus::Bound;
use sha2::{Digest, Sha256};

use crate::error::ContractError;
use crate::msg::{
    BlobManifest, BlobResponse, ChunkResponse, Compression, ExecuteMsg, InstantiateMsg,
    ListUploadsResponse, ListWorksResponse, MerkleStep, QueryMsg, StatsResponse, WorkMetadata,
    WorkResponse, WorkStatus,
};
use crate::state::{
    Blob, Work, BLOBS, BLOB_COUNT, CATALOG, CHUNKS, COMPLETED_BLOBS, NEXT_WORK_ID, PUBLISHED_COUNT,
    STORED_BYTES, WORKS,
};

const CONTRACT_NAME: &str = "crates.io:alexandria-archive";
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
const DEFAULT_LIMIT: u32 = 30;
const MAX_LIMIT: u32 = 100;
const MAX_PROOF_STEPS: usize = 32;

#[entry_point]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    _msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    ensure_no_funds(&info)?;
    set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    NEXT_WORK_ID.save(deps.storage, &1)?;
    PUBLISHED_COUNT.save(deps.storage, &0)?;
    BLOB_COUNT.save(deps.storage, &0)?;
    STORED_BYTES.save(deps.storage, &0)?;
    Ok(Response::new().add_attribute("action", "instantiate"))
}

#[entry_point]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    ensure_no_funds(&info)?;
    match msg {
        ExecuteMsg::BeginUpload {
            manifest,
            metadata,
            previous_work_id,
        } => begin_upload(deps, env, info, manifest, *metadata, previous_work_id),
        ExecuteMsg::StoreChunk {
            work_id,
            index,
            data,
            proof,
        } => store_chunk(deps, work_id, index, data, proof),
        ExecuteMsg::FinalizeWork { work_id } => finalize_work(deps, env, work_id),
    }
}

fn begin_upload(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    mut manifest: BlobManifest,
    metadata: WorkMetadata,
    previous_work_id: Option<u64>,
) -> Result<Response, ContractError> {
    validate_manifest(&manifest)?;
    validate_metadata(&metadata)?;
    manifest.blob_id.make_ascii_lowercase();
    manifest.content_hash.make_ascii_lowercase();
    manifest.original_hash.make_ascii_lowercase();

    if let Some(previous_id) = previous_work_id {
        let previous = WORKS.load(deps.storage, previous_id)?;
        if previous.publisher != info.sender {
            return Err(ContractError::NotOriginalPublisher);
        }
        if previous.published_height.is_none() {
            return Err(ContractError::InvalidManifest {
                reason: "previous work must be published".to_string(),
            });
        }
    }

    let work_id = NEXT_WORK_ID.load(deps.storage)?;
    NEXT_WORK_ID.save(deps.storage, &(work_id + 1))?;
    let existing_storage_work_id = COMPLETED_BLOBS.may_load(deps.storage, &manifest.blob_id)?;
    let storage_work_id = existing_storage_work_id.unwrap_or(work_id);
    if let Some(existing_id) = existing_storage_work_id {
        let existing = BLOBS.load(deps.storage, existing_id)?;
        if !same_storage_manifest(&existing.manifest, &manifest) {
            return Err(ContractError::BlobConflict);
        }
    } else {
        BLOBS.save(
            deps.storage,
            work_id,
            &Blob {
                manifest: manifest.clone(),
                received_chunks: 0,
                received_bytes: 0,
                complete: false,
            },
        )?;
        BLOB_COUNT.update(deps.storage, |count| -> StdResult<_> { Ok(count + 1) })?;
    }
    WORKS.save(
        deps.storage,
        work_id,
        &Work {
            id: work_id,
            publisher: info.sender.clone(),
            manifest: manifest.clone(),
            storage_work_id,
            metadata,
            previous_work_id,
            created_height: env.block.height,
            published_height: None,
            catalog_position: None,
        },
    )?;

    let mut response = Response::new()
        .add_attribute("action", "begin_upload")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("blob_id", manifest.blob_id)
        .add_attribute(
            "deduplicated",
            existing_storage_work_id.is_some().to_string(),
        );

    if existing_storage_work_id.is_some() {
        publish_work(deps, env, work_id)?;
        response = response.add_attribute("published", "true");
    }

    Ok(response)
}

fn store_chunk(
    deps: DepsMut,
    work_id: u64,
    index: u32,
    data: Binary,
    proof: Vec<MerkleStep>,
) -> Result<Response, ContractError> {
    let work = WORKS.load(deps.storage, work_id)?;
    if work.storage_work_id != work_id {
        return Err(ContractError::BlobComplete);
    }
    let mut blob = BLOBS.load(deps.storage, work_id)?;
    if blob.complete {
        return Err(ContractError::BlobComplete);
    }
    if index >= blob.manifest.chunk_count {
        return Err(ContractError::ChunkOutOfRange { index });
    }
    if data.len() > MAX_CHUNK_BYTES {
        return Err(ContractError::ChunkTooLarge {
            max: MAX_CHUNK_BYTES,
        });
    }
    if data.is_empty() {
        return Err(ContractError::InvalidManifest {
            reason: "chunks must not be empty".to_string(),
        });
    }
    if CHUNKS.has(deps.storage, (work_id, index)) {
        return Err(ContractError::DuplicateChunk { index });
    }
    if !verify_merkle_proof(
        index,
        blob.manifest.chunk_count,
        &data,
        &proof,
        &blob.manifest.merkle_root,
    ) {
        return Err(ContractError::InvalidMerkleProof);
    }

    let new_bytes = blob
        .received_bytes
        .checked_add(data.len() as u64)
        .ok_or_else(|| ContractError::InvalidManifest {
            reason: "received byte count overflow".to_string(),
        })?;
    if new_bytes > blob.manifest.stored_size {
        return Err(ContractError::InvalidManifest {
            reason: "received bytes exceed declared stored size".to_string(),
        });
    }

    CHUNKS.save(deps.storage, (work_id, index), &data)?;
    blob.received_chunks += 1;
    blob.received_bytes = new_bytes;
    if blob.received_chunks == blob.manifest.chunk_count {
        if blob.received_bytes != blob.manifest.stored_size {
            return Err(ContractError::InvalidManifest {
                reason: "completed chunks do not match declared stored size".to_string(),
            });
        }
        blob.complete = true;
        if !COMPLETED_BLOBS.has(deps.storage, &blob.manifest.blob_id) {
            COMPLETED_BLOBS.save(deps.storage, &blob.manifest.blob_id, &work_id)?;
        }
    }
    BLOBS.save(deps.storage, work_id, &blob)?;
    STORED_BYTES.update(deps.storage, |total| -> StdResult<_> {
        Ok(total + data.len() as u64)
    })?;

    Ok(Response::new()
        .add_attribute("action", "store_chunk")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("blob_id", blob.manifest.blob_id.clone())
        .add_attribute("chunk_index", index.to_string())
        .add_attribute("received_chunks", blob.received_chunks.to_string())
        .add_attribute("complete", blob.complete.to_string()))
}

fn finalize_work(deps: DepsMut, env: Env, work_id: u64) -> Result<Response, ContractError> {
    let work = WORKS.load(deps.storage, work_id)?;
    if work.published_height.is_some() {
        return Err(ContractError::WorkPublished);
    }
    let blob = BLOBS.load(deps.storage, work.storage_work_id)?;
    if !blob.complete {
        return Err(ContractError::BlobIncomplete);
    }
    publish_work(deps, env, work_id)?;
    Ok(Response::new()
        .add_attribute("action", "finalize_work")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("blob_id", work.manifest.blob_id))
}

fn publish_work(deps: DepsMut, env: Env, work_id: u64) -> Result<(), ContractError> {
    let position = PUBLISHED_COUNT.load(deps.storage)? + 1;
    WORKS.update(deps.storage, work_id, |work| -> Result<_, ContractError> {
        let mut work = work.ok_or_else(|| cosmwasm_std::StdError::msg("work not found"))?;
        if work.published_height.is_some() {
            return Err(ContractError::WorkPublished);
        }
        work.published_height = Some(env.block.height);
        work.catalog_position = Some(position);
        Ok(work)
    })?;
    CATALOG.save(deps.storage, position, &work_id)?;
    PUBLISHED_COUNT.save(deps.storage, &position)?;
    Ok(())
}

#[entry_point]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::Stats {} => to_json_binary(&query_stats(deps)?),
        QueryMsg::Work { work_id } => to_json_binary(&query_work(deps, work_id)?),
        QueryMsg::Blob { work_id } => to_json_binary(&query_blob(deps, work_id)?),
        QueryMsg::Chunk { work_id, index } => to_json_binary(&query_chunk(deps, work_id, index)?),
        QueryMsg::ListWorks { start_after, limit } => {
            to_json_binary(&query_list_works(deps, start_after, limit)?)
        }
        QueryMsg::ListUploads { start_after, limit } => {
            to_json_binary(&query_list_uploads(deps, start_after, limit)?)
        }
    }
}

fn query_stats(deps: Deps) -> StdResult<StatsResponse> {
    Ok(StatsResponse {
        work_count: NEXT_WORK_ID.load(deps.storage)? - 1,
        published_count: PUBLISHED_COUNT.load(deps.storage)?,
        blob_count: BLOB_COUNT.load(deps.storage)?,
        stored_bytes: STORED_BYTES.load(deps.storage)?,
        max_chunk_bytes: MAX_CHUNK_BYTES as u32,
    })
}

fn query_work(deps: Deps, work_id: u64) -> StdResult<WorkResponse> {
    let work = WORKS.load(deps.storage, work_id)?;
    work_response(deps, work)
}

fn query_blob(deps: Deps, work_id: u64) -> StdResult<BlobResponse> {
    let work = WORKS.load(deps.storage, work_id)?;
    let blob = BLOBS.load(deps.storage, work.storage_work_id)?;
    Ok(BlobResponse {
        storage_work_id: work.storage_work_id,
        manifest: blob.manifest,
        received_chunks: blob.received_chunks,
        received_bytes: blob.received_bytes,
        complete: blob.complete,
    })
}

fn query_chunk(deps: Deps, work_id: u64, index: u32) -> StdResult<ChunkResponse> {
    let work = WORKS.load(deps.storage, work_id)?;
    Ok(ChunkResponse {
        data: CHUNKS.load(deps.storage, (work.storage_work_id, index))?,
        storage_work_id: work.storage_work_id,
        index,
    })
}

fn query_list_works(
    deps: Deps,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<ListWorksResponse> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT) as usize;
    let start = start_after.map(Bound::exclusive);
    let works = CATALOG
        .range(deps.storage, start, None, Order::Ascending)
        .take(limit)
        .map(|item| {
            let (_, work_id) = item?;
            let work = WORKS.load(deps.storage, work_id)?;
            work_response(deps, work)
        })
        .collect::<StdResult<Vec<_>>>()?;
    Ok(ListWorksResponse { works })
}

fn query_list_uploads(
    deps: Deps,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<ListUploadsResponse> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT) as usize;
    let start = start_after.map(Bound::exclusive);
    let works = WORKS
        .range(deps.storage, start, None, Order::Ascending)
        .take(limit)
        .map(|item| {
            let (_, work) = item?;
            work_response(deps, work)
        })
        .collect::<StdResult<Vec<_>>>()?;
    Ok(ListUploadsResponse { works })
}

fn work_response(deps: Deps, work: Work) -> StdResult<WorkResponse> {
    let blob = BLOBS.load(deps.storage, work.storage_work_id)?;
    let status = if work.published_height.is_some() {
        WorkStatus::Published
    } else if blob.complete {
        WorkStatus::Ready
    } else {
        WorkStatus::Uploading
    };
    Ok(WorkResponse {
        id: work.id,
        publisher: work.publisher.into_string(),
        manifest: work.manifest,
        storage_work_id: work.storage_work_id,
        metadata: work.metadata,
        previous_work_id: work.previous_work_id,
        created_height: work.created_height,
        published_height: work.published_height,
        catalog_position: work.catalog_position,
        status,
    })
}

fn same_storage_manifest(left: &BlobManifest, right: &BlobManifest) -> bool {
    left.blob_id == right.blob_id
        && left.merkle_root == right.merkle_root
        && left.stored_size == right.stored_size
        && left.chunk_count == right.chunk_count
        && left.compression == right.compression
}

fn validate_manifest(manifest: &BlobManifest) -> Result<(), ContractError> {
    validate_hex_digest(&manifest.blob_id)?;
    validate_hex_digest(&manifest.content_hash)?;
    validate_hex_digest(&manifest.original_hash)?;
    if manifest.merkle_root.len() != 32 {
        return Err(ContractError::InvalidDigest);
    }
    if manifest.blob_id.to_ascii_lowercase()
        != cosmwasm_std::HexBinary::from(manifest.merkle_root.to_vec()).to_hex()
    {
        return Err(ContractError::InvalidManifest {
            reason: "blob_id must equal the Merkle root".to_string(),
        });
    }
    if manifest.chunk_count == 0 {
        return Err(ContractError::InvalidManifest {
            reason: "chunk_count must be positive".to_string(),
        });
    }
    if manifest.stored_size == 0 {
        return Err(ContractError::InvalidManifest {
            reason: "stored_size must be positive".to_string(),
        });
    }
    if manifest.stored_size > manifest.chunk_count as u64 * MAX_CHUNK_BYTES as u64 {
        return Err(ContractError::InvalidManifest {
            reason: "stored_size exceeds chunk capacity".to_string(),
        });
    }
    if manifest.stored_size < manifest.chunk_count as u64 {
        return Err(ContractError::InvalidManifest {
            reason: "every declared chunk must contain at least one byte".to_string(),
        });
    }
    if matches!(manifest.compression, Compression::Gzip) {
        return Err(ContractError::InvalidManifest {
            reason: "gzip is deferred until original-byte verification is implemented".to_string(),
        });
    }
    if matches!(manifest.compression, Compression::None)
        && (manifest.content_hash != manifest.original_hash
            || manifest.stored_size != manifest.original_size)
    {
        return Err(ContractError::InvalidManifest {
            reason: "uncompressed original and stored values must match".to_string(),
        });
    }
    Ok(())
}

fn validate_metadata(metadata: &WorkMetadata) -> Result<(), ContractError> {
    if metadata.title.trim().is_empty() || metadata.title.len() > 512 {
        return Err(ContractError::InvalidManifest {
            reason: "title must contain 1 to 512 bytes".to_string(),
        });
    }
    if metadata.media_type.trim().is_empty() || metadata.media_type.len() > 128 {
        return Err(ContractError::InvalidManifest {
            reason: "media_type must contain 1 to 128 bytes".to_string(),
        });
    }
    if metadata.authors.len() > 64
        || metadata.topics.len() > 64
        || metadata.format_disclosures.len() > 64
    {
        return Err(ContractError::InvalidManifest {
            reason: "metadata list exceeds 64 entries".to_string(),
        });
    }
    for value in metadata
        .authors
        .iter()
        .chain(metadata.topics.iter())
        .chain(metadata.format_disclosures.iter())
    {
        if value.len() > 512 {
            return Err(ContractError::InvalidManifest {
                reason: "metadata list entries must not exceed 512 bytes".to_string(),
            });
        }
    }
    for value in [&metadata.language, &metadata.publication_date] {
        if value.as_ref().is_some_and(|value| value.len() > 128) {
            return Err(ContractError::InvalidManifest {
                reason: "language and publication date must not exceed 128 bytes".to_string(),
            });
        }
    }
    for value in [&metadata.description, &metadata.source] {
        if value.as_ref().is_some_and(|value| value.len() > 4096) {
            return Err(ContractError::InvalidManifest {
                reason: "description and source must not exceed 4096 bytes".to_string(),
            });
        }
    }
    if cosmwasm_std::to_json_vec(metadata)?.len() > 16 * 1024 {
        return Err(ContractError::InvalidManifest {
            reason: "serialized metadata must not exceed 16 KiB".to_string(),
        });
    }
    Ok(())
}

fn validate_hex_digest(value: &str) -> Result<(), ContractError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ContractError::InvalidDigest);
    }
    Ok(())
}

fn verify_merkle_proof(
    index: u32,
    chunk_count: u32,
    data: &Binary,
    proof: &[MerkleStep],
    root: &Binary,
) -> bool {
    if proof.len() > MAX_PROOF_STEPS || index >= chunk_count {
        return false;
    }
    let mut leaf = Sha256::new();
    leaf.update([0]);
    leaf.update(index.to_be_bytes());
    leaf.update(data.as_slice());
    let mut current: [u8; 32] = leaf.finalize().into();

    let mut position = index;
    let mut node_count = chunk_count;
    for step in proof {
        if node_count <= 1 || step.sibling_on_left != (position % 2 == 1) {
            return false;
        }
        if step.sibling.len() != 32 {
            return false;
        }
        if position & 1 == 0
            && position + 1 >= node_count
            && step.sibling.as_slice() != current.as_slice()
        {
            return false;
        }
        let mut node = Sha256::new();
        node.update([1]);
        if step.sibling_on_left {
            node.update(step.sibling.as_slice());
            node.update(current);
        } else {
            node.update(current);
            node.update(step.sibling.as_slice());
        }
        current = node.finalize().into();
        position /= 2;
        node_count = node_count.div_ceil(2);
    }
    node_count == 1 && current.as_slice() == root.as_slice()
}

fn ensure_no_funds(info: &MessageInfo) -> Result<(), ContractError> {
    if info.funds.is_empty() {
        Ok(())
    } else {
        Err(ContractError::FundsNotAccepted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cosmwasm_std::testing::{message_info, mock_dependencies, mock_env};
    use cosmwasm_std::{Addr, HexBinary};

    fn hash_leaf(index: u32, data: &[u8]) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update([0]);
        hash.update(index.to_be_bytes());
        hash.update(data);
        hash.finalize().into()
    }

    fn hash_node(left: [u8; 32], right: [u8; 32]) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update([1]);
        hash.update(left);
        hash.update(right);
        hash.finalize().into()
    }

    fn metadata(title: &str) -> WorkMetadata {
        WorkMetadata {
            title: title.to_string(),
            authors: vec!["Hypatia".to_string()],
            language: Some("en".to_string()),
            publication_date: None,
            topics: vec!["astronomy".to_string()],
            description: None,
            source: None,
            format_disclosures: vec![],
            media_type: "text/plain".to_string(),
        }
    }

    #[test]
    fn uploads_verifies_and_indexes_a_work() {
        let mut deps = mock_dependencies();
        let env = mock_env();
        let publisher = message_info(&Addr::unchecked("publisher"), &[]);
        instantiate(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            InstantiateMsg {},
        )
        .unwrap();

        let chunks = [b"Deep Space ".as_slice(), b"Alexandria".as_slice()];
        let left = hash_leaf(0, chunks[0]);
        let right = hash_leaf(1, chunks[1]);
        let root = hash_node(left, right);
        let bytes = chunks.concat();
        let content_hash = HexBinary::from(Sha256::digest(&bytes).to_vec()).to_hex();
        let manifest = BlobManifest {
            blob_id: HexBinary::from(root.to_vec()).to_hex(),
            content_hash: content_hash.clone(),
            original_hash: content_hash.clone(),
            merkle_root: Binary::from(root),
            stored_size: bytes.len() as u64,
            original_size: bytes.len() as u64,
            chunk_count: 2,
            compression: Compression::None,
        };

        begin_upload(
            deps.as_mut(),
            env.clone(),
            publisher,
            manifest.clone(),
            metadata("A test archive"),
            None,
        )
        .unwrap();

        store_chunk(
            deps.as_mut(),
            1,
            1,
            Binary::from(chunks[1]),
            vec![MerkleStep {
                sibling: Binary::from(left),
                sibling_on_left: true,
            }],
        )
        .unwrap();
        store_chunk(
            deps.as_mut(),
            1,
            0,
            Binary::from(chunks[0]),
            vec![MerkleStep {
                sibling: Binary::from(right),
                sibling_on_left: false,
            }],
        )
        .unwrap();

        let ready = query_work(deps.as_ref(), 1).unwrap();
        assert_eq!(ready.status, WorkStatus::Ready);
        finalize_work(deps.as_mut(), env, 1).unwrap();

        let catalog = query_list_works(deps.as_ref(), None, None).unwrap();
        assert_eq!(catalog.works.len(), 1);
        assert_eq!(catalog.works[0].metadata.title, "A test archive");
        assert_eq!(catalog.works[0].status, WorkStatus::Published);
    }

    #[test]
    fn rejects_an_invalid_chunk_proof() {
        let mut deps = mock_dependencies();
        let env = mock_env();
        let publisher = message_info(&Addr::unchecked("publisher"), &[]);
        instantiate(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            InstantiateMsg {},
        )
        .unwrap();
        let data = b"authentic bytes";
        let digest = HexBinary::from(Sha256::digest(data).to_vec()).to_hex();
        begin_upload(
            deps.as_mut(),
            env,
            publisher,
            BlobManifest {
                blob_id: HexBinary::from(hash_leaf(0, data).to_vec()).to_hex(),
                content_hash: digest.clone(),
                original_hash: digest.clone(),
                merkle_root: Binary::from(hash_leaf(0, data)),
                stored_size: data.len() as u64,
                original_size: data.len() as u64,
                chunk_count: 1,
                compression: Compression::None,
            },
            metadata("Proof test"),
            None,
        )
        .unwrap();

        let error = store_chunk(
            deps.as_mut(),
            1,
            0,
            Binary::from(b"counterfeit".as_slice()),
            vec![],
        )
        .unwrap_err();
        assert!(matches!(error, ContractError::InvalidMerkleProof));
    }

    #[test]
    fn reuses_completed_bytes_for_a_new_edition() {
        let mut deps = mock_dependencies();
        let env = mock_env();
        let publisher = message_info(&Addr::unchecked("publisher"), &[]);
        instantiate(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            InstantiateMsg {},
        )
        .unwrap();
        let data = b"one stored blob";
        let digest = HexBinary::from(Sha256::digest(data).to_vec()).to_hex();
        let manifest = BlobManifest {
            blob_id: HexBinary::from(hash_leaf(0, data).to_vec()).to_hex(),
            content_hash: digest.clone(),
            original_hash: digest.clone(),
            merkle_root: Binary::from(hash_leaf(0, data)),
            stored_size: data.len() as u64,
            original_size: data.len() as u64,
            chunk_count: 1,
            compression: Compression::None,
        };
        begin_upload(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            manifest.clone(),
            metadata("First edition"),
            None,
        )
        .unwrap();
        store_chunk(deps.as_mut(), 1, 0, Binary::from(data.as_slice()), vec![]).unwrap();
        finalize_work(deps.as_mut(), env.clone(), 1).unwrap();

        begin_upload(
            deps.as_mut(),
            env,
            publisher,
            manifest,
            metadata("Second catalog record"),
            Some(1),
        )
        .unwrap();

        let stats = query_stats(deps.as_ref()).unwrap();
        assert_eq!(stats.work_count, 2);
        assert_eq!(stats.published_count, 2);
        assert_eq!(stats.blob_count, 1);
        assert_eq!(stats.stored_bytes, data.len() as u64);
        let catalog = query_list_works(deps.as_ref(), Some(1), None).unwrap();
        assert_eq!(catalog.works.len(), 1);
        assert_eq!(catalog.works[0].id, 2);
    }

    #[test]
    fn catalog_cursor_tracks_publication_order() {
        let mut deps = mock_dependencies();
        let env = mock_env();
        let publisher = message_info(&Addr::unchecked("publisher"), &[]);
        instantiate(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            InstantiateMsg {},
        )
        .unwrap();

        let first_data = b"started first";
        let first_digest = HexBinary::from(Sha256::digest(first_data).to_vec()).to_hex();
        let first_manifest = BlobManifest {
            blob_id: HexBinary::from(hash_leaf(0, first_data).to_vec()).to_hex(),
            content_hash: first_digest.clone(),
            original_hash: first_digest,
            merkle_root: Binary::from(hash_leaf(0, first_data)),
            stored_size: first_data.len() as u64,
            original_size: first_data.len() as u64,
            chunk_count: 1,
            compression: Compression::None,
        };
        begin_upload(
            deps.as_mut(),
            env.clone(),
            publisher.clone(),
            first_manifest,
            metadata("First started"),
            None,
        )
        .unwrap();

        let second_data = b"finished first";
        let second_digest = HexBinary::from(Sha256::digest(second_data).to_vec()).to_hex();
        let second_manifest = BlobManifest {
            blob_id: HexBinary::from(hash_leaf(0, second_data).to_vec()).to_hex(),
            content_hash: second_digest.clone(),
            original_hash: second_digest,
            merkle_root: Binary::from(hash_leaf(0, second_data)),
            stored_size: second_data.len() as u64,
            original_size: second_data.len() as u64,
            chunk_count: 1,
            compression: Compression::None,
        };
        begin_upload(
            deps.as_mut(),
            env.clone(),
            publisher,
            second_manifest,
            metadata("Second started"),
            None,
        )
        .unwrap();
        store_chunk(
            deps.as_mut(),
            2,
            0,
            Binary::from(second_data.as_slice()),
            vec![],
        )
        .unwrap();
        finalize_work(deps.as_mut(), env.clone(), 2).unwrap();
        let first_page = query_list_works(deps.as_ref(), None, Some(1)).unwrap();
        assert_eq!(first_page.works[0].id, 2);
        assert_eq!(first_page.works[0].catalog_position, Some(1));

        store_chunk(
            deps.as_mut(),
            1,
            0,
            Binary::from(first_data.as_slice()),
            vec![],
        )
        .unwrap();
        finalize_work(deps.as_mut(), env, 1).unwrap();
        let next_page = query_list_works(deps.as_ref(), Some(1), Some(1)).unwrap();
        assert_eq!(next_page.works[0].id, 1);
        assert_eq!(next_page.works[0].catalog_position, Some(2));
    }
}
