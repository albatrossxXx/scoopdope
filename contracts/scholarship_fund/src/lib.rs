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
}

/// A scholarship application submitted by a student.
#[contracttype]
#[derive(Clone)]
pub struct ScholarshipApplication {
>>>>>>> SEARCH

<<<<<<< SEARCH
#[contract]
pub struct ScholarshipFundContract;

#[contractimpl]
impl ScholarshipFundContract {
    pub fn initialize(env: Env, admin: Address) {
=======
/// Contract managing donations and scholarship disbursements.
#[contract]
pub struct ScholarshipFundContract;

#[contractimpl]
impl ScholarshipFundContract {
    /// Initializes the contract with the given admin.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The address that will be authorized to administer the fund.
    ///
    /// # Panics
    /// Panics if the contract has already been initialized.
    pub fn initialize(env: Env, admin: Address) {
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

        let app: ScholarshipApplication = env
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

        env.events()
            .publish((DISTRIBUTE, symbol_short!("stud")), (app.student, app.amount_requested));
    }

    /// Disburses scholarship funds to a list of recipients after the selection
    /// period closes. Only the designated admin may call this. Each recipient
    /// receives the corresponding amount from the fund's token balance. The
    /// total must not exceed the recorded fund balance, otherwise the call
    /// fails with an over-disbursement error.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The stored admin address; must authorize the call.
    /// - `recipients`: The recipient addresses, in payout order.
    /// - `amounts`: The amount to pay each recipient; must match `recipients`
    ///   in length and contain only positive values.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin, the lists differ in length
    /// or are empty, any amount is not positive, the total exceeds the fund
    /// balance, or the token has not been configured.
    pub fn disburse(env: Env, admin: Address, recipients: Vec<Address>, amounts: Vec<i128>) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can disburse");

        assert!(
            recipients.len() == amounts.len(),
            "Recipients and amounts length mismatch"
        );
        assert!(recipients.len() > 0, "Recipient list is empty");

        let mut total: i128 = 0;
        for i in 0..amounts.len() {
            let amount = amounts.get(i).unwrap();
            assert!(amount > 0, "Disbursement amount must be positive");
            total += amount;
        }

        let mut balance: i128 = env
            .storage()
            .instance()
            .get(&DataKey::FundBalance)
            .unwrap_or(0);
        assert!(total <= balance, "Over-disbursement: exceeds fund balance");

        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("Token not configured");
        let token_client = token::Client::new(&env, &token_addr);

        for i in 0..recipients.len() {
            let recipient = recipients.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            token_client.transfer(&env.current_contract_address(), &recipient, &amount);
            env.events()
                .publish((DISBURSE, symbol_short!("stud")), (recipient, amount));
        }

        balance -= total;
        env.storage()
            .instance()
            .set(&DataKey::FundBalance, &balance);
    }

    /// Returns the current fund balance.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    ///
    /// # Returns
    /// The recorded fund balance, or `0` if none has been recorded.
    pub fn get_fund_balance(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::FundBalance)
            .unwrap_or(0)
    }

    /// Fetches a scholarship application by id.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `app_id`: The id of the application to look up.
    ///
    /// # Returns
    /// `Some(ScholarshipApplication)` if the application exists, otherwise `None`.
    pub fn get_application(env: Env, app_id: u64) -> Option<ScholarshipApplication> {
        env.storage()
            .persistent()
            .get(&DataKey::Application(app_id))
    }

    /// Returns the total amount donated by a given donor.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `donor`: The donor address to query.
    ///
    /// # Returns
    /// The donor's cumulative donation total, or `0` if they have not donated.
    pub fn get_donor_total(env: Env, donor: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::DonorTotal(donor))
            .unwrap_or(0)
    }

    /// Extends the TTL of the contract's instance storage and all persistent
    /// application records so critical state is not lost to expiry. Only the
    /// admin may call this; the backend invokes it on a scheduled basis.
    pub fn extend_ttl(env: Env, admin: Address, threshold: u32, extend_to: u32) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can extend TTL");

        env.storage().instance().extend_ttl(threshold, extend_to);

        let count: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ApplicationCount)
            .unwrap_or(0);
        for app_id in 0..count {
            let key = DataKey::Application(app_id);
            if env.storage().persistent().has(&key) {
                env.storage().persistent().extend_ttl(&key, threshold, extend_to);
            }
        }
    }
}

#[cfg(test)]
mod test;
