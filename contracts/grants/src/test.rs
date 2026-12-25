use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

fn setup(env: &Env) -> (GrantsContractClient, Address, Address, Address, Address) {
    let contract_id = env.register_contract(None, GrantsContract);
    let client = GrantsContractClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let signer1 = Address::generate(env);
    let signer2 = Address::generate(env);
    let signer3 = Address::generate(env);
    let mut signers = Vec::new(env);
    signers.push_back(signer1.clone());
    signers.push_back(signer2.clone());
    signers.push_back(signer3.clone());
    client.initialize(&admin, &signers, &2u32);
    (client, admin, signer1, signer2, signer3)
}

#[test]
fn test_single_admin_disbursement_above_threshold_panics() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _s1, _s2, _s3) = setup(&env);
    let recipient = Address::generate(&env);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.disburse(&admin, &recipient, &(MAX_DIRECT_DISBURSEMENT + 1));
    }));
    assert!(result.is_err());
}

#[test]
fn test_two_of_three_approval_flow_disburses() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, signer1, signer2, _signer3) = setup(&env);
    let recipient = Address::generate(&env);
    let amount = MAX_DIRECT_DISBURSEMENT + 500;
    let id = client.propose_disbursement(&signer1, &recipient, &amount);
    client.approve_disbursement(&signer2, &id);
    let pending = client.get_disbursement(&id);
    assert!(pending.executed);
}

#[test]
fn test_disbursement_below_threshold_single_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _s1, _s2, _s3) = setup(&env);
    let recipient = Address::generate(&env);
    client.disburse(&admin, &recipient, &(MAX_DIRECT_DISBURSEMENT - 1));
}

#[test]
fn test_cancel_pending_disbursement() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, signer1, _s2, _s3) = setup(&env);
    let recipient = Address::generate(&env);
    let amount = MAX_DIRECT_DISBURSEMENT + 500;
    let id = client.propose_disbursement(&signer1, &recipient, &amount);
    client.cancel_disbursement(&admin, &id);
    let pending = client.get_disbursement(&id);
    assert!(pending.cancelled);
}
