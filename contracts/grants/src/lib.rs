#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, vec, Address, Env, IntoVal, String,
    Symbol, Vec,
};

const TTL_THRESHOLD: u32 = 100;
const TTL_EXTEND_TO: u32 = 500;

// =============================================================================
// Storage keys
// =============================================================================

/// Storage keys used by the grants contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Address of the token contract used for fund transfers.
    TokenContract,
    /// Grant record keyed by grant id.
    Grant(u64),                          // id → GrantRecord
    /// Milestone record keyed by (grant id, milestone index).
    GrantMilestone(u64, u32),            // (grant_id, milestone_idx) → MilestoneRecord
    /// List of reports submitted for a grant, keyed by grant id.
    GrantReporting(u64),                 // id → Vec<ReportRecord>
    /// Counter holding the next grant id to be assigned.
    NextGrantId,                         // u64 counter
    /// List of grant ids belonging to an applicant.
    ApplicantGrants(Address),            // address → Vec<u64>
}

// =============================================================================
// Types
// =============================================================================

/// A grant application and its current lifecycle state.
#[contracttype]
#[derive(Clone)]
pub struct GrantRecord {
    /// Unique identifier of the grant.
    pub id: u64,
    /// Address of the applicant who owns the grant.
    pub applicant: Address,
    /// Short title of the grant.
    pub title: String,
    /// Longer description of the grant.
    pub description: String,
    /// Total amount of tokens requested for the grant.
    pub total_amount: i128,
    /// Current status: "pending", "approved", "active", "completed" or "rejected".
    pub status: Symbol,                  // "pending", "approved", "active", "completed", "rejected"
    /// Ledger timestamp when the grant was created.
    pub created_at: u64,
    /// Ledger timestamp when the grant was approved (0 if not yet approved).
    pub approved_at: u64,
    /// Number of milestones the grant is split into.
    pub milestone_count: u32,
}

/// A single milestone of a grant and its release state.
#[contracttype]
#[derive(Clone)]
pub struct MilestoneRecord {
    /// Identifier of the grant this milestone belongs to.
    pub grant_id: u64,
    /// Zero-based index of the milestone within the grant.
    pub milestone_idx: u32,
    /// Description of the milestone deliverables.
    pub description: String,
    /// Amount of tokens released when the milestone is completed.
    pub amount: i128,
    /// Whether the milestone funds have been released.
    pub released: bool,
    /// Ledger timestamp when the milestone was released (0 if not yet released).
    pub released_at: u64,
}

/// A progress report submitted by an applicant for a milestone.
#[contracttype]
#[derive(Clone)]
pub struct ReportRecord {
    /// Identifier of the grant the report belongs to.
    pub grant_id: u64,
    /// Zero-based index of the milestone the report covers.
    pub milestone_idx: u32,
    /// Zero-based index of the report within the grant's report list.
    pub report_idx: u32,
    /// Report content submitted by the applicant.
    pub content: String,
    /// Ledger timestamp when the report was submitted.
    pub submitted_at: u64,
}

// =============================================================================
// Contract
// =============================================================================

/// Contract managing milestone-based grants and their fund releases.
#[contract]
pub struct GrantsContract;

#[contractimpl]
impl GrantsContract {
    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /// Initializes the contract with an administrator and token contract.
    ///
    /// # Parameters
    /// - `admin`: Address of the administrator, must authorize this call.
    /// - `token_contract`: Address of the token contract used for transfers.
    ///
    /// # Returns
    /// Nothing. Panics if the contract has already been initialized.
    pub fn initialize(env: Env, admin: Address, token_contract: Address) {
        assert!(
            !env.storage().instance().has(&DataKey::Admin),
            "Already initialized"
        );
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::TokenContract, &token_contract);
        env.storage().instance().set(&DataKey::NextGrantId, &1_u64);

        let grant_contract = env.current_contract_address();
        let max_allowance: i128 = i128::MAX;
        let _: () = env.invoke_contract(
            &token_contract,
            &symbol_short!("approve"),
            soroban_sdk::vec![
                &env,
                admin.into_val(&env),
                grant_contract.into_val(&env),
                max_allowance.into_val(&env),
            ],
        );
    }

    /// Returns the address of the contract administrator.
    ///
    /// # Parameters
    /// - `env`: The contract environment.
    ///
    /// # Returns
    /// The administrator `Address` stored during initialization.
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    // -------------------------------------------------------------------------
    // TTL Management
    // -------------------------------------------------------------------------

    /// Extends the TTL of all critical storage entries owned by this contract.
    ///
    /// Callable by the admin on a scheduled basis (e.g. monthly) to prevent
    /// instance and persistent storage entries from expiring.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        let next_id: u64 = env.storage().instance().get(&DataKey::NextGrantId).unwrap();
        for id in 1..next_id {
            let grant_key = DataKey::Grant(id);
            if env.storage().persistent().has(&grant_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&grant_key, threshold, extend_to);
            }

            let reports_key = DataKey::GrantReporting(id);
            if env.storage().persistent().has(&reports_key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&reports_key, threshold, extend_to);
            }

            if let Some(grant) = env
                .storage()
                .persistent()
                .get::<DataKey, GrantRecord>(&grant_key)
            {
                let applicant_key = DataKey::ApplicantGrants(grant.applicant);
                if env.storage().persistent().has(&applicant_key) {
                    env.storage()
                        .persistent()
                        .extend_ttl(&applicant_key, threshold, extend_to);
                }

                for idx in 0..grant.milestone_count {
                    let milestone_key = DataKey::GrantMilestone(id, idx);
                    if env.storage().persistent().has(&milestone_key) {
                        env.storage()
                            .persistent()
                            .extend_ttl(&milestone_key, threshold, extend_to);
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Grant Application
    // -------------------------------------------------------------------------

    /// Submits a new grant application in `pending` status.
    ///
    /// # Parameters
    /// - `applicant`: Address of the applicant, must authorize this call.
    /// - `title`: Short title of the grant.
    /// - `description`: Longer description of the grant.
    /// - `total_amount`: Total token amount requested, must be positive.
    /// - `milestone_count`: Number of milestones, must be at least one.
    ///
    /// # Returns
    /// The newly assigned grant id.
    pub fn apply_for_grant(
        env: Env,
        applicant: Address,
        title: String,
        description: String,
        total_amount: i128,
        milestone_count: u32,
    ) -> u64 {
        applicant.require_auth();
        assert!(total_amount > 0, "Amount must be positive");
        assert!(milestone_count > 0, "Must have at least one milestone");

        let id: u64 = env.storage().instance().get(&DataKey::NextGrantId).unwrap();
        let grant = GrantRecord {
            id,
            applicant: applicant.clone(),
            title,
            description,
            total_amount,
            status: symbol_short!("pending"),
            created_at: env.ledger().timestamp(),
            approved_at: 0,
            milestone_count,
        };

        env.storage().persistent().set(&DataKey::Grant(id), &grant);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Grant(id), TTL_THRESHOLD, TTL_EXTEND_TO);

        // Add to applicant's grant list
        let index_key = DataKey::ApplicantGrants(applicant.clone());
        let mut grants: Vec<u64> = env
            .storage()
            .persistent()
            .get(&index_key)
            .unwrap_or_else(|| vec![&env]);
        grants.push_back(id);
        env.storage().persistent().set(&index_key, &grants);
        env.storage()
            .persistent()
            .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.storage()
            .instance()
            .set(&DataKey::NextGrantId, &(id + 1));

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("applied")),
            (id, applicant, total_amount),
        );

        id
    }

    // -------------------------------------------------------------------------
    // Grant Approval Workflow
    // -------------------------------------------------------------------------

    pub fn approve_grant(env: Env, admin: Address, grant_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can approve grants");

        let mut grant: GrantRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Grant(grant_id))
            .expect("Grant not found");

        assert!(grant.status == symbol_short!("pending"), "Grant not pending");

        grant.status = symbol_short!("approved");
        grant.approved_at = env.ledger().timestamp();
        env.storage()
            .persistent()
            .set(&DataKey::Grant(grant_id), &grant);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Grant(grant_id), TTL_THRESHOLD, TTL_EXTEND_TO);

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("approved")),
            (grant_id, grant.applicant),
        );
    }

    /// Rejects a pending grant application.
    ///
    /// # Parameters
    /// - `admin`: Address of the administrator, must authorize this call.
    /// - `grant_id`: Identifier of the grant to reject.
    ///
    /// # Returns
    /// Nothing. Panics if the caller is not the admin or the grant is not pending.
    pub fn reject_grant(env: Env, admin: Address, grant_id: u64) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can reject grants");

        let mut grant: GrantRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Grant(grant_id))
            .expect("Grant not found");

        assert!(grant.status == symbol_short!("pending"), "Grant not pending");

        grant.status = symbol_short!("rejected");
        env.storage()
            .persistent()
            .set(&DataKey::Grant(grant_id), &grant);

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("rejected")),
            (grant_id, grant.applicant),
        );
    }

    // -------------------------------------------------------------------------
    // Milestone-Based Fund Release
    // -------------------------------------------------------------------------

    /// Defines a milestone for an existing grant.
    ///
    /// # Parameters
    /// - `admin`: Address of the administrator, must authorize this call.
    /// - `grant_id`: Identifier of the grant.
    /// - `milestone_idx`: Zero-based milestone index, must be below the grant's milestone count.
    /// - `description`: Description of the milestone deliverables.
    /// - `amount`: Token amount to release for this milestone, must be positive.
    ///
    /// # Returns
    /// Nothing. Panics if the caller is not the admin or the inputs are invalid.
    pub fn set_milestone(
        env: Env,
        admin: Address,
        grant_id: u64,
        milestone_idx: u32,
        description: String,
        amount: i128,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can set milestones");

        let grant: GrantRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Grant(grant_id))
            .expect("Grant not found");

        assert!(milestone_idx < grant.milestone_count, "Invalid milestone index");
        assert!(amount > 0, "Amount must be positive");

        let milestone = MilestoneRecord {
            grant_id,
            milestone_idx,
            description,
            amount,
            released: false,
            released_at: 0,
        };

        let key = DataKey::GrantMilestone(grant_id, milestone_idx);
        env.storage().persistent().set(&key, &milestone);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("milestone")),
            (grant_id, milestone_idx, amount),
        );
    }

    /// Releases the funds of an approved milestone to the grant applicant.
    ///
    /// # Parameters
    /// - `admin`: Address of the administrator, must authorize this call.
    /// - `grant_id`: Identifier of the grant.
    /// - `milestone_idx`: Zero-based index of the milestone to release.
    ///
    /// # Returns
    /// Nothing. Transfers the milestone amount to the applicant and marks the
    /// grant `active` or `completed` as milestones are released.
    pub fn release_milestone_funds(env: Env, admin: Address, grant_id: u64, milestone_idx: u32) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can release funds");

        let mut grant: GrantRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Grant(grant_id))
            .expect("Grant not found");

        assert!(grant.status == symbol_short!("approved"), "Grant not approved");

        let key = DataKey::GrantMilestone(grant_id, milestone_idx);
        let mut milestone: MilestoneRecord = env
            .storage()
            .persistent()
            .get(&key)
            .expect("Milestone not found");

        assert!(!milestone.released, "Milestone already released");

        milestone.released = true;
        milestone.released_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &milestone);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        if grant.status == symbol_short!("approved") {
            grant.status = symbol_short!("active");
        }

        let mut all_released = true;
        for idx in 0..grant.milestone_count {
            let milestone: MilestoneRecord = env
                .storage()
                .persistent()
                .get(&DataKey::GrantMilestone(grant_id, idx))
                .expect("Milestone not found");
            if !milestone.released {
                all_released = false;
                break;
            }
        }
        if all_released {
            grant.status = symbol_short!("completed");
        }

        env.storage().persistent().set(&DataKey::Grant(grant_id), &grant);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Grant(grant_id), TTL_THRESHOLD, TTL_EXTEND_TO);

        // Transfer tokens to applicant via approved allowance
        let token_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenContract)
            .unwrap();
        let grant_contract = env.current_contract_address();
        let _: () = env.invoke_contract(
            &token_contract,
            &Symbol::new(&env, "transfer_from"),
            soroban_sdk::vec![
                &env,
                grant_contract.into_val(&env),
                admin.into_val(&env),
                grant.applicant.clone().into_val(&env),
                milestone.amount.into_val(&env),
            ],
        );

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("released")),
            (grant_id, milestone_idx, milestone.amount),
        );
    }

    // -------------------------------------------------------------------------
    // Grant Reporting
    // -------------------------------------------------------------------------

    /// Submits a milestone report and automatically releases the milestone funds.
    ///
    /// # Parameters
    /// - `applicant`: Address of the grant applicant, must authorize this call.
    /// - `grant_id`: Identifier of the grant.
    /// - `milestone_idx`: Zero-based index of the milestone being reported.
    /// - `content`: Report content describing the completed work.
    ///
    /// # Returns
    /// Nothing. Records the report, releases the milestone funds to the
    /// applicant and updates the grant status.
    pub fn submit_report(
        env: Env,
        applicant: Address,
        grant_id: u64,
        milestone_idx: u32,
        content: String,
    ) {
        applicant.require_auth();

        let mut grant: GrantRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Grant(grant_id))
            .expect("Grant not found");

        assert!(grant.applicant == applicant, "Only grant applicant can report");
        assert!(
            grant.status == symbol_short!("approved") || grant.status == symbol_short!("active"),
            "Grant not approved"
        );

        let milestone_key = DataKey::GrantMilestone(grant_id, milestone_idx);
        let mut milestone: MilestoneRecord = env
            .storage()
            .persistent()
            .get(&milestone_key)
            .expect("Milestone not found");

        assert!(!milestone.released, "Milestone already released");

        let report_key = DataKey::GrantReporting(grant_id);
        let mut reports: Vec<ReportRecord> = env
            .storage()
            .persistent()
            .get(&report_key)
            .unwrap_or_else(|| vec![&env]);

        let report = ReportRecord {
            grant_id,
            milestone_idx,
            report_idx: reports.len() as u32,
            content,
            submitted_at: env.ledger().timestamp(),
        };

        reports.push_back(report);
        env.storage().persistent().set(&report_key, &reports);
        env.storage()
            .persistent()
            .extend_ttl(&report_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        milestone.released = true;
        milestone.released_at = env.ledger().timestamp();
        env.storage().persistent().set(&milestone_key, &milestone);
        env.storage()
            .persistent()
            .extend_ttl(&milestone_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        if grant.status == symbol_short!("approved") {
            grant.status = symbol_short!("active");
        }

        let mut all_released = true;
        for idx in 0..grant.milestone_count {
            let milestone: MilestoneRecord = env
                .storage()
                .persistent()
                .get(&DataKey::GrantMilestone(grant_id, idx))
                .expect("Milestone not found");
            if !milestone.released {
                all_released = false;
                break;
            }
        }
        if all_released {
            grant.status = symbol_short!("completed");
        }

        env.storage().persistent().set(&DataKey::Grant(grant_id), &grant);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Grant(grant_id), TTL_THRESHOLD, TTL_EXTEND_TO);

        let token_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenContract)
            .unwrap();
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        let grant_contract = env.current_contract_address();
        let _: () = env.invoke_contract(
            &token_contract,
            &Symbol::new(&env, "transfer_from"),
            soroban_sdk::vec![
                &env,
                grant_contract.into_val(&env),
                admin.into_val(&env),
                grant.applicant.clone().into_val(&env),
                milestone.amount.into_val(&env),
            ],
        );

        env.events().publish(
            (symbol_short!("grants"), symbol_short!("report")),
            (grant_id, milestone_idx, reports.len() as u32),
        );
        env.events().publish(
            (symbol_short!("grants"), symbol_short!("released")),
            (grant_id, milestone_idx, milestone.amount),
        );
    }

    // -------------------------------------------------------------------------
    // Reading
    // -------------------------------------------------------------------------

    /// Fetches a grant record by id.
    ///
    /// # Parameters
    /// - `grant_id`: Identifier of the grant.
    ///
    /// # Returns
    /// `Some(GrantRecord)` if the grant exists, otherwise `None`.
    pub fn get_grant(env: Env, grant_id: u64) -> Option<GrantRecord> {
        let key = DataKey::Grant(grant_id);
        let grant = env.storage().persistent().get(&key)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Some(grant)
    }

    /// Fetches a milestone record for a grant.
    ///
    /// # Parameters
    /// - `grant_id`: Identifier of the grant.
    /// - `milestone_idx`: Zero-based index of the milestone.
    ///
    /// # Returns
    /// `Some(MilestoneRecord)` if the milestone exists, otherwise `None`.
    pub fn get_milestone(
        env: Env,
        grant_id: u64,
        milestone_idx: u32,
    ) -> Option<MilestoneRecord> {
        let key = DataKey::GrantMilestone(grant_id, milestone_idx);
        let milestone = env.storage().persistent().get(&key)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Some(milestone)
    }

    /// Returns all reports submitted for a grant.
    ///
    /// # Parameters
    /// - `grant_id`: Identifier of the grant.
    ///
    /// # Returns
    /// A vector of `ReportRecord`s, empty if no reports have been submitted.
    pub fn get_grant_reports(env: Env, grant_id: u64) -> Vec<ReportRecord> {
        let key = DataKey::GrantReporting(grant_id);
        match env.storage().persistent().get(&key) {
            Some(reports) => {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
                reports
            }
            None => vec![&env],
        }
    }

    /// Returns the ids of all grants created by an applicant.
    ///
    /// # Parameters
    /// - `applicant`: Address of the applicant.
    ///
    /// # Returns
    /// A vector of grant ids, empty if the applicant has no grants.
    pub fn get_applicant_grants(env: Env, applicant: Address) -> Vec<u64> {
        let key = DataKey::ApplicantGrants(applicant);
        match env.storage().persistent().get(&key) {
            Some(grants) => {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
                grants
            }
            None => vec![&env],
        }
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{contract, contractimpl, contracttype};
    use soroban_sdk::testutils::Address as _;

    #[contracttype]
    enum MockTokenDataKey {
        Allowance(Address, Address),
        LatestTransfer(Address),
    }

    #[contract]
    struct MockTokenContract;

    #[contractimpl]
    impl MockTokenContract {
        /// Sets the allowance granted by `owner` to `spender`.
        ///
        /// # Parameters
        /// - `owner`: Address granting the allowance, must authorize this call.
        /// - `spender`: Address allowed to spend on behalf of `owner`.
        /// - `amount`: Allowance amount, must be non-negative.
        ///
        /// # Returns
        /// Nothing.
        pub fn approve(env: Env, owner: Address, spender: Address, amount: i128) {
            assert!(amount >= 0, "Amount must be non-negative");
            owner.require_auth();
            env.storage()
                .instance()
                .set(&MockTokenDataKey::Allowance(owner, spender), &amount);
        }

        /// Transfers tokens from `from` to `to` using the spender's allowance.
        ///
        /// # Parameters
        /// - `spender`: Address authorizing the transfer, must authorize this call.
        /// - `from`: Address the tokens are taken from.
        /// - `to`: Address the tokens are sent to.
        /// - `amount`: Amount to transfer, must be positive and within the allowance.
        ///
        /// # Returns
        /// Nothing.
        pub fn transfer_from(
            env: Env,
            spender: Address,
            from: Address,
            to: Address,
            amount: i128,
        ) {
            assert!(amount > 0, "Amount must be positive");
            spender.require_auth();

            let key = MockTokenDataKey::Allowance(from.clone(), spender.clone());
            let allowance: i128 = env.storage().instance().get(&key).unwrap_or(0);
            assert!(allowance >= amount, "Allowance exceeded");
            env.storage()
                .instance()
                .set(&key, &(allowance - amount));

            let transfer_key = MockTokenDataKey::LatestTransfer(from.clone());
            env.storage().instance().set(&transfer_key, &amount);
            env.events().publish(
                (symbol_short!("token"), Symbol::new(&env, "transfer_from")),
                (spender, from, to, amount),
            );
        }
    }

    fn setup() -> (Env, GrantsContractClient<'static>, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, GrantsContract);
        let token_id = env.register_contract(None, MockTokenContract);
        let client = GrantsContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &token_id);
        (env, client, admin, token_id)
    }

    #[test]
    fn test_initialize() {
        let (_, client, admin, _) = setup();
        assert_eq!(client.get_admin(), admin);
    }

    #[test]
    fn test_apply_for_grant() {
        let (env, client, _, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Blockchain Education");
        let desc = String::from_str(&env, "Course development");

        let id = client.apply_for_grant(&applicant, &title, &desc, &1000, &2);
        assert_eq!(id, 1);

        let grant = client.get_grant(&id).unwrap();
        assert_eq!(grant.applicant, applicant);
        assert_eq!(grant.total_amount, 1000);
        assert_eq!(grant.milestone_count, 2);
    }

    #[test]
    fn test_approve_grant() {
        let (env, client, admin, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Test");
        let desc = String::from_str(&env, "Test");

        let id = client.apply_for_grant(&applicant, &title, &desc, &1000, &1);
        client.approve_grant(&admin, &id);

        let grant = client.get_grant(&id).unwrap();
        assert_eq!(grant.status, symbol_short!("approved"));
    }

    #[test]
    fn test_reject_grant() {
        let (env, client, admin, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Test");
        let desc = String::from_str(&env, "Test");

        let id = client.apply_for_grant(&applicant, &title, &desc, &1000, &1);
        client.reject_grant(&admin, &id);

        let grant = client.get_grant(&id).unwrap();
        assert_eq!(grant.status, symbol_short!("rejected"));
    }

    #[test]
    fn test_set_milestone() {
        let (env, client, admin, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Test");
        let desc = String::from_str(&env, "Test");

        let grant_id = client.apply_for_grant(&applicant, &title, &desc, &1000, &2);
        client.approve_grant(&admin, &grant_id);

        let milestone_desc = String::from_str(&env, "Phase 1");
        client.set_milestone(&admin, &grant_id, &0, &milestone_desc, &500);

        let milestone = client.get_milestone(&grant_id, &0).unwrap();
        assert_eq!(milestone.amount, 500);
        assert!(!milestone.released);
    }

    #[test]
    fn test_submit_report_auto_releases_milestone() {
        let (env, client, admin, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Test");
        let desc = String::from_str(&env, "Test");

        let grant_id = client.apply_for_grant(&applicant, &title, &desc, &1000, &1);
        client.approve_grant(&admin, &grant_id);

        let milestone_desc = String::from_str(&env, "First milestone");
        client.set_milestone(&admin, &grant_id, &0, &milestone_desc, &1000);

        let report = String::from_str(&env, "Milestone completed");
        client.submit_report(&applicant, &grant_id, &0, &report);

        let reports = client.get_grant_reports(&grant_id);
        assert_eq!(reports.len(), 1);

        let milestone = client.get_milestone(&grant_id, &0).unwrap();
        assert!(milestone.released);

        let grant = client.get_grant(&grant_id).unwrap();
        assert_eq!(grant.status, symbol_short!("completed"));
    }

    #[test]
    fn test_get_applicant_grants() {
        let (env, client, _admin, _) = setup();
        let applicant = Address::generate(&env);
        let title = String::from_str(&env, "Test");
        let desc = String::from_str(&env, "Test");

        let id1 = client.apply_for_grant(&applicant, &title, &desc, &1000, &1);
        let id2 = client.apply_for_grant(&applicant, &title, &desc, &2000, &1);

        let grants = client.get_applicant_grants(&applicant);
        assert_eq!(grants.len(), 2);
        assert_eq!(grants.get(0).unwrap(), id1);
        assert_eq!(grants.get(1).unwrap(), id2);
    }
}
