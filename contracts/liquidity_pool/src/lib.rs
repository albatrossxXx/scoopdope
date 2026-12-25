#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env};

const ADMIN_KEY: &str = "admin";

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolState {
    /// Address of the first token in the pair.
    pub token_a: Address,
    /// Address of the second token in the pair.
    pub token_b: Address,
    /// Amount of `token_a` currently held by the pool.
    pub reserve_a: i128,
    /// Amount of `token_b` currently held by the pool.
    pub reserve_b: i128,
    /// Total number of liquidity shares outstanding.
    pub total_shares: i128,
}

/// A provider's share of the pool and the underlying amounts it represents.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidityPosition {
    /// Number of liquidity shares owned by the provider.
    pub shares: i128,
    /// Amount of `token_a` the shares are currently worth.
    pub amount_a: i128,
    /// Amount of `token_b` the shares are currently worth.
    pub amount_b: i128,
}

/// Constant-product automated market maker pool for a two-token pair.
#[contract]
pub struct LiquidityPool;

#[contractimpl]
impl LiquidityPool {
    /// Initializes the pool with the given token pair.
    ///
    /// # Parameters
    /// - `token_a`: Address of the first token in the pair.
    /// - `token_b`: Address of the second token in the pair.
    ///
    /// # Panics
    /// Panics if the pool has already been initialized.
    ///
    /// # Returns
    /// Nothing; the pool is stored with zero reserves and zero shares.
    pub fn initialize(env: Env, token_a: Address, token_b: Address) {
        if env.storage().instance().has(&"pool") {
            panic!("already initialized");
        }
        let state = PoolState {
            token_a,
            token_b,
            reserve_a: 0,
            reserve_b: 0,
            total_shares: 0,
        };
        env.storage().instance().set(&"pool", &state);
        env.storage()
            .instance()
            .set(&ADMIN_KEY, &env.current_contract_address());
    }

    /// Notify the token contract that `amount` tokens are locked in the pool.
    /// Best-effort: tokens that do not expose the circulating-supply hooks are
    /// ignored so the pool keeps working with plain tokens.
    fn notify_lock(env: &Env, token: &Address, amount: i128) {
        if amount <= 0 {
            return;
        }
        let client = token::Client::new(env, token);
        if client.try_lock_tokens(&amount).is_ok() {
            return;
        }
    }

    /// Notify the token contract that `amount` tokens are released from the pool.
    fn notify_unlock(env: &Env, token: &Address, amount: i128) {
        if amount <= 0 {
            return;
        }
        let client = token::Client::new(env, token);
        if client.try_unlock_tokens(&amount).is_ok() {
            return;
        }
    }

    pub fn extend_ttl(env: Env, threshold: u32, extend_to: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&ADMIN_KEY)
            .expect("not initialized");
        admin.require_auth();
        if extend_to < threshold {
            panic!("extend_to must be >= threshold");
        }
        env.storage().instance().extend_ttl(threshold, extend_to);
    }

    pub fn extend_position_ttl(
        env: Env,
        provider: Address,
        threshold: u32,
        extend_to: u32,
    ) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&ADMIN_KEY)
            .expect("not initialized");
        admin.require_auth();
        if extend_to < threshold {
            panic!("extend_to must be >= threshold");
        }
        if env.storage().persistent().has(&provider) {
            env.storage()
                .persistent()
                .extend_ttl(&provider, threshold, extend_to);
        }
    }

    /// Returns the current state of the pool.
    ///
    /// # Parameters
    /// - `env`: The contract environment.
    ///
    /// # Panics
    /// Panics if the pool has not been initialized.
    ///
    /// # Returns
    /// The [`PoolState`] containing token addresses, reserves and total shares.
    pub fn get_pool(env: Env) -> PoolState {
        env.storage().instance().get(&"pool").expect("not initialized")
    }

    /// Returns the liquidity position of a provider.
    ///
    /// # Parameters
    /// - `provider`: Address of the liquidity provider.
    ///
    /// # Returns
    /// A [`LiquidityPosition`] with the provider's shares and the underlying
    /// amounts of `token_a` and `token_b` those shares are worth.
    pub fn get_position(env: Env, provider: Address) -> LiquidityPosition {
        let shares: i128 = env
            .storage()
            .persistent()
            .get(&provider)
            .unwrap_or(0);
        let state = Self::get_pool(env.clone());
        let (amount_a, amount_b) = Self::shares_to_amounts(&state, shares);
        LiquidityPosition {
            shares,
            amount_a,
            amount_b,
        }
    }

    /// Deposits liquidity into the pool and mints shares to the provider.
    ///
    /// # Parameters
    /// - `provider`: Address of the liquidity provider; must authorize the call.
    /// - `amount_a`: Amount of `token_a` to deposit; must be positive.
    /// - `amount_b`: Amount of `token_b` to deposit; must be positive.
    ///
    /// # Panics
    /// Panics if either amount is not positive or if no shares would be minted.
    ///
    /// # Returns
    /// The number of liquidity shares minted to the provider.
    pub fn add_liquidity(
        env: Env,
        provider: Address,
        amount_a: i128,
        amount_b: i128,
    ) -> i128 {
        provider.require_auth();
        if amount_a <= 0 || amount_b <= 0 {
            panic!("amounts must be positive");
        }

        let mut state = Self::get_pool(env.clone());

        token::Client::new(&env, &state.token_a).transfer(
            &provider,
            &env.current_contract_address(),
            &amount_a,
        );
        token::Client::new(&env, &state.token_b).transfer(
            &provider,
            &env.current_contract_address(),
            &amount_b,
        );

        Self::notify_lock(&env, &state.token_a, amount_a);
        Self::notify_lock(&env, &state.token_b, amount_b);

        let shares = if state.total_shares == 0 {
            amount_a + amount_b
        } else {
            let shares_a = amount_a * state.total_shares / state.reserve_a;
            let shares_b = amount_b * state.total_shares / state.reserve_b;
            if shares_a < shares_b {
                shares_a
            } else {
                shares_b
            }
        };
        if shares <= 0 {
            panic!("insufficient liquidity minted");
        }

        state.reserve_a += amount_a;
        state.reserve_b += amount_b;
        state.total_shares += shares;
        env.storage().instance().set(&"pool", &state);

        let existing: i128 = env
            .storage()
            .persistent()
            .get(&provider)
            .unwrap_or(0);
        env.storage()
            .persistent()
            .set(&provider, &(existing + shares));

        shares
    }

    /// Burns the provider's shares and withdraws the proportional reserves.
    ///
    /// # Parameters
    /// - `provider`: Address of the liquidity provider; must authorize the call.
    /// - `shares`: Number of shares to burn; must be positive and owned by `provider`.
    ///
    /// # Panics
    /// Panics if `shares` is not positive or exceeds the provider's balance.
    ///
    /// # Returns
    /// A tuple `(amount_a, amount_b)` of the token amounts transferred back to
    /// the provider.
    pub fn remove_liquidity(env: Env, provider: Address, shares: i128) -> (i128, i128) {
        provider.require_auth();
        if shares <= 0 {
            panic!("shares must be positive");
        }

        let mut state = Self::get_pool(env.clone());
        let existing: i128 = env
            .storage()
            .persistent()
            .get(&provider)
            .unwrap_or(0);
        if shares > existing {
            panic!("insufficient shares");
        }

        let (amount_a, amount_b) = Self::shares_to_amounts(&state, shares);

        state.reserve_a -= amount_a;
        state.reserve_b -= amount_b;
        state.total_shares -= shares;
        env.storage().instance().set(&"pool", &state);

        let remaining = existing - shares;
        env.storage().persistent().set(&provider, &remaining);

        token::Client::new(&env, &state.token_a).transfer(
            &env.current_contract_address(),
            &provider,
            &amount_a,
        );
        token::Client::new(&env, &state.token_b).transfer(
            &env.current_contract_address(),
            &provider,
            &amount_b,
        );

        Self::notify_unlock(&env, &state.token_a, amount_a);
        Self::notify_unlock(&env, &state.token_b, amount_b);

        (amount_a, amount_b)
    }

    /// Swaps one token for the other using the constant-product formula.
    ///
    /// # Parameters
    /// - `trader`: Address of the trader; must authorize the call.
    /// - `amount_in`: Amount of the input token to sell; must be positive.
    /// - `a_to_b`: `true` to swap `token_a` for `token_b`, `false` for the reverse.
    ///
    /// # Panics
    /// Panics if `amount_in` is not positive or the computed output is invalid.
    ///
    /// # Returns
    /// The amount of the output token sent to the trader.
    pub fn swap(env: Env, trader: Address, amount_in: i128, a_to_b: bool) -> i128 {
        trader.require_auth();
        if amount_in <= 0 {
            panic!("amount must be positive");
        }

        let mut state = Self::get_pool(env.clone());
        let (reserve_in, reserve_out, token_in, token_out) = if a_to_b {
            (
                state.reserve_a,
                state.reserve_b,
                state.token_a.clone(),
                state.token_b.clone(),
            )
        } else {
            (
                state.reserve_b,
                state.reserve_a,
                state.token_b.clone(),
                state.token_a.clone(),
            )
        };

        let amount_out = Self::get_amount_out(amount_in, reserve_in, reserve_out);
        if amount_out <= 0 || amount_out >= reserve_out {
            panic!("insufficient output amount");
        }

        token::Client::new(&env, &token_in).transfer(
            &trader,
            &env.current_contract_address(),
            &amount_in,
        );
        token::Client::new(&env, &token_out).transfer(
            &env.current_contract_address(),
            &trader,
            &amount_out,
        );

        // The input token becomes pool-locked; the output token leaves the pool.
        Self::notify_lock(&env, &token_in, amount_in);
        Self::notify_unlock(&env, &token_out, amount_out);

        if a_to_b {
            state.reserve_a += amount_in;
            state.reserve_b -= amount_out;
        } else {
            state.reserve_b += amount_in;
            state.reserve_a -= amount_out;
        }
        env.storage().instance().set(&"pool", &state);

        amount_out
    }

    /// Computes the output amount for a swap, including the 0.3% fee.
    ///
    /// # Parameters
    /// - `amount_in`: Amount of the input token being sold.
    /// - `reserve_in`: Reserve of the input token in the pool.
    /// - `reserve_out`: Reserve of the output token in the pool.
    ///
    /// # Panics
    /// Panics if any argument is not positive.
    ///
    /// # Returns
    /// The amount of the output token the trader would receive.
    pub fn get_amount_out(amount_in: i128, reserve_in: i128, reserve_out: i128) -> i128 {
        if amount_in <= 0 || reserve_in <= 0 || reserve_out <= 0 {
            panic!("invalid reserves");
        }
        let amount_in_with_fee = amount_in * 997;
        amount_in_with_fee * reserve_out / (reserve_in * 1000 + amount_in_with_fee)
    }

    fn shares_to_amounts(state: &PoolState, shares: i128) -> (i128, i128) {
        if shares == 0 || state.total_shares == 0 {
            return (0, 0);
        }
        (
            shares * state.reserve_a / state.total_shares,
            shares * state.reserve_b / state.total_shares,
        )
    }
}

#[cfg(test)]
mod test;
