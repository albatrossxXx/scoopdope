#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, String, Symbol, Vec,
};

// =============================================================================
// Storage keys
// =============================================================================

/// Storage keys used by the badges contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract admin.
    Admin,
    /// Badge record keyed by badge id.
    Badge(u64),
    /// List of badge ids owned by an address.
    OwnerBadges(Address),
    /// Counter holding the next badge id to be minted.
    NextId,
    /// Badge type record keyed by badge type symbol.
    BadgeType(Symbol),
}

// =============================================================================
// Types
// =============================================================================

/// A single minted badge.
#[contracttype]
#[derive(Clone)]
pub struct BadgeRecord {
    /// Unique badge id.
    pub id: u64,
    /// Address that owns the badge.
    pub owner: Address,
    /// Symbol identifying the badge type.
    pub badge_type: Symbol,
    /// Ledger timestamp at which the badge was minted.
    pub minted_at: u64,
}

/// Metadata and statistics for a badge type.
#[contracttype]
#[derive(Clone)]
pub struct BadgeTypeRecord {
    /// Symbol identifying the badge type.
    pub name: Symbol,
    /// Human-readable description of the badge type.
    pub description: String,
    /// Number of badges minted for this type.
    pub total_minted: u32,
}

// =============================================================================
// Events
// =============================================================================

const MINT: Symbol = symbol_short!("mint");

// =============================================================================
// Contract
// =============================================================================

/// Soulbound badge contract.
///
/// Allows an admin to define badge types and mint non-transferable badges to
/// recipients.
#[contract]
pub struct BadgesContract;

#[contractimpl]
impl BadgesContract {
    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /// Initializes the contract with an admin address.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `admin` - Address that will be allowed to create badge types and mint badges.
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
        env.storage().instance().set(&DataKey::NextId, &1_u64);
    }

    /// Returns the address of the contract admin.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    ///
    /// # Returns
    /// The admin `Address` stored during initialization.
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    // -------------------------------------------------------------------------
    // TTL management (admin only)
    // -------------------------------------------------------------------------

    /// Extends the TTL of the instance storage and all critical persistent
    /// entries so that badge data is never lost to TTL expiry.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        // Extend every badge record and owner badge list currently stored.
        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1);
        let mut id: u64 = 1;
        while id < next_id {
            let badge_key = DataKey::Badge(id);
            if env.storage().persistent().has(&badge_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&badge_key, threshold, extend_to);
                if let Some(badge) = env
                    .storage()
                    .persistent()
                    .get::<DataKey, BadgeRecord>(&badge_key)
                {
                    let owner_key = DataKey::OwnerBadges(badge.owner);
                    if env.storage().persistent().has(&owner_key) {
                        env.storage()
                            .persistent()
                            .extend_ttl(&owner_key, threshold, extend_to);
                    }
                }
            }
            id += 1;
        }
    }

    // -------------------------------------------------------------------------
    // Badge Types (admin only)
    // -------------------------------------------------------------------------

    /// Creates a new badge type. Admin only.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `admin` - The admin address authorizing the call.
    /// * `badge_type` - Symbol identifying the new badge type.
    /// * `description` - Human-readable description of the badge type.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or if the badge type already exists.
    pub fn create_badge_type(
        env: Env,
        admin: Address,
        badge_type: Symbol,
        description: String,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can create badge types");
        assert!(
            !env.storage()
                .instance()
                .has(&DataKey::BadgeType(badge_type.clone())),
            "Badge type already exists"
        );

        let badge_type_record = BadgeTypeRecord {
            name: badge_type.clone(),
            description,
            total_minted: 0,
        };

        env.storage()
            .instance()
            .set(&DataKey::BadgeType(badge_type), &badge_type_record);
    }

    /// Returns the record for a badge type, if it exists.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `badge_type` - Symbol identifying the badge type.
    ///
    /// # Returns
    /// `Some(BadgeTypeRecord)` if the badge type exists, otherwise `None`.
    pub fn get_badge_type(env: Env, badge_type: Symbol) -> Option<BadgeTypeRecord> {
        env.storage().instance().get(&DataKey::BadgeType(badge_type))
    }

    // -------------------------------------------------------------------------
    // Minting (admin only)
    // -------------------------------------------------------------------------

    /// Mints a badge of the given type to a recipient. Admin only.
    ///
    /// Idempotent: if `recipient` already holds a badge of `badge_type`, the
    /// existing badge id is returned and no state is changed or event emitted,
    /// so callers can safely retry.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `admin` - The admin address authorizing the call.
    /// * `recipient` - Address that will own the minted badge.
    /// * `badge_type` - Symbol identifying the badge type to mint.
    ///
    /// # Returns
    /// The id of the newly minted badge, or of the badge already held.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or if the badge type does not exist.
    pub fn mint_badge(env: Env, admin: Address, recipient: Address, badge_type: Symbol) -> u64 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can mint");
        assert!(
            env.storage()
                .instance()
                .has(&DataKey::BadgeType(badge_type.clone())),
            "Badge type does not exist"
        );

        // Already awarded: return the existing badge rather than minting another.
        for badge in Self::get_badges_by_owner(env.clone(), recipient.clone()).iter() {
            if badge.badge_type == badge_type {
                return badge.id;
            }
        }

        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap();
        let badge = BadgeRecord {
            id,
            owner: recipient.clone(),
            badge_type: badge_type.clone(),
            minted_at: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Badge(id), &badge);

        // Add to owner's badge list
        let owner_key = DataKey::OwnerBadges(recipient.clone());
        let mut badges: Vec<u64> = env
            .storage()
            .persistent()
            .get(&owner_key)
            .unwrap_or_else(|| Vec::new(&env));
        badges.push_back(id);
        env.storage().persistent().set(&owner_key, &badges);

        // Update badge type stats
        let mut badge_type_record: BadgeTypeRecord = env
            .storage()
            .instance()
            .get(&DataKey::BadgeType(badge_type.clone()))
            .unwrap();
        badge_type_record.total_minted = badge_type_record
            .total_minted
            .checked_add(1)
            .expect("arithmetic overflow");
        env.storage()
            .instance()
            .set(&DataKey::BadgeType(badge_type.clone()), &badge_type_record);

        // Increment counter
        env.storage()
            .instance()
            .set(&DataKey::NextId, &(id + 1));

        env.events()
            .publish((MINT, symbol_short!("to"), recipient), (id, badge_type));

        id
    }

    // -------------------------------------------------------------------------
    // Reading
    // -------------------------------------------------------------------------

    /// Returns the badge record for the given id, if it exists.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `id` - The badge id.
    ///
    /// # Returns
    /// `Some(BadgeRecord)` if the badge exists, otherwise `None`.
    pub fn get_badge(env: Env, id: u64) -> Option<BadgeRecord> {
        env.storage().persistent().get(&DataKey::Badge(id))
    }

    /// Returns all badges owned by an address.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `owner` - Address whose badges are queried.
    ///
    /// # Returns
    /// A `Vec` of `BadgeRecord` owned by `owner` (empty if none).
    pub fn get_badges_by_owner(env: Env, owner: Address) -> Vec<BadgeRecord> {
        let owner_key = DataKey::OwnerBadges(owner.clone());
        let ids: Vec<u64> = match env.storage().persistent().get(&owner_key) {
            Some(i) => i,
            None => return Vec::new(&env),
        };

        let mut results = Vec::new(&env);
        for id in ids.iter() {
            if let Some(badge) = env.storage().persistent().get(&DataKey::Badge(id)) {
                results.push_back(badge);
            }
        }
        results
    }

    /// Checks whether an address owns at least one badge of the given type.
    ///
    /// # Arguments
    /// * `env` - The Soroban environment.
    /// * `owner` - Address whose badges are checked.
    /// * `badge_type` - Symbol identifying the badge type.
    ///
    /// # Returns
    /// `true` if `owner` holds a badge of `badge_type`, otherwise `false`.
    pub fn verify_badge(env: Env, owner: Address, badge_type: Symbol) -> bool {
        let badges = Self::get_badges_by_owner(env, owner);
        for badge in badges.iter() {
            if badge.badge_type == badge_type {
                return true;
            }
        }
        false
    }

    // -------------------------------------------------------------------------
    // Transfer (soulbound — panics)
    // -------------------------------------------------------------------------

    /// Transfers a badge. Always panics because badges are soulbound.
    ///
    /// # Arguments
    /// * `_env` - The Soroban environment.
    /// * `_from` - Current owner of the badge.
    /// * `_to` - Intended recipient of the badge.
    /// * `_id` - The badge id.
    ///
    /// # Panics
    /// Always panics with `"soulbound"`.
    pub fn transfer(_env: Env, _from: Address, _to: Address, _id: u64) {
        panic!("soulbound");
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events as _};

    fn setup() -> (Env, BadgesContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register_contract(None, BadgesContract);
        let client = BadgesContractClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin)
    }

    #[test]
    fn test_initialize_sets_admin() {
        let (_, client, admin) = setup();
        assert_eq!(client.get_admin(), admin);
    }

    #[test]
    #[should_panic(expected = "Already initialized")]
    fn test_double_initialize_panics() {
        let (_, client, admin) = setup();
        client.initialize(&admin);
    }

    #[test]
    fn test_create_badge_type() {
        let (env, client, admin) = setup();
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        let badge_type_record = client.get_badge_type(&badge_type).unwrap();
        assert_eq!(badge_type_record.name, badge_type);
        assert_eq!(badge_type_record.total_minted, 0);
    }

    #[test]
    #[should_panic(expected = "Badge type already exists")]
    fn test_create_duplicate_badge_type_panics() {
        let (env, client, admin) = setup();
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        client.create_badge_type(&admin, &badge_type, &desc);
    }

    #[test]
    #[should_panic(expected = "Only admin can create badge types")]
    fn test_non_admin_cannot_create_badge_type() {
        let (env, client, _) = setup();
        let rando = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&rando, &badge_type, &desc);
    }

    #[test]
    fn test_mint_badge() {
        let (env, client, admin) = setup();
        let recipient = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        let id = client.mint_badge(&admin, &recipient, &badge_type);
        assert_eq!(id, 1);

        let badge = client.get_badge(&id).unwrap();
        assert_eq!(badge.owner, recipient);
        assert_eq!(badge.badge_type, badge_type);
    }

    #[test]
    fn test_mint_badge_twice_is_idempotent() {
        let (env, client, admin) = setup();
        let recipient = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        let first_id = client.mint_badge(&admin, &recipient, &badge_type);
        let events_after_first = env.events().all().len();
        let second_id = client.mint_badge(&admin, &recipient, &badge_type);

        assert_eq!(first_id, second_id);
        assert_eq!(env.events().all().len(), events_after_first);

        let badges = client.get_badges_by_owner(&recipient);
        assert_eq!(badges.len(), 1);
        assert_eq!(badges.get(0).unwrap().id, first_id);
        assert!(client.get_badge(&(first_id + 1)).is_none());
        assert_eq!(client.get_badge_type(&badge_type).unwrap().total_minted, 1);
    }

    #[test]
    fn test_repeat_mint_does_not_affect_other_badges() {
        let (env, client, admin) = setup();
        let user1 = Address::generate(&env);
        let user2 = Address::generate(&env);
        let badge_type1 = symbol_short!("FIRST");
        let badge_type2 = symbol_short!("SECOND");
        let desc = String::from_str(&env, "Badge");

        client.create_badge_type(&admin, &badge_type1, &desc);
        client.create_badge_type(&admin, &badge_type2, &desc);
        assert_eq!(client.mint_badge(&admin, &user1, &badge_type1), 1);
        assert_eq!(client.mint_badge(&admin, &user1, &badge_type1), 1);

        // A different type or a different user still mints, with no id gap.
        assert_eq!(client.mint_badge(&admin, &user1, &badge_type2), 2);
        assert_eq!(client.mint_badge(&admin, &user2, &badge_type1), 3);
        // The match is found even when it is not the first badge held.
        assert_eq!(client.mint_badge(&admin, &user1, &badge_type2), 2);

        assert_eq!(client.get_badges_by_owner(&user1).len(), 2);
        assert_eq!(client.get_badges_by_owner(&user2).len(), 1);
    }

    #[test]
    #[should_panic(expected = "Badge type does not exist")]
    fn test_mint_nonexistent_badge_type_panics() {
        let (env, client, admin) = setup();
        let recipient = Address::generate(&env);
        let badge_type = symbol_short!("FAKE");

        client.mint_badge(&admin, &recipient, &badge_type);
    }

    #[test]
    #[should_panic(expected = "Only admin can mint")]
    fn test_non_admin_cannot_mint() {
        let (env, client, admin) = setup();
        let rando = Address::generate(&env);
        let recipient = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        client.mint_badge(&rando, &recipient, &badge_type);
    }

    #[test]
    fn test_get_badges_by_owner() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let badge_type1 = symbol_short!("FIRST");
        let badge_type2 = symbol_short!("SECOND");
        let desc = String::from_str(&env, "Badge");

        client.create_badge_type(&admin, &badge_type1, &desc);
        client.create_badge_type(&admin, &badge_type2, &desc);
        client.mint_badge(&admin, &owner, &badge_type1);
        client.mint_badge(&admin, &owner, &badge_type2);

        let badges = client.get_badges_by_owner(&owner);
        assert_eq!(badges.len(), 2);
        assert_eq!(badges.get(0).unwrap().badge_type, badge_type1);
        assert_eq!(badges.get(1).unwrap().badge_type, badge_type2);
    }

    #[test]
    fn test_verify_badge() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        assert!(!client.verify_badge(&owner, &badge_type));

        client.mint_badge(&admin, &owner, &badge_type);
        assert!(client.verify_badge(&owner, &badge_type));
    }

    #[test]
    fn test_badge_type_minted_count() {
        let (env, client, admin) = setup();
        let owner1 = Address::generate(&env);
        let owner2 = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        client.mint_badge(&admin, &owner1, &badge_type);
        client.mint_badge(&admin, &owner2, &badge_type);

        let badge_type_record = client.get_badge_type(&badge_type).unwrap();
        assert_eq!(badge_type_record.total_minted, 2);
    }

    #[test]
    #[should_panic(expected = "soulbound")]
    fn test_transfer_panics() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        let id = client.mint_badge(&admin, &owner, &badge_type);
        client.transfer(&owner, &other, &id);
    }

    #[test]
    fn test_extend_ttl() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let badge_type = symbol_short!("FIRST");
        let desc = String::from_str(&env, "First course completion");

        client.create_badge_type(&admin, &badge_type, &desc);
        client.mint_badge(&admin, &owner, &badge_type);

        client.extend_ttl(&100_000, &500_000);

        // Data remains readable after TTL extension.
        assert!(client.verify_badge(&owner, &badge_type));
        assert_eq!(client.get_badge(&1).unwrap().owner, owner);
    }

    #[test]
    #[should_panic]
    fn test_extend_ttl_requires_admin_auth() {
        let env = Env::default();
        let id = env.register_contract(None, BadgesContract);
        let client = BadgesContractClient::new(&env, &id);
        let admin = Address::generate(&env);
        env.mock_all_auths();
        client.initialize(&admin);

        // No mocked auths: require_auth must fail.
        env.set_auths(&[]);
        client.extend_ttl(&100_000, &500_000);
    }
}
