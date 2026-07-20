use cosmwasm_std::StdError;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("this contract does not accept funds")]
    FundsNotAccepted,

    #[error("only the contract administrator may update the default root")]
    NotAdmin,

    #[error("only the archive work publisher may declare labels")]
    NotWorkPublisher,

    #[error("the archive work must be published before trust statements are recorded")]
    WorkNotPublished,

    #[error("invalid label: use 1 to 64 lowercase letters, numbers, or hyphens")]
    InvalidLabel,

    #[error("a work may declare at most 32 labels")]
    TooManyLabels,

    #[error("invalid reason code: use at most 64 lowercase letters, numbers, or hyphens")]
    InvalidReason,

    #[error("evidence reference must not exceed 512 characters")]
    EvidenceTooLong,

    #[error("no verdict exists to clear")]
    VerdictNotFound,

    #[error("no missing-label vote exists to clear")]
    MissingLabelVoteNotFound,

    #[error("this missing-label vote already exists")]
    MissingLabelVoteAlreadyExists,
}
