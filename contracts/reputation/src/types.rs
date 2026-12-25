use soroban_sdk::{contracttype, Address};

/// Configuration for reputation decay.
///
/// Decay is applied lazily at read-time: the effective score for a user is
/// computed as `stored_score - decay_per_ledger * (current_ledger - last_updated)`
/// and floored at 0. This keeps every reputation read O(1) regardless of the
/// total number of stored users.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DecayConfig {
    /// Amount of reputation lost per ledger advance.
    pub decay_per_ledger: u64,
}

/// Stored reputation for a single user.
///
/// `last_updated` records the ledger at which `score` was last written so that
/// decay can be computed lazily without iterating over all users.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReputationRecord {
    pub user: Address,
    pub score: u64,
    pub last_updated: u32,
}

impl ReputationRecord {
    /// Compute the effective (decayed) score at `current_ledger` in O(1).
    ///
    /// The result is floored at 0 so reputation can never go negative.
    pub fn effective_score(&self, current_ledger: u32, config: &DecayConfig) -> u64 {
        let elapsed = current_ledger.saturating_sub(self.last_updated) as u64;
        let decay = config.decay_per_ledger.saturating_mul(elapsed);
        self.score.saturating_sub(decay)
    }
}
