use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::Uint256;

#[cw_serde]
pub struct InstantiateMsg {
    pub archive_contract: String,
    pub admin: String,
}

#[cw_serde]
pub enum ExecuteMsg {
    RegisterPaidWork {
        work_id: u64,
        price_uluna: Uint256,
        key_id: String,
        key_commitment: String,
    },
    PurchaseAccess {
        work_id: u64,
    },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    #[returns(PaidWorkResponse)]
    PaidWork { work_id: u64 },
    #[returns(AccessResponse)]
    Access { work_id: u64, buyer: String },
}

#[cw_serde]
pub struct ConfigResponse {
    pub archive_contract: String,
    pub admin: String,
    pub denomination: String,
    pub publisher_bps: u16,
    pub admin_bps: u16,
}

#[cw_serde]
pub struct PaidWorkResponse {
    pub work_id: u64,
    pub publisher: String,
    pub price_uluna: Uint256,
    pub key_id: String,
    pub key_commitment: String,
    pub encryption: String,
}

#[cw_serde]
pub struct AccessResponse {
    pub work_id: u64,
    pub buyer: String,
    pub has_access: bool,
    pub purchased_height: Option<u64>,
    pub amount_uluna: Option<Uint256>,
}

#[cw_serde]
pub(crate) enum ArchiveQueryMsg {
    Work { work_id: u64 },
}

#[cw_serde]
pub(crate) struct ArchiveWorkResponse {
    pub publisher: String,
    pub published_height: Option<u64>,
}
