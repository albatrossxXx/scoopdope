use soroban_sdk::{contracttype, symbol_short, Env, Map, String, Symbol};

/// Required metadata keys per W3C VC Data Model 1.1.
pub const REQUIRED_KEYS: &[&str] = &[
    "context",
    "type",
    "issuer",
    "issuance_date",
    "subject_id",
];

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CredentialMetadata {
    pub metadata: Map<Symbol, String>,
}

/// Validates that all required metadata fields are present and that
/// `issuance_date` is a valid Unix timestamp (parseable as u64).
/// Panics with a clear message when validation fails.
pub fn validate_metadata(metadata: &Map<Symbol, String>) {
    for key in REQUIRED_KEYS {
        let sym = Symbol::new(metadata.env(), key);
        assert!(
            metadata.contains_key(sym.clone()),
            "Missing required metadata field"
        );
    }

    let issuance_date_key = symbol_short!("issuance_date");
    let issuance_date = metadata
        .get(issuance_date_key)
        .expect("Missing required metadata field");
    assert!(
        issuance_date.to_string().parse::<u64>().is_ok(),
        "Invalid issuance_date: must be a valid Unix timestamp"
    );
}

/// Stores credential metadata after validating required fields.
pub fn store_metadata(env: Env, cert_id: u64, metadata: Map<Symbol, String>) {
    validate_metadata(&metadata);
    env.storage().persistent().set(&cert_id, &metadata);
}
