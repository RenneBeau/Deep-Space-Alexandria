use cosmwasm_schema::{cw_serde, QueryResponses};

#[cw_serde]
pub struct InstantiateMsg {
    pub archive_contract: String,
    pub admin: String,
    pub default_root: String,
}

#[cw_serde]
pub enum Verdict {
    Endorse,
    Reject,
}

#[cw_serde]
pub enum ExecuteMsg {
    SetVerdict {
        work_id: u64,
        verdict: Verdict,
        reason: Option<String>,
        evidence: Option<String>,
    },
    ClearVerdict {
        work_id: u64,
    },
    SetDeclaredLabels {
        work_id: u64,
        labels: Vec<String>,
    },
    VoteMissingLabel {
        work_id: u64,
        label: String,
    },
    ClearMissingLabelVote {
        work_id: u64,
        label: String,
    },
    UpdateDefaultRoot {
        default_root: String,
    },
}

#[cw_serde]
pub enum TrustEventAction {
    VerdictSet {
        verdict: Verdict,
        reason: Option<String>,
        evidence: Option<String>,
    },
    VerdictCleared,
    DeclaredLabelsSet {
        labels: Vec<String>,
    },
    MissingLabelVoted {
        label: String,
    },
    MissingLabelVoteCleared {
        label: String,
    },
    DefaultRootUpdated {
        default_root: String,
    },
}

#[cw_serde]
pub struct TrustEvent {
    pub id: u64,
    pub issuer: String,
    pub work_id: Option<u64>,
    pub block_height: u64,
    pub block_time_seconds: u64,
    pub action: TrustEventAction,
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    #[returns(StatsResponse)]
    Stats {},
    #[returns(VerdictResponse)]
    Verdict { work_id: u64, issuer: String },
    #[returns(DeclaredLabelsResponse)]
    DeclaredLabels { work_id: u64 },
    #[returns(MissingLabelVoteResponse)]
    MissingLabelVote {
        work_id: u64,
        label: String,
        issuer: String,
    },
    #[returns(ListEventsResponse)]
    ListEvents {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
}

#[cw_serde]
pub struct ConfigResponse {
    pub archive_contract: String,
    pub admin: String,
    pub default_root: String,
}

#[cw_serde]
pub struct StatsResponse {
    pub event_count: u64,
}

#[cw_serde]
pub struct VerdictResponse {
    pub work_id: u64,
    pub issuer: String,
    pub verdict: Option<Verdict>,
    pub reason: Option<String>,
    pub evidence: Option<String>,
    pub created_event_id: Option<u64>,
    pub updated_event_id: Option<u64>,
}

#[cw_serde]
pub struct DeclaredLabelsResponse {
    pub work_id: u64,
    pub publisher: Option<String>,
    pub labels: Vec<String>,
    pub updated_event_id: Option<u64>,
}

#[cw_serde]
pub struct MissingLabelVoteResponse {
    pub work_id: u64,
    pub label: String,
    pub issuer: String,
    pub voted: bool,
    pub event_id: Option<u64>,
}

#[cw_serde]
pub struct ListEventsResponse {
    pub events: Vec<TrustEvent>,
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
