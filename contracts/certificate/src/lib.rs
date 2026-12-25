#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, String, Symbol, Vec,
};

// =============================================================================
// Storage keys
// =============================================================================

/// Storage keys used by the certificate contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Certificate record keyed by certificate id.
    Certificate(u64),                    // id → CertificateRecord
    /// List of certificate ids owned by an address.
    OwnerCertificates(Address),          // owner → Vec<u64>
    /// Monotonically increasing counter for the next certificate id.
    NextId,                              // u64 counter
    /// Revocation record keyed by certificate id.
    Revocation(u64),                     // id → RevocationRecord
    /// Revocation flag keyed by certificate id.
    Revoked(u64),                        // id → bool revocation flag
}

// =============================================================================
// Types
// =============================================================================

/// A certificate issued to a recipient.
#[contracttype]
#[derive(Clone)]
pub struct CertificateRecord {
    /// Unique certificate id.
    pub id: u64,
    /// Address of the certificate owner.
    pub owner: Address,
    /// Identifier of the course the certificate was issued for.
    pub course_id: Symbol,
    /// URL pointing to the certificate metadata.
    pub metadata_url: String,
    /// Ledger timestamp at which the certificate was issued.
    pub issued_at: u64,
}

/// Record describing why and when a certificate was revoked.
#[contracttype]
#[derive(Clone)]
pub struct RevocationRecord {
    /// Id of the revoked certificate.
    pub certificate_id: u64,
    /// Ledger timestamp at which the certificate was revoked.
    pub revoked_at: u64,
    /// Human-readable reason for the revocation.
    pub reason: String,
}

// =============================================================================
// Events
// =============================================================================

const MINT: Symbol = symbol_short!("mint");
const REVOKE: Symbol = symbol_short!("revoke");
const TTL_EXT: Symbol = symbol_short!("ttl_ext");

/// Maximum number of certificates revocable in one `batch_revoke` call.
const MAX_BATCH_REVOKE: u32 = 100;

// =============================================================================
// Contract
// =============================================================================

/// Soulbound certificate contract.
#[contract]
pub struct CertificateContract;

#[contractimpl]
impl CertificateContract {
    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /// Initializes the contract with the given administrator.
    ///
    /// # Parameters
    /// - `admin`: Address that will be allowed to mint and revoke certificates.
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

    /// Returns the address of the contract administrator.
    ///
    /// # Returns
    /// The administrator address stored during initialization.
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    // -------------------------------------------------------------------------
    // TTL maintenance (admin only)
    // -------------------------------------------------------------------------

    /// Extends the TTL of the instance storage and of all enumerable persistent
    /// entries so that critical certificate data is never evicted.
    ///
    /// Callable by the stored admin (backend maintenance account) on a
    /// scheduled basis.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        // Extend every certificate record and its owner index entry.
        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1);
        for id in 1..next_id {
            let cert_key = DataKey::Certificate(id);
            if env.storage().persistent().has(&cert_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&cert_key, threshold, extend_to);
            }

            let rev_key = DataKey::Revocation(id);
            if env.storage().persistent().has(&rev_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&rev_key, threshold, extend_to);
            }

            let revoked_key = DataKey::Revoked(id);
            if env.storage().persistent().has(&revoked_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&revoked_key, threshold, extend_to);
            }
        }

        // Extend the owner → certificates index for every known owner.
        for id in 1..next_id {
            if let Some(cert) = env
                .storage()
                .persistent()
                .get::<DataKey, CertificateRecord>(&DataKey::Certificate(id))
            {
                let owner_key = DataKey::OwnerCertificates(cert.owner);
                if env.storage().persistent().has(&owner_key) {
                    env.storage()
                        .persistent()
                        .extend_ttl(&owner_key, threshold, extend_to);
                }
            }
        }

        env.events()
            .publish((TTL_EXT, symbol_short!("admin")), (threshold, extend_to));
    }

    // -------------------------------------------------------------------------
    // Minting (admin only)
    // -------------------------------------------------------------------------

    /// Mints a new certificate for a recipient.
    ///
    /// # Parameters
    /// - `admin`: Administrator address authorizing the mint.
    /// - `recipient`: Address that will own the certificate.
    /// - `course_id`: Identifier of the course the certificate is issued for.
    /// - `metadata_url`: URL pointing to the certificate metadata.
    ///
    /// # Returns
    /// The id of the newly minted certificate.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator.
    pub fn mint_certificate(
        env: Env,
        admin: Address,
        recipient: Address,
        course_id: Symbol,
        metadata_url: String,
    ) -> u64 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can mint");

        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap();
        let cert = CertificateRecord {
            id,
            owner: recipient.clone(),
            course_id: course_id.clone(),
            metadata_url,
            issued_at: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Certificate(id), &cert);

        // Add to owner's certificate list
        let owner_key = DataKey::OwnerCertificates(recipient.clone());
        let mut certs: soroban_sdk::Vec<u64> = env
            .storage()
            .persistent()
            .get(&owner_key)
            .unwrap_or_else(|| soroban_sdk::vec![&env]);
        certs.push_back(id);
        env.storage().persistent().set(&owner_key, &certs);

        // Increment counter
        env.storage()
            .instance()
            .set(&DataKey::NextId, &(id + 1));

        env.events()
            .publish((MINT, symbol_short!("to"), recipient), (id, course_id));

        #[cfg(test)]
        Self::assert_invariants(&env);

        id
    }

    // -------------------------------------------------------------------------
    // Reading
    // -------------------------------------------------------------------------

    /// Fetches a certificate by its id.
    ///
    /// # Parameters
    /// - `id`: Id of the certificate to look up.
    ///
    /// # Returns
    /// `Some(CertificateRecord)` if the certificate exists, otherwise `None`.
    pub fn get_certificate(env: Env, id: u64) -> Option<CertificateRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Certificate(id))
    }

    /// Returns all certificates owned by an address.
    ///
    /// # Parameters
    /// - `owner`: Address whose certificates should be returned.
    ///
    /// # Returns
    /// A vector of `CertificateRecord` entries owned by `owner`; empty if none exist.
    pub fn get_certificates_by_owner(env: Env, owner: Address) -> soroban_sdk::Vec<CertificateRecord> {
        let owner_key = DataKey::OwnerCertificates(owner.clone());
        let ids: soroban_sdk::Vec<u64> = match env.storage().persistent().get(&owner_key) {
            Some(i) => i,
            None => return soroban_sdk::vec![&env],
        };

        let mut results = soroban_sdk::vec![&env];
        for id in ids.iter() {
            if let Some(cert) = env.storage().persistent().get(&DataKey::Certificate(id)) {
                results.push_back(cert);
            }
        }
        results
    }

    // -------------------------------------------------------------------------
    // Revocation (admin only)
    // -------------------------------------------------------------------------

    /// Revokes an existing certificate.
    ///
    /// # Parameters
    /// - `admin`: Administrator address authorizing the revocation.
    /// - `cert_id`: Id of the certificate to revoke.
    /// - `reason`: Human-readable reason for the revocation.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator, if the certificate does not
    /// exist, or if it has already been revoked.
    pub fn revoke_certificate(env: Env, admin: Address, cert_id: u64, reason: String) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can revoke");
        Self::revoke_one(&env, cert_id, reason);

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    /// Revokes up to [`MAX_BATCH_REVOKE`] certificates in a single transaction.
    ///
    /// The batch is atomic: if any id cannot be revoked, none are.
    ///
    /// # Parameters
    /// - `admin`: Administrator address authorizing the revocation.
    /// - `ids`: Ids of the certificates to revoke.
    /// - `reason`: Human-readable reason recorded for every certificate.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored administrator, if more than
    /// [`MAX_BATCH_REVOKE`] ids are given, or if any certificate does not exist, has
    /// already been revoked, or is listed twice.
    pub fn batch_revoke(env: Env, admin: Address, ids: Vec<u64>, reason: String) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can revoke");
        assert!(
            ids.len() <= MAX_BATCH_REVOKE,
            "Batch size exceeds maximum of 100"
        );

        for id in ids.iter() {
            Self::revoke_one(&env, id, reason.clone());
        }

        #[cfg(test)]
        Self::assert_invariants(&env);
    }

    /// Writes the revocation of one certificate. Callers must authorize the admin first.
    fn revoke_one(env: &Env, cert_id: u64, reason: String) {
        assert!(
            env.storage()
                .persistent()
                .has(&DataKey::Certificate(cert_id)),
            "Certificate not found"
        );
        assert!(
            !env.storage()
                .persistent()
                .has(&DataKey::Revocation(cert_id)),
            "Certificate already revoked"
        );

        let revocation = RevocationRecord {
            certificate_id: cert_id,
            revoked_at: env.ledger().timestamp(),
            reason: reason.clone(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Revocation(cert_id), &revocation);
        env.storage()
            .persistent()
            .set(&DataKey::Revoked(cert_id), &true);

        env.events()
            .publish((REVOKE, symbol_short!("cert_id")), (cert_id, reason));
    }

    /// Checks whether a certificate has been revoked.
    ///
    /// # Parameters
    /// - `cert_id`: Id of the certificate to check.
    ///
    /// # Returns
    /// `true` if the certificate is revoked, otherwise `false`.
    pub fn is_revoked(env: Env, cert_id: u64) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Revoked(cert_id))
            .unwrap_or(false)
    }

    /// Checks whether a certificate exists and has not been revoked.
    ///
    /// # Parameters
    /// - `cert_id`: Id of the certificate to check.
    ///
    /// # Returns
    /// `true` if the certificate exists and is not revoked, otherwise `false`.
    pub fn is_valid(env: Env, cert_id: u64) -> bool {
        if !env
            .storage()
            .persistent()
            .has(&DataKey::Certificate(cert_id))
        {
            return false;
        }
        !env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Revoked(cert_id))
            .unwrap_or(false)
    }

    /// Fetches the revocation record for a certificate.
    ///
    /// # Parameters
    /// - `cert_id`: Id of the certificate to look up.
    ///
    /// # Returns
    /// `Some(RevocationRecord)` if the certificate has been revoked, otherwise `None`.
    pub fn get_revocation(env: Env, cert_id: u64) -> Option<RevocationRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Revocation(cert_id))
    }

    // -------------------------------------------------------------------------
    // Transfer (soulbound — panics)
    // -------------------------------------------------------------------------

    /// Transfers a certificate to another address.
    ///
    /// Certificates are soulbound and cannot be transferred.
    ///
    /// # Parameters
    /// - `_from`: Current owner address.
    /// - `_to`: Intended recipient address.
    /// - `_id`: Id of the certificate to transfer.
    ///
    /// # Panics
    /// Always panics with `"soulbound"`.
    pub fn transfer(_env: Env, _from: Address, _to: Address, _id: u64) {
        panic!("soulbound");
    }

    // -------------------------------------------------------------------------
    // Invariants (test-only)
    // -------------------------------------------------------------------------

    #[cfg(test)]
    fn assert_invariants(env: &Env) {
        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1);

        let mut seen_ids = soroban_sdk::vec![env];
        for id in 1..next_id {
            if let Some(cert) = env
                .storage()
                .persistent()
                .get::<DataKey, CertificateRecord>(&DataKey::Certificate(id))
            {
                assert_eq!(cert.id, id, "Certificate id does not match storage key");
                assert!(
                    !seen_ids.contains(cert.id),
                    "Duplicate certificate id detected"
                );
                seen_ids.push_back(cert.id);
            }
        }
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events as _};
    use soroban_sdk::{symbol_short, Env, IntoVal};

    fn setup() -> (Env, CertificateContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register_contract(None, CertificateContract);
        let client = CertificateContractClient::new(&env, &id);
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
    fn test_mint_certificate() {
        let (env, client, admin) = setup();
        let recipient = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert/1");

        let id = client.mint_certificate(&admin, &recipient, &course, &url);
        assert_eq!(id, 1);

        let cert = client.get_certificate(&id).unwrap();
        assert_eq!(cert.owner, recipient);
        assert_eq!(cert.course_id, course);
        assert_eq!(cert.id, 1);
    }

    #[test]
    fn test_mint_increments_id() {
        let (env, client, admin) = setup();
        let recipient = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");

        let id1 = client.mint_certificate(&admin, &recipient, &course, &url);
        let id2 = client.mint_certificate(&admin, &recipient, &course, &url);
        assert_eq!(id1, 1);
        assert_eq!(id2, 2);
    }

    #[test]
    #[should_panic(expected = "Only admin can mint")]
    fn test_non_admin_cannot_mint() {
        let (env, client, _) = setup();
        let rando = Address::generate(&env);
        let recipient = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");
        client.mint_certificate(&rando, &recipient, &course, &url);
    }

    #[test]
    fn test_get_certificates_by_owner() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course1 = symbol_short!("RUST101");
        let course2 = symbol_short!("SOL201");
        let url = String::from_str(&env, "https://example.com/cert");

        client.mint_certificate(&admin, &owner, &course1, &url);
        client.mint_certificate(&admin, &owner, &course2, &url);

        let certs = client.get_certificates_by_owner(&owner);
        assert_eq!(certs.len(), 2);
        assert_eq!(certs.get(0).unwrap().course_id, course1);
        assert_eq!(certs.get(1).unwrap().course_id, course2);
    }

    #[test]
    fn test_get_certificates_by_owner_empty() {
        let (env, client, _) = setup();
        let owner = Address::generate(&env);
        let certs = client.get_certificates_by_owner(&owner);
        assert_eq!(certs.len(), 0);
    }

    #[test]
    #[should_panic(expected = "soulbound")]
    fn test_transfer_panics() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        client.transfer(&owner, &other, &id);
    }

    #[test]
    fn test_revoke_certificate() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");
        let reason = String::from_str(&env, "Academic misconduct");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        assert!(!client.is_revoked(&id));
        assert!(client.is_valid(&id));

        client.revoke_certificate(&admin, &id, &reason);
        assert!(client.is_revoked(&id));
        assert!(!client.is_valid(&id));

        let revocation = client.get_revocation(&id).unwrap();
        assert_eq!(revocation.certificate_id, id);
        assert_eq!(revocation.reason, reason);
    }

    #[test]
    fn test_is_valid_for_issued_certificate() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        assert!(client.is_valid(&id));
    }

    #[test]
    fn test_is_valid_false_for_missing_certificate() {
        let (_, client, _) = setup();
        assert!(!client.is_valid(&999));
    }

    #[test]
    #[should_panic(expected = "Only admin can revoke")]
    fn test_non_admin_cannot_revoke() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let rando = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");
        let reason = String::from_str(&env, "Test");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        client.revoke_certificate(&rando, &id, &reason);
    }

    #[test]
    #[should_panic(expected = "Certificate not found")]
    fn test_revoke_nonexistent_certificate_panics() {
        let (env, client, admin) = setup();
        let reason = String::from_str(&env, "Test");
        client.revoke_certificate(&admin, &999, &reason);
    }

    #[test]
    #[should_panic(expected = "Certificate already revoked")]
    fn test_revoke_twice_panics() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");
        let reason = String::from_str(&env, "Test");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        client.revoke_certificate(&admin, &id, &reason);
        client.revoke_certificate(&admin, &id, &reason);
    }

    #[test]
    fn test_batch_revoke() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");
        let reason = String::from_str(&env, "Course delisted");

        let mut ids = Vec::new(&env);
        for _ in 0..3 {
            ids.push_back(client.mint_certificate(&admin, &owner, &course, &url));
        }
        let untouched = client.mint_certificate(&admin, &owner, &course, &url);

        client.batch_revoke(&admin, &ids, &reason);

        let mut expected = Vec::new(&env);
        for id in ids.iter() {
            expected.push_back((
                client.address.clone(),
                (REVOKE, symbol_short!("cert_id")).into_val(&env),
                (id, reason.clone()).into_val(&env),
            ));
        }
        let events = env.events().all();
        assert_eq!(events.slice(events.len() - 3..), expected);

        for id in ids.iter() {
            assert!(client.is_revoked(&id));
            assert_eq!(client.get_revocation(&id).unwrap().reason, reason);
        }
        assert!(client.is_valid(&untouched));
    }

    #[test]
    #[should_panic(expected = "Only admin can revoke")]
    fn test_batch_revoke_non_admin_panics() {
        let (env, client, _) = setup();
        let rando = Address::generate(&env);
        let reason = String::from_str(&env, "Test");
        client.batch_revoke(&rando, &Vec::new(&env), &reason);
    }

    #[test]
    #[should_panic(expected = "Batch size exceeds maximum of 100")]
    fn test_batch_revoke_over_limit_panics() {
        let (env, client, admin) = setup();
        let reason = String::from_str(&env, "Test");
        let mut ids = Vec::new(&env);
        for id in 1..=101_u64 {
            ids.push_back(id);
        }
        client.batch_revoke(&admin, &ids, &reason);
    }

    #[test]
    fn test_extend_ttl_extends_instance_and_persistent() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");

        let id = client.mint_certificate(&admin, &owner, &course, &url);
        client.extend_ttl(&100_000, &500_000);

        env.as_contract(&client.address, || {
            let instance_ttl = env.storage().instance().get_ttl();
            assert!(instance_ttl >= 500_000, "instance TTL not extended");

            let cert_ttl = env
                .storage()
                .persistent()
                .get_ttl(&DataKey::Certificate(id));
            assert!(cert_ttl >= 500_000, "certificate TTL not extended");

            let owner_ttl = env
                .storage()
                .persistent()
                .get_ttl(&DataKey::OwnerCertificates(owner.clone()));
            assert!(owner_ttl >= 500_000, "owner index TTL not extended");
        });
    }

    #[test]
    #[should_panic]
    fn test_extend_ttl_requires_admin_auth() {
        let env = Env::default();
        let id = env.register_contract(None, CertificateContract);
        let client = CertificateContractClient::new(&env, &id);
        let admin = Address::generate(&env);
        env.mock_all_auths();
        client.initialize(&admin);

        // No auth mocked: the admin's require_auth must fail.
        env.set_auths(&[]);
        client.extend_ttl(&100_000, &500_000);
    }

    #[test]
    #[should_panic(expected = "Certificate id does not match storage key")]
    fn test_assert_invariants_detects_duplicate_id() {
        let (env, client, admin) = setup();
        let owner = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let url = String::from_str(&env, "https://example.com/cert");

        let id = client.mint_certificate(&admin, &owner, &course, &url);

        // Inject a record whose id duplicates the existing certificate id.
        let duplicate = CertificateRecord {
            id,
            owner: owner.clone(),
            course_id: course.clone(),
            metadata_url: url.clone(),
            issued_at: env.ledger().timestamp(),
        };
        env.as_contract(&client.address, || {
            env.storage()
                .persistent()
                .set(&DataKey::Certificate(id + 1), &duplicate);
            CertificateContract::assert_invariants(&env);
        });
    }
}
