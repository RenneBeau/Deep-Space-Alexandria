use cosmwasm_schema::cw_serde;
use cosmwasm_std::Addr;
use cw_storage_plus::{Item, Map};

use crate::msg::{TrustEvent, Verdict};

#[cw_serde]
pub struct Config {
    pub archive_contract: Addr,
    pub admin: Addr,
    pub default_root: Addr,
}

#[cw_serde]
pub struct VerdictRecord {
    pub verdict: Verdict,
    pub reason: Option<String>,
    pub evidence: Option<String>,
    pub created_event_id: u64,
    pub updated_event_id: u64,
}

#[cw_serde]
pub struct DeclaredLabels {
    pub publisher: Addr,
    pub labels: Vec<String>,
    pub updated_event_id: u64,
}

pub const CONFIG: Item<Config> = Item::new("config");
pub const EVENT_COUNT: Item<u64> = Item::new("event_count");
pub const EVENTS: Map<u64, TrustEvent> = Map::new("events");
pub const VERDICTS: Map<(u64, &Addr), VerdictRecord> = Map::new("verdicts");
pub const DECLARED_LABELS: Map<u64, DeclaredLabels> = Map::new("declared_labels");
pub const MISSING_LABEL_VOTES: Map<(u64, &str, &Addr), u64> = Map::new("missing_label_votes");
