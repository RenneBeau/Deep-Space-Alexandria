use cosmwasm_std::StdError;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("this prototype does not accept funds")]
    FundsNotAccepted,

    #[error("invalid SHA-256 digest")]
    InvalidDigest,

    #[error("invalid Merkle proof")]
    InvalidMerkleProof,

    #[error("invalid manifest: {reason}")]
    InvalidManifest { reason: String },

    #[error("chunk {index} is outside the manifest")]
    ChunkOutOfRange { index: u32 },

    #[error("chunk exceeds the contract maximum of {max} bytes")]
    ChunkTooLarge { max: usize },

    #[error("chunk {index} has already been stored")]
    DuplicateChunk { index: u32 },

    #[error("blob is already complete")]
    BlobComplete,

    #[error("blob manifest conflicts with existing content hash")]
    BlobConflict,

    #[error("work is already published")]
    WorkPublished,

    #[error("blob is not complete")]
    BlobIncomplete,

    #[error("only the original publisher may create a new version")]
    NotOriginalPublisher,
}
