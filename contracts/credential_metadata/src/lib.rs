#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, Map, String, Symbol, Vec,
};

/// Storage keys used by the credential metadata contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Metadata record keyed by credential ID.
    Metadata(u64),
    /// List of credential IDs owned by a student.
    StudentCredentials(Address),
    /// Next credential ID to be assigned.
    NextCredentialId,
}

/// A single credential metadata record.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct MetadataRecord {
    /// Unique identifier of the credential.
    pub credential_id: u64,
    /// Address of the student who earned the credential.
    pub student: Address,
    /// Name of the course the credential was earned for.
    pub course_name: String,
    /// Unix timestamp of the credential completion date.
    pub completion_date: u64,
    /// Grade achieved for the course.
    pub grade: String,
    /// Skills demonstrated by the credential.
    pub skills: Vec<String>,
    /// Validated W3C VC metadata fields keyed by predefined symbols.
    pub metadata: Map<Symbol, String>,
}

const STORE: Symbol = symbol_short!("store");

/// Required metadata keys per W3C VC Data Model 1.1.
const REQUIRED_KEYS: &[&str] = &["context", "type", "issuer", "issuance_date", "subject_id"];

/// Validate that all required metadata keys are present and that `issuance_date`
/// is a valid Unix timestamp parseable as a `u64`.
fn validate_metadata(metadata: &Map<Symbol, String>) {
    for key in REQUIRED_KEYS {
        assert!(
            metadata.contains_key(symbol_short!(key)),
            "Missing required metadata field"
        );
    }

    let issuance_date = metadata
        .get(symbol_short!("issuance_date"))
        .expect("Missing required metadata field");
    let bytes = issuance_date.to_alloc_vec();
    assert!(!bytes.is_empty(), "Invalid issuance_date timestamp");
    let mut value: u64 = 0;
    for b in bytes.iter() {
        assert!(*b >= b'0' && *b <= b'9', "Invalid issuance_date timestamp");
        value = value
            .checked_mul(10)
            .and_then(|v| v.checked_add((*b - b'0') as u64))
            .expect("Invalid issuance_date timestamp");
    }
    let _ = value;
}

#[contract]
pub struct CredentialMetadataContract;

#[contractimpl]
impl CredentialMetadataContract {
    /// Initialize the contract with an admin address.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The address that will be granted admin privileges; must authorize the call.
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
        env.storage().instance().set(&DataKey::NextCredentialId, &1u64);
    }

    /// Store metadata for a new credential.
    /// This is immutable: once stored for a specific credential ID, it cannot be changed.
    /// Attempting to store metadata with an existing credential ID will panic to prevent data loss.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The admin address; must authorize the call and match the stored admin.
    /// - `student`: The address of the student receiving the credential.
    /// - `course_name`: The name of the course.
    /// - `completion_date`: The Unix timestamp of course completion.
    /// - `grade`: The grade achieved.
    /// - `skills`: The list of skills demonstrated.
    /// - `metadata`: W3C VC metadata fields; must contain all required keys.
    ///
    /// # Returns
    /// The newly assigned credential ID.
    ///
    /// # Panics
    /// Panics if the contract is not initialized, the caller is not the admin, metadata
    /// already exists for the assigned credential ID, or required metadata fields are missing
    /// or invalid.
    pub fn store_metadata(
        env: Env,
        admin: Address,
        student: Address,
        course_name: String,
        completion_date: u64,
        grade: String,
        skills: Vec<String>,
        metadata: Map<Symbol, String>,
    ) -> u64 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).expect("Not initialized");
        assert!(admin == stored_admin, "Only admin can store metadata");

        validate_metadata(&metadata);

        let credential_id: u64 = env.storage().instance().get(&DataKey::NextCredentialId).unwrap_or(1);

        // CRITICAL: Check for existing metadata to prevent silent overwrites
        // This ensures immutability of credentials
        assert!(
            !env.storage().persistent().has(&DataKey::Metadata(credential_id)),
            "Credential with this ID already exists - immutability violation"
        );

        let record = MetadataRecord {
            credential_id,
            student: student.clone(),
            course_name,
            completion_date,
            grade,
            skills,
            metadata,
        };

        // Store metadata
        env.storage()
            .persistent()
            .set(&DataKey::Metadata(credential_id), &record);

        // Update student index for easy querying
        let mut student_creds: Vec<u64> = env.storage()
            .persistent()
            .get(&DataKey::StudentCredentials(student.clone()))
            .unwrap_or(Vec::new(&env));
        student_creds.push_back(credential_id);
        env.storage()
            .persistent()
            .set(&DataKey::StudentCredentials(student), &student_creds);

        // Increment ID for next issuance
        env.storage().instance().set(&DataKey::NextCredentialId, &(credential_id + 1));

        env.events()
            .publish((STORE, symbol_short!("cred")), credential_id);
        env.events()
            .publish((symbol_short!("issue"), symbol_short!("cred"), student.clone()), credential_id);

        credential_id
    }

    /// Update metadata for an existing credential (admin only).
    /// This function should be used sparingly and only for correcting legitimate errors.
    /// Each update is auditable through the event log.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `admin`: The admin address; must authorize the call and match the stored admin.
    /// - `credential_id`: The ID of the credential to update.
    /// - `course_name`: The replacement course name.
    /// - `completion_date`: The replacement completion timestamp.
    /// - `grade`: The replacement grade.
    /// - `skills`: The replacement list of skills.
    /// - `metadata`: The replacement W3C VC metadata fields.
    ///
    /// # Panics
    /// Panics if the contract is not initialized, the caller is not the admin, the
    /// credential does not exist, or required metadata fields are missing or invalid.
    pub fn update_metadata(
        env: Env,
        admin: Address,
        credential_id: u64,
        course_name: String,
        completion_date: u64,
        grade: String,
        skills: Vec<String>,
        metadata: Map<Symbol, String>,
    ) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).expect("Not initialized");
        assert!(admin == stored_admin, "Only admin can update metadata");

        validate_metadata(&metadata);

        // Verify credential exists
        let mut record: MetadataRecord = env.storage()
            .persistent()
            .get(&DataKey::Metadata(credential_id))
            .expect("Credential does not exist");

        // Update fields
        record.course_name = course_name;
        record.completion_date = completion_date;
        record.grade = grade;
        record.skills = skills;
        record.metadata = metadata;

        // Store updated metadata
        env.storage()
            .persistent()
            .set(&DataKey::Metadata(credential_id), &record);

        env.events()
            .publish((symbol_short!("update"), symbol_short!("cred")), credential_id);
    }

    /// Retrieve metadata for a specific credential ID.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `credential_id`: The ID of the credential to look up.
    ///
    /// # Returns
    /// `Some(MetadataRecord)` if the credential exists, otherwise `None`.
    pub fn get_metadata(env: Env, credential_id: u64) -> Option<MetadataRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Metadata(credential_id))
    }

    /// Retrieve all metadata records for a specific student.
    ///
    /// # Parameters
    /// - `env`: The Soroban environment.
    /// - `student`: The address of the student whose credentials are requested.
    ///
    /// # Returns
    /// A vector of all `MetadataRecord` entries belonging to the student, or an empty
    /// vector if the student has no credentials.
    pub fn get_student_credentials(env: Env, student: Address) -> Vec<MetadataRecord> {
        let cred_ids: Vec<u64> = env.storage()
            .persistent()
            .get(&DataKey::StudentCredentials(student))
            .unwrap_or(Vec::new(&env));

        let mut results = Vec::new(&env);
        for id in cred_ids.iter() {
            if let Some(meta) = env.storage().persistent().get::<DataKey, MetadataRecord>(&DataKey::Metadata(id)) {
                results.push_back(meta);
            }
        }
        results
    }
}
