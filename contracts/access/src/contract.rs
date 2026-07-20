use cosmwasm_std::{
    entry_point, to_json_binary, BankMsg, Coin, Deps, DepsMut, Env, MessageInfo, Response,
    StdResult, Uint256,
};
use cw2::set_contract_version;

use crate::error::ContractError;
use crate::msg::{
    AccessResponse, ArchiveQueryMsg, ArchiveWorkResponse, ConfigResponse, ExecuteMsg,
    InstantiateMsg, PaidWorkResponse, QueryMsg,
};
use crate::state::{Config, Entitlement, PaidWork, CONFIG, ENTITLEMENTS, PAID_WORKS};

const CONTRACT_NAME: &str = "crates.io:alexandria-access";
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");
const DENOMINATION: &str = "uluna";
const ENCRYPTION: &str = "AES-256-GCM";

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
        },
    )?;
    Ok(Response::new().add_attribute("action", "instantiate"))
}

#[entry_point]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    match msg {
        ExecuteMsg::RegisterPaidWork {
            work_id,
            price_uluna,
            key_id,
            key_commitment,
        } => register_paid_work(deps, info, work_id, price_uluna, key_id, key_commitment),
        ExecuteMsg::PurchaseAccess { work_id } => purchase_access(deps, env, info, work_id),
    }
}

fn register_paid_work(
    deps: DepsMut,
    info: MessageInfo,
    work_id: u64,
    price_uluna: Uint256,
    key_id: String,
    mut key_commitment: String,
) -> Result<Response, ContractError> {
    ensure_no_funds(&info)?;
    if PAID_WORKS.has(deps.storage, work_id) {
        return Err(ContractError::WorkAlreadyRegistered);
    }
    if price_uluna.is_zero() || price_uluna % Uint256::from(2u8) != Uint256::zero() {
        return Err(ContractError::InvalidPrice);
    }
    if key_id.is_empty() || key_id.chars().count() > 128 {
        return Err(ContractError::InvalidKeyId);
    }
    key_commitment.make_ascii_lowercase();
    if key_commitment.len() != 64 || !key_commitment.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ContractError::InvalidKeyCommitment);
    }

    let config = CONFIG.load(deps.storage)?;
    let archive_work: ArchiveWorkResponse = deps
        .querier
        .query_wasm_smart(config.archive_contract, &ArchiveQueryMsg::Work { work_id })?;
    if archive_work.published_height.is_none() {
        return Err(ContractError::WorkNotPublished);
    }
    let publisher = deps.api.addr_validate(&archive_work.publisher)?;
    if publisher != info.sender {
        return Err(ContractError::NotWorkPublisher);
    }

    PAID_WORKS.save(
        deps.storage,
        work_id,
        &PaidWork {
            work_id,
            publisher: publisher.clone(),
            price_uluna,
            key_id: key_id.clone(),
            key_commitment,
        },
    )?;
    Ok(Response::new()
        .add_attribute("action", "register_paid_work")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("publisher", publisher)
        .add_attribute("price_uluna", price_uluna)
        .add_attribute("key_id", key_id))
}

fn purchase_access(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    work_id: u64,
) -> Result<Response, ContractError> {
    let paid_work = PAID_WORKS.load(deps.storage, work_id)?;
    if ENTITLEMENTS.has(deps.storage, (work_id, &info.sender)) {
        return Err(ContractError::AccessAlreadyPurchased);
    }
    if info.funds.len() != 1
        || info.funds[0].denom != DENOMINATION
        || info.funds[0].amount != paid_work.price_uluna
    {
        return Err(ContractError::IncorrectPayment {
            amount: paid_work.price_uluna.to_string(),
        });
    }

    let config = CONFIG.load(deps.storage)?;
    let publisher_share = paid_work.price_uluna / Uint256::from(2u8);
    ENTITLEMENTS.save(
        deps.storage,
        (work_id, &info.sender),
        &Entitlement {
            purchased_height: env.block.height,
            amount_uluna: paid_work.price_uluna,
        },
    )?;

    let mut response = Response::new()
        .add_attribute("action", "purchase_access")
        .add_attribute("work_id", work_id.to_string())
        .add_attribute("buyer", info.sender)
        .add_attribute("publisher_share_uluna", publisher_share)
        .add_attribute("admin_share_uluna", publisher_share);
    if paid_work.publisher == config.admin {
        response = response.add_message(BankMsg::Send {
            to_address: paid_work.publisher.into_string(),
            amount: vec![Coin::new(paid_work.price_uluna, DENOMINATION)],
        });
    } else {
        response = response
            .add_message(BankMsg::Send {
                to_address: paid_work.publisher.into_string(),
                amount: vec![Coin::new(publisher_share, DENOMINATION)],
            })
            .add_message(BankMsg::Send {
                to_address: config.admin.into_string(),
                amount: vec![Coin::new(publisher_share, DENOMINATION)],
            });
    }
    Ok(response)
}

#[entry_point]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<cosmwasm_std::Binary> {
    match msg {
        QueryMsg::Config {} => to_json_binary(&query_config(deps)?),
        QueryMsg::PaidWork { work_id } => to_json_binary(&query_paid_work(deps, work_id)?),
        QueryMsg::Access { work_id, buyer } => to_json_binary(&query_access(deps, work_id, buyer)?),
    }
}

fn query_config(deps: Deps) -> StdResult<ConfigResponse> {
    let config = CONFIG.load(deps.storage)?;
    Ok(ConfigResponse {
        archive_contract: config.archive_contract.into_string(),
        admin: config.admin.into_string(),
        denomination: DENOMINATION.to_string(),
        publisher_bps: 5_000,
        admin_bps: 5_000,
    })
}

fn query_paid_work(deps: Deps, work_id: u64) -> StdResult<PaidWorkResponse> {
    let paid_work = PAID_WORKS.load(deps.storage, work_id)?;
    Ok(PaidWorkResponse {
        work_id,
        publisher: paid_work.publisher.into_string(),
        price_uluna: paid_work.price_uluna,
        key_id: paid_work.key_id,
        key_commitment: paid_work.key_commitment,
        encryption: ENCRYPTION.to_string(),
    })
}

fn query_access(deps: Deps, work_id: u64, buyer: String) -> StdResult<AccessResponse> {
    let buyer = deps.api.addr_validate(&buyer)?;
    let entitlement = ENTITLEMENTS.may_load(deps.storage, (work_id, &buyer))?;
    Ok(AccessResponse {
        work_id,
        buyer: buyer.into_string(),
        has_access: entitlement.is_some(),
        purchased_height: entitlement.as_ref().map(|value| value.purchased_height),
        amount_uluna: entitlement.map(|value| value.amount_uluna),
    })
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
    use cosmwasm_std::testing::{message_info, mock_dependencies, mock_env};
    use cosmwasm_std::{
        coin, from_json, BankMsg, ContractResult, CosmosMsg, SystemResult, WasmQuery,
    };

    use super::*;

    const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn setup(
        publisher: &str,
        published: bool,
    ) -> cosmwasm_std::OwnedDeps<
        cosmwasm_std::testing::MockStorage,
        cosmwasm_std::testing::MockApi,
        cosmwasm_std::testing::MockQuerier,
    > {
        let mut deps = mock_dependencies();
        let publisher = deps.api.addr_make(publisher).into_string();
        let creator = deps.api.addr_make("creator");
        let admin = deps.api.addr_make("admin").into_string();
        let archive = deps.api.addr_make("archive").into_string();
        let archive_query_address = archive.clone();
        deps.querier.update_wasm(move |query| match query {
            WasmQuery::Smart { contract_addr, msg } if contract_addr == &archive_query_address => {
                let _: ArchiveQueryMsg = from_json(msg).unwrap();
                SystemResult::Ok(ContractResult::Ok(
                    to_json_binary(&ArchiveWorkResponse {
                        publisher: publisher.clone(),
                        published_height: published.then_some(123),
                    })
                    .unwrap(),
                ))
            }
            _ => panic!("unexpected wasm query"),
        });
        instantiate(
            deps.as_mut(),
            mock_env(),
            message_info(&creator, &[]),
            InstantiateMsg {
                archive_contract: archive,
                admin,
            },
        )
        .unwrap();
        deps
    }

    fn register(
        deps: DepsMut,
        publisher: cosmwasm_std::Addr,
        price: u128,
    ) -> Result<Response, ContractError> {
        execute(
            deps,
            mock_env(),
            message_info(&publisher, &[]),
            ExecuteMsg::RegisterPaidWork {
                work_id: 7,
                price_uluna: Uint256::from(price),
                key_id: "key-7".to_string(),
                key_commitment: HASH.to_string(),
            },
        )
    }

    #[test]
    fn registers_and_splits_purchase_exactly() {
        let mut deps = setup("publisher", true);
        let publisher = deps.api.addr_make("publisher");
        register(deps.as_mut(), publisher.clone(), 100).unwrap();
        let buyer = deps.api.addr_make("buyer");
        let response = execute(
            deps.as_mut(),
            mock_env(),
            message_info(&buyer, &[coin(100, DENOMINATION)]),
            ExecuteMsg::PurchaseAccess { work_id: 7 },
        )
        .unwrap();
        assert_eq!(response.messages.len(), 2);
        assert_eq!(
            response.messages[0].msg,
            CosmosMsg::Bank(BankMsg::Send {
                to_address: publisher.into_string(),
                amount: vec![coin(50, DENOMINATION)],
            })
        );
        assert_eq!(
            response.messages[1].msg,
            CosmosMsg::Bank(BankMsg::Send {
                to_address: deps.api.addr_make("admin").into_string(),
                amount: vec![coin(50, DENOMINATION)],
            })
        );
        let access = query_access(deps.as_ref(), 7, buyer.into_string()).unwrap();
        assert!(access.has_access);
        assert_eq!(access.amount_uluna, Some(Uint256::from(100u128)));
    }

    #[test]
    fn rejects_repeat_and_incorrect_payments() {
        let mut deps = setup("publisher", true);
        let publisher = deps.api.addr_make("publisher");
        register(deps.as_mut(), publisher, 100).unwrap();
        let buyer = deps.api.addr_make("buyer");
        let wrong = execute(
            deps.as_mut(),
            mock_env(),
            message_info(&buyer, &[coin(99, DENOMINATION)]),
            ExecuteMsg::PurchaseAccess { work_id: 7 },
        );
        assert!(matches!(wrong, Err(ContractError::IncorrectPayment { .. })));
        execute(
            deps.as_mut(),
            mock_env(),
            message_info(&buyer, &[coin(100, DENOMINATION)]),
            ExecuteMsg::PurchaseAccess { work_id: 7 },
        )
        .unwrap();
        let repeat = execute(
            deps.as_mut(),
            mock_env(),
            message_info(&buyer, &[coin(100, DENOMINATION)]),
            ExecuteMsg::PurchaseAccess { work_id: 7 },
        );
        assert!(matches!(repeat, Err(ContractError::AccessAlreadyPurchased)));
    }

    #[test]
    fn validates_publisher_publication_and_price() {
        let mut deps = setup("publisher", true);
        let intruder = deps.api.addr_make("intruder");
        assert!(matches!(
            register(deps.as_mut(), intruder, 100),
            Err(ContractError::NotWorkPublisher)
        ));
        let publisher = deps.api.addr_make("publisher");
        assert!(matches!(
            register(deps.as_mut(), publisher, 99),
            Err(ContractError::InvalidPrice)
        ));

        let mut unpublished = setup("publisher", false);
        let publisher = unpublished.api.addr_make("publisher");
        assert!(matches!(
            register(unpublished.as_mut(), publisher, 100),
            Err(ContractError::WorkNotPublished)
        ));
    }
}
