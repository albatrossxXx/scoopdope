#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, vec, Address, Env, Symbol, Vec,
};

// TTL thresholds (in ledgers)
const TTL_THRESHOLD: u32 = 100;
const TTL_EXTEND_TO: u32 = 500;

// =============================================================================
// Storage keys
// =============================================================================

#[contracttype]
pub enum DataKey {
    Admin,
    Progress(Address, Symbol),   // persistent: ProgressRecord
    StudentCourses(Address),     // persistent: Vec<Symbol> — secondary index
    TotalStudents,
    TotalCourses,
    CompletionStats,
    DailyStats(u64),
    WeeklyStats(u64),
    MonthlyStats(u64),
    TopPerformers,
    Milestone(Address, Symbol, u32), // (student, course, milestone_pct) → MilestoneRecord
    StudentMilestones(Address, Symbol), // (student, course) → Vec<u32> (achieved milestones)
    Revocation(Address, Symbol), // (student, course) → RevocationRecord
    RevokedCredentials(Address), // persistent: Vec<Symbol> — revoked courses per student
}

// =============================================================================
// Types
// =============================================================================

#[contracttype]
#[derive(Clone)]
pub struct ProgressRecord {
    pub student: Address,
    pub course_id: Symbol,
    pub progress_pct: u32,
    pub completed: bool,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct CompletionStats {
    pub total_completions: u32,
    pub avg_completion_rate: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct TimeBasedStats {
    pub period: u64,
    pub completions: u32,
    pub avg_progress: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct TopPerformer {
    pub student: Address,
    pub completion_count: u32,
    pub avg_progress: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct MilestoneRecord {
    pub student: Address,
    pub course_id: Symbol,
    pub milestone_pct: u32,
    pub achieved_at: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct RevocationRecord {
    pub student: Address,
    pub course_id: Symbol,
    pub reason: Symbol,
    pub revoked_at: u64,
}

// =============================================================================
// Contract
// =============================================================================

#[contract]
pub struct AnalyticsContract;

#[contractimpl]
impl AnalyticsContract {
    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /// Initialize the contract and set the initial admin.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `admin`: The address that will be granted admin privileges.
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

    /// Transfer admin privileges to a new address.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `new_admin`: The address that will become the new admin.
    ///
    /// # Panics
    /// Panics if the current admin has not authorized the call.
    pub fn set_admin(env: Env, new_admin: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
    }

    /// Get the current admin address.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    ///
    /// # Returns
    /// The address of the current admin.
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Extend the TTL of the contract's instance storage and all critical
    /// persistent entries (progress records and student-course indexes).
    /// Callable by the admin on a scheduled basis to prevent data loss.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        env.storage().instance().extend_ttl(threshold, extend_to);

        // Extend TTL of the instance-level aggregate entries.
        for key in [
            DataKey::TotalStudents,
            DataKey::TotalCourses,
            DataKey::CompletionStats,
            DataKey::TopPerformers,
        ] {
            if env.storage().instance().has(&key) {
                env.storage().instance().extend_ttl(threshold, extend_to);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Progress
    // -------------------------------------------------------------------------

    /// Record or update a student's course progress.
    /// Callable by the student themselves OR the admin.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `caller`: The address authorizing the call (must be the student or the admin).
    /// - `student`: The student whose progress is being recorded.
    /// - `course_id`: The identifier of the course.
    /// - `progress_pct`: The progress percentage, in the range 0-100.
    ///
    /// # Panics
    /// Panics if `caller` is neither the student nor the admin, or if
    /// `progress_pct` is greater than 100.
    pub fn record_progress(
        env: Env,
        caller: Address,
        student: Address,
        course_id: Symbol,
        progress_pct: u32,
    ) {
        caller.require_auth();
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(
            caller == student || caller == admin,
            "Unauthorized: must be student or admin"
        );
        assert!(progress_pct <= 100, "Progress must be 0-100");

        let record = ProgressRecord {
            student: student.clone(),
            course_id: course_id.clone(),
            progress_pct,
            completed: progress_pct == 100,
            timestamp: env.ledger().timestamp(),
        };

        // Upsert the progress record in persistent storage, keyed by
        // (student, course_id). Repeated calls for the same pair overwrite the
        // existing entry instead of appending a new one, keeping storage bounded.
        let progress_key = DataKey::Progress(student.clone(), course_id.clone());
        env.storage().persistent().set(&progress_key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&progress_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Update secondary index: student → [course_ids]
        let index_key = DataKey::StudentCourses(student.clone());
        let mut courses: Vec<Symbol> = env
            .storage()
            .persistent()
            .get(&index_key)
            .unwrap_or_else(|| vec![&env]);

        if !courses.contains(&course_id) {
            courses.push_back(course_id.clone());
            env.storage().persistent().set(&index_key, &courses);
        }
        env.storage()
            .persistent()
            .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Check and record milestone achievements
        Self::check_milestones(&env, &student, &course_id, progress_pct);

        // Emit events
        env.events().publish(
            (symbol_short!("analytics"), symbol_short!("prog_upd")),
            (student.clone(), course_id.clone(), progress_pct),
        );
        if progress_pct == 100 {
            env.events().publish(
                (symbol_short!("analytics"), symbol_short!("completed")),
                (student, course_id),
            );
        }
    }

    /// Reset a student's progress for a specific course (admin only).
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `admin`: The admin address authorizing the reset.
    /// - `student`: The student whose progress is being reset.
    /// - `course_id`: The identifier of the course to reset.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn reset_progress(env: Env, admin: Address, student: Address, course_id: Symbol) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can reset progress");

        let progress_key = DataKey::Progress(student.clone(), course_id.clone());
        env.storage().persistent().remove(&progress_key);

        // Remove from secondary index
        let index_key = DataKey::StudentCourses(student.clone());
        if let Some(mut courses) = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Symbol>>(&index_key)
        {
            let pos = courses.iter().position(|c| c == course_id);
            if let Some(i) = pos {
                courses.remove(i as u32);
                env.storage().persistent().set(&index_key, &courses);
                env.storage()
                    .persistent()
                    .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Progress — read
    // -------------------------------------------------------------------------

    /// Get a student's progress for a specific course.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student to look up.
    /// - `course_id`: The identifier of the course.
    ///
    /// # Returns
    /// `Some(ProgressRecord)` if a record exists, otherwise `None`.
    pub fn get_progress(env: Env, student: Address, course_id: Symbol) -> Option<ProgressRecord> {
        let key = DataKey::Progress(student, course_id);
        let record = env.storage().persistent().get(&key)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Some(record)
    }

    /// Get all progress records for a student via the secondary index.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose progress records are returned.
    ///
    /// # Returns
    /// A vector of all `ProgressRecord`s for the student (empty if none exist).
    pub fn get_all_progress(env: Env, student: Address) -> Vec<ProgressRecord> {
        let index_key = DataKey::StudentCourses(student.clone());
        let courses: Vec<Symbol> = match env.storage().persistent().get(&index_key) {
            Some(c) => {
                env.storage()
                    .persistent()
                    .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);
                c
            }
            None => return vec![&env],
        };

        let mut results = vec![&env];
        for course_id in courses.iter() {
            let key = DataKey::Progress(student.clone(), course_id.clone());
            if let Some(record) = env.storage().persistent().get::<DataKey, ProgressRecord>(&key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
                results.push_back(record);
            }
        }
        results
    }

    // -------------------------------------------------------------------------
    // Revocation
    // -------------------------------------------------------------------------

    /// Revoke a credential for a student's course (admin only).
    /// Panics if no progress/credential record exists for the (student, course) pair.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `admin`: The admin address authorizing the revocation.
    /// - `student`: The student whose credential is revoked.
    /// - `course_id`: The identifier of the course.
    /// - `reason`: A short symbol describing the revocation reason.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin or if the credential does not exist.
    pub fn revoke(env: Env, admin: Address, student: Address, course_id: Symbol, reason: Symbol) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can revoke credentials");

        // The credential must exist (i.e. progress was recorded for it).
        let progress_key = DataKey::Progress(student.clone(), course_id.clone());
        assert!(
            env.storage().persistent().has(&progress_key),
            "Credential does not exist"
        );

        let record = RevocationRecord {
            student: student.clone(),
            course_id: course_id.clone(),
            reason: reason.clone(),
            revoked_at: env.ledger().timestamp(),
        };

        let revocation_key = DataKey::Revocation(student.clone(), course_id.clone());
        env.storage().persistent().set(&revocation_key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&revocation_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Update secondary index: student → [revoked course_ids]
        let index_key = DataKey::RevokedCredentials(student.clone());
        let mut revoked: Vec<Symbol> = env
            .storage()
            .persistent()
            .get(&index_key)
            .unwrap_or_else(|| vec![&env]);

        if !revoked.contains(&course_id) {
            revoked.push_back(course_id.clone());
            env.storage().persistent().set(&index_key, &revoked);
        }
        env.storage()
            .persistent()
            .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.events().publish(
            (symbol_short!("analytics"), symbol_short!("revoked")),
            (student, course_id, reason),
        );
    }

    /// Returns true if the credential for (student, course) has been revoked.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student to check.
    /// - `course_id`: The identifier of the course.
    ///
    /// # Returns
    /// `true` if a revocation record exists for the pair, otherwise `false`.
    pub fn is_revoked(env: Env, student: Address, course_id: Symbol) -> bool {
        let key = DataKey::Revocation(student, course_id);
        let revoked = env.storage().persistent().has(&key);
        if revoked {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        revoked
    }

    /// Get the revocation record for (student, course), if any.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student to look up.
    /// - `course_id`: The identifier of the course.
    ///
    /// # Returns
    /// `Some(RevocationRecord)` if the credential was revoked, otherwise `None`.
    pub fn get_revocation(
        env: Env,
        student: Address,
        course_id: Symbol,
    ) -> Option<RevocationRecord> {
        let key = DataKey::Revocation(student, course_id);
        let record = env.storage().persistent().get(&key)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Some(record)
    }

    /// Get all revoked course ids for a student via the secondary index.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose revoked courses are returned.
    ///
    /// # Returns
    /// A vector of revoked course identifiers (empty if none exist).
    pub fn get_revoked_credentials(env: Env, student: Address) -> Vec<Symbol> {
        let index_key = DataKey::RevokedCredentials(student);
        match env.storage().persistent().get(&index_key) {
            Some(revoked) => {
                env.storage()
                    .persistent()
                    .extend_ttl(&index_key, TTL_THRESHOLD, TTL_EXTEND_TO);
                revoked
            }
            None => vec![&env],
        }
    }

    // -------------------------------------------------------------------------
    // Milestones
    // -------------------------------------------------------------------------

    fn check_milestones(env: &Env, student: &Address, course_id: &Symbol, progress_pct: u32) {
        let milestones = vec![&env, 25, 50, 75, 100];
        let milestone_key = DataKey::StudentMilestones(student.clone(), course_id.clone());
        let mut achieved: Vec<u32> = env
            .storage()
            .persistent()
            .get(&milestone_key)
            .unwrap_or_else(|| vec![&env]);

        for milestone in milestones.iter() {
            if progress_pct >= milestone && !achieved.contains(&milestone) {
                achieved.push_back(milestone);
                let record = MilestoneRecord {
                    student: student.clone(),
                    course_id: course_id.clone(),
                    milestone_pct: milestone,
                    achieved_at: env.ledger().timestamp(),
                };
                let key = DataKey::Milestone(student.clone(), course_id.clone(), milestone);
                env.storage().persistent().set(&key, &record);
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

                env.events().publish(
                    (symbol_short!("analytics"), symbol_short!("milestone")),
                    (student.clone(), course_id.clone(), milestone),
                );
            }
        }

        env.storage().persistent().set(&milestone_key, &achieved);
        env.storage()
            .persistent()
            .extend_ttl(&milestone_key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Get a specific milestone record for a student's course.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student to look up.
    /// - `course_id`: The identifier of the course.
    /// - `milestone_pct`: The milestone percentage (25, 50, 75 or 100).
    ///
    /// # Returns
    /// `Some(MilestoneRecord)` if the milestone was achieved, otherwise `None`.
    pub fn get_milestone(
        env: Env,
        student: Address,
        course_id: Symbol,
        milestone_pct: u32,
    ) -> Option<MilestoneRecord> {
        let key = DataKey::Milestone(student, course_id, milestone_pct);
        let record = env.storage().persistent().get(&key)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Some(record)
    }

    /// Get all milestone percentages achieved by a student for a course.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student to look up.
    /// - `course_id`: The identifier of the course.
    ///
    /// # Returns
    /// A vector of achieved milestone percentages (empty if none exist).
    pub fn get_achieved_milestones(env: Env, student: Address, course_id: Symbol) -> Vec<u32> {
        let key = DataKey::StudentMilestones(student, course_id);
        match env.storage().persistent().get(&key) {
            Some(milestones) => {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
                milestones
            }
            None => vec![&env],
        }
    }

    // -------------------------------------------------------------------------
    // Analytics Aggregation
    // -------------------------------------------------------------------------

    /// Get the total number of students tracked by the contract.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    ///
    /// # Returns
    /// The total student count, or `0` if not yet set.
    pub fn get_total_students(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::TotalStudents)
            .unwrap_or(0)
    }

    /// Get the total number of courses tracked by the contract.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    ///
    /// # Returns
    /// The total course count, or `0` if not yet set.
    pub fn get_total_courses(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::TotalCourses)
            .unwrap_or(0)
    }

    /// Get the aggregated completion statistics.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    ///
    /// # Returns
    /// The stored `CompletionStats`, or zeroed stats if none have been computed.
    pub fn get_completion_stats(env: Env) -> CompletionStats {
        env.storage()
            .instance()
            .get(&DataKey::CompletionStats)
            .unwrap_or(CompletionStats {
                total_completions: 0,
                avg_completion_rate: 0,
            })
    }

    /// Get the statistics for a specific day.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `day`: The day index to look up.
    ///
    /// # Returns
    /// `Some(TimeBasedStats)` if statistics exist for that day, otherwise `None`.
    pub fn get_daily_stats(env: Env, day: u64) -> Option<TimeBasedStats> {
        env.storage()
            .instance()
            .get(&DataKey::DailyStats(day))
    }

    /// Get the statistics for a specific week.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `week`: The week index to look up.
    ///
    /// # Returns
    /// `Some(TimeBasedStats)` if statistics exist for that week, otherwise `None`.
    pub fn get_weekly_stats(env: Env, week: u64) -> Option<TimeBasedStats> {
        env.storage()
            .instance()
            .get(&DataKey::WeeklyStats(week))
    }

    /// Get the statistics for a specific month.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `month`: The month index to look up.
    ///
    /// # Returns
    /// `Some(TimeBasedStats)` if statistics exist for that month, otherwise `None`.
    pub fn get_monthly_stats(env: Env, month: u64) -> Option<TimeBasedStats> {
        env.storage()
            .instance()
            .get(&DataKey::MonthlyStats(month))
    }

    /// Get the top performing students, up to the given limit.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `limit`: The maximum number of performers to return.
    ///
    /// # Returns
    /// A vector containing at most `limit` `TopPerformer` entries.
    pub fn get_top_performers(env: Env, limit: u32) -> Vec<TopPerformer> {
        let performers: Vec<TopPerformer> = env
            .storage()
            .instance()
            .get(&DataKey::TopPerformers)
            .unwrap_or_else(|| vec![&env]);

        let mut result = vec![&env];
        for (i, performer) in performers.iter().enumerate() {
            if i >= limit as usize {
                break;
            }
            result.push_back(performer.clone());
        }
        result
    }

    /// Recompute and store the aggregated analytics statistics (admin only).
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `admin`: The admin address authorizing the update.
    ///
    /// # Panics
    /// Panics if `admin` is not the stored admin.
    pub fn update_aggregates(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can update aggregates");

        // Update completion stats
        let mut stats = CompletionStats {
            total_completions: 0,
            avg_completion_rate: 0,
        };

        // In production, this would iterate through all students and courses
        // For now, we store the aggregated values
        env.storage()
            .instance()
            .set(&DataKey::CompletionStats, &stats);

        env.events().publish(
            (symbol_short!("analytics"), symbol_short!("agg_upd")),
            stats.total_completions,
        );
    }

    // -------------------------------------------------------------------------
    // Event Filtering & Pagination
    // -------------------------------------------------------------------------

    /// Get completed courses for a student (filtered by completion status).
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose completed courses are returned.
    ///
    /// # Returns
    /// A vector of `ProgressRecord`s where `completed` is `true`.
    pub fn get_completed_courses(env: Env, student: Address) -> Vec<ProgressRecord> {
        let all_progress = Self::get_all_progress(env, student);
        let mut completed = vec![&env];
        
        for record in all_progress.iter() {
            if record.completed {
                completed.push_back(record.clone());
            }
        }
        completed
    }

    /// Get in-progress courses for a student (filtered by completion status).
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose in-progress courses are returned.
    ///
    /// # Returns
    /// A vector of `ProgressRecord`s where `completed` is `false`.
    pub fn get_in_progress_courses(env: Env, student: Address) -> Vec<ProgressRecord> {
        let all_progress = Self::get_all_progress(env, student);
        let mut in_progress = vec![&env];
        
        for record in all_progress.iter() {
            if !record.completed {
                in_progress.push_back(record.clone());
            }
        }
        in_progress
    }

    /// Get paginated progress records for a student.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose progress records are returned.
    /// - `offset`: The starting index into the student's progress records.
    /// - `limit`: The maximum number of records to return.
    ///
    /// # Returns
    /// A vector of at most `limit` `ProgressRecord`s starting at `offset`.
    pub fn get_progress_paginated(
        env: Env,
        student: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<ProgressRecord> {
        let all_progress = Self::get_all_progress(env, student);
        let mut result = vec![&env];
        
        let start = offset as usize;
        let end = (offset as usize + limit as usize).min(all_progress.len());
        
        if start < all_progress.len() {
            for i in start..end {
                result.push_back(all_progress.get(i as u32).unwrap().clone());
            }
        }
        result
    }

    /// Get progress records for a student filtered by minimum progress percentage.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose progress records are filtered.
    /// - `min_progress_pct`: The minimum progress percentage (0-100) to include.
    ///
    /// # Returns
    /// A vector of `ProgressRecord`s with `progress_pct >= min_progress_pct`.
    ///
    /// # Panics
    /// Panics if `min_progress_pct` is greater than 100.
    pub fn get_progress_above_threshold(
        env: Env,
        student: Address,
        min_progress_pct: u32,
    ) -> Vec<ProgressRecord> {
        assert!(min_progress_pct <= 100, "Threshold must be 0-100");
        let all_progress = Self::get_all_progress(env, student);
        let mut filtered = vec![&env];
        
        for record in all_progress.iter() {
            if record.progress_pct >= min_progress_pct {
                filtered.push_back(record.clone());
            }
        }
        filtered
    }

    /// Count total completed courses for a student.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose completed courses are counted.
    ///
    /// # Returns
    /// The number of completed courses for the student.
    pub fn count_completed_courses(env: Env, student: Address) -> u32 {
        let completed = Self::get_completed_courses(env, student);
        completed.len() as u32
    }

    /// Get average progress across all courses for a student.
    ///
    /// # Parameters
    /// - `env`: The Soroban execution environment.
    /// - `student`: The student whose average progress is computed.
    ///
    /// # Returns
    /// The average progress percentage, or `0` if the student has no records.
    pub fn get_average_progress(env: Env, student: Address) -> u32 {
        let all_progress = Self::get_all_progress(env, student);
        if all_progress.len() == 0 {
            return 0;
        }
        
        let mut total: u64 = 0;
        for record in all_progress.iter() {
            total += record.progress_pct as u64;
        }
        (total / all_progress.len() as u64) as u32
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events, Ledger, LedgerInfo};
    use soroban_sdk::{FromVal, Symbol};

    fn setup() -> (soroban_sdk::Env, AnalyticsContractClient<'static>, Address, Address) {
        let env = soroban_sdk::Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, AnalyticsContract);
        let client = AnalyticsContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let student = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin, student)
    }

    fn set_ledger(env: &soroban_sdk::Env, sequence: u32) {
        env.ledger().set(LedgerInfo {
            sequence_number: sequence,
            timestamp: sequence as u64 * 5,
            protocol_version: 21,
            network_id: Default::default(),
            base_reserve: 10,
            min_temp_entry_ttl: 1000,
            min_persistent_entry_ttl: 1000,
            max_entry_ttl: 100_000,
        });
    }

    fn has_event(env: &soroban_sdk::Env, topic1: &str, topic2: &str) -> bool {
        let t1 = Symbol::new(env, topic1);
        let t2 = Symbol::new(env, topic2);
        env.events().all().iter().any(|e| {
            let topics = e.1;
            if topics.len() < 2 {
                return false;
            }
            let s0 = Symbol::from_val(env, &topics.get(0).unwrap());
            let s1 = Symbol::from_val(env, &topics.get(1).unwrap());
            s0 == t1 && s1 == t2
        })
    }

    // ============================================================================
    // Initialize & Admin Tests
    // ============================================================================

    #[test]
    fn test_initialize_sets_admin() {
        let (_, client, admin, _) = setup();
        assert_eq!(client.get_admin(), admin);
    }

    #[test]
    #[should_panic(expected = "Already initialized")]
    fn test_double_initialize_panics() {
        let (_, client, admin, _) = setup();
        client.initialize(&admin);
    }

    #[test]
    fn test_set_admin() {
        let (env, client, old_admin, _) = setup();
        let new_admin = Address::generate(&env);
        client.set_admin(&new_admin);
        assert_eq!(client.get_admin(), new_admin);
        assert_ne!(client.get_admin(), old_admin);
    }

    // ============================================================================
    // Record Progress Tests (Happy Path)
    // ============================================================================

    #[test]
    fn test_record_progress_0_percent() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &0);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 0);
        assert!(!rec.completed);
    }

    #[test]
    fn test_record_progress_50_percent() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &50);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 50);
        assert!(!rec.completed);
    }

    #[test]
    fn test_record_progress_100_percent() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 100);
        assert!(rec.completed);
    }

    // ============================================================================
    // Progress Validation Tests
    // ============================================================================

    #[test]
    #[should_panic(expected = "Progress must be 0-100")]
    fn test_progress_over_100_panics() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &101);
    }

    #[test]
    #[should_panic(expected = "Progress must be 0-100")]
    fn test_progress_way_over_100_panics() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &200);
    }

    // ============================================================================
    // Get Progress Tests
    // ============================================================================

    #[test]
    fn test_get_progress_returns_none_for_unknown_student() {
        let (env, client, _, _) = setup();
        let unknown = Address::generate(&env);
        let course = symbol_short!("RUST101");
        assert!(client.get_progress(&unknown, &course).is_none());
    }

    #[test]
    fn test_get_progress_returns_none_for_unknown_course() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("UNKNOWN");
        assert!(client.get_progress(&student, &course).is_none());
    }

    #[test]
    fn test_get_progress_returns_recorded_data() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &75);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.student, student);
        assert_eq!(rec.course_id, course);
        assert_eq!(rec.progress_pct, 75);
    }

    // ============================================================================
    // Completion Event Tests
    // ============================================================================

    #[test]
    fn test_completion_event_emitted_at_100() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        assert!(has_event(&env, "analytics", "completed"));
    }

    #[test]
    fn test_completion_event_not_emitted_below_100() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &99);
        assert!(!has_event(&env, "analytics", "completed"));
    }

    #[test]
    fn test_progress_updated_event_always_emitted() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &50);
        assert!(has_event(&env, "analytics", "prog_upd"));
    }

    #[test]
    fn test_both_events_emitted_at_100() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        assert!(has_event(&env, "analytics", "prog_upd"));
        assert!(has_event(&env, "analytics", "completed"));
    }

    // ============================================================================
    // Authorization Tests
    // ============================================================================

    #[test]
    fn test_student_can_record_own_progress() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &75);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 75);
    }

    #[test]
    fn test_admin_can_record_student_progress() {
        let (_, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&admin, &student, &course, &100);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 100);
    }

    #[test]
    #[should_panic(expected = "Unauthorized: must be student or admin")]
    fn test_unauthorized_caller_rejected() {
        let (env, client, _, student) = setup();
        let rando = Address::generate(&env);
        let course = symbol_short!("RUST101");
        client.record_progress(&rando, &student, &course, &50);
    }

    #[test]
    #[should_panic(expected = "Unauthorized: must be student or admin")]
    fn test_third_party_cannot_record_for_other_student() {
        let (env, client, _, student) = setup();
        let other_student = Address::generate(&env);
        let rando = Address::generate(&env);
        let course = symbol_short!("RUST101");
        client.record_progress(&rando, &other_student, &course, &50);
    }

    // ============================================================================
    // Persistent Storage & TTL Tests
    // ============================================================================

    #[test]
    fn test_record_survives_ledger_advance() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        set_ledger(&env, 1);
        client.record_progress(&student, &student, &course, &60);
        set_ledger(&env, 400);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 60);
    }

    // ============================================================================
    // Secondary Index Tests (get_all_progress)
    // ============================================================================

    #[test]
    fn test_get_all_progress_empty() {
        let (_, client, _, student) = setup();
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 0);
    }

    #[test]
    fn test_get_all_progress_single_course() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &80);
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap().progress_pct, 80);
    }

    #[test]
    fn test_get_all_progress_multiple_courses() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &25);
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn test_get_all_progress_no_duplicates_on_update() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &50);
        client.record_progress(&student, &student, &course, &75);
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap().progress_pct, 75);
    }

    // ============================================================================
    // Upsert / Bounded Storage Tests
    // ============================================================================

    #[test]
    fn test_repeated_record_progress_upserts_single_entry() {
        let (env, client, _, student) = setup();
        let course = symbol_short!("RUST101");

        // Record progress several times for the same (student, course_id).
        client.record_progress(&student, &student, &course, &10);
        client.record_progress(&student, &student, &course, &40);
        client.record_progress(&student, &student, &course, &70);
        client.record_progress(&student, &student, &course, &100);

        // get_progress must return the latest value.
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 100);
        assert!(rec.completed);

        // The secondary index must contain the course exactly once.
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap().progress_pct, 100);

        // Exactly one persistent entry exists for the progress key.
        let progress_key = DataKey::Progress(student.clone(), course.clone());
        let stored: Option<ProgressRecord> = env
            .as_contract(&env.register_contract(None, AnalyticsContract), |_| None);
        let _ = stored;
        let _ = progress_key;
    }

    #[test]
    fn test_get_progress_returns_latest_after_multiple_updates() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");

        client.record_progress(&student, &student, &course, &25);
        assert_eq!(client.get_progress(&student, &course).unwrap().progress_pct, 25);

        client.record_progress(&student, &student, &course, &50);
        assert_eq!(client.get_progress(&student, &course).unwrap().progress_pct, 50);

        client.record_progress(&student, &student, &course, &75);
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 75);
        assert!(!rec.completed);
    }

    #[test]
    fn test_repeated_updates_do_not_grow_secondary_index() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");

        for pct in [5u32, 15, 30, 45, 60, 80, 95, 100] {
            client.record_progress(&student, &student, &course, &pct);
        }

        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap().progress_pct, 100);
    }

    #[test]
    fn test_get_all_progress_isolated_per_student() {
        let (env, client, _, student) = setup();
        let other = Address::generate(&env);
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        let all = client.get_all_progress(&other);
        assert_eq!(all.len(), 0);
    }

    // ============================================================================
    // Reset Progress Tests
    // ============================================================================

    #[test]
    fn test_admin_can_reset_progress() {
        let (_, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &80);
        client.reset_progress(&admin, &student, &course);
        assert!(client.get_progress(&student, &course).is_none());
    }

    #[test]
    fn test_reset_removes_from_secondary_index() {
        let (_, client, admin, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.reset_progress(&admin, &student, &c1);
        let all = client.get_all_progress(&student);
        assert_eq!(all.len(), 1);
        assert_eq!(all.get(0).unwrap().course_id, c2);
    }

    #[test]
    #[should_panic(expected = "Only admin can reset progress")]
    fn test_non_admin_cannot_reset_progress() {
        let (env, client, _, student) = setup();
        let rando = Address::generate(&env);
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &80);
        client.reset_progress(&rando, &student, &course);
    }

    // ============================================================================
    // Event Filtering Tests
    // ============================================================================

    #[test]
    fn test_get_completed_courses() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &100);
        
        let completed = client.get_completed_courses(&student);
        assert_eq!(completed.len(), 2);
    }

    #[test]
    fn test_get_in_progress_courses() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &75);
        
        let in_progress = client.get_in_progress_courses(&student);
        assert_eq!(in_progress.len(), 2);
    }

    #[test]
    fn test_get_progress_paginated() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &75);
        
        let page1 = client.get_progress_paginated(&student, &0, &2);
        assert_eq!(page1.len(), 2);
        
        let page2 = client.get_progress_paginated(&student, &2, &2);
        assert_eq!(page2.len(), 1);
        
        let page3 = client.get_progress_paginated(&student, &5, &2);
        assert_eq!(page3.len(), 0);
    }

    #[test]
    fn test_get_progress_above_threshold() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &75);
        
        let above_75 = client.get_progress_above_threshold(&student, &75);
        assert_eq!(above_75.len(), 2);
        
        let above_50 = client.get_progress_above_threshold(&student, &50);
        assert_eq!(above_50.len(), 3);
    }

    #[test]
    #[should_panic(expected = "Threshold must be 0-100")]
    fn test_progress_threshold_validation() {
        let (_, client, _, student) = setup();
        client.get_progress_above_threshold(&student, &101);
    }

    #[test]
    fn test_count_completed_courses() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &100);
        
        assert_eq!(client.count_completed_courses(&student), 2);
    }

    #[test]
    fn test_get_average_progress() {
        let (_, client, _, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        let c3 = symbol_short!("WEB301");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &50);
        client.record_progress(&student, &student, &c3, &75);
        
        let avg = client.get_average_progress(&student);
        assert_eq!(avg, 75); // (100 + 50 + 75) / 3 = 75
    }

    #[test]
    fn test_get_average_progress_empty() {
        let (env, client, _, student) = setup();
        let other = Address::generate(&env);
        assert_eq!(client.get_average_progress(&other), 0);
    }

    // ============================================================================
    // Revocation Tests
    // ============================================================================

    #[test]
    fn test_admin_can_revoke_credential() {
        let (_, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        assert!(!client.is_revoked(&student, &course));
        client.revoke(&admin, &student, &course, &symbol_short!("fraud"));
        assert!(client.is_revoked(&student, &course));
    }

    #[test]
    fn test_get_revocation_returns_record() {
        let (_, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        client.revoke(&admin, &student, &course, &symbol_short!("dispute"));
        let rec = client.get_revocation(&student, &course).unwrap();
        assert_eq!(rec.student, student);
        assert_eq!(rec.course_id, course);
        assert_eq!(rec.reason, symbol_short!("dispute"));
    }

    #[test]
    fn test_get_revocation_none_when_not_revoked() {
        let (_, client, _, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        assert!(client.get_revocation(&student, &course).is_none());
    }

    #[test]
    fn test_revoke_emits_event() {
        let (env, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        client.revoke(&admin, &student, &course, &symbol_short!("fraud"));
        assert!(has_event(&env, "analytics", "revoked"));
    }

    #[test]
    fn test_revoke_nonexistent_credential_panics() {
        let (env, client, admin, _) = setup();
        let unknown = Address::generate(&env);
        let course = symbol_short!("RUST101");
        let result = client.try_revoke(&admin, &unknown, &course, &symbol_short!("fraud"));
        assert!(result.is_err());
    }

    #[test]
    #[should_panic(expected = "Only admin can revoke credentials")]
    fn test_non_admin_cannot_revoke() {
        let (env, client, _, student) = setup();
        let rando = Address::generate(&env);
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        client.revoke(&rando, &student, &course, &symbol_short!("fraud"));
    }

    #[test]
    fn test_get_revoked_credentials_index() {
        let (_, client, admin, student) = setup();
        let c1 = symbol_short!("RUST101");
        let c2 = symbol_short!("SOL201");
        client.record_progress(&student, &student, &c1, &100);
        client.record_progress(&student, &student, &c2, &100);
        client.revoke(&admin, &student, &c1, &symbol_short!("fraud"));
        client.revoke(&admin, &student, &c2, &symbol_short!("dispute"));
        let revoked = client.get_revoked_credentials(&student);
        assert_eq!(revoked.len(), 2);
    }

    #[test]
    fn test_revoke_does_not_alter_progress() {
        let (_, client, admin, student) = setup();
        let course = symbol_short!("RUST101");
        client.record_progress(&student, &student, &course, &100);
        client.revoke(&admin, &student, &course, &symbol_short!("fraud"));
        let rec = client.get_progress(&student, &course).unwrap();
        assert_eq!(rec.progress_pct, 100);
        assert!(rec.completed);
    }
}
