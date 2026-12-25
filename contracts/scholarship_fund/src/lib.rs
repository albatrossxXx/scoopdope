#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token, Address, Env, Symbol, Vec,
};

/// Storage keys used by the scholarship fund contract.
#[contracttype]
pub enum DataKey {
    Admin,
    FundBalance,
    Token,
    Application(u64),
    ApplicationCount,
    DonorTotal(Address),
    CertificateContract,
}

/// A scholarship application submitted by a student.
#[contracttype]
#[derive(Clone)]
pub struct ScholarshipApplication {
    pub id: u64,
    pub student: Address,
    pub amount_requested: i128,
    pub status: u8,
    pub applied_at: u64,
}

const DONATE: Symbol = symbol_short!("donate");
const APPLY: Symbol = symbol_short!("apply");
const APPROVE: Symbol = symbol_short!("appr");
const DISTRIBUTE: Symbol = symbol_short!("dist");
const DISBURSE: Symbol = symbol_short!("disb");

/// Contract managing donations and scholarship disbursements.
///
/// # Design decision (issue #1528)
/// Disbursements are validated against on-chain eligibility data using
/// **Option B — Certificate verification**. Before any funds are sent, the
/// contract cross-invokes the configured `CertificateContract` to confirm that
/// the supplied `certificate_id` is owned by the recipient and has not been
/// revoked. This reuses existing on-chain KYC/eligibility credentials rather
/// than maintaining a separate whitelist, keeping a single source of truth.
#[contract]
pub struct ScholarshipFundContract;

#[contractimpl]
impl ScholarshipFundContract {
    pub fn initialize(env: Env, admin: Address) {
        assert!(
            !env.storage().instance().has(&DataKey::Admin),
            "Already initialized"
        );
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::FundBalance, &0_i128);
        env.storage().instance().set(&DataKey::ApplicationCount, &0_u64);
    }

    /// Configures the token used for scholarship disbursements.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `token`: The address of the token contract used for payouts.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn set_token(env: Env, admin: Address, token: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set token");
        env.storage().instance().set(&DataKey::Token, &token);
    }

    /// Configures the certificate contract used to verify recipient eligibility.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `certificate_contract`: The address of the `CertificateContract`.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn set_certificate_contract(env: Env, admin: Address, certificate_contract: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set certificate contract");
        env.storage()
            .instance()
            .set(&DataKey::CertificateContract, &certificate_contract);
    }

    /// Records a donation from `donor` and increases the fund balance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `donor`: The address making the donation; must authorize the call.
    /// - `amount`: The donation amount; must be positive.
    ///
    /// # Panics
    /// Panics if `amount` is not positive.
    pub fn donate(env: Env, donor: Address, amount: i128) {
        donor.require_auth();
        assert!(amount > 0, "Donation must be positive");

        let mut balance: i128 = env
            .storage()
            .instance()
            .get(&DataKey::FundBalance)
            .unwrap_or(0);
        balance += amount;
        env.storage()
            .instance()
            .set(&DataKey::FundBalance, &balance);

        let mut donor_total: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::DonorTotal(donor.clone()))
            .unwrap_or(0);
        donor_total += amount;
        env.storage()
            .persistent()
            .set(&DataKey::DonorTotal(donor.clone()), &donor_total);

        env.events()
            .publish((DONATE, symbol_short!("fund")), (donor, amount));
    }

    /// Submits a new scholarship application for a student.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `student`: The applying student; must authorize the call.
    /// - `amount_requested`: The requested scholarship amount; must be positive.
    ///
    /// # Returns
    /// The newly assigned application id.
    ///
    /// # Panics
    /// Panics if `amount_requested` is not positive.
    pub fn apply_for_scholarship(
        env: Env,
        student: Address,
        amount_requested: i128,
    ) -> u64 {
        student.require_auth();
        assert!(amount_requested > 0, "Amount must be positive");

        let app_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ApplicationCount)
            .unwrap_or(0);

        let application = ScholarshipApplication {
            id: app_id,
            student: student.clone(),
            amount_requested,
            status: 0,
            applied_at: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Application(app_id), &application);

        env.storage()
            .instance()
            .set(&DataKey::ApplicationCount, &(app_id + 1));

        env.events()
            .publish((APPLY, symbol_short!("stud")), (student, app_id));

        app_id
    }

    /// Approves a pending scholarship application.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `app_id`: The id of the application to approve.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, the application does not
    /// exist, or it has already been processed.
    pub fn approve_application(env: Env, admin: Address, app_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can approve");

        let mut app: ScholarshipApplication = env
            .storage()
            .persistent()
            .get(&DataKey::Application(app_id))
            .expect("Application not found");

        assert!(app.status == 0, "Application already processed");
        app.status = 1;

        env.storage()
            .persistent()
            .set(&DataKey::Application(app_id), &app);

        env.events()
            .publish((APPROVE, symbol_short!("app")), app_id);
    }

    /// Rejects a pending scholarship application.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `app_id`: The id of the application to reject.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, the application does not
    /// exist, or it has already been processed.
    pub fn reject_application(env: Env, admin: Address, app_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can reject");

        let mut app: ScholarshipApplication = env
            .storage()
            .persistent()
            .get(&DataKey::Application(app_id))
            .expect("Application not found");

        assert!(app.status == 0, "Application already processed");
        app.status = 2;

        env.storage()
            .persistent()
            .set(&DataKey::Application(app_id), &app);
    }

    /// Verifies that `to` holds a valid, non-revoked certificate.
    ///
    /// Cross-invokes the configured `CertificateContract` to check that the
    /// certificate's owner matches `to` and that it has not been revoked.
    ///
    /// # Panics
    /// Panics if no certificate contract is configured, the certificate does
    /// not exist, its owner is not `to`, or it has been revoked.
    fn verify_recipient(env: &Env, to: &Address, certificate_id: u64) {
        let cert_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::CertificateContract)
            .expect("Certificate contract not configured");

        let cert_client = CertificateContractClient::new(env, &cert_contract);
        let certificate = cert_client
            .get_certificate(&certificate_id)
            .expect("Certificate not found");

        assert!(certificate.owner == *to, "Recipient does not own certificate");
        assert!(
            !cert_client.is_revoked(&certificate_id),
            "Certificate has been revoked"
        );
    }

    /// Marks an approved scholarship as distributed and deducts its amount
    /// from the recorded fund balance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `app_id`: The id of the approved application to distribute.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, the application does not
    /// exist or is not approved, or the fund balance is insufficient.
    pub fn distribute_scholarship(env: Env, admin: Address, app_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can distribute");

        let mut app: ScholarshipApplication = env
            .storage()
            .persistent()
            .get(&DataKey::Application(app_id))
            .expect("Application not found");

        assert!(app.status == 1, "Application not approved");

        let mut balance: i128 = env
            .storage()
            .instance()
            .get(&DataKey::FundBalance)
            .unwrap_or(0);
        assert!(balance >= app.amount_requested, "Insufficient fund balance");

        balance -= app.amount_requested;
        env.storage()
            .instance()
            .set(&DataKey::FundBalance, &balance);

        app.status = 3;
        env.storage()
            .persistent()
            .set(&DataKey::Application(app_id), &app);

        env.events()
            .publish((DISTRIBUTE, symbol_short!("app")), app_id);
    }

    /// Disburses scholarship funds to `to`, verifying eligibility first.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `to`: The recipient address.
    /// - `amount`: The amount to disburse; must be positive.
    /// - `certificate_id`: The certificate id proving recipient eligibility.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, `amount` is not positive,
    /// the recipient is not eligible (see `verify_recipient`), or the fund
    /// balance is insufficient.
    pub fn disburse(env: Env, admin: Address, to: Address, amount: i128, certificate_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can disburse");
        assert!(amount > 0, "Amount must be positive");

        Self::verify_recipient(&env, &to, certificate_id);

        let mut balance: i128 = env
            .storage()
            .instance()
            .get(&DataKey::FundBalance)
            .unwrap_or(0);
        assert!(balance >= amount, "Insufficient fund balance");
        balance -= amount;
        env.storage()
            .instance()
            .set(&DataKey::FundBalance, &balance);

        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("Token not set");
        let token_client = token::Client::new(&env, &token_addr);
        token_client.transfer(&env.current_contract_address(), &to, &amount);

        env.events()
            .publish((DISBURSE, symbol_short!("to")), (to, amount));
    }
}

/// Minimal client interface for the `CertificateContract` used for eligibility
/// verification. Only the methods required by this contract are declared.
#[soroban_sdk::contractclient(name = "CertificateContractClient")]
pub trait CertificateContract {
    fn get_certificate(env: Env, certificate_id: u64) -> Option<Certificate>;
    fn is_revoked(env: Env, certificate_id: u64) -> bool;
}

/// Certificate record returned by the `CertificateContract`.
#[contracttype]
#[derive(Clone)]
pub struct Certificate {
    pub id: u64,
    pub owner: Address,
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::{Env, IntoVal, Symbol};

    #[contract]
    pub struct MockCertificateContract;

    #[contractimpl]
    impl MockCertificateContract {
        pub fn get_certificate(env: Env, certificate_id: u64) -> Option<Certificate> {
            env.storage()
                .persistent()
                .get(&DataKey::Application(certificate_id))
                .map(|c: Certificate| c)
        }

        pub fn is_revoked(env: Env, certificate_id: u64) -> bool {
            env.storage()
                .persistent()
                .get(&(Symbol::new(&env, "revoked"), certificate_id))
                .unwrap_or(false)
        }
    }

    fn setup() -> (Env, ScholarshipFundContractClient<'static>, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, ScholarshipFundContract);
        let client = ScholarshipFundContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        let cert_id = env.register_contract(None, MockCertificateContract);
        client.set_certificate_contract(&admin, &cert_id);
        (env, client, admin, cert_id)
    }

    #[test]
    fn disburse_to_eligible_recipient_succeeds() {
        let (env, client, admin, cert_id) = setup();
        let recipient = Address::generate(&env);
        client.donate(&admin, &1000);

        env.as_contract(&cert_id, || {
            env.storage().persistent().set(
                &DataKey::Application(1),
                &Certificate {
                    id: 1,
                    owner: recipient.clone(),
                },
            );
        });

        client.disburse(&admin, &recipient, &500, &1);
    }

    #[test]
    #[should_panic]
    fn disburse_to_ineligible_recipient_panics() {
        let (env, client, admin, _cert_id) = setup();
        let recipient = Address::generate(&env);
        client.donate(&admin, &1000);

        // No certificate exists for this recipient, so verification must fail.
        client.disburse(&admin, &recipient, &500, &99);
    }
}
