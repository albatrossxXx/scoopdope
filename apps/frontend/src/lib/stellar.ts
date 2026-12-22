/**
 * Stellar balance utilities.
 *
 * On the Stellar network, the smallest unit is a "stroop":
 *   1 XLM (or any custom asset token) = 10,000,000 stroops
 *
 * When a balance is returned from a raw Soroban / token contract call it
 * arrives as an integer stroop value (e.g. 10_000_000 for 1 token).
 * This helper converts that integer to a human-readable decimal string with
 * 7 decimal places, which matches Stellar Horizon's canonical balance format.
 *
 * @example
 * formatStellarAmount('10000000')  // → '1.0000000'
 * formatStellarAmount('15000000')  // → '1.5000000'
 * formatStellarAmount('0')         // → '0.0000000'
 * formatStellarAmount('')          // → '0.0000000'
 */
export function formatStellarAmount(stroops: string): string {
  const raw = Number(stroops);
  if (!Number.isFinite(raw)) return '0.0000000';
  return (raw / 10_000_000).toFixed(7);
}

/**
 * Freighter wallet integration helpers.
 *
 * The Freighter extension API (`@stellar/freighter-api`) is imported
 * dynamically so that this module can be safely loaded in environments where
 * the extension (and even the package) is not available — e.g. server-side
 * rendering or browsers without the wallet installed.
 */

/** localStorage key used to persist the connected wallet public key. */
const WALLET_STORAGE_KEY = 'stellar_wallet_public_key';

/** Default Horizon endpoint used to query account balances. */
const HORIZON_URL =
  (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_HORIZON_URL) ||
  'https://horizon-testnet.stellar.org';

/** Default Stellar network passphrase (testnet). */
export const STELLAR_NETWORK_PASSPHRASE =
  (typeof process !== 'undefined' &&
    process.env?.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE) ||
  'Test SDF Network ; September 2015';

/**
 * Dynamically load the Freighter API. Returns `null` when the package is not
 * installed or cannot be resolved, so callers can degrade gracefully.
 */
async function loadFreighterApi(): Promise<any | null> {
  try {
    // Use a variable specifier so bundlers don't hard-fail when the optional
    // dependency is absent.
    const moduleName = '@stellar/freighter-api';
    const mod = await import(/* webpackIgnore: true */ moduleName);
    return (mod as any)?.default ?? mod;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when the Freighter extension is installed and available.
 */
export async function isFreighterInstalled(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const freighter = await loadFreighterApi();
  if (!freighter) return false;
  try {
    if (typeof freighter.isConnected === 'function') {
      const result = await freighter.isConnected();
      // Older versions return a boolean, newer ones return { isConnected }.
      if (typeof result === 'boolean') return result;
      if (result && typeof result.isConnected === 'boolean') {
        return result.isConnected;
      }
    }
    if (typeof freighter.isAllowed === 'function') {
      const result = await freighter.isAllowed();
      if (typeof result === 'boolean') return result;
      if (result && typeof result.isAllowed === 'boolean') {
        return result.isAllowed;
      }
    }
    // If the API object exists, assume the extension is present.
    return true;
  } catch {
    return false;
  }
}

/**
 * Connect to the Freighter wallet and return the public key.
 *
 * Persists the public key to localStorage on success so the connection can be
 * restored across page loads.
 *
 * @throws Error when Freighter is unavailable or the user rejects the request.
 */
export async function connectFreighter(): Promise<string> {
  if (typeof window === 'undefined') {
    throw new Error('Freighter wallet is only available in the browser.');
  }
  const freighter = await loadFreighterApi();
  if (!freighter) {
    throw new Error(
      'Freighter wallet extension is not installed. Please install it to continue.',
    );
  }

  let publicKey: string | undefined;

  try {
    if (typeof freighter.requestAccess === 'function') {
      const result = await freighter.requestAccess();
      publicKey =
        typeof result === 'string'
          ? result
          : result?.address ?? result?.publicKey;
    }
    if (!publicKey && typeof freighter.getPublicKey === 'function') {
      const result = await freighter.getPublicKey();
      publicKey =
        typeof result === 'string'
          ? result
          : result?.address ?? result?.publicKey;
    }
  } catch (err: any) {
    throw new Error(
      err?.message || 'Failed to connect to Freighter wallet.',
    );
  }

  if (!publicKey) {
    throw new Error('Could not retrieve a public key from Freighter.');
  }

  try {
    window.localStorage.setItem(WALLET_STORAGE_KEY, publicKey);
  } catch {
    // Ignore storage failures (e.g. private browsing).
  }

  return publicKey;
}

/**
 * Sign a transaction XDR with Freighter.
 *
 * @param xdr               Base64-encoded transaction envelope XDR.
 * @param networkPassphrase Stellar network passphrase (defaults to testnet).
 * @returns The signed transaction XDR.
 * @throws Error when Freighter is unavailable or signing fails.
 */
export async function signWithFreighter(
  xdr: string,
  networkPassphrase: string = STELLAR_NETWORK_PASSPHRASE,
): Promise<string> {
  if (typeof window === 'undefined') {
    throw new Error('Freighter wallet is only available in the browser.');
  }
  const freighter = await loadFreighterApi();
  if (!freighter) {
    throw new Error(
      'Freighter wallet extension is not installed. Please install it to continue.',
    );
  }

  try {
    const result = await freighter.signTransaction(xdr, {
      networkPassphrase,
    });
    const signed =
      typeof result === 'string'
        ? result
        : result?.signedTxXdr ?? result?.signedXDR;
    if (!signed) {
      throw new Error('Freighter did not return a signed transaction.');
    }
    return signed;
  } catch (err: any) {
    throw new Error(err?.message || 'Failed to sign transaction with Freighter.');
  }
}

/**
 * Disconnect the wallet by clearing locally stored connection state.
 *
 * Note: this does not revoke the extension's permission; it only clears the
 * app's persisted public key so the UI treats the wallet as disconnected.
 */
export function disconnectWallet(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(WALLET_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Retrieve the previously stored wallet public key, if any.
 */
export function getStoredWalletPublicKey(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(WALLET_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Query Horizon for the native XLM balance of an account.
 *
 * @param publicKey Stellar account public key (G...).
 * @returns The XLM balance as a decimal string (e.g. '100.0000000'), or
 *          '0.0000000' when the account is unfunded or the request fails.
 */
export async function getWalletBalance(publicKey: string): Promise<string> {
  if (!publicKey) return '0.0000000';
  try {
    const response = await fetch(`${HORIZON_URL}/accounts/${publicKey}`);
    if (!response.ok) {
      // 404 means the account is not yet funded on the network.
      return '0.0000000';
    }
    const data = await response.json();
    const balances: Array<{ asset_type?: string; balance?: string }> =
      data?.balances ?? [];
    const native = balances.find((b) => b.asset_type === 'native');
    return native?.balance ?? '0.0000000';
  } catch {
    return '0.0000000';
  }
}

/**
 * Server-side Soroban certificate query helpers.
 *
 * These helpers talk directly to the Soroban RPC endpoint using
 * `@stellar/stellar-sdk` so that public verification pages can read
 * on-chain certificate data without a backend proxy.
 */

/** Default Soroban RPC endpoint (testnet). */
export const SOROBAN_RPC_URL =
  (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_SOROBAN_RPC_URL) ||
  'https://soroban-testnet.stellar.org';

/** Contract ID of the deployed CertificateContract. */
export const CERTIFICATE_CONTRACT_ID =
  (typeof process !== 'undefined' &&
    process.env?.NEXT_PUBLIC_CERTIFICATE_CONTRACT_ID) ||
  '';

/** Typed representation of an on-chain certificate. */
export interface CertificateRecord {
  id: string;
  owner: string;
  course_id: string;
  metadata_url: string;
  issued_at: number;
  revoked: boolean;
  revocationReason: string | null;
}

/** Convert a Soroban ScVal into a plain JS value. */
function scValToNative(value: any): any {
  if (value === null || value === undefined) return null;
  if (typeof value.toNative === 'function') {
    try {
      return value.toNative();
    } catch {
      // Fall through to manual decoding.
    }
  }
  if (typeof value.switch === 'function') {
    const sw = value.switch();
    // ScValType discriminants from the Stellar XDR definitions.
    switch (sw) {
      case 0: // SCV_BOOL
        return Boolean(value.b?.());
      case 1: // SCV_VOID
        return null;
      case 2: // SCV_ERROR
        return null;
      case 3: // SCV_U32
        return value.u32?.();
      case 4: // SCV_I32
        return value.i32?.();
      case 5: // SCV_U64
        return Number(value.u64?.());
      case 6: // SCV_I64
        return Number(value.i64?.());
      case 7: // SCV_TIMEPOINT
        return Number(value.timepoint?.());
      case 8: // SCV_DURATION
        return Number(value.duration?.());
      case 9: // SCV_U128
        return value.u128?.();
      case 10: // SCV_I128
        return value.i128?.();
      case 11: // SCV_U256
        return value.u256?.();
      case 12: // SCV_I256
        return value.i256?.();
      case 13: // SCV_BYTES
        return value.bytes?.();
      case 14: // SCV_STRING
        return value.str?.();
      case 15: // SCV_SYMBOL
        return value.sym?.();
      case 16: // SCV_VEC
        return (value.vec?.() ?? []).map(scValToNative);
      case 17: // SCV_MAP
        return (value.map?.() ?? []).reduce(
          (acc: Record<string, any>, entry: any) => {
            const key = scValToNative(entry.key());
            acc[String(key)] = scValToNative(entry.val());
            return acc;
          },
          {},
        );
      case 18: // SCV_ADDRESS
        return value.address?.()?.toString?.() ?? null;
      default:
        return null;
    }
  }
  return value;
}

/** Decode a ScVal that may be a string, symbol, or bytes into a string. */
function scValToString(value: any): string {
  const native = scValToNative(value);
  if (native === null || native === undefined) return '';
  if (typeof native === 'string') return native;
  if (native instanceof Uint8Array) {
    return new TextDecoder().decode(native);
  }
  return String(native);
}

/**
 * Invoke a read-only contract function via Soroban RPC simulation.
 * Returns the decoded native result, or `null` when the call fails.
 */
async function simulateContractCall(
  contractId: string,
  method: string,
  args: any[],
): Promise<any | null> {
  if (!contractId) return null;
  try {
    const sdk: any = await import('@stellar/stellar-sdk');
    const { Contract, TransactionBuilder, BASE_FEE, Networks, Address } = sdk;
    const rpc = new sdk.rpc.Server(SOROBAN_RPC_URL);

    const contract = new Contract(contractId);
    const operation = contract.call(method, ...args);

    // Simulation requires a source account; use a well-known zero-ish account
    // since the call is read-only and never submitted.
    const sourceAccount = new sdk.Account(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      '0',
    );

    const networkPassphrase =
      SOROBAN_RPC_URL.includes('testnet')
        ? Networks.TESTNET
        : Networks.PUBLIC;

    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const simulation = await rpc.simulateTransaction(tx);
    if (!simulation || simulation.error) return null;
    const retval = simulation.result?.retval;
    if (!retval) return null;
    return scValToNative(retval);
  } catch {
    return null;
  }
}

/** Build an ScVal argument for a string certificate ID. */
async function stringToScVal(value: string): Promise<any> {
  const sdk: any = await import('@stellar/stellar-sdk');
  return sdk.nativeToScVal(value, { type: 'string' });
}

/**
 * Query the CertificateContract for a certificate by its on-chain ID.
 *
 * Calls `get_certificate(id)` and, when found, also reads revocation state
 * via `is_revoked(id)` / `get_revocation(id)`.
 *
 * @returns The typed certificate record, or `null` when the certificate does
 *          not exist (so callers can respond with `notFound()`).
 */
export async function getCertificateById(
  id: string,
): Promise<CertificateRecord | null> {
  if (!id || !CERTIFICATE_CONTRACT_ID) return null;

  let idArg: any;
  try {
    idArg = await stringToScVal(id);
  } catch {
    return null;
  }

  const raw = await simulateContractCall(
    CERTIFICATE_CONTRACT_ID,
    'get_certificate',
    [idArg],
  );
  if (raw === null || raw === undefined) return null;

  // The contract may return a struct/map or a tuple. Normalise both shapes.
  let fields: Record<string, any>;
  if (Array.isArray(raw)) {
    fields = {
      id: raw[0],
      owner: raw[1],
      course_id: raw[2],
      metadata_url: raw[3],
      issued_at: raw[4],
    };
  } else if (typeof raw === 'object') {
    fields = raw as Record<string, any>;
  } else {
    return null;
  }

  const revoked = await isCertificateRevoked(id);
  const revocationReason = revoked ? await getRevocationReason(id) : null;

  return {
    id: fields.id !== undefined ? String(fields.id) : id,
    owner: fields.owner !== undefined ? String(fields.owner) : '',
    course_id: fields.course_id !== undefined ? String(fields.course_id) : '',
    metadata_url:
      fields.metadata_url !== undefined ? String(fields.metadata_url) : '',
    issued_at: Number(fields.issued_at ?? 0),
    revoked,
    revocationReason,
  };
}

/**
 * Read whether a certificate has been revoked via `is_revoked(id)`.
 */
export async function isCertificateRevoked(id: string): Promise<boolean> {
  if (!id || !CERTIFICATE_CONTRACT_ID) return false;
  try {
    const idArg = await stringToScVal(id);
    const result = await simulateContractCall(
      CERTIFICATE_CONTRACT_ID,
      'is_revoked',
      [idArg],
    );
    return Boolean(result);
  } catch {
    return false;
  }
}

/**
 * Read the revocation reason for a certificate via `get_revocation(id)`.
 * Returns `null` when the certificate is not revoked or no reason is stored.
 */
export async function getRevocationReason(id: string): Promise<string | null> {
  if (!id || !CERTIFICATE_CONTRACT_ID) return null;
  try {
    const idArg = await stringToScVal(id);
    const result = await simulateContractCall(
      CERTIFICATE_CONTRACT_ID,
      'get_revocation',
      [idArg],
    );
    if (result === null || result === undefined) return null;
    if (typeof result === 'string') return result || null;
    if (typeof result === 'object') {
      const reason = (result as any).reason ?? (result as any).revocation_reason;
      if (reason !== undefined && reason !== null) return String(reason);
    }
    return null;
  } catch {
    return null;
  }
}