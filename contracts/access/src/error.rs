use cosmwasm_std::StdError;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("this operation does not accept funds")]
    FundsNotAccepted,

    #[error("only the archive work publisher may register paid access")]
    NotWorkPublisher,

    #[error("the archive work must be published before access registration")]
    WorkNotPublished,

    #[error("paid access is already registered for this work")]
    WorkAlreadyRegistered,

    #[error("price must be a positive even uluna amount for an exact 50/50 split")]
    InvalidPrice,

    #[error("key ID must contain 1 to 128 characters")]
    InvalidKeyId,

    #[error("key commitment must be a 64-character hexadecimal SHA-256 digest")]
    InvalidKeyCommitment,

    #[error("access has already been purchased")]
    AccessAlreadyPurchased,

    #[error("payment must contain exactly {amount}uluna")]
    IncorrectPayment { amount: String },
}
