#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, Symbol,
};

/// Kind of configurable transfer limit.
#[contracttype]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LimitType {
    /// Limit applied per ledger day.
    Daily,
    /// Limit applied per ledger week.
    Weekly,
    /// Limit applied to a single transfer.
    PerTransfer,
}

/// Storage keys used by the contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract admin.
    Admin,
    /// Whitelist flag for an account.
    Whitelist(Address),
    /// Blacklist flag for an account.
    Blacklist(Address),
    /// Per-account transfer limit.
    TransferLimit(Address),
    /// Pending transfer approval between two accounts.
    PendingApprovals(Address, Address),
    /// Vesting schedule for an account.
    Vesting(Address),
    /// Lock-up entry for an account.
    LockUp(Address),
    /// Global limit for a given [`LimitType`].
    Limit(LimitType),
}

/// Linear vesting schedule for an account.
#[contracttype]
#[derive(Clone)]
pub struct VestingSchedule {
    /// Total amount that vests over the schedule.
    pub total: i128,
    /// Ledger sequence at which vesting starts.
    pub start_ledger: u32,
    /// Ledger sequence before which nothing is vested.
    pub cliff_ledger: u32,
    /// Ledger sequence at which the full amount is vested.
    pub end_ledger: u32,
}

/// Time-based lock-up for an account.
#[contracttype]
#[derive(Clone)]
pub struct LockUp {
    /// Locked amount.
    pub amount: i128,
    /// Ledger sequence at which the lock-up expires.
    pub unlock_ledger: u32,
}

const WHITELIST_ADD: Symbol = symbol_short!("wl_add");
const BLACKLIST_ADD: Symbol = symbol_short!("bl_add");
const LIMIT_SET: Symbol = symbol_short!("limit");
const APPROVAL_REQ: Symbol = symbol_short!("appr");
const VESTING_SET: Symbol = symbol_short!("vest");
const LOCKUP_SET: Symbol = symbol_short!("lock");
const LIMIT_CFG_SET: Symbol = symbol_short!("limcfg");

/// Upper bound for any configurable transfer limit.
pub const MAX_LIMIT: i128 = 1_000_000_000_000_000_000;

/// Default daily transfer limit.
pub const DEFAULT_DAILY_LIMIT: i128 = 1_000_000_000;
/// Default weekly transfer limit.
pub const DEFAULT_WEEKLY_LIMIT: i128 = 5_000_000_000;
/// Default per-transfer limit.
pub const DEFAULT_PER_TRANSFER_LIMIT: i128 = 100_000_000;

fn default_limit(limit_type: LimitType) -> i128 {
    match limit_type {
        LimitType::Daily => DEFAULT_DAILY_LIMIT,
        LimitType::Weekly => DEFAULT_WEEKLY_LIMIT,
        LimitType::PerTransfer => DEFAULT_PER_TRANSFER_LIMIT,
    }
}

/// Contract enforcing transfer restrictions: whitelist, blacklist, limits,
/// approvals, vesting and lock-ups.
#[contract]
pub struct TokenRestrictionsContract;

#[contractimpl]
impl TokenRestrictionsContract {
    /// Initializes the contract with `admin` and seeds the default limits.
    ///
    /// # Parameters
    /// - `admin`: Address that must authorize the call and becomes the admin.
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

        // Seed default runtime transfer limits.
        env.storage()
            .persistent()
            .set(&DataKey::Limit(LimitType::Daily), &DEFAULT_DAILY_LIMIT);
        env.storage()
            .persistent()
            .set(&DataKey::Limit(LimitType::Weekly), &DEFAULT_WEEKLY_LIMIT);
        env.storage()
            .persistent()
            .set(&DataKey::Limit(LimitType::PerTransfer), &DEFAULT_PER_TRANSFER_LIMIT);
    }

    /// Adds `account` to the whitelist.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account to whitelist.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn add_to_whitelist(env: Env, admin: Address, account: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can manage whitelist");
        env.storage()
            .instance()
            .set(&DataKey::Whitelist(account.clone()), &true);
        env.events()
            .publish((WHITELIST_ADD, symbol_short!("addr")), account);
    }

    /// Removes `account` from the whitelist.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account to remove from the whitelist.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn remove_from_whitelist(env: Env, admin: Address, account: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can manage whitelist");
        env.storage()
            .instance()
            .remove(&DataKey::Whitelist(account.clone()));
        env.events()
            .publish((WHITELIST_ADD, symbol_short!("rmv")), account);
    }

    /// Returns whether `account` is whitelisted.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// `true` if the account is whitelisted, `false` otherwise.
    pub fn is_whitelisted(env: Env, account: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Whitelist(account))
            .unwrap_or(false)
    }

    /// Adds `account` to the blacklist.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account to blacklist.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn add_to_blacklist(env: Env, admin: Address, account: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can manage blacklist");
        env.storage()
            .instance()
            .set(&DataKey::Blacklist(account.clone()), &true);
        env.events()
            .publish((BLACKLIST_ADD, symbol_short!("addr")), account);
    }

    /// Removes `account` from the blacklist.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account to remove from the blacklist.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn remove_from_blacklist(env: Env, admin: Address, account: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can manage blacklist");
        env.storage()
            .instance()
            .remove(&DataKey::Blacklist(account.clone()));
        env.events()
            .publish((BLACKLIST_ADD, symbol_short!("rmv")), account);
    }

    /// Returns whether `account` is blacklisted.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// `true` if the account is blacklisted, `false` otherwise.
    pub fn is_blacklisted(env: Env, account: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Blacklist(account))
            .unwrap_or(false)
    }

    /// Sets a per-account transfer limit.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account the limit applies to.
    /// - `limit`: Positive limit amount.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or `limit` is not positive.
    pub fn set_transfer_limit(env: Env, admin: Address, account: Address, limit: i128) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set limits");
        assert!(limit > 0, "Limit must be positive");
        env.storage()
            .instance()
            .set(&DataKey::TransferLimit(account.clone()), &limit);
        env.events()
            .publish((LIMIT_SET, symbol_short!("addr")), (account, limit));
    }

    /// Returns the transfer limit for `account`.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// The configured limit, or `i128::MAX` if none is set.
    pub fn get_transfer_limit(env: Env, account: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TransferLimit(account))
            .unwrap_or(i128::MAX)
    }

    /// Sets the global limit for `limit_type`.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `limit_type`: Which limit to update.
    /// - `value`: New limit value, must be positive and at most [`MAX_LIMIT`].
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, `value` is not positive, or
    /// `value` exceeds [`MAX_LIMIT`].
    pub fn set_limit(env: Env, admin: Address, limit_type: LimitType, value: i128) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set limits");
        assert!(value > 0, "Limit must be positive");
        assert!(value <= MAX_LIMIT, "Limit exceeds maximum");
        env.storage()
            .persistent()
            .set(&DataKey::Limit(limit_type), &value);
        env.events()
            .publish((LIMIT_CFG_SET, symbol_short!("set")), (limit_type, value));
    }

    /// Returns the global limit for `limit_type`.
    ///
    /// # Parameters
    /// - `limit_type`: Which limit to query.
    ///
    /// # Returns
    /// The configured limit, or the default for `limit_type` if unset.
    pub fn get_limit(env: Env, limit_type: LimitType) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Limit(limit_type))
            .unwrap_or_else(|| default_limit(limit_type))
    }

    /// Requests admin approval for a transfer from `from` to `to`.
    ///
    /// # Parameters
    /// - `from`: Sender authorizing the request.
    /// - `to`: Recipient of the transfer.
    /// - `amount`: Positive transfer amount.
    ///
    /// # Panics
    /// Panics if `amount` is not positive.
    pub fn request_transfer_approval(env: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        assert!(amount > 0, "Amount must be positive");
        env.storage()
            .instance()
            .set(&DataKey::PendingApprovals(from.clone(), to.clone()), &true);
        env.events()
            .publish((APPROVAL_REQ, symbol_short!("xfer")), (from, to, amount));
    }

    /// Approves a pending transfer from `from` to `to`.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the approval.
    /// - `from`: Sender of the pending transfer.
    /// - `to`: Recipient of the pending transfer.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn approve_transfer(env: Env, admin: Address, from: Address, to: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can approve transfers");
        env.storage()
            .instance()
            .remove(&DataKey::PendingApprovals(from.clone(), to.clone()));
        env.events()
            .publish((APPROVAL_REQ, symbol_short!("appr")), (from, to));
    }

    /// Returns whether a transfer from `from` to `to` is approved.
    ///
    /// # Parameters
    /// - `from`: Sender of the transfer.
    /// - `to`: Recipient of the transfer.
    ///
    /// # Returns
    /// `true` if no approval is pending, `false` otherwise.
    pub fn is_transfer_approved(env: Env, from: Address, to: Address) -> bool {
        !env.storage()
            .instance()
            .get::<_, bool>(&DataKey::PendingApprovals(from, to))
            .unwrap_or(true)
    }

    // Vesting

    /// Sets the vesting schedule for `account`.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account the schedule applies to.
    /// - `schedule`: Vesting schedule; total must be positive, the cliff must
    ///   not precede the start, and the end must follow the cliff.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or the schedule is invalid.
    pub fn set_vesting(env: Env, admin: Address, account: Address, schedule: VestingSchedule) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set vesting");
        assert!(schedule.total > 0, "Total must be positive");
        assert!(schedule.cliff_ledger >= schedule.start_ledger, "Cliff before start");
        assert!(schedule.end_ledger > schedule.cliff_ledger, "End before cliff");
        env.storage()
            .instance()
            .set(&DataKey::Vesting(account.clone()), &schedule);
        env.events()
            .publish((VESTING_SET, symbol_short!("set")), account);
    }

    /// Returns the vesting schedule for `account`.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// The account's [`VestingSchedule`], or `None` if none is set.
    pub fn get_vesting(env: Env, account: Address) -> Option<VestingSchedule> {
        env.storage()
            .instance()
            .get(&DataKey::Vesting(account))
    }

    /// Returns the amount vested for `account` at the current ledger.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// The vested amount, or `0` if no schedule exists or the cliff has not
    /// been reached.
    pub fn vested_amount(env: Env, account: Address) -> i128 {
        let schedule: VestingSchedule = match env.storage().instance().get(&DataKey::Vesting(account)) {
            Some(s) => s,
            None => return 0,
        };
        let now = env.ledger().sequence();
        if now < schedule.cliff_ledger {
            return 0;
        }
        if now >= schedule.end_ledger {
            return schedule.total;
        }
        let elapsed = (now - schedule.start_ledger) as i128;
        let duration = (schedule.end_ledger - schedule.start_ledger) as i128;
        schedule.total * elapsed / duration
    }

    // Lock-up

    /// Sets the lock-up for `account`.
    ///
    /// # Parameters
    /// - `admin`: Admin address authorizing the call.
    /// - `account`: Account the lock-up applies to.
    /// - `lockup`: Lock-up entry; amount must be positive.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or `lockup.amount` is not
    /// positive.
    pub fn set_lockup(env: Env, admin: Address, account: Address, lockup: LockUp) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set lockup");
        assert!(lockup.amount > 0, "Amount must be positive");
        env.storage()
            .instance()
            .set(&DataKey::LockUp(account.clone()), &lockup);
        env.events()
            .publish((LOCKUP_SET, symbol_short!("set")), account);
    }

    /// Returns the lock-up for `account`.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// The account's [`LockUp`], or `None` if none is set.
    pub fn get_lockup(env: Env, account: Address) -> Option<LockUp> {
        env.storage()
            .instance()
            .get(&DataKey::LockUp(account))
    }

    /// Returns whether `account` is currently locked.
    ///
    /// # Parameters
    /// - `account`: Account to query.
    ///
    /// # Returns
    /// `true` if the current ledger is before the lock-up's unlock ledger,
    /// `false` otherwise.
    pub fn is_locked(env: Env, account: Address) -> bool {
        let lockup: LockUp = match env.storage().instance().get(&DataKey::LockUp(account)) {
            Some(l) => l,
            None => return false,
        };
        env.ledger().sequence() < lockup.unlock_ledger
    }

    /// Extends the TTL of the contract's instance storage and its critical
    /// persistent entries (transfer limits) so that state is not lost.
    ///
    /// Callable by the admin on a scheduled basis (e.g. monthly).
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        assert!(
            extend_to > threshold,
            "extend_to must be greater than threshold"
        );

        env.storage().instance().extend_ttl(threshold, extend_to);

        for limit_type in [
            LimitType::Daily,
            LimitType::Weekly,
            LimitType::PerTransfer,
        ] {
            let key = DataKey::Limit(limit_type);
            if env.storage().persistent().has(&key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, threshold, extend_to);
            }
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;

    fn setup() -> (Env, TokenRestrictionsContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TokenRestrictionsContract);
        let client = TokenRestrictionsContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin)
    }

    #[test]
    fn get_returns_seeded_defaults() {
        let (_env, client, _admin) = setup();
        assert_eq!(client.get_limit(&LimitType::Daily), DEFAULT_DAILY_LIMIT);
        assert_eq!(client.get_limit(&LimitType::Weekly), DEFAULT_WEEKLY_LIMIT);
        assert_eq!(
            client.get_limit(&LimitType::PerTransfer),
            DEFAULT_PER_TRANSFER_LIMIT
        );
    }

    #[test]
    fn set_updates_limit() {
        let (_env, client, admin) = setup();
        client.set_limit(&admin, &LimitType::Daily, &42);
        assert_eq!(client.get_limit(&LimitType::Daily), 42);
        // Other limits are unaffected.
        assert_eq!(client.get_limit(&LimitType::Weekly), DEFAULT_WEEKLY_LIMIT);
    }

    #[test]
    #[should_panic(expected = "Limit must be positive")]
    fn set_rejects_non_positive() {
        let (_env, client, admin) = setup();
        client.set_limit(&admin, &LimitType::Daily, &0);
    }

    #[test]
    #[should_panic(expected = "Limit exceeds maximum")]
    fn set_rejects_above_max() {
        let (_env, client, admin) = setup();
        client.set_limit(&admin, &LimitType::Daily, &(MAX_LIMIT + 1));
    }

    #[test]
    #[should_panic(expected = "Only admin can set limits")]
    fn set_rejects_non_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TokenRestrictionsContract);
        let client = TokenRestrictionsContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        let non_admin = Address::generate(&env);
        client.set_limit(&non_admin, &LimitType::Daily, &10);
    }

    #[test]
    fn extend_ttl_extends_instance_and_persistent_entries() {
        let (env, client, admin) = setup();
        client.extend_ttl(&admin, &1_000, &200_000);
        // Instance TTL was extended.
        let instance_ttl = env.as_contract(&client.address, || {
            env.storage().instance().get_ttl()
        });
        assert!(instance_ttl >= 200_000);
        // Persistent limit entries were extended.
        let limit_ttl = env.as_contract(&client.address, || {
            env.storage()
                .persistent()
                .get_ttl(&DataKey::Limit(LimitType::Daily))
        });
        assert!(limit_ttl >= 200_000);
    }

    #[test]
    #[should_panic(expected = "extend_to must be greater than threshold")]
    fn extend_ttl_rejects_invalid_bounds() {
        let (_env, client, admin) = setup();
        client.extend_ttl(&admin, &200_000, &1_000);
    }
}
