#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, String, Symbol, Vec,
};

/// Storage keys used by the NFT contract.
#[contracttype]
pub enum DataKey {
    /// Address of the contract administrator.
    Admin,
    /// Maps an NFT id to its current owner.
    NFTOwner(u32),                    // nft_id -> owner
    /// Maps an NFT id to its metadata.
    NFTMetadata(u32),                 // nft_id -> metadata
    /// Maps an owner address to the list of NFT ids they hold.
    CourseNFTs(Address),              // owner -> Vec<nft_id>
    /// Counter holding the next NFT id to be minted.
    NextNFTId,
    /// Maps an NFT id to its royalty basis points.
    RoyaltyBasis(u32),                // nft_id -> royalty basis points
    /// Maps an NFT id to the royalty recipient (instructor) address.
    RoyaltyRecipient(u32),            // nft_id -> instructor address
    /// Maps an (nft_id, holder) pair to whether the holder has access.
    AccessRights(u32, Address),       // (nft_id, holder) -> has_access
    /// Maps an (owner, course_id) pair to the completion NFT id.
    CompletionNFT(Address, Symbol),   // (owner, course_id) -> nft_id
}

/// Metadata describing a minted course NFT.
#[contracttype]
#[derive(Clone)]
pub struct NFTMetadata {
    /// Unique identifier of the NFT.
    pub nft_id: u32,
    /// Identifier of the course the NFT represents.
    pub course_id: Symbol,
    /// Human-readable name of the course.
    pub course_name: String,
    /// Current owner of the NFT.
    pub owner: Address,
    /// Ledger timestamp at which the NFT was minted.
    pub purchase_date: u64,
    /// Royalty basis points paid to the instructor on resale (max 10000).
    pub royalty_basis: u32,
}

/// Summary of a course NFT including its instructor and purchase price.
#[contracttype]
#[derive(Clone)]
pub struct CourseNFT {
    /// Unique identifier of the NFT.
    pub nft_id: u32,
    /// Identifier of the course the NFT represents.
    pub course_id: Symbol,
    /// Current owner of the NFT.
    pub owner: Address,
    /// Instructor who receives royalties for the course.
    pub instructor: Address,
    /// Price paid for the NFT when it was minted.
    pub purchase_price: i128,
}

/// Contract managing course NFTs, access rights and royalties.
#[contract]
pub struct NFTContract;

#[contractimpl]
impl NFTContract {
    /// Initializes the contract with an administrator.
    ///
    /// # Parameters
    /// - `admin`: Address that will be allowed to mint NFTs. Must authorize the call.
    ///
    /// # Returns
    /// Nothing. Panics if the contract has already been initialized.
    pub fn initialize(env: Env, admin: Address) {
        assert!(
            !env.storage().instance().has(&DataKey::Admin),
            "Already initialized"
        );
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::NextNFTId, &0_u32);
    }

    /// Returns the address of the contract administrator.
    ///
    /// # Parameters
    /// - `env`: The contract environment.
    ///
    /// # Returns
    /// The administrator address stored during initialization.
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Mints a new course NFT for `owner`.
    ///
    /// # Parameters
    /// - `admin`: Administrator address; must authorize the call and match the stored admin.
    /// - `owner`: Address that will own the newly minted NFT.
    /// - `course_id`: Identifier of the course.
    /// - `course_name`: Human-readable name of the course.
    /// - `instructor`: Address that receives royalties for the NFT.
    /// - `purchase_price`: Price paid for the NFT.
    /// - `royalty_basis`: Royalty basis points, must be `<= 10000`.
    ///
    /// # Returns
    /// The id of the newly minted NFT.
    pub fn mint_course_nft(
        env: Env,
        admin: Address,
        owner: Address,
        course_id: Symbol,
        course_name: String,
        instructor: Address,
        purchase_price: i128,
        royalty_basis: u32,
    ) -> u32 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can mint");
        assert!(royalty_basis <= 10000, "Royalty basis must be <= 10000");

        let nft_id_key = DataKey::NextNFTId;
        let nft_id: u32 = env.storage().instance().get(&nft_id_key).unwrap_or(0);

        let metadata = NFTMetadata {
            nft_id,
            course_id: course_id.clone(),
            course_name,
            owner: owner.clone(),
            purchase_date: env.ledger().timestamp(),
            royalty_basis,
        };

        env.storage()
            .instance()
            .set(&DataKey::NFTMetadata(nft_id), &metadata);
        env.storage()
            .instance()
            .set(&DataKey::NFTOwner(nft_id), &owner);
        env.storage()
            .instance()
            .set(&DataKey::RoyaltyBasis(nft_id), &royalty_basis);
        env.storage()
            .instance()
            .set(&DataKey::RoyaltyRecipient(nft_id), &instructor);

        // Add to owner's NFT list
        let owner_key = DataKey::CourseNFTs(owner.clone());
        let mut nfts: Vec<u32> = env
            .storage()
            .instance()
            .get(&owner_key)
            .unwrap_or_else(|| Vec::new(&env));
        nfts.push_back(nft_id);
        env.storage().instance().set(&owner_key, &nfts);

        // Grant access to owner
        env.storage()
            .instance()
            .set(&DataKey::AccessRights(nft_id, owner.clone()), &true);

        env.storage()
            .instance()
            .set(&nft_id_key, &(nft_id + 1));

        env.events().publish(
            (symbol_short!("nft"), symbol_short!("minted")),
            (nft_id, course_id, owner, purchase_price),
        );

        nft_id
    }

    /// Mint a non-transferable completion badge NFT for a learner who finished a course.
    ///
    /// # Parameters
    /// - `admin`: Administrator address; must authorize the call and match the stored admin.
    /// - `owner`: Learner address that will own the completion NFT.
    /// - `course_id`: Identifier of the completed course.
    /// - `course_name`: Human-readable name of the course.
    ///
    /// # Returns
    /// The newly minted NFT id. Reverts if the learner already holds a
    /// completion NFT for the given course.
    pub fn mint_completion_nft(
        env: Env,
        admin: Address,
        owner: Address,
        course_id: Symbol,
        course_name: String,
    ) -> u32 {
        admin.require_auth();
        let stored_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        assert!(admin == stored_admin, "Only admin can mint");

        let completion_key = DataKey::CompletionNFT(owner.clone(), course_id.clone());
        assert!(
            !env.storage().instance().has(&completion_key),
            "Completion NFT already minted"
        );

        let nft_id_key = DataKey::NextNFTId;
        let nft_id: u32 = env.storage().instance().get(&nft_id_key).unwrap_or(0);

        let metadata = NFTMetadata {
            nft_id,
            course_id: course_id.clone(),
            course_name,
            owner: owner.clone(),
            purchase_date: env.ledger().timestamp(),
            royalty_basis: 0,
        };

        env.storage()
            .instance()
            .set(&DataKey::NFTMetadata(nft_id), &metadata);
        env.storage()
            .instance()
            .set(&DataKey::NFTOwner(nft_id), &owner);
        env.storage()
            .instance()
            .set(&DataKey::RoyaltyBasis(nft_id), &0_u32);
        env.storage()
            .instance()
            .set(&DataKey::RoyaltyRecipient(nft_id), &owner);

        // Add to owner's NFT list
        let owner_key = DataKey::CourseNFTs(owner.clone());
        let mut nfts: Vec<u32> = env
            .storage()
            .instance()
            .get(&owner_key)
            .unwrap_or_else(|| Vec::new(&env));
        nfts.push_back(nft_id);
        env.storage().instance().set(&owner_key, &nfts);

        // Grant access to owner
        env.storage()
            .instance()
            .set(&DataKey::AccessRights(nft_id, owner.clone()), &true);

        // Record completion so the same course cannot be minted twice
        env.storage().instance().set(&completion_key, &nft_id);

        env.storage()
            .instance()
            .set(&nft_id_key, &(nft_id + 1));

        env.events().publish(
            (symbol_short!("nft"), symbol_short!("completion")),
            (nft_id, course_id, owner),
        );

        nft_id
    }

    /// Returns the completion NFT id held by `owner` for `course_id`, if any.
    ///
    /// # Parameters
    /// - `owner`: Learner address to look up.
    /// - `course_id`: Identifier of the completed course.
    ///
    /// # Returns
    /// `Some(nft_id)` if a completion NFT exists for the pair, otherwise `None`.
    pub fn get_completion_nft(env: Env, owner: Address, course_id: Symbol) -> Option<u32> {
        env.storage()
            .instance()
            .get(&DataKey::CompletionNFT(owner, course_id))
    }

    /// Transfers ownership of an NFT from `from` to `to`.
    ///
    /// # Parameters
    /// - `from`: Current owner; must authorize the call.
    /// - `to`: New owner of the NFT.
    /// - `nft_id`: Identifier of the NFT to transfer.
    ///
    /// # Returns
    /// Nothing. Panics if the NFT does not exist or `from` is not its owner.
    pub fn transfer_nft(env: Env, from: Address, to: Address, nft_id: u32) {
        from.require_auth();

        let owner_key = DataKey::NFTOwner(nft_id);
        let current_owner: Address = env
            .storage()
            .instance()
            .get(&owner_key)
            .expect("NFT not found");
        assert!(current_owner == from, "Not NFT owner");

        // Update owner
        env.storage().instance().set(&owner_key, &to);

        // Update metadata
        let metadata_key = DataKey::NFTMetadata(nft_id);
        let mut metadata: NFTMetadata = env
            .storage()
            .instance()
            .get(&metadata_key)
            .expect("Metadata not found");
        metadata.owner = to.clone();
        env.storage().instance().set(&metadata_key, &metadata);

        // Update owner's NFT list
        let from_key = DataKey::CourseNFTs(from.clone());
        if let Some(mut nfts) = env.storage().instance().get::<DataKey, Vec<u32>>(&from_key) {
            if let Some(pos) = nfts.iter().position(|&id| id == nft_id) {
                nfts.remove(pos as u32);
                env.storage().instance().set(&from_key, &nfts);
            }
        }

        let to_key = DataKey::CourseNFTs(to.clone());
        let mut to_nfts: Vec<u32> = env
            .storage()
            .instance()
            .get(&to_key)
            .unwrap_or_else(|| Vec::new(&env));
        to_nfts.push_back(nft_id);
        env.storage().instance().set(&to_key, &to_nfts);

        // Grant access to new owner
        env.storage()
            .instance()
            .set(&DataKey::AccessRights(nft_id, to.clone()), &true);

        env.events().publish(
            (symbol_short!("nft"), symbol_short!("transferred")),
            (nft_id, from, to),
        );
    }

    /// Grants `holder` access rights to the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_owner`: Current owner of the NFT; must authorize the call.
    /// - `nft_id`: Identifier of the NFT.
    /// - `holder`: Address receiving access.
    ///
    /// # Returns
    /// Nothing. Panics if the NFT does not exist or `nft_owner` is not its owner.
    pub fn grant_access(env: Env, nft_owner: Address, nft_id: u32, holder: Address) {
        nft_owner.require_auth();

        let owner_key = DataKey::NFTOwner(nft_id);
        let current_owner: Address = env
            .storage()
            .instance()
            .get(&owner_key)
            .expect("NFT not found");
        assert!(current_owner == nft_owner, "Not NFT owner");

        env.storage()
            .instance()
            .set(&DataKey::AccessRights(nft_id, holder.clone()), &true);

        env.events().publish(
            (symbol_short!("nft"), symbol_short!("access_granted")),
            (nft_id, holder),
        );
    }

    /// Revokes `holder`'s access rights to the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_owner`: Current owner of the NFT; must authorize the call.
    /// - `nft_id`: Identifier of the NFT.
    /// - `holder`: Address whose access is removed.
    ///
    /// # Returns
    /// Nothing. Panics if the NFT does not exist or `nft_owner` is not its owner.
    pub fn revoke_access(env: Env, nft_owner: Address, nft_id: u32, holder: Address) {
        nft_owner.require_auth();

        let owner_key = DataKey::NFTOwner(nft_id);
        let current_owner: Address = env
            .storage()
            .instance()
            .get(&owner_key)
            .expect("NFT not found");
        assert!(current_owner == nft_owner, "Not NFT owner");

        env.storage()
            .instance()
            .remove(&DataKey::AccessRights(nft_id, holder.clone()));

        env.events().publish(
            (symbol_short!("nft"), symbol_short!("access_revoked")),
            (nft_id, holder),
        );
    }

    /// Checks whether `holder` has access rights to the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_id`: Identifier of the NFT.
    /// - `holder`: Address to check.
    ///
    /// # Returns
    /// `true` if access has been granted, otherwise `false`.
    pub fn has_access(env: Env, nft_id: u32, holder: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::AccessRights(nft_id, holder.clone()))
            .unwrap_or(false)
    }

    /// Returns the metadata of the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_id`: Identifier of the NFT.
    ///
    /// # Returns
    /// `Some(NFTMetadata)` if the NFT exists, otherwise `None`.
    pub fn get_nft_metadata(env: Env, nft_id: u32) -> Option<NFTMetadata> {
        env.storage()
            .instance()
            .get(&DataKey::NFTMetadata(nft_id))
    }

    /// Returns the current owner of the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_id`: Identifier of the NFT.
    ///
    /// # Returns
    /// `Some(owner)` if the NFT exists, otherwise `None`.
    pub fn get_nft_owner(env: Env, nft_id: u32) -> Option<Address> {
        env.storage()
            .instance()
            .get(&DataKey::NFTOwner(nft_id))
    }

    /// Returns the list of NFT ids owned by `owner`.
    ///
    /// # Parameters
    /// - `owner`: Address to query.
    ///
    /// # Returns
    /// A vector of NFT ids; empty if the owner holds no NFTs.
    pub fn get_owner_nfts(env: Env, owner: Address) -> Vec<u32> {
        env.storage()
            .instance()
            .get(&DataKey::CourseNFTs(owner))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Returns the royalty recipient and basis points for the NFT `nft_id`.
    ///
    /// # Parameters
    /// - `nft_id`: Identifier of the NFT.
    ///
    /// # Returns
    /// `Some((recipient, basis_points))` if both are recorded, otherwise `None`.
    pub fn get_royalty_info(env: Env, nft_id: u32) -> Option<(Address, u32)> {
        let recipient: Option<Address> = env
            .storage()
            .instance()
            .get(&DataKey::RoyaltyRecipient(nft_id));
        let basis: Option<u32> = env
            .storage()
            .instance()
            .get(&DataKey::RoyaltyBasis(nft_id));

        match (recipient, basis) {
            (Some(r), Some(b)) => Some((r, b)),
            _ => None,
        }
    }

    /// Extend the TTL of the contract's critical storage entries.
    ///
    /// `threshold` is the remaining TTL (in ledgers) below which an entry is
    /// extended, and `extend_to` is the new TTL (in ledgers) applied to it.
    /// Only the admin may call this; it is intended to be invoked on a
    /// schedule (e.g. monthly) by the backend to prevent storage expiry.
    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        // Extend the instance storage TTL (admin, next id, and any other
        // instance-level entries).
        env.storage().instance().extend_ttl(threshold, extend_to);

        // Extend persistent entries for every minted NFT.
        let next_id: u32 = env.storage().instance().get(&DataKey::NextNFTId).unwrap_or(0);
        for nft_id in 0..next_id {
            let owner_key = DataKey::NFTOwner(nft_id);
            if env.storage().persistent().has(&owner_key) {
                env.storage().persistent().extend_ttl(&owner_key, threshold, extend_to);
            }

            let metadata_key = DataKey::NFTMetadata(nft_id);
            if env.storage().persistent().has(&metadata_key) {
                env.storage().persistent().extend_ttl(&metadata_key, threshold, extend_to);
            }

            let royalty_basis_key = DataKey::RoyaltyBasis(nft_id);
            if env.storage().persistent().has(&royalty_basis_key) {
                env.storage().persistent().extend_ttl(&royalty_basis_key, threshold, extend_to);
            }

            let royalty_recipient_key = DataKey::RoyaltyRecipient(nft_id);
            if env.storage().persistent().has(&royalty_recipient_key) {
                env.storage().persistent().extend_ttl(&royalty_recipient_key, threshold, extend_to);
            }

            if let Some(owner) = env.storage().instance().get::<DataKey, Address>(&owner_key) {
                let access_key = DataKey::AccessRights(nft_id, owner);
                if env.storage().persistent().has(&access_key) {
                    env.storage().persistent().extend_ttl(&access_key, threshold, extend_to);
                }
            }
        }
    }
}

#[cfg(test)]
mod test;
