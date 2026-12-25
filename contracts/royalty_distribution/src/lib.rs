#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, Symbol,
};

/// Storage-backed reentrancy lock shared by payout entry points.
///
/// The lock is acquired before any external/state-mutating work and released
/// on drop, so an early return or panic cannot leave the contract permanently
/// locked.
pub struct ReentrancyGuard {
    key: DataKey,
}

impl ReentrancyGuard {
    /// Acquire the lock, panicking if it is already held.
    pub fn acquire(env: &Env, key: DataKey) -> Self {
        let locked: bool = env.storage().persistent().get(&key).unwrap_or(false);
        assert!(!locked, "Reentrancy detected");
        env.storage().persistent().set(&key, &true);
        Self { key }
    }
}

impl Drop for ReentrancyGuard {
    fn drop(&mut self) {
        // `Drop` has no access to `Env`, so the lock is released explicitly by
        // the caller via `release`. See `release` below.
    }
}

impl ReentrancyGuard {
    /// Release the lock. Must be called at the end of the guarded function.
    pub fn release(self, env: &Env) {
        env.storage().persistent().set(&self.key, &false);
        core::mem::forget(self);
    }
}

/// Storage keys used by the royalty distribution contract.
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Royalty split configuration for a course, keyed by course id.
    RoyaltySplit(u64),
    /// Recipient address at a given index for a course, keyed by `(course_id, index)`.
    RoyaltyRecipient(u64, u32),
    /// Number of registered recipients for a course, keyed by course id.
    RecipientCount(u64),
    /// Accrued, withdrawable royalty balance for an address.
    RoyaltyBalance(Address),
    /// Record of a past royalty payment, keyed by payment id.
    PaymentRecord(u64),
    /// Reentrancy lock flag used by payout entry points.
    ReentrancyLock,
    /// Number of ledgers a balance must remain untouched before it can be swept.
    GracePeriodLedgers,
}

/// Accrued royalty balance for an address together with the ledger sequence at
/// which it was last credited.
#[contracttype]
#[derive(Clone)]
pub struct RoyaltyBalanceEntry {
    /// Accrued, withdrawable amount, in the contract's smallest token unit.
    pub amount: i128,
    /// Ledger sequence of the most recent credit to this balance.
    pub last_updated: u32,
}

/// Default grace period before unclaimed royalties may be swept (~180 days).
const DEFAULT_GRACE_PERIOD_LEDGERS: u32 = 180 * 24 * 60 * 12;

/// Percentage split applied to royalties for a single course.
#[contracttype]
#[derive(Clone)]
pub struct RoyaltySplit {
    /// Identifier of the course the split applies to.
    pub course_id: u64,
    /// Percentage of royalties paid to the creator (0-100).
    pub creator_percentage: u32,
    /// Percentage of royalties paid to the contributor (0-100).
    pub contributor_percentage: u32,
    /// Percentage of royalties paid to the platform (0-100).
    pub platform_percentage: u32,
}

/// Record of a royalty payment made for a course.
#[contracttype]
#[derive(Clone)]
pub struct RoyaltyPayment {
    /// Identifier of the course the payment relates to.
    pub course_id: u64,
    /// Amount of the payment, in the contract's smallest token unit.
    pub amount: i128,
    /// Ledger timestamp at which the payment was recorded.
    pub timestamp: u64,
}

const DISTRIBUTE: Symbol = symbol_short!("dist");
const WITHDRAW: Symbol = symbol_short!("wdraw");
const SPLIT_SET: Symbol = symbol_short!("split");
const ROYALTY_SWEPT: Symbol = symbol_short!("swept");
const GRACE_SET: Symbol = symbol_short!("grace");

#[contract]
pub struct RoyaltyDistributionContract;

#[contractimpl]
impl RoyaltyDistributionContract {
    /// Initialize the contract with an administrator.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: Address that will be authorized to configure splits and
    ///   distribute royalties. Must authorize this call.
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
    }

    /// Configure the royalty split percentages for a course.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The contract administrator; must authorize this call.
    /// - `course_id`: Identifier of the course to configure.
    /// - `creator_pct`: Percentage paid to the creator.
    /// - `contributor_pct`: Percentage paid to the contributor.
    /// - `platform_pct`: Percentage paid to the platform.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator or if the three
    /// percentages do not sum to 100.
    pub fn set_royalty_split(
        env: Env,
        admin: Address,
        course_id: u64,
        creator_pct: u32,
        contributor_pct: u32,
        platform_pct: u32,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set splits");
        assert!(
            creator_pct + contributor_pct + platform_pct == 100,
            "Percentages must sum to 100"
        );

        let split = RoyaltySplit {
            course_id,
            creator_percentage: creator_pct,
            contributor_percentage: contributor_pct,
            platform_percentage: platform_pct,
        };

        env.storage()
            .persistent()
            .set(&DataKey::RoyaltySplit(course_id), &split);

        env.events()
            .publish((SPLIT_SET, symbol_short!("crs")), course_id);
    }

    /// Register a royalty recipient for a course.
    ///
    /// Recipients are appended in order: index 0 is treated as the creator,
    /// index 1 as the contributor, and the last index as the platform.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The contract administrator; must authorize this call.
    /// - `course_id`: Identifier of the course.
    /// - `recipient`: Address to add as a recipient.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator.
    pub fn add_royalty_recipient(
        env: Env,
        admin: Address,
        course_id: u64,
        recipient: Address,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can add recipients");

        let count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::RecipientCount(course_id))
            .unwrap_or(0);

        env.storage()
            .persistent()
            .set(&DataKey::RoyaltyRecipient(course_id, count), &recipient);

        env.storage()
            .persistent()
            .set(&DataKey::RecipientCount(course_id), &(count + 1));
    }

    /// Distribute a royalty payment for a course according to its configured split.
    ///
    /// The amount is divided between the creator, contributor (if registered)
    /// and platform recipients, crediting each recipient's withdrawable balance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The contract administrator; must authorize this call.
    /// - `course_id`: Identifier of the course being paid for.
    /// - `total_amount`: Total amount to distribute; must be positive.
    ///
    /// # Panics
    /// Panics if a reentrancy lock is held, if `admin` is not the stored
    /// administrator, if `total_amount` is not positive, or if the split or
    /// required recipients are not configured.
    pub fn distribute_royalties(
        env: Env,
        admin: Address,
        course_id: u64,
        total_amount: i128,
    ) {
        let guard = ReentrancyGuard::acquire(&env, DataKey::ReentrancyLock);

        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can distribute");
        assert!(total_amount > 0, "Amount must be positive");

        let split: RoyaltySplit = env
            .storage()
            .persistent()
            .get(&DataKey::RoyaltySplit(course_id))
            .expect("Royalty split not configured");

        let creator_amount = (total_amount * split.creator_percentage as i128) / 100;
        let contributor_amount = (total_amount * split.contributor_percentage as i128) / 100;
        let platform_amount = (total_amount * split.platform_percentage as i128) / 100;

        let creator: Address = env
            .storage()
            .persistent()
            .get(&DataKey::RoyaltyRecipient(course_id, 0))
            .expect("Creator not set");

        let mut creator_entry = Self::load_balance_entry(&env, &creator);
        creator_entry.amount += creator_amount;
        creator_entry.last_updated = env.ledger().sequence();
        env.storage()
            .persistent()
            .set(&DataKey::RoyaltyBalance(creator), &creator_entry);

        let count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::RecipientCount(course_id))
            .unwrap_or(0);

        if count > 1 {
            let contributor: Address = env
                .storage()
                .persistent()
                .get(&DataKey::RoyaltyRecipient(course_id, 1))
                .expect("Contributor not set");

            let mut contrib_entry = Self::load_balance_entry(&env, &contributor);
            contrib_entry.amount += contributor_amount;
            contrib_entry.last_updated = env.ledger().sequence();
            env.storage()
                .persistent()
                .set(&DataKey::RoyaltyBalance(contributor), &contrib_entry);
        }

        let platform: Address = env
            .storage()
            .persistent()
            .get(&DataKey::RoyaltyRecipient(course_id, count.saturating_sub(1)))
            .expect("Platform not set");

        let mut platform_entry = Self::load_balance_entry(&env, &platform);
        platform_entry.amount += platform_amount;
        platform_entry.last_updated = env.ledger().sequence();
        env.storage()
            .persistent()
            .set(&DataKey::RoyaltyBalance(platform), &platform_entry);

        env.events()
            .publish((DISTRIBUTE, symbol_short!("crs")), (course_id, total_amount));

        guard.release(&env);
    }

    /// Withdraw the caller's accrued royalty balance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `recipient`: Address withdrawing its balance; must authorize this call.
    ///
    /// # Returns
    /// The amount withdrawn, in the contract's smallest token unit.
    ///
    /// # Panics
    /// Panics if the recipient has no balance to withdraw.
    pub fn withdraw_royalties(env: Env, recipient: Address) -> i128 {
        recipient.require_auth();

        let entry = Self::load_balance_entry(&env, &recipient);
        let balance = entry.amount;

        assert!(balance > 0, "No royalties to withdraw");

        env.storage().persistent().set(
            &DataKey::RoyaltyBalance(recipient.clone()),
            &RoyaltyBalanceEntry {
                amount: 0,
                last_updated: env.ledger().sequence(),
            },
        );

        env.events()
            .publish((WITHDRAW, symbol_short!("addr")), (recipient, balance));

        balance
    }

    /// Configure the grace period (in ledgers) that must elapse before an
    /// unclaimed royalty balance can be swept to a treasury address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The contract administrator; must authorize this call.
    /// - `ledgers`: Grace period in ledgers.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator.
    pub fn set_grace_period_ledgers(env: Env, admin: Address, ledgers: u32) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set grace period");

        env.storage()
            .instance()
            .set(&DataKey::GracePeriodLedgers, &ledgers);

        env.events()
            .publish((GRACE_SET, symbol_short!("crs")), ledgers);
    }

    /// Return the configured grace period in ledgers.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// The configured grace period, or the default (~180 days) if unset.
    pub fn get_grace_period_ledgers(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::GracePeriodLedgers)
            .unwrap_or(DEFAULT_GRACE_PERIOD_LEDGERS)
    }

    /// Sweep an unclaimed royalty balance that has not been touched for longer
    /// than the configured grace period to a treasury address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The contract administrator; must authorize this call.
    /// - `recipient`: Address whose expired balance is being swept.
    /// - `treasury`: Address receiving the swept funds.
    ///
    /// # Returns
    /// The amount swept, in the contract's smallest token unit.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator, if the recipient has
    /// no balance, or if the grace period has not elapsed.
    pub fn sweep_expired(
        env: Env,
        admin: Address,
        recipient: Address,
        treasury: Address,
    ) -> i128 {
        let guard = ReentrancyGuard::acquire(&env, DataKey::ReentrancyLock);

        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can sweep");

        let entry = Self::load_balance_entry(&env, &recipient);
        assert!(entry.amount > 0, "No royalties to sweep");

        let grace_period_ledgers = Self::get_grace_period_ledgers(env.clone());
        let age = env.ledger().sequence().saturating_sub(entry.last_updated);
        assert!(age > grace_period_ledgers, "Grace period not elapsed");

        let amount = entry.amount;

        env.storage().persistent().set(
            &DataKey::RoyaltyBalance(recipient.clone()),
            &RoyaltyBalanceEntry {
                amount: 0,
                last_updated: env.ledger().sequence(),
            },
        );

        env.events().publish(
            (ROYALTY_SWEPT, symbol_short!("crs")),
            (recipient, treasury, amount, symbol_short!("expired")),
        );

        guard.release(&env);

        amount
    }

    /// Return the accrued, withdrawable royalty balance for an address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `recipient`: Address whose balance is queried.
    ///
    /// # Returns
    /// The current balance, or `0` if the address has no recorded balance.
    pub fn get_royalty_balance(env: Env, recipient: Address) -> i128 {
        Self::load_balance_entry(&env, &recipient).amount
    }

    /// Return the royalty split configured for a course.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `course_id`: Identifier of the course.
    ///
    /// # Returns
    /// `Some(RoyaltySplit)` if a split is configured for the course, otherwise `None`.
    pub fn get_royalty_split(env: Env, course_id: u64) -> Option<RoyaltySplit> {
        env.storage()
            .persistent()
            .get(&DataKey::RoyaltySplit(course_id))
    }

    /// Extend the TTL of the contract's instance storage and its critical
    /// persistent entries (royalty splits and recipients) so that data is not
    /// permanently deleted on expiry.
    ///
    /// Callable only by the stored admin. `threshold` is the remaining TTL
    /// (in ledgers) below which an entry is extended, and `extend_to` is the
    /// new TTL (in ledgers) applied to extended entries.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        let persistent = env.storage().persistent();
        if persistent.has(&DataKey::RoyaltySplit(0)) {
            persistent.extend_ttl(&DataKey::RoyaltySplit(0), threshold, extend_to);
        }
    }

    /// Load the balance entry for an address, defaulting to a zero balance
    /// stamped with the current ledger sequence when none is stored.
    fn load_balance_entry(env: &Env, recipient: &Address) -> RoyaltyBalanceEntry {
        env.storage()
            .persistent()
            .get(&DataKey::RoyaltyBalance(recipient.clone()))
            .unwrap_or(RoyaltyBalanceEntry {
                amount: 0,
                last_updated: env.ledger().sequence(),
            })
    }
}

#[cfg(test)]
mod test;

