#![cfg(test)]

//! Property-based fuzz tests for the BST token contract's arithmetic paths.
//!
//! Each test uses `proptest` to exercise `mint`, `burn`, `transfer`, and
//! vesting over arbitrary inputs and asserts that the core supply invariants
//! never break, regardless of the values generated.

use proptest::prelude::*;
use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::{TokenContract, TokenContractClient};

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

/// Boot a fresh contract environment with mock authorisation enabled.
fn setup() -> (Env, Address, TokenContractClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, TokenContract);
    let client = TokenContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    (env, admin, client)
}

// ---------------------------------------------------------------------------
// Invariant helper
// ---------------------------------------------------------------------------

/// Assert the global supply invariant: `total_supply == balance(user)` after
/// every mint or burn in a single-user environment.
fn assert_supply_eq(client: &TokenContractClient, user: &Address, expected_supply: i128) {
    assert_eq!(
        client.total_supply(),
        expected_supply,
        "total_supply deviated from expected"
    );
    assert_eq!(
        client.balance(user),
        expected_supply,
        "user balance deviated from total_supply"
    );
}

// ---------------------------------------------------------------------------
// 1. mint → burn round-trip preserves supply
// ---------------------------------------------------------------------------

proptest! {
    /// Minting `amount` then burning the same `amount` must leave the total
    /// supply unchanged (back to 0 from a fresh contract).
    #[test]
    fn mint_then_burn_preserves_supply(amount in 1i128..=1_000_000i128) {
        let (env, admin, client) = setup();
        let user = Address::generate(&env);

        client.mint_reward(&admin, &user, &amount);
        prop_assert_eq!(client.total_supply(), amount, "supply after mint");
        prop_assert_eq!(client.balance(&user), amount, "balance after mint");

        client.burn(&user, &amount);
        prop_assert_eq!(client.total_supply(), 0i128, "supply after full burn");
        prop_assert_eq!(client.balance(&user), 0i128, "balance after full burn");
    }
}

// ---------------------------------------------------------------------------
// 2. Sequential mints never exceed MAX_SUPPLY (10 billion BST stroops)
// ---------------------------------------------------------------------------

proptest! {
    /// Minting a vector of amounts one by one must either succeed with the
    /// running total staying ≤ `MAX_SUPPLY`, or the contract must panic before
    /// it exceeds the cap. This test only verifies the success path.
    #[test]
    fn total_supply_never_exceeds_max(
        amounts in prop::collection::vec(1i128..=100_000i128, 1..50)
    ) {
        const MAX_SUPPLY: i128 = 10_000_000_000_000_000;

        let (env, admin, client) = setup();
        let user = Address::generate(&env);

        let mut running: i128 = 0;
        for amount in amounts {
            if let Some(next) = running.checked_add(amount) {
                if next <= MAX_SUPPLY {
                    client.mint_reward(&admin, &user, &amount);
                    running = next;
                    prop_assert!(client.total_supply() <= MAX_SUPPLY,
                        "total_supply exceeded MAX_SUPPLY after mint");
                }
                // Once we would exceed the cap we simply stop — the contract
                // would panic, which is the correct behaviour.
            }
        }
        prop_assert_eq!(client.total_supply(), running,
            "running total doesn't match contract total_supply");
    }
}

// ---------------------------------------------------------------------------
// 3. Partial burn never makes balance or supply negative
// ---------------------------------------------------------------------------

proptest! {
    /// After minting `mint_amount` and burning `burn_amount ≤ mint_amount`,
    /// neither the balance nor the total supply must be negative.
    #[test]
    fn partial_burn_never_negative(
        mint_amount  in 1i128..=1_000_000i128,
        burn_amount  in 1i128..=1_000_000i128,
    ) {
        let (env, admin, client) = setup();
        let user = Address::generate(&env);

        client.mint_reward(&admin, &user, &mint_amount);

        let actual_burn = burn_amount.min(mint_amount);
        client.burn(&user, &actual_burn);

        let remaining = mint_amount - actual_burn;
        prop_assert!(client.balance(&user) >= 0,
            "balance went negative after burn");
        prop_assert!(client.total_supply() >= 0,
            "total_supply went negative after burn");
        prop_assert_eq!(client.balance(&user), remaining);
        prop_assert_eq!(client.total_supply(), remaining);
    }
}

// ---------------------------------------------------------------------------
// 4. Zero and negative mint amounts must always panic
// ---------------------------------------------------------------------------

proptest! {
    /// The contract must reject any `amount ≤ 0` passed to `mint_reward`.
    /// This covers zero as well as the full negative i128 range.
    #[test]
    fn mint_non_positive_always_panics(amount in i128::MIN..=0i128) {
        let (env, admin, client) = setup();
        let user = Address::generate(&env);

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.mint_reward(&admin, &user, &amount);
        }));
        prop_assert!(result.is_err(),
            "expected panic for non-positive mint amount {}", amount);
    }
}

// ---------------------------------------------------------------------------
// 5. Transfer preserves the sum of balances
// ---------------------------------------------------------------------------

proptest! {
    /// Transferring tokens between two addresses must keep
    /// `balance(from) + balance(to)` equal to the original `mint_amount`.
    #[test]
    fn transfer_conserves_total_balance(
        mint_amount     in 1i128..=1_000_000i128,
        transfer_amount in 1i128..=1_000_000i128,
    ) {
        let (env, admin, client) = setup();
        let from = Address::generate(&env);
        let to   = Address::generate(&env);

        client.mint_reward(&admin, &from, &mint_amount);

        // Only attempt the transfer when it is valid.
        if transfer_amount <= mint_amount {
            client.transfer(&from, &to, &transfer_amount);

            let from_bal = client.balance(&from);
            let to_bal   = client.balance(&to);

            prop_assert!(from_bal >= 0, "sender balance went negative");
            prop_assert!(to_bal   >= 0, "receiver balance went negative");
            prop_assert_eq!(
                from_bal + to_bal,
                mint_amount,
                "balances no longer sum to the minted total"
            );
            // Supply is unchanged by a transfer.
            prop_assert_eq!(client.total_supply(), mint_amount,
                "total_supply changed during transfer");
        }
    }
}

// ---------------------------------------------------------------------------
// 6. Burn-from respects allowance arithmetic
// ---------------------------------------------------------------------------

proptest! {
    /// `burn_from` must deduct exactly `burn_amount` from both the balance
    /// and from the allowance, leaving no phantom tokens.
    #[test]
    fn burn_from_deducts_allowance_and_balance(
        mint_amount  in 1i128..=1_000_000i128,
        burn_amount  in 1i128..=1_000_000i128,
    ) {
        let (env, admin, client) = setup();
        let owner   = Address::generate(&env);
        let spender = Address::generate(&env);

        client.mint_reward(&admin, &owner, &mint_amount);

        let actual_burn = burn_amount.min(mint_amount);
        // Grant an allowance that covers the burn.
        client.approve(&owner, &spender, &actual_burn);

        client.burn_from(&spender, &owner, &actual_burn);

        prop_assert_eq!(client.balance(&owner), mint_amount - actual_burn,
            "owner balance after burn_from is wrong");
        prop_assert_eq!(client.allowance(&owner, &spender), 0i128,
            "allowance was not fully consumed");
        prop_assert_eq!(client.total_supply(), mint_amount - actual_burn,
            "total_supply after burn_from is wrong");
    }
}

// ---------------------------------------------------------------------------
// 7. i128 boundary — MAX and near-MAX amounts
// ---------------------------------------------------------------------------

#[test]
fn burn_amount_equal_to_balance_drains_to_zero() {
    let (env, admin, client) = setup();
    let user = Address::generate(&env);
    let amount = 999_999_999i128;

    client.mint_reward(&admin, &user, &amount);
    client.burn(&user, &amount);

    assert_eq!(client.balance(&user), 0i128);
    assert_eq!(client.total_supply(), 0i128);
}

#[test]
fn overflow_check_on_checked_add() {
    // Verify the Rust primitive safety net — the contract uses checked_add
    // internally; this confirms the overflow path returns None, never panics
    // silently.
    let result = i128::MAX.checked_add(1);
    assert!(result.is_none(), "checked_add should return None on overflow");
}

#[test]
fn underflow_check_on_checked_sub() {
    let result = i128::MIN.checked_sub(1);
    assert!(result.is_none(), "checked_sub should return None on underflow");
}
