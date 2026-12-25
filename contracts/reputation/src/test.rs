#![cfg(test)]

use soroban_sdk::{testutils::Ledger, Env};

use crate::{ReputationContract, ReputationContractClient, DecayConfig};

fn setup(env: &Env) -> (ReputationContractClient<'_>, soroban_sdk::Address) {
    let contract_id = env.register_contract(None, ReputationContract);
    let client = ReputationContractClient::new(env, &contract_id);
    let admin = soroban_sdk::Address::generate(env);
    client.initialize(&admin, &DecayConfig { decay_per_ledger: 1 });
    (client, admin)
}

#[test]
fn test_lazy_decay_at_ledger_1000() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin) = setup(&env);
    let user = soroban_sdk::Address::generate(&env);

    env.ledger().set_sequence_number(500);
    client.set_reputation(&user, &1000);

    env.ledger().set_sequence_number(1000);
    // 500 ledgers of decay at 1 per ledger => 1000 - 500 = 500
    assert_eq!(client.get_reputation(&user), 500);
}

#[test]
fn test_lazy_decay_never_negative() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin) = setup(&env);
    let user = soroban_sdk::Address::generate(&env);

    env.ledger().set_sequence_number(100);
    client.set_reputation(&user, &10);

    env.ledger().set_sequence_number(10_000);
    assert_eq!(client.get_reputation(&user), 0);
}
