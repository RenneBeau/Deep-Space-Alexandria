use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Uint256};
use cw_storage_plus::{Item, Map};

#[cw_serde]
pub struct Config {
    pub archive_contract: Addr,
    pub admin: Addr,
}

#[cw_serde]
pub struct PaidWork {
    pub work_id: u64,
    pub publisher: Addr,
    pub price_uluna: Uint256,
    pub key_id: String,
    pub key_commitment: String,
}

#[cw_serde]
pub struct Entitlement {
    pub purchased_height: u64,
    pub amount_uluna: Uint256,
}

pub const CONFIG: Item<Config> = Item::new("config");
pub const PAID_WORKS: Map<u64, PaidWork> = Map::new("paid_works");
pub const ENTITLEMENTS: Map<(u64, &Addr), Entitlement> = Map::new("entitlements");
