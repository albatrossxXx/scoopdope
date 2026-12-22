#![cfg(test)]
use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::{TokenContract, TokenContractClient};

/// Test-only helper: sum every balance entry stored in the contract and assert
/// that it matches `total_supply`. Mirrors the `assert_invariants` helper that
/// state-changing entrypoints call in test builds.
fn assert_supply_matches_balances(env: &Env, client: &TokenContractClient) {
    use crate::DataKey;
    use soroban_sdk::TryFromVal;

    let mut sum: i128 = 0;
    let entries = env.as_contract(&client.address, || {
        env.storage().persistent().iter().collect::<Vec<_>>()
    });
    for (key, value) in entries {
        if let Ok(DataKey::Balance(addr)) = DataKey::try_from_val(env, &key) {
            let _ = addr;
            let bal: i128 = i128::try_from_val(env, &value).unwrap_or(0);
            sum += bal;
        }
    }
    assert_eq!(
        sum,
        client.total_supply(),
        "invariant violated: total_supply != sum of balances"
    );
}

#[cfg(test)]
mod fuzz_tests {
    use proptest::prelude::*;
    use soroban_sdk::{testutils::Address as _, Address, Env};
    use crate::{TokenContract, TokenContractClient};
    use super::assert_supply_matches_balances;
=======

    fn setup() -> (Env, Address, TokenContractClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TokenContract);
        let client = TokenContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, admin, client)
    }

    proptest! {
        #[test]
        fn fuzz_mint_positive_amounts(amount in 1i128..=i128::MAX) {
            let (env, admin, client) = setup();
            let user = Address::generate(&env);
            
            client.mint_reward(&admin, &user, &amount);
            prop_assert_eq!(client.balance(&user), amount);
            prop_assert_eq!(client.total_supply(), amount);
            assert_supply_matches_balances(&env, &client);
        }

        #[test]
        fn fuzz_mint_zero_or_negative_panics(amount in i128::MIN..=0i128) {
            let (env, admin, client) = setup();
            let user = Address::generate(&env);
            
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                client.mint_reward(&admin, &user, &amount);
            }));
            prop_assert!(result.is_err());
        }

        #[test]
        fn fuzz_transfer_never_negative_balance(
            mint_amount in 1i128..=1_000_000i128,
            transfer_amount in 1i128..=1_000_000i128
        ) {
            let (env, admin, client) = setup();
            let from = Address::generate(&env);
            let to = Address::generate(&env);
            
            client.mint_reward(&admin, &from, &mint_amount);
            
            if transfer_amount <= mint_amount {
                client.transfer(&from, &to, &transfer_amount);
                let from_balance = client.balance(&from);
                prop_assert!(from_balance >= 0);
                prop_assert_eq!(from_balance, mint_amount - transfer_amount);
                assert_supply_matches_balances(&env, &client);
            }
        }
    }
}

fn setup() -> (Env, Address, TokenContractClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, TokenContract);
    let client = TokenContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    (env, admin, client)
}

#[test]
fn test_mint_and_balance() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    client.mint_reward(&admin, &user, &500);
    assert_eq!(client.balance(&user), 500);
    assert_eq!(client.total_supply(), 500);
    assert_supply_matches_balances(&env, &client);
}

#[test]
fn test_burn_reduces_balance_and_supply() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    client.mint_reward(&admin, &user, &300);
    client.burn(&user, &100);
    assert_eq!(client.balance(&user), 200);
    assert_eq!(client.total_supply(), 200);
    assert_supply_matches_balances(&env, &client);
}

#[test]
#[should_panic(expected = "Insufficient balance")]
fn test_burn_more_than_balance_panics() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    client.mint_reward(&admin, &user, &50);
    client.burn(&user, &100);
}

#[test]
fn test_burn_from_with_allowance() {
    let (env, admin, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    client.mint_reward(&admin, &owner, &200);
    client.approve(&owner, &spender, &150);
    client.burn_from(&spender, &owner, &100);
    assert_eq!(client.balance(&owner), 100);
    assert_eq!(client.allowance(&owner, &spender), 50);
    assert_eq!(client.total_supply(), 100);
    assert_supply_matches_balances(&env, &client);
}

#[test]
#[should_panic(expected = "Insufficient allowance")]
fn test_burn_from_exceeds_allowance_panics() {
    let (env, admin, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    client.mint_reward(&admin, &owner, &200);
    client.approve(&owner, &spender, &50);
    client.burn_from(&spender, &owner, &100);
}

#[test]
#[should_panic(expected = "reentrant call")]
fn test_reentrancy_guard_on_mint() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    use soroban_sdk::IntoVal;
    use crate::DataKey;
    env.as_contract(&client.address, || {
        env.storage().instance().set(&DataKey::Locked, &true);
    });
    client.mint_reward(&admin, &user, &100);
}

#[test]
fn test_transfer_preserves_supply_invariant() {
    let (env, admin, client) = setup();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    client.mint_reward(&admin, &from, &1_000);
    client.transfer(&from, &to, &400);
    assert_eq!(client.balance(&from), 600);
    assert_eq!(client.balance(&to), 400);
    assert_eq!(client.total_supply(), 1_000);
    assert_supply_matches_balances(&env, &client);
}

#[test]
#[should_panic(expected = "invariant violated")]
fn test_invariant_helper_panics_on_supply_divergence() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    client.mint_reward(&admin, &user, &500);

    // Corrupt total_supply directly so it no longer matches the balance sum.
    use crate::DataKey;
    env.as_contract(&client.address, || {
        env.storage().instance().set(&DataKey::TotalSupply, &999i128);
    });

    assert_supply_matches_balances(&env, &client);
}

#[cfg(test)]
mod airdrop_tests {
    use super::*;
    use soroban_sdk::{Bytes, BytesN, Vec};

    /// Hash a leaf as `Hash(recipient_address || amount)`.
    fn leaf_hash(env: &Env, recipient: &Address, amount: i128) -> BytesN<32> {
        let mut data = Bytes::new(env);
        data.append(&recipient.to_xdr(env));
        data.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
        env.crypto().sha256(&data).into()
    }

    /// Hash two child nodes together, sorting so the tree is order-independent.
    fn node_hash(env: &Env, a: &BytesN<32>, b: &BytesN<32>) -> BytesN<32> {
        let mut data = Bytes::new(env);
        if a.to_array() <= b.to_array() {
            data.append(&Bytes::from_slice(env, &a.to_array()));
            data.append(&Bytes::from_slice(env, &b.to_array()));
        } else {
            data.append(&Bytes::from_slice(env, &b.to_array()));
            data.append(&Bytes::from_slice(env, &a.to_array()));
        }
        env.crypto().sha256(&data).into()
    }

    /// Build a small Merkle tree from `(recipient, amount)` leaves.
    /// Returns the root and one proof per leaf (in the same order).
    fn build_merkle_tree(
        env: &Env,
        leaves: &[(Address, i128)],
    ) -> (BytesN<32>, std::vec::Vec<Vec<BytesN<32>>>) {
        assert!(!leaves.is_empty(), "tree needs at least one leaf");

        let mut level: std::vec::Vec<BytesN<32>> = leaves
            .iter()
            .map(|(addr, amount)| leaf_hash(env, addr, amount))
            .collect();
        let mut proofs: std::vec::Vec<Vec<BytesN<32>>> =
            (0..leaves.len()).map(|_| Vec::new(env)).collect();

        while level.len() > 1 {
            let mut next: std::vec::Vec<BytesN<32>> = std::vec::Vec::new();
            let mut i = 0;
            while i < level.len() {
                if i + 1 < level.len() {
                    let parent = node_hash(env, &level[i], &level[i + 1]);
                    for proof in proofs.iter_mut().skip(i).take(2) {
                        proof.push_back(level[if i % 2 == 0 { i + 1 } else { i - 1 }].clone());
                    }
                    next.push(parent);
                    i += 2;
                } else {
                    // Odd node is promoted unchanged; no sibling to record.
                    next.push(level[i].clone());
                    i += 1;
                }
            }
            level = next;
        }

        (level[0].clone(), proofs)
    }

    #[test]
    fn test_airdrop_valid_proof_claims_successfully() {
        let (env, admin, client) = setup();
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let carol = Address::generate(&env);

        let leaves = [
            (alice.clone(), 1_000i128),
            (bob.clone(), 2_500i128),
            (carol.clone(), 750i128),
        ];
        let (root, proofs) = build_merkle_tree(&env, &leaves);

        client.set_airdrop_root(&admin, &root);
        client.claim_airdrop(&alice, &1_000, &proofs[0]);

        assert_eq!(client.balance(&alice), 1_000);
        assert_eq!(client.total_supply(), 1_000);
        assert_supply_matches_balances(&env, &client);
    }

    #[test]
    #[should_panic(expected = "Invalid Merkle proof")]
    fn test_airdrop_invalid_proof_panics() {
        let (env, admin, client) = setup();
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        let leaves = [(alice.clone(), 1_000i128), (bob.clone(), 2_500i128)];
        let (root, proofs) = build_merkle_tree(&env, &leaves);

        client.set_airdrop_root(&admin, &root);
        // Bob's proof does not match Alice's leaf.
        client.claim_airdrop(&alice, &1_000, &proofs[1]);
    }

    #[test]
    #[should_panic(expected = "Airdrop already claimed")]
    fn test_airdrop_double_claim_panics() {
        let (env, admin, client) = setup();
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        let leaves = [(alice.clone(), 1_000i128), (bob.clone(), 2_500i128)];
        let (root, proofs) = build_merkle_tree(&env, &leaves);

        client.set_airdrop_root(&admin, &root);
        client.claim_airdrop(&alice, &1_000, &proofs[0]);
        client.claim_airdrop(&alice, &1_000, &proofs[0]);
    }
}
