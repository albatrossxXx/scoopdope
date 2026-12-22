/**
 * Shared Stellar / blockchain-related types.
 * @module stellar.types
 */

/**
 * Stellar wallet connection status.
 */
export type WalletConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

/**
 * A Stellar account balance entry.
 */
export interface StellarBalance {
  asset_type: 'native' | 'credit_alphanum4' | 'credit_alphanum12';
  balance: string;
  asset_code?: string;
  asset_issuer?: string;
}

/**
 * Payload for linking a Stellar wallet to a user account.
 */
export interface LinkWalletDto {
  publicKey: string;
  signature: string;
  /** Base64-encoded challenge returned by generateStellarChallenge */
  challenge: string;
}

/**
 * Challenge issued to a user for wallet ownership verification.
 */
export interface StellarChallenge {
  /** Base64-encoded challenge data */
  challenge: string;
  nonce: string;
  message: string;
}

/**
 * Credential issued on-chain (Soroban contract).
 */
export interface OnChainCredential {
  contractId: string;
  credentialId: string;
  recipientPublicKey: string;
  courseId: string;
  issuedAt: number;
  txHash: string;
}

/**
 * Client-side wallet state used by the profile wallet UI.
 */
export interface WalletState {
  status: WalletConnectionStatus;
  publicKey: string | null;
  balance: StellarBalance[] | null;
  error?: string | null;
}

/**
 * Response returned when fetching a wallet's balance.
 */
export interface WalletBalanceResponse {
  publicKey: string;
  balances: StellarBalance[];
}

/**
 * On-chain verification status of a credential.
 */
export type CredentialOnChainStatus = 'verified' | 'pending' | 'failed' | 'not_found';

/**
 * Response returned by the public credential verification endpoint.
 */
export interface VerifyCredentialResponse {
  learnerName: string;
  courseName: string;
  issuedAt: number;
  onChainStatus: CredentialOnChainStatus;
  txHash: string;
  stellarPublicKey: string;
}

/**
 * Error code returned when a Soroban transaction simulation fails.
 */
export type StellarSimulationErrorCode = 'STELLAR_SIMULATION_FAILED';

/**
 * Payload of the error thrown when a transaction simulation fails.
 * The transaction is never submitted when this error is raised.
 */
export interface StellarSimulationErrorPayload {
  code: StellarSimulationErrorCode;
  /** Raw simulation error detail reported by the Soroban RPC. */
  detail: string;
  /** Latest ledger known to the RPC at simulation time, if available. */
  ledger?: number;
}

/**
 * Result of simulating a Stellar transaction envelope without submitting it.
 */
export interface StellarSimulationResult {
  success: boolean;
  /** Simulation error detail when `success` is false. */
  error?: string;
  /** Latest ledger known to the RPC at simulation time, if available. */
  latestLedger?: number;
  /** Minimum resource fee required by the simulated transaction, if available. */
  minResourceFee?: string;
  /** Base64-encoded XDR of the assembled transaction, when simulation succeeded. */
  transactionXdr?: string;
  /** Human-readable events emitted during simulation, when available. */
  events?: string[];
}