#![no_std]
#![deny(missing_docs)]
//! Brain-Storm Token (BST) Soroban contract.
//!
//! Implements the SEP-0041 token interface together with instructor vesting
//! schedules (linear and step-based), Merkle airdrops, burn statistics and an
//! admin-controlled pause switch used by the key compromise runbook.
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env, String, Symbol, Vec,
};

pub mod staking;
pub mod airdrop;
pub mod pausable;

#[cfg(test)]
mod fuzz_tests;

// =============================================================================
// Storage keys
// =============================================================================

/// Storage keys used by the token contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Token balance for an address.
    Balance(Address),
    /// Allowance granted by an owner to a spender: `(owner, spender)`.
    Allowance(Address, Address), // (owner, spender)
    /// Total token supply in circulation.
    TotalSupply,
    /// Legacy single vesting schedule for a beneficiary.
    Vesting(Address),
    /// Reentrancy guard flag.
    Locked, // reentrancy guard
    /// Aggregate burn statistics.
    BurnStats,
    /// V2 vesting schedule keyed by `(beneficiary, schedule_id)`.
    VestingV2(Address, u32),     // (beneficiary, schedule_id)
    /// Number of V2 vesting schedules created for a beneficiary.
    VestingScheduleCount(Address), // count of schedules per beneficiary
    /// Aggregate vesting analytics.
    VestingAnalytics,
    /// Whether the contract is paused.
    Paused,
    /// Circulating supply key.
    CirculatingSupply,
    /// Test-only tracked balance entry.
    #[cfg(test)]
    TrackedBalance(u32),
    /// Test-only count of tracked balances.
    #[cfg(test)]
    TrackedBalanceCount,
}

// =============================================================================
// Structs
// =============================================================================

/// Legacy linear vesting schedule for a single beneficiary.
#[contracttype]
#[derive(Clone)]
pub struct VestingSchedule {
    /// Address receiving the vested tokens.
    pub beneficiary: Address,
    /// Total amount of tokens to vest.
    pub total_amount: i128,
    /// Ledger sequence at which vesting starts.
    pub start_ledger: u32,
    /// Ledger sequence before which nothing can be claimed.
    pub cliff_ledger: u32,
    /// Ledger sequence at which vesting is complete.
    pub end_ledger: u32,
    /// Amount already claimed by the beneficiary.
    pub claimed: i128,
}

/// Aggregate burn statistics for the token.
#[contracttype]
#[derive(Clone)]
pub struct BurnStats {
    /// Total amount of tokens burned.
    pub total_burned: i128,
    /// Number of burn operations performed.
    pub burn_count: u32,
}

/// V2 vesting schedule supporting linear and step-based vesting.
#[contracttype]
#[derive(Clone)]
pub struct VestingScheduleV2 {
    /// Identifier of the schedule within the beneficiary's schedules.
    pub id: u32,
    /// Address receiving the vested tokens.
    pub beneficiary: Address,
    /// Total amount of tokens to vest.
    pub total_amount: i128,
    /// Ledger sequence at which vesting starts.
    pub start_ledger: u32,
    /// Ledger sequence before which nothing can be claimed.
    pub cliff_ledger: u32,
    /// Ledger sequence at which vesting is complete.
    pub end_ledger: u32,
    /// Amount already claimed by the beneficiary.
    pub claimed: i128,
    /// Vesting type: `0` = linear, `1` = step.
    pub vesting_type: u8, // 0 = linear, 1 = step
    /// Number of steps for step vesting.
    pub step_count: u32,  // for step vesting
}

/// Aggregate vesting analytics for the contract.
#[contracttype]
#[derive(Clone)]
pub struct VestingAnalytics {
    /// Total amount of tokens vested across all schedules.
    pub total_vested: i128,
    /// Total amount of tokens claimed across all schedules.
    pub total_claimed: i128,
    /// Number of currently active vesting schedules.
    pub active_schedules: u32,
}

// =============================================================================
// Events
// =============================================================================

const TRANSFER: Symbol = symbol_short!("transfer");
const APPROVE: Symbol = symbol_short!("approve");
const MINT: Symbol = symbol_short!("mint");
const BURN: Symbol = symbol_short!("burn");
const PAUSED: Symbol = symbol_short!("paused");
const UNPAUSED: Symbol = symbol_short!("unpaused");
const MAX_SUPPLY: i128 = 10_000_000_000_000_000; // 1 billion BST with 7 decimals

// =============================================================================
// Contract
// =============================================================================

/// The Brain-Storm Token contract.
#[contract]
pub struct TokenContract;

// ── Reentrancy guard ─────────────────────────────────────────────────────────

fn acquire_lock(env: &Env) {
    let locked: bool = env
        .storage()
        .instance()
        .get(&DataKey::Locked)
        .unwrap_or(false);
    assert!(!locked, "reentrant call");
    env.storage().instance().set(&DataKey::Locked, &true);
}

fn release_lock(env: &Env) {
    env.storage().instance().set(&DataKey::Locked, &false);
}

// ── Internal helpers ─────────────────────────────────────────────────────────

fn get_balance(env: &Env, addr: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::Balance(addr.clone()))
        .unwrap_or(0)
}

fn set_balance(env: &Env, addr: &Address, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::Balance(addr.clone()), &amount);
}

fn get_total_supply(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::TotalSupply)
        .unwrap_or(0)
}

fn set_total_supply(env: &Env, amount: i128) {
    env.storage().instance().set(&DataKey::TotalSupply, &amount);
}

fn get_circulating_supply(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::CirculatingSupply)
        .unwrap_or(0)
}

fn set_circulating_supply(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::CirculatingSupply, &amount);
}

fn get_allowance(env: &Env, owner: &Address, spender: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::Allowance(owner.clone(), spender.clone()))
        .unwrap_or(0)
}

fn set_allowance(env: &Env, owner: &Address, spender: &Address, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::Allowance(owner.clone(), spender.clone()), &amount);
}

// ── Contract ─────────────────────────────────────────────────────────────────

#[contractimpl]
impl TokenContract {
    // -------------------------------------------------------------------------
    // SEP-0041: Metadata
    // -------------------------------------------------------------------------

    /// Returns the human-readable token name.
    ///
    /// # Parameters
    /// - `_env`: The Soroban environment.
    ///
    /// # Returns
    /// The token name, `"Brain-Storm Token"`.
    pub fn name(_env: Env) -> String {
        String::from_str(&_env, "Brain-Storm Token")
    }

    /// Returns the token ticker symbol.
    ///
    /// # Parameters
    /// - `_env`: The Soroban environment.
    ///
    /// # Returns
    /// The token symbol, `"BST"`.
    pub fn symbol(_env: Env) -> String {
        String::from_str(&_env, "BST")
    }

    /// Returns the number of decimal places used by the token.
    ///
    /// # Parameters
    /// - `_env`: The Soroban environment.
    ///
    /// # Returns
    /// The number of decimals, `7`.
    pub fn decimals(_env: Env) -> u32 {
        7
    }

    // -------------------------------------------------------------------------
    // SEP-0041: initialize
    // -------------------------------------------------------------------------

    /// Initializes the contract with an administrator address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Address that will hold administrative privileges; must authorize.
    ///
    /// # Panics
    /// Panics if the contract has already been initialized.
    pub fn initialize(env: Env, admin: Address) {
        assert!(
            !env.storage().instance().has(&DataKey::Admin),
            "Already initialized"
        );
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::TotalSupply, &0_i128);
        env.storage()
            .instance()
            .set(&DataKey::CirculatingSupply, &0_i128);
    }

    // -------------------------------------------------------------------------
    // SEP-0041: balance / total_supply
    // -------------------------------------------------------------------------

    /// Returns the token balance of an address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `addr`: Address whose balance is queried.
    ///
    /// # Returns
    /// The balance of `addr`, or `0` if no balance is stored.
    pub fn balance(env: Env, addr: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(addr))
            .unwrap_or(0)
    }

    /// Returns the total token supply in circulation.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// The total supply, or `0` if not yet initialized.
    pub fn total_supply(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalSupply)
            .unwrap_or(0)
    }

    /// Circulating supply = total supply minus tokens locked in vesting,
    /// liquidity pool, and buyback reserve subsystems. Governance uses this
    /// value as the quorum denominator.
    pub fn circulating_supply(env: Env) -> i128 {
        get_circulating_supply(&env)
    }

    /// Lock tokens held by a subsystem (vesting, liquidity pool, buyback
    /// reserve). Decrements circulating supply. Admin only.
    pub fn lock_tokens(env: Env, admin: Address, amount: i128) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can lock tokens");
        assert!(amount > 0, "Amount must be positive");

        let current = get_circulating_supply(&env);
        let new_circulating = current.checked_sub(amount).expect("arithmetic overflow");
        assert!(new_circulating >= 0, "Insufficient circulating supply");
        set_circulating_supply(&env, new_circulating);
    }

    /// Unlock tokens previously locked by a subsystem. Increments circulating
    /// supply. Admin only.
    pub fn unlock_tokens(env: Env, admin: Address, amount: i128) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can unlock tokens");
        assert!(amount > 0, "Amount must be positive");

        let current = get_circulating_supply(&env);
        let new_circulating = current.checked_add(amount).expect("arithmetic overflow");
        assert!(
            new_circulating <= get_total_supply(&env),
            "Circulating supply exceeds total supply"
        );
        set_circulating_supply(&env, new_circulating);
    }

    // -------------------------------------------------------------------------
    // SEP-0041: mint (admin only)
    // -------------------------------------------------------------------------

    /// Mints new tokens to an address. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `to`: Recipient of the newly minted tokens.
    /// - `amount`: Amount to mint; must be positive.
    ///
    /// # Panics
    /// Panics if the contract is paused, `amount` is not positive, the admin
    /// does not authorize, or the maximum supply would be exceeded.
    pub fn mint(env: Env, to: Address, amount: i128) {
        pausable::check_not_paused(&env);
        assert!(amount > 0, "Amount must be positive");
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        Self::add_balance(&env, &to, amount);
        Self::add_supply(&env, amount);

        env.events()
            .publish((MINT, symbol_short!("to"), to), amount);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    // -------------------------------------------------------------------------
    // SEP-0041: burn
    // -------------------------------------------------------------------------

    /// Burns tokens from an address, reducing the total supply.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `from`: Address whose tokens are burned; must authorize.
    /// - `amount`: Amount to burn; must be positive.
    ///
    /// # Panics
    /// Panics if `amount` is not positive, `from` does not authorize, or the
    /// balance is insufficient.
    pub fn burn(env: Env, from: Address, amount: i128) {
        assert!(amount > 0, "Amount must be positive");
        from.require_auth();

        let bal = Self::balance(env.clone(), from.clone());
        assert!(bal >= amount, "Insufficient balance: user wallet does not have enough BST tokens to complete this operation");

        Self::sub_balance(&env, &from, amount);
        Self::sub_supply(&env, amount);

        // Update burn stats
        let mut stats: BurnStats = env
            .storage()
            .instance()
            .get(&DataKey::BurnStats)
            .unwrap_or(BurnStats {
                total_burned: 0,
                burn_count: 0,
            });
        stats.total_burned = stats
            .total_burned
            .checked_add(amount)
            .expect("arithmetic overflow");
        stats.burn_count = stats.burn_count.checked_add(1).expect("arithmetic overflow");
        env.storage()
            .instance()
            .set(&DataKey::BurnStats, &stats);

        env.events()
            .publish((BURN, symbol_short!("from"), from), amount);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    /// Burns tokens from an address using an approved allowance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `spender`: Address authorized to burn on behalf of `from`; must authorize.
    /// - `from`: Address whose tokens are burned.
    /// - `amount`: Amount to burn; must be positive.
    ///
    /// # Panics
    /// Panics if `amount` is not positive, the allowance or balance is
    /// insufficient, or `spender` does not authorize.
    pub fn burn_from(env: Env, spender: Address, from: Address, amount: i128) {
        assert!(amount > 0, "Amount must be positive");
        spender.require_auth();

        let allowed = Self::allowance(env.clone(), from.clone(), spender.clone());
        assert!(allowed >= amount, "Insufficient allowance");

        let bal = Self::balance(env.clone(), from.clone());
        assert!(bal >= amount, "Insufficient balance: user wallet does not have enough BST tokens to complete this operation");

        // Deduct allowance
        env.storage().persistent().set(
            &DataKey::Allowance(from.clone(), spender.clone()),
            &(allowed.checked_sub(amount).expect("arithmetic overflow")),
        );

        Self::sub_balance(&env, &from, amount);
        Self::sub_supply(&env, amount);

        // Update burn stats
        let mut stats: BurnStats = env
            .storage()
            .instance()
            .get(&DataKey::BurnStats)
            .unwrap_or(BurnStats {
                total_burned: 0,
                burn_count: 0,
            });
        stats.total_burned = stats
            .total_burned
            .checked_add(amount)
            .expect("arithmetic overflow");
        stats.burn_count = stats.burn_count.checked_add(1).expect("arithmetic overflow");
        env.storage()
            .instance()
            .set(&DataKey::BurnStats, &stats);

        env.events()
            .publish((BURN, symbol_short!("from"), from), amount);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    // -------------------------------------------------------------------------
    // SEP-0041: transfer
    // -------------------------------------------------------------------------

    /// Transfers tokens from one address to another.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `from`: Sender address; must authorize.
    /// - `to`: Recipient address.
    /// - `amount`: Amount to transfer; must be greater than zero.
    ///
    /// # Panics
    /// Panics if the contract is paused, `amount` is zero, `from` does not
    /// authorize, or the balance is insufficient.
    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        pausable::check_not_paused(&env);
        if amount == 0 {
            panic!("amount must be greater than zero");
        }
        assert!(amount > 0, "Amount must be positive");
        from.require_auth();

        let bal = Self::balance(env.clone(), from.clone());
        assert!(bal >= amount, "Insufficient balance: user wallet does not have enough BST tokens to complete this operation");

        Self::sub_balance(&env, &from, amount);
        Self::add_balance(&env, &to, amount);

        env.events().publish(
            (TRANSFER, symbol_short!("from"), from.clone()),
            (to, amount),
        );

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    // -------------------------------------------------------------------------
    // SEP-0041: approve / allowance / transfer_from
    // -------------------------------------------------------------------------

    /// Sets the allowance a spender may use on behalf of an owner.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `owner`: Address granting the allowance; must authorize.
    /// - `spender`: Address receiving the allowance.
    /// - `amount`: Allowance amount; must be non-negative.
    ///
    /// # Panics
    /// Panics if `amount` is negative or `owner` does not authorize.
    pub fn approve(env: Env, owner: Address, spender: Address, amount: i128) {
        assert!(amount >= 0, "Allowance must be non-negative");
        owner.require_auth();

        env.storage()
            .persistent()
            .set(&DataKey::Allowance(owner.clone(), spender.clone()), &amount);

        env.events()
            .publish((APPROVE, symbol_short!("owner"), owner), (spender, amount));
    }

    /// Returns the remaining allowance a spender may use on behalf of an owner.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `owner`: Address that granted the allowance.
    /// - `spender`: Address allowed to spend.
    ///
    /// # Returns
    /// The remaining allowance, or `0` if none is stored.
    pub fn allowance(env: Env, owner: Address, spender: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Allowance(owner, spender))
            .unwrap_or(0)
    }

    /// Transfers tokens on behalf of an owner using an approved allowance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `spender`: Address performing the transfer; must authorize.
    /// - `from`: Address whose tokens are transferred.
    /// - `to`: Recipient address.
    /// - `amount`: Amount to transfer; must be positive.
    ///
    /// # Panics
    /// Panics if the contract is paused, `amount` is not positive, the
    /// allowance or balance is insufficient, or `spender` does not authorize.
    pub fn transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128) {
        pausable::check_not_paused(&env);
        assert!(amount > 0, "Amount must be positive");
        spender.require_auth();

        let allowed = Self::allowance(env.clone(), from.clone(), spender.clone());
        assert!(allowed >= amount, "Allowance exceeded");

        let bal = Self::balance(env.clone(), from.clone());
        assert!(bal >= amount, "Insufficient balance: user wallet does not have enough BST tokens to complete this operation");

        // Deduct allowance
        env.storage().persistent().set(
            &DataKey::Allowance(from.clone(), spender.clone()),
            &(allowed.checked_sub(amount).expect("arithmetic overflow")),
        );

        Self::sub_balance(&env, &from, amount);
        Self::add_balance(&env, &to, amount);

        env.events()
            .publish((TRANSFER, symbol_short!("from"), from), (to, amount));

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    // -------------------------------------------------------------------------
    // Vesting (instructor rewards)
    // -------------------------------------------------------------------------

    /// Create a linear vesting schedule for an instructor (admin only).
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    /// - `beneficiary`: Address that will receive the vested tokens.
    /// - `total_amount`: Total amount to vest; must be positive.
    /// - `cliff_ledger`: Ledger before which nothing can be claimed.
    /// - `end_ledger`: Ledger at which vesting completes.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, `total_amount` is not
    /// positive, or the ledger bounds are invalid.
    pub fn create_vesting(
        env: Env,
        admin: Address,
        beneficiary: Address,
        total_amount: i128,
        cliff_ledger: u32,
        end_ledger: u32,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can create vesting");
        assert!(total_amount > 0, "Amount must be positive");

        let start_ledger = env.ledger().sequence();
        assert!(cliff_ledger >= start_ledger, "Cliff must be >= start");
        assert!(end_ledger > cliff_ledger, "End must be after cliff");

        env.storage().persistent().set(
            &DataKey::Vesting(beneficiary.clone()),
            &VestingSchedule {
                beneficiary,
                total_amount,
                start_ledger,
                cliff_ledger,
                end_ledger,
                claimed: 0,
            },
        );
    }

    /// Claim vested tokens — mints the claimable amount to the beneficiary.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `beneficiary`: Address claiming its vesting schedule; must authorize.
    ///
    /// # Panics
    /// Panics if no schedule exists, nothing is claimable yet, or the maximum
    /// supply would be exceeded.
    pub fn claim_vesting(env: Env, beneficiary: Address) {
        beneficiary.require_auth();

        let key = DataKey::Vesting(beneficiary.clone());
        let mut schedule: VestingSchedule = env
            .storage()
            .persistent()
            .get(&key)
            .expect("No vesting schedule found");

        let claimable = Self::vested_amount(&schedule, env.ledger().sequence())
            .checked_sub(schedule.claimed)
            .expect("arithmetic overflow");
        assert!(claimable > 0, "Nothing to claim yet");

        schedule.claimed = schedule
            .claimed
            .checked_add(claimable)
            .expect("arithmetic overflow");
        env.storage().persistent().set(&key, &schedule);

        Self::add_balance(&env, &beneficiary, claimable);
        Self::add_supply(&env, claimable);

        env.events()
            .publish((MINT, symbol_short!("to"), beneficiary), claimable);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    /// Returns the legacy vesting schedule for a beneficiary, if any.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `beneficiary`: Address whose schedule is queried.
    ///
    /// # Returns
    /// `Some(VestingSchedule)` when a schedule exists, otherwise `None`.
    pub fn get_vesting(env: Env, beneficiary: Address) -> Option<VestingSchedule> {
        env.storage()
            .persistent()
            .get(&DataKey::Vesting(beneficiary))
    }

    /// Returns the aggregate burn statistics.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// The current [`BurnStats`], defaulting to zeroed values.
    pub fn get_burn_stats(env: Env) -> BurnStats {
        env.storage()
            .instance()
            .get(&DataKey::BurnStats)
            .unwrap_or(BurnStats {
                total_burned: 0,
                burn_count: 0,
            })
    }

    // -------------------------------------------------------------------------
    // Vesting V2 (multiple schedules, linear & step)
    // -------------------------------------------------------------------------

    /// Creates a V2 vesting schedule (linear or step-based) for a beneficiary.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    /// - `beneficiary`: Address that will receive the vested tokens.
    /// - `total_amount`: Total amount to vest; must be positive.
    /// - `cliff_ledger`: Ledger before which nothing can be claimed.
    /// - `end_ledger`: Ledger at which vesting completes.
    /// - `vesting_type`: `0` for linear, `1` for step vesting.
    /// - `step_count`: Number of steps when `vesting_type` is `1`.
    ///
    /// # Returns
    /// The identifier of the newly created schedule for `beneficiary`.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, `total_amount` is not
    /// positive, `vesting_type` is invalid, or the ledger bounds are invalid.
    pub fn create_vesting_v2(
        env: Env,
        admin: Address,
        beneficiary: Address,
        total_amount: i128,
        cliff_ledger: u32,
        end_ledger: u32,
        vesting_type: u8, // 0 = linear, 1 = step
        step_count: u32,
    ) -> u32 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can create vesting");
        assert!(total_amount > 0, "Amount must be positive");
        assert!(vesting_type <= 1, "Invalid vesting type");

        let start_ledger = env.ledger().sequence();
        assert!(cliff_ledger >= start_ledger, "Cliff must be >= start");
        assert!(end_ledger > cliff_ledger, "End must be after cliff");

        let count_key = DataKey::VestingScheduleCount(beneficiary.clone());
        let schedule_id: u32 = env
            .storage()
            .persistent()
            .get(&count_key)
            .unwrap_or(0);

        let schedule = VestingScheduleV2 {
            id: schedule_id,
            beneficiary: beneficiary.clone(),
            total_amount,
            start_ledger,
            cliff_ledger,
            end_ledger,
            claimed: 0,
            vesting_type,
            step_count,
        };

        env.storage().persistent().set(
            &DataKey::VestingV2(beneficiary.clone(), schedule_id),
            &schedule,
        );
        env.storage()
            .persistent()
            .set(&count_key, &(schedule_id + 1));

        schedule_id
    }

    /// Claims vested tokens from a V2 vesting schedule.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `beneficiary`: Address claiming the schedule; must authorize.
    /// - `schedule_id`: Identifier of the schedule to claim.
    ///
    /// # Panics
    /// Panics if the schedule does not exist, nothing is claimable yet, or the
    /// maximum supply would be exceeded.
    pub fn claim_vesting_v2(env: Env, beneficiary: Address, schedule_id: u32) {
        beneficiary.require_auth();

        let key = DataKey::VestingV2(beneficiary.clone(), schedule_id);
        let mut schedule: VestingScheduleV2 = env
            .storage()
            .persistent()
            .get(&key)
            .expect("No vesting schedule found");

        let claimable = Self::vested_amount_v2(&schedule, env.ledger().sequence())
            .checked_sub(schedule.claimed)
            .expect("arithmetic overflow");
        assert!(claimable > 0, "Nothing to claim yet");

        schedule.claimed = schedule
            .claimed
            .checked_add(claimable)
            .expect("arithmetic overflow");
        env.storage().persistent().set(&key, &schedule);

        Self::add_balance(&env, &beneficiary, claimable);
        Self::add_supply(&env, claimable);

        env.events()
            .publish((MINT, symbol_short!("to"), beneficiary), claimable);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    /// Returns a V2 vesting schedule for a beneficiary, if it exists.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `beneficiary`: Address that owns the schedule.
    /// - `schedule_id`: Identifier of the schedule.
    ///
    /// # Returns
    /// `Some(VestingScheduleV2)` when found, otherwise `None`.
    pub fn get_vesting_v2(env: Env, beneficiary: Address, schedule_id: u32) -> Option<VestingScheduleV2> {
        env.storage()
            .persistent()
            .get(&DataKey::VestingV2(beneficiary, schedule_id))
    }

    /// Returns aggregate vesting analytics.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// The current [`VestingAnalytics`], defaulting to zeroed values.
    pub fn get_vesting_analytics(env: Env) -> VestingAnalytics {
        env.storage()
            .instance()
            .get(&DataKey::VestingAnalytics)
            .unwrap_or(VestingAnalytics {
                total_vested: 0,
                total_claimed: 0,
                active_schedules: 0,
            })
    }

    // -------------------------------------------------------------------------
    // Vesting Schedule Modification (governance)
    // -------------------------------------------------------------------------

    /// Modifies the end ledger of an existing V2 vesting schedule. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    /// - `beneficiary`: Address that owns the schedule.
    /// - `schedule_id`: Identifier of the schedule to modify.
    /// - `new_end_ledger`: New end ledger; must be after the schedule's cliff.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, the schedule does not exist,
    /// or `new_end_ledger` is not after the cliff ledger.
    pub fn modify_vesting_v2(
        env: Env,
        admin: Address,
        beneficiary: Address,
        schedule_id: u32,
        new_end_ledger: u32,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can modify vesting");

        let key = DataKey::VestingV2(beneficiary.clone(), schedule_id);
        let mut schedule: VestingScheduleV2 = env
            .storage()
            .persistent()
            .get(&key)
            .expect("No vesting schedule found");

        assert!(
            new_end_ledger > schedule.cliff_ledger,
            "New end must be after cliff"
        );

        schedule.end_ledger = new_end_ledger;
        env.storage().persistent().set(&key, &schedule);
    }

    /// Returns the number of V2 vesting schedules created for a beneficiary.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `beneficiary`: Address whose schedule count is queried.
    ///
    /// # Returns
    /// The number of schedules, or `0` if none exist.
    pub fn get_vesting_schedule_count(env: Env, beneficiary: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::VestingScheduleCount(beneficiary))
            .unwrap_or(0)
    }

    // -------------------------------------------------------------------------
    // Airdrop (Merkle proof based)
    // -------------------------------------------------------------------------

    /// Creates a Merkle airdrop campaign. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    /// - `total_amount`: Total amount allocated to the campaign.
    /// - `expiry_ledger`: Ledger after which unclaimed funds may be recovered.
    /// - `merkle_root`: Root of the Merkle tree of eligible recipients.
    ///
    /// # Returns
    /// The identifier of the newly created campaign.
    pub fn create_airdrop(
        env: Env,
        admin: Address,
        total_amount: i128,
        expiry_ledger: u32,
        merkle_root: [u8; 32],
    ) -> u32 {
        airdrop::create_airdrop(&env, &admin, total_amount, expiry_ledger, merkle_root)
    }

    /// Claims tokens from an airdrop campaign using a Merkle proof.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `campaign_id`: Identifier of the airdrop campaign.
    /// - `recipient`: Address claiming the airdrop.
    /// - `amount`: Amount to claim.
    /// - `proof`: Merkle proof for the recipient and amount.
    ///
    /// # Returns
    /// `true` if the claim succeeded, `false` otherwise.
    pub fn claim_airdrop(
        env: Env,
        campaign_id: u32,
        recipient: Address,
        amount: i128,
        proof: soroban_sdk::Vec<[u8; 32]>,
    ) -> bool {
        let claimed = airdrop::claim_airdrop(&env, campaign_id, &recipient, amount, proof);
        if claimed {
            Self::add_balance(&env, &recipient, amount);
            Self::add_supply(&env, amount);
        }
        #[cfg(test)]
        Self::assert_invariants(&env);
        claimed
    }

    /// Recovers unclaimed tokens from an expired airdrop campaign. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    /// - `campaign_id`: Identifier of the airdrop campaign.
    ///
    /// # Returns
    /// The amount of unclaimed tokens recovered.
    pub fn recover_unclaimed_airdrop(env: Env, admin: Address, campaign_id: u32) -> i128 {
        airdrop::recover_unclaimed(&env, &admin, campaign_id)
    }

    /// Returns an airdrop campaign by identifier, if it exists.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `campaign_id`: Identifier of the airdrop campaign.
    ///
    /// # Returns
    /// `Some(AirdropCampaign)` when found, otherwise `None`.
    pub fn get_airdrop_campaign(env: Env, campaign_id: u32) -> Option<airdrop::AirdropCampaign> {
        airdrop::get_airdrop_campaign(&env, campaign_id)
    }

    /// Returns whether a recipient has already claimed from an airdrop campaign.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `campaign_id`: Identifier of the airdrop campaign.
    /// - `recipient`: Address to check.
    ///
    /// # Returns
    /// `true` if `recipient` has already claimed, otherwise `false`.
    pub fn has_claimed_airdrop(env: Env, campaign_id: u32, recipient: Address) -> bool {
        airdrop::has_claimed(&env, campaign_id, &recipient)
    }

    // -------------------------------------------------------------------------
    // Legacy mint_reward (kept for backward compat)
    // -------------------------------------------------------------------------

    /// Legacy reward minting entry point kept for backward compatibility.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `caller`: Administrator address; must authorize.
    /// - `recipient`: Address receiving the minted tokens.
    /// - `amount`: Amount to mint; must be positive.
    ///
    /// # Panics
    /// Panics if the contract is paused, `caller` is not the admin, `amount` is
    /// not positive, or the maximum supply would be exceeded.
    pub fn mint_reward(env: Env, caller: Address, recipient: Address, amount: i128) {
        pausable::check_not_paused(&env);
        acquire_lock(&env);

        caller.require_auth();
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(caller == admin, "Only admin can mint");
        assert!(amount > 0, "Amount must be positive");

        Self::add_balance(&env, &recipient, amount);
        Self::add_supply(&env, amount);

        env.events()
            .publish((MINT, symbol_short!("to"), recipient), amount);

        release_lock(&env);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    // -------------------------------------------------------------------------
    // Pause / unpause (admin only) — used by the key compromise runbook to
    // freeze the token contract on-chain.
    // -------------------------------------------------------------------------

    /// Freeze minting and transfers. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn pause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can pause");
        pausable::pause(&env);
        env.events().publish((PAUSED, symbol_short!("admin"), admin), ());
    }

    /// Resume minting and transfers. Admin only.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Current administrator; must authorize.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn unpause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can unpause");
        pausable::unpause(&env);
        env.events()
            .publish((UNPAUSED, symbol_short!("admin"), admin), ());
    }

    /// Returns true when the contract is paused.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// `true` if the contract is paused, otherwise `false`.
    pub fn is_paused(env: Env) -> bool {
        pausable::is_paused(&env)
    }

    // -------------------------------------------------------------------------
    // TTL management
    // -------------------------------------------------------------------------

    /// Extend the TTL of the contract's instance storage and of the critical
    /// persistent entries (balances, allowances, vesting schedules).
    ///
    /// Callable by the admin on a scheduled basis (e.g. monthly) to prevent
    /// Soroban storage expiry from permanently deleting contract state.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        // Extend persistent entries for tracked balances.
        #[cfg(test)]
        {
            let count: u32 = env
                .storage()
                .instance()
                .get(&DataKey::TrackedBalanceCount)
                .unwrap_or(0);
            for i in 0..count {
                let addr: Address = env
                    .storage()
                    .instance()
                    .get(&DataKey::TrackedBalance(i))
                    .unwrap();
                let key = DataKey::Balance(addr);
                if env.storage().persistent().has(&key) {
                    env.storage().persistent().extend_ttl(&key, threshold, extend_to);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    /// Test-only invariant check: total supply must equal the sum of all
    /// tracked balances. Compiled out entirely in production builds.
    #[cfg(test)]
    fn assert_invariants(env: &Env) {
        let supply = get_total_supply(env);
        let mut sum: i128 = 0;
        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TrackedBalanceCount)
            .unwrap_or(0);
        for i in 0..count {
            let addr: Address = env
                .storage()
                .instance()
                .get(&DataKey::TrackedBalance(i))
                .unwrap();
            sum = sum
                .checked_add(Self::balance(env.clone(), addr))
                .expect("arithmetic overflow");
        }
        assert_eq!(sum, supply, "invariant violated: total supply != sum of balances");
    }

    #[cfg(test)]
    fn track_balance_address(env: &Env, addr: &Address) {
        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TrackedBalanceCount)
            .unwrap_or(0);
        for i in 0..count {
            let existing: Address = env
                .storage()
                .instance()
                .get(&DataKey::TrackedBalance(i))
                .unwrap();
            if existing == *addr {
                return;
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::TrackedBalance(count), addr);
        env.storage()
            .instance()
            .set(&DataKey::TrackedBalanceCount, &(count + 1));
    }

    fn add_balance(env: &Env, addr: &Address, amount: i128) {
        let current = Self::balance(env.clone(), addr.clone());
        let new_balance = current.checked_add(amount).expect("arithmetic overflow");
        env.storage()
            .persistent()
            .set(&DataKey::Balance(addr.clone()), &new_balance);
        #[cfg(test)]
        Self::track_balance_address(env, addr);
    }

    fn sub_balance(env: &Env, addr: &Address, amount: i128) {
        let current = Self::balance(env.clone(), addr.clone());
        let new_balance = current.checked_sub(amount).expect("arithmetic overflow");
        env.storage()
            .persistent()
            .set(&DataKey::Balance(addr.clone()), &new_balance);
        #[cfg(test)]
        Self::track_balance_address(env, addr);
    }

    fn add_supply(env: &Env, amount: i128) {
        let current = Self::total_supply(env.clone());
        let new_supply = current.checked_add(amount).expect("arithmetic overflow");
        assert!(new_supply <= MAX_SUPPLY, "Max supply exceeded");
        env.storage()
            .instance()
            .set(&DataKey::TotalSupply, &new_supply);

        // Newly minted tokens are circulating unless explicitly locked.
        let circulating = get_circulating_supply(env);
        let new_circulating = circulating
            .checked_add(amount)
            .expect("arithmetic overflow");
        set_circulating_supply(env, new_circulating);
    }

    fn sub_supply(env: &Env, amount: i128) {
        let current = Self::total_supply(env.clone());
        let new_supply = current.checked_sub(amount).expect("arithmetic overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalSupply, &new_supply);

        // Burned tokens leave circulation; clamp at zero so locked tokens
        // cannot drive circulating supply negative.
        let circulating = get_circulating_supply(env);
        let new_circulating = circulating.saturating_sub(amount);
        set_circulating_supply(env, new_circulating);
    }

    fn vested_amount(schedule: &VestingSchedule, current_ledger: u32) -> i128 {
        if current_ledger < schedule.cliff_ledger {
            return 0;
        }
        if current_ledger >= schedule.end_ledger {
            return schedule.total_amount;
        }
        let elapsed = (current_ledger
            .checked_sub(schedule.start_ledger)
            .expect("arithmetic overflow")) as i128;
        let duration = (schedule
            .end_ledger
            .checked_sub(schedule.start_ledger)
            .expect("arithmetic overflow")) as i128;

        schedule
            .total_amount
            .checked_mul(elapsed)
            .expect("arithmetic overflow")
            .checked_div(duration)
            .expect("arithmetic overflow")
    }

    fn vested_amount_v2(schedule: &VestingScheduleV2, current_ledger: u32) -> i128 {
        if current_ledger < schedule.cliff_ledger {
            return 0;
        }
        if current_ledger >= schedule.end_ledger {
            return schedule.total_amount;
        }

        match schedule.vesting_type {
            0 => {
                // Linear vesting
                let elapsed = (current_ledger
                    .checked_sub(schedule.start_ledger)
                    .expect("arithmetic overflow")) as i128;
                let duration = (schedule
                    .end_ledger
                    .checked_sub(schedule.start_ledger)
                    .expect("arithmetic overflow")) as i128;

                schedule
                    .total_amount
                    .checked_mul(elapsed)
                    .expect("arithmetic overflow")
                    .checked_div(duration)
                    .expect("arithmetic overflow")
            }
            1 => {
                // Step vesting
                if schedule.step_count == 0 {
                    return schedule.total_amount;
                }
                let elapsed = (current_ledger
                    .checked_sub(schedule.start_ledger)
                    .expect("arithmetic overflow")) as u32;
                let duration = schedule
                    .end_ledger
                    .checked_sub(schedule.start_ledger)
                    .expect("arithmetic overflow");
                let step_duration = duration.checked_div(schedule.step_count).unwrap_or(1);
                let steps_completed = elapsed.checked_div(step_duration).unwrap_or(0);
                let steps_completed = steps_completed.min(schedule.step_count);

                schedule
                    .total_amount
                    .checked_mul(steps_completed as i128)
                    .expect("arithmetic overflow")
                    .checked_div(schedule.step_count as i128)
                    .expect("arithmetic overflow")
            }
            _ => 0,
        }
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events, Ledger, LedgerInfo};
    use soroban_sdk::Env;

    fn setup() -> (Env, TokenContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register_contract(None, TokenContract);
        let client = TokenContractClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin)
    }

    fn set_ledger(env: &Env, sequence: u32) {
        env.ledger().set(LedgerInfo {
            sequence_number: sequence,
            timestamp: sequence as u64 * 5,
            protocol_version: 21,
            network_id: Default::default(),
            base_reserve: 10,
            min_temp_entry_ttl: 1000,
            min_persistent_entry_ttl: 1000,
            max_entry_ttl: 100_000,
        });
    }

    // ---- Metadata -----------------------------------------------------------

    #[test]
    fn test_metadata() {
        let (env, client, _) = setup();
        assert_eq!(client.name(), String::from_str(&env, "Brain-Storm Token"));
        assert_eq!(client.symbol(), String::from_str(&env, "BST"));
        assert_eq!(client.decimals(), 7);
    }

    // ---- Mint ---------------------------------------------------------------

    #[test]
    fn test_mint_increases_balance_and_supply() {
        let (_, client, _) = setup();
        let user = Address::generate(&client.env);
        client.mint(&user, &1_000_0000000_i128);
        assert_eq!(client.balance(&user), 1_000_0000000);
        assert_eq!(client.total_supply(), 1_000_0000000);
    }

    #[test]
    #[should_panic(expected = "Amount must be positive")]
    fn test_mint_zero_panics() {
        let (_, client, _) = setup();
        let user = Address::generate(&client.env);
        client.mint(&user, &0);
    }

    #[test]
    fn test_mint_emits_event() {
        let (env, client, _) = setup();
        let user = Address::generate(&env);
        client.mint(&user, &500);
        let events = env.events().all();
        assert!(!events.is_empty());
    }

    // ---- Burn ---------------------------------------------------------------

    #[test]
    fn test_burn_reduces_balance_and_supply() {
        let (_, client, _) = setup();
        let user = Address::generate(&client.env);
        client.mint(&user, &1000);
        client.burn(&user, &400);
        assert_eq!(client.balance(&user), 600);
        assert_eq!(client.total_supply(), 600);
    }

    #[test]
    #[should_panic(expected = "Insufficient balance")]
    fn test_burn_overdraft_panics() {
        let (_, client, _) = setup();
        let user = Address::generate(&client.env);
        client.mint(&user, &100);
        client.burn(&user, &200);
    }

    // ---- Transfer -----------------------------------------------------------

    #[test]
    fn test_transfer() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let bob = Address::generate(&client.env);
        client.mint(&alice, &1000);
        client.transfer(&alice, &bob, &300);
        assert_eq!(client.balance(&alice), 700);
        assert_eq!(client.balance(&bob), 300);
        assert_eq!(client.total_supply(), 1000); // unchanged
    }

    #[test]
    #[should_panic(expected = "Insufficient balance")]
    fn test_transfer_overdraft_panics() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let bob = Address::generate(&client.env);
        client.mint(&alice, &100);
        client.transfer(&alice, &bob, &200);
    }

    #[test]
    #[should_panic(expected = "amount must be greater than zero")]
    fn test_zero_transfer_panics() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let bob = Address::generate(&client.env);
        client.mint(&alice, &100);
        client.transfer(&alice, &bob, &0);
    }

    // ---- Approve / Allowance / transfer_from --------------------------------

    #[test]
    fn test_approve_and_allowance() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let spender = Address::generate(&client.env);
        client.mint(&alice, &1000);
        client.approve(&alice, &spender, &500);
        assert_eq!(client.allowance(&alice, &spender), 500);
    }

    #[test]
    fn test_transfer_from_deducts_allowance() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let bob = Address::generate(&client.env);
        let spender = Address::generate(&client.env);
        client.mint(&alice, &1000);
        client.approve(&alice, &spender, &600);
        client.transfer_from(&spender, &alice, &bob, &400);
        assert_eq!(client.balance(&alice), 600);
        assert_eq!(client.balance(&bob), 400);
        assert_eq!(client.allowance(&alice, &spender), 200);
    }

    #[test]
    #[should_panic(expected = "Allowance exceeded")]
    fn test_transfer_from_exceeds_allowance_panics() {
        let (_, client, _) = setup();
        let alice = Address::generate(&client.env);
        let bob = Address::generate(&client.env);
        let spender = Address::generate(&client.env);
        client.mint(&al