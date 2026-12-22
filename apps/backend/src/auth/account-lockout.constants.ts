/**
 * #960 – Account lockout after failed login attempts
 *
 * Throttling a single IP address is not enough to stop credential stuffing:
 * an attacker simply rotates source addresses. These settings back the
 * per-account lockout enforced by `AuthService.login`, which is persistent
 * (stored on the `users` row) so it survives restarts and Redis eviction.
 */

/** Consecutive failed password attempts tolerated before the account is locked. */
export const MAX_FAILED_LOGIN_ATTEMPTS = 5;

/** How long the account stays locked once the threshold is reached. */
export const ACCOUNT_LOCKOUT_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * The counter is cleared once it has been idle for this long, so that a user
 * who mistypes their password a few times per week is never locked out.
 */
export const FAILED_LOGIN_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;

/**
 * #1606 – Per-IP credential-stuffing block
 *
 * Account-based lockout alone is a denial-of-service vector: an attacker can
 * lock a victim out by burning `MAX_FAILED_LOGIN_ATTEMPTS` attempts from any
 * address. To distinguish brute force (one account, many attempts) from
 * credential stuffing (many accounts, few attempts each), failed attempts are
 * also counted per source IP in Redis (`ip_failures:${ip}`). Once an IP
 * exceeds the threshold below within the window, it is blocked regardless of
 * which account it targets.
 */

/** Cross-account failed login attempts from one IP before that IP is blocked. */
export const MAX_IP_FAILED_LOGIN_ATTEMPTS = 100;

/** Sliding window (and block duration) for the per-IP failure counter, in seconds. */
export const IP_FAILED_LOGIN_WINDOW_SECONDS = 900;

/**
 * Lifetime of the one-time token embedded in the account-unlock email link.
 * Unlocking also requires a valid CAPTCHA or device fingerprint so the link
 * cannot be replayed by an automated attacker.
 */
export const UNLOCK_TOKEN_TTL_MS = 15 * 60 * 1000;