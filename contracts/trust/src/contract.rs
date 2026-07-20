use cosmwasm_std::{
    entry_point, to_json_binary, Addr, Deps, DepsMut, Env, MessageInfo, Order, Response, StdResult,
};
use cw2::set_contract_version;
use cw_storage_plus::Bound;

use crate::error::ContractError;
use crate::msg::{
    ArchiveQueryMsg, ArchiveWorkResponse, ConfigResponse, DeclaredLabelsResponse, ExecuteMsg,
    InstantiateMsg, ListEventsResponse, MissingLabelVoteResponse, QueryMsg, StatsResponse,
    TrustEvent, TrustEventAction, Verdict, VerdictResponse,
};
use crate::state::{
    Config, DeclaredLabels, VerdictRecord, CONFIG, DECLARED_LABELS, EVENTS, EVENT_COUNT,
    MISSING_LABEL_VOTES, VERDICTS,
};

const CONTRACT_NAME: &str = "crates.io:alexandria-trust";
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 200;

#[entry_point]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    ensure_no_funds(&info)?;
    set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    CONFIG.save(
        deps.storage,
        &Config {
            archive_contract: deps.api.addr_validate(&msg.archive_contract)?,
            admin: deps.api.addr_validate(&msg.admin)?,
            default_root: deps.api.addr_validate(&msg.default_root)?,
        },
    )?;
    EVENT_COUNT.save(deps.storage, &0)?;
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
        ExecuteMsg::SetVerdict {
            work_id,
            verdict,
            reason,
            evidence,
        } => set_verdict(deps, env, info.sender, work_id, verdict, reason, evidence),
        ExecuteMsg::ClearVerdict { work_id } => clear_verdict(deps, env, info.sender, work_id),
        ExecuteMsg::SetDeclaredLabels { work_id, labels } => {
            set_declared_labels(deps, env, info.sender, work_id, labels)
        }
        ExecuteMsg::VoteMissingLabel { work_id, label } => {
            vote_missing_label(deps, env, info.sender, work_id, label)
        }
        ExecuteMsg::ClearMissingLabelVote { work_id, label } => {
            clear_missing_label_vote(deps, env, info.sender, work_id, label)
        }
        ExecuteMsg::UpdateDefaultRoot { default_root } => {
            update_default_root(deps, env, info.sender, default_root)
        }
    }
}

fn set_verdict(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    work_id: u64,
    verdict: Verdict,
    reason: Option<String>,
    evidence: Option<String>,
) -> Result<Response, ContractError> {
    ensure_published_work(deps.as_ref(), work_id)?;
    let reason = normalize_optional_reason(reason)?;
    let evidence = normalize_evidence(evidence)?;
    let existing = VERDICTS.may_load(deps.storage, (work_id, &issuer))?;
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        Some(work_id),
        TrustEventAction::VerdictSet {
            verdict: verdict.clone(),
            reason: reason.clone(),
            evidence: evidence.clone(),
        },
    )?;
    VERDICTS.save(
        deps.storage,
        (work_id, &issuer),
        &VerdictRecord {
            verdict: verdict.clone(),
            reason,
            evidence,
            created_event_id: existing
                .map(|record| record.created_event_id)
                .unwrap_or(event_id),
            updated_event_id: event_id,
        },
    )?;
    Ok(Response::new()
        .add_attribute("action", "set_verdict")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("issuer", issuer)
        .add_attribute("verdict", verdict_name(&verdict))
        .add_attribute("event_id", event_id.to_string()))
}

fn clear_verdict(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    work_id: u64,
) -> Result<Response, ContractError> {
    if !VERDICTS.has(deps.storage, (work_id, &issuer)) {
        return Err(ContractError::VerdictNotFound);
    }
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        Some(work_id),
        TrustEventAction::VerdictCleared,
    )?;
    VERDICTS.remove(deps.storage, (work_id, &issuer));
    Ok(Response::new()
        .add_attribute("action", "clear_verdict")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("issuer", issuer)
        .add_attribute("event_id", event_id.to_string()))
}

fn set_declared_labels(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    work_id: u64,
    labels: Vec<String>,
) -> Result<Response, ContractError> {
    let work = ensure_published_work(deps.as_ref(), work_id)?;
    let publisher = deps.api.addr_validate(&work.publisher)?;
    if publisher != issuer {
        return Err(ContractError::NotWorkPublisher);
    }
    if labels.len() > 32 {
        return Err(ContractError::TooManyLabels);
    }
    let mut labels = labels
        .into_iter()
        .map(normalize_label)
        .collect::<Result<Vec<_>, _>>()?;
    labels.sort();
    labels.dedup();
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        Some(work_id),
        TrustEventAction::DeclaredLabelsSet {
            labels: labels.clone(),
        },
    )?;
    DECLARED_LABELS.save(
        deps.storage,
        work_id,
        &DeclaredLabels {
            publisher,
            labels,
            updated_event_id: event_id,
        },
    )?;
    Ok(Response::new()
        .add_attribute("action", "set_declared_labels")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("issuer", issuer)
        .add_attribute("event_id", event_id.to_string()))
}

fn vote_missing_label(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    work_id: u64,
    label: String,
) -> Result<Response, ContractError> {
    ensure_published_work(deps.as_ref(), work_id)?;
    let label = normalize_label(label)?;
    if MISSING_LABEL_VOTES.has(deps.storage, (work_id, label.as_str(), &issuer)) {
        return Err(ContractError::MissingLabelVoteAlreadyExists);
    }
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        Some(work_id),
        TrustEventAction::MissingLabelVoted {
            label: label.clone(),
        },
    )?;
    MISSING_LABEL_VOTES.save(deps.storage, (work_id, label.as_str(), &issuer), &event_id)?;
    Ok(Response::new()
        .add_attribute("action", "vote_missing_label")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("issuer", issuer)
        .add_attribute("label", label)
        .add_attribute("event_id", event_id.to_string()))
}

fn clear_missing_label_vote(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    work_id: u64,
    label: String,
) -> Result<Response, ContractError> {
    let label = normalize_label(label)?;
    if !MISSING_LABEL_VOTES.has(deps.storage, (work_id, label.as_str(), &issuer)) {
        return Err(ContractError::MissingLabelVoteNotFound);
    }
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        Some(work_id),
        TrustEventAction::MissingLabelVoteCleared {
            label: label.clone(),
        },
    )?;
    MISSING_LABEL_VOTES.remove(deps.storage, (work_id, label.as_str(), &issuer));
    Ok(Response::new()
        .add_attribute("action", "clear_missing_label_vote")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("issuer", issuer)
        .add_attribute("label", label)
        .add_attribute("event_id", event_id.to_string()))
}

fn update_default_root(
    mut deps: DepsMut,
    env: Env,
    issuer: Addr,
    default_root: String,
) -> Result<Response, ContractError> {
    let mut config = CONFIG.load(deps.storage)?;
    if config.admin != issuer {
        return Err(ContractError::NotAdmin);
    }
    config.default_root = deps.api.addr_validate(&default_root)?;
    CONFIG.save(deps.storage, &config)?;
    let event_id = append_event(
        deps.branch(),
        &env,
        &issuer,
        None,
        TrustEventAction::DefaultRootUpdated {
            default_root: config.default_root.to_string(),
        },
    )?;
    Ok(Response::new()
        .add_attribute("action", "update_default_root")
        .add_attribute("default_root", config.default_root)
        .add_attribute("event_id", event_id.to_string()))
}

fn append_event(
    deps: DepsMut,
    env: &Env,
    issuer: &Addr,
    work_id: Option<u64>,
    action: TrustEventAction,
) -> StdResult<u64> {
    let event_id = EVENT_COUNT.load(deps.storage)? + 1;
    EVENT_COUNT.save(deps.storage, &event_id)?;
    EVENTS.save(
        deps.storage,
        event_id,
        &TrustEvent {
            id: event_id,
            issuer: issuer.to_string(),
            work_id,
            block_height: env.block.height,
            block_time_seconds: env.block.time.seconds(),
            action,
        },
    )?;
    Ok(event_id)
}

fn ensure_published_work(deps: Deps, work_id: u64) -> Result<ArchiveWorkResponse, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let work: ArchiveWorkResponse = deps
        .querier
        .query_wasm_smart(config.archive_contract, &ArchiveQueryMsg::Work { work_id })?;
    if work.published_height.is_none() {
        return Err(ContractError::WorkNotPublished);
    }
    Ok(work)
}

fn normalize_label(label: String) -> Result<String, ContractError> {
    let label = label.trim().to_ascii_lowercase();
    if label.is_empty()
        || label.len() > 64
        || !label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(ContractError::InvalidLabel);
    }
    Ok(label)
}

fn normalize_optional_reason(reason: Option<String>) -> Result<Option<String>, ContractError> {
    let Some(reason) = reason else {
        return Ok(None);
    };
    let reason = reason.trim().to_ascii_lowercase();
    if reason.is_empty()
        || reason.len() > 64
        || !reason
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(ContractError::InvalidReason);
    }
    Ok(Some(reason))
}

fn normalize_evidence(evidence: Option<String>) -> Result<Option<String>, ContractError> {
    let evidence = evidence.map(|value| value.trim().to_string());
    if evidence.as_ref().is_some_and(|value| value.len() > 512) {
        return Err(ContractError::EvidenceTooLong);
    }
    Ok(evidence.filter(|value| !value.is_empty()))
}

fn verdict_name(verdict: &Verdict) -> &'static str {
    match verdict {
        Verdict::Endorse => "endorse",
        Verdict::Reject => "reject",
    }
}

fn ensure_no_funds(info: &MessageInfo) -> Result<(), ContractError> {
    if info.funds.is_empty() {
        Ok(())
    } else {
        Err(ContractError::FundsNotAccepted)
    }
}

#[entry_point]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<cosmwasm_std::Binary> {
    match msg {
        QueryMsg::Config {} => to_json_binary(&query_config(deps)?),
        QueryMsg::Stats {} => to_json_binary(&StatsResponse {
            event_count: EVENT_COUNT.load(deps.storage)?,
        }),
        QueryMsg::Verdict { work_id, issuer } => {
            to_json_binary(&query_verdict(deps, work_id, issuer)?)
        }
        QueryMsg::DeclaredLabels { work_id } => {
            to_json_binary(&query_declared_labels(deps, work_id)?)
        }
        QueryMsg::MissingLabelVote {
            work_id,
            label,
            issuer,
        } => to_json_binary(&query_missing_label_vote(deps, work_id, label, issuer)?),
        QueryMsg::ListEvents { start_after, limit } => {
            to_json_binary(&query_list_events(deps, start_after, limit)?)
        }
    }
}

fn query_config(deps: Deps) -> StdResult<ConfigResponse> {
    let config = CONFIG.load(deps.storage)?;
    Ok(ConfigResponse {
        archive_contract: config.archive_contract.into_string(),
        admin: config.admin.into_string(),
        default_root: config.default_root.into_string(),
    })
}

fn query_verdict(deps: Deps, work_id: u64, issuer: String) -> StdResult<VerdictResponse> {
    let issuer = deps.api.addr_validate(&issuer)?;
    let record = VERDICTS.may_load(deps.storage, (work_id, &issuer))?;
    Ok(VerdictResponse {
        work_id,
        issuer: issuer.into_string(),
        verdict: record.as_ref().map(|value| value.verdict.clone()),
        reason: record.as_ref().and_then(|value| value.reason.clone()),
        evidence: record.as_ref().and_then(|value| value.evidence.clone()),
        created_event_id: record.as_ref().map(|value| value.created_event_id),
        updated_event_id: record.map(|value| value.updated_event_id),
    })
}

fn query_declared_labels(deps: Deps, work_id: u64) -> StdResult<DeclaredLabelsResponse> {
    let record = DECLARED_LABELS.may_load(deps.storage, work_id)?;
    Ok(DeclaredLabelsResponse {
        work_id,
        publisher: record.as_ref().map(|value| value.publisher.to_string()),
        labels: record
            .as_ref()
            .map(|value| value.labels.clone())
            .unwrap_or_default(),
        updated_event_id: record.map(|value| value.updated_event_id),
    })
}

fn query_missing_label_vote(
    deps: Deps,
    work_id: u64,
    label: String,
    issuer: String,
) -> StdResult<MissingLabelVoteResponse> {
    let label =
        normalize_label(label).map_err(|error| cosmwasm_std::StdError::msg(error.to_string()))?;
    let issuer = deps.api.addr_validate(&issuer)?;
    let event_id =
        MISSING_LABEL_VOTES.may_load(deps.storage, (work_id, label.as_str(), &issuer))?;
    Ok(MissingLabelVoteResponse {
        work_id,
        label,
        issuer: issuer.into_string(),
        voted: event_id.is_some(),
        event_id,
    })
}

fn query_list_events(
    deps: Deps,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<ListEventsResponse> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT) as usize;
    let events = EVENTS
        .range(
            deps.storage,
            start_after.map(Bound::exclusive),
            None,
            Order::Ascending,
        )
        .take(limit)
        .map(|item| item.map(|(_, event)| event))
        .collect::<StdResult<Vec<_>>>()?;
    Ok(ListEventsResponse { events })
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::{message_info, mock_dependencies, mock_env, MockStorage};
    use cosmwasm_std::{from_json, ContractResult, OwnedDeps, SystemResult, WasmQuery};

    use super::*;

    type TestDeps =
        OwnedDeps<MockStorage, cosmwasm_std::testing::MockApi, cosmwasm_std::testing::MockQuerier>;

    fn setup(published: bool) -> TestDeps {
        let mut deps = mock_dependencies();
        let archive = deps.api.addr_make("archive").into_string();
        let archive_query_address = archive.clone();
        let publisher = deps.api.addr_make("publisher").into_string();
        deps.querier.update_wasm(move |query| match query {
            WasmQuery::Smart { contract_addr, msg } if contract_addr == &archive_query_address => {
                let _: ArchiveQueryMsg = from_json(msg).unwrap();
                SystemResult::Ok(ContractResult::Ok(
                    to_json_binary(&ArchiveWorkResponse {
                        publisher: publisher.clone(),
                        published_height: published.then_some(100),
                    })
                    .unwrap(),
                ))
            }
            _ => panic!("unexpected wasm query"),
        });
        let creator = deps.api.addr_make("creator");
        let admin = deps.api.addr_make("admin").into_string();
        let root = deps.api.addr_make("root").into_string();
        instantiate(
            deps.as_mut(),
            mock_env(),
            message_info(&creator, &[]),
            InstantiateMsg {
                archive_contract: archive,
                admin,
                default_root: root,
            },
        )
        .unwrap();
        deps
    }

    #[test]
    fn records_updates_and_clears_verdicts_with_ordered_events() {
        let mut deps = setup(true);
        let reviewer = deps.api.addr_make("reviewer");
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::SetVerdict {
                work_id: 1,
                verdict: Verdict::Endorse,
                reason: None,
                evidence: None,
            },
        )
        .unwrap();
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::SetVerdict {
                work_id: 1,
                verdict: Verdict::Reject,
                reason: Some("forged-source".to_string()),
                evidence: Some("ipfs://evidence".to_string()),
            },
        )
        .unwrap();
        let verdict = query_verdict(deps.as_ref(), 1, reviewer.to_string()).unwrap();
        assert_eq!(verdict.verdict, Some(Verdict::Reject));
        assert_eq!(verdict.created_event_id, Some(1));
        assert_eq!(verdict.updated_event_id, Some(2));
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::ClearVerdict { work_id: 1 },
        )
        .unwrap();
        assert_eq!(EVENT_COUNT.load(&deps.storage).unwrap(), 3);
        assert!(query_verdict(deps.as_ref(), 1, reviewer.to_string())
            .unwrap()
            .verdict
            .is_none());
    }

    #[test]
    fn keeps_missing_labels_independent_from_verdicts() {
        let mut deps = setup(true);
        let publisher = deps.api.addr_make("publisher");
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&publisher, &[]),
            ExecuteMsg::SetDeclaredLabels {
                work_id: 1,
                labels: vec!["violence".to_string(), "Violence".to_string()],
            },
        )
        .unwrap();
        let labels = query_declared_labels(deps.as_ref(), 1).unwrap();
        assert_eq!(labels.labels, vec!["violence"]);

        let reviewer = deps.api.addr_make("reviewer");
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::VoteMissingLabel {
                work_id: 1,
                label: "nsfw".to_string(),
            },
        )
        .unwrap();
        let vote =
            query_missing_label_vote(deps.as_ref(), 1, "nsfw".to_string(), reviewer.to_string())
                .unwrap();
        assert!(vote.voted);
        assert!(query_verdict(deps.as_ref(), 1, reviewer.to_string())
            .unwrap()
            .verdict
            .is_none());
    }

    #[test]
    fn protects_label_declarations_and_default_root() {
        let mut deps = setup(true);
        let reviewer = deps.api.addr_make("reviewer");
        let unauthorized = execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::SetDeclaredLabels {
                work_id: 1,
                labels: vec!["nsfw".to_string()],
            },
        );
        assert!(matches!(unauthorized, Err(ContractError::NotWorkPublisher)));

        let root_update = execute(
            deps.as_mut(),
            mock_env(),
            message_info(&reviewer, &[]),
            ExecuteMsg::UpdateDefaultRoot {
                default_root: reviewer.to_string(),
            },
        );
        assert!(matches!(root_update, Err(ContractError::NotAdmin)));
        let admin = deps.api.addr_make("admin");
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&admin, &[]),
            ExecuteMsg::UpdateDefaultRoot {
                default_root: reviewer.to_string(),
            },
        )
        .unwrap();
        assert_eq!(
            query_config(deps.as_ref()).unwrap().default_root,
            reviewer.to_string()
        );
    }

    #[test]
    fn paginates_events_for_incremental_indexers() {
        let mut deps = setup(true);
        let reviewer = deps.api.addr_make("reviewer");
        for work_id in 1..=3 {
            execute(
                deps.as_mut(),
                mock_env(),
                message_info(&reviewer, &[]),
                ExecuteMsg::SetVerdict {
                    work_id,
                    verdict: Verdict::Endorse,
                    reason: None,
                    evidence: None,
                },
            )
            .unwrap();
        }
        let first = query_list_events(deps.as_ref(), None, Some(2)).unwrap();
        assert_eq!(
            first
                .events
                .iter()
                .map(|event| event.id)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        let second = query_list_events(deps.as_ref(), Some(2), Some(2)).unwrap();
        assert_eq!(
            second
                .events
                .iter()
                .map(|event| event.id)
                .collect::<Vec<_>>(),
            vec![3]
        );
    }
}
