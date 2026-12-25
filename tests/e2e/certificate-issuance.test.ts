/**
 * End-to-end test for certificate issuance (issue #1554).
 *
 * Flow:
 *   1. Start (or reuse) the local Soroban node defined in docker-compose.test.yml.
 *   2. Deploy CertificateContract and AnalyticsContract WASM via the Soroban SDK.
 *   3. Seed a student with a funded Stellar keypair.
 *   4. Submit progress = 100% through the backend progress API.
 *   5. Assert the backend invoked the certificate contract.
 *   6. Query the certificate contract and assert the on-chain record matches
 *      the expected student address and course ID.
 *
 * Teardown stops and removes the Docker stack.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
  rpc,
} from '@stellar/stellar-sdk';

const REPO_ROOT = resolve(__dirname, '..', '..');
const COMPOSE_FILE = resolve(REPO_ROOT, 'docker-compose.test.yml');

const SOROBAN_RPC_URL = process.env.SOROBAN_RPC_URL ?? 'http://localhost:8000/soroban/rpc';
const HORIZON_URL = process.env.HORIZON_URL ?? 'http://localhost:8000';
const NETWORK_PASSPHRASE = process.env.NETWORK_PASSPHRASE ?? Networks.STANDALONE;
const FRIENDBOT_URL = process.env.FRIENDBOT_URL ?? 'http://localhost:8000/friendbot';

const API_BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3000';

const CERTIFICATE_WASM_PATH =
  process.env.CERTIFICATE_WASM_PATH ??
  resolve(REPO_ROOT, 'contracts', 'certificate', 'target', 'wasm32-unknown-unknown', 'release', 'certificate_contract.wasm');
const ANALYTICS_WASM_PATH =
  process.env.ANALYTICS_WASM_PATH ??
  resolve(REPO_ROOT, 'contracts', 'analytics', 'target', 'wasm32-unknown-unknown', 'release', 'analytics_contract.wasm');

const COURSE_ID = process.env.E2E_COURSE_ID ?? 'course-e2e-1554';

const POLL_INTERVAL_MS = 1_000;
const POLL_TIMEOUT_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runDockerCompose(args: string[]): void {
  execFileSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });
}

async function waitForHttp(url: string, timeoutMs = POLL_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`);
}

async function fundAccount(publicKey: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    throw new Error(`Friendbot funding failed for ${publicKey}: HTTP ${res.status}`);
  }
}

async function deployContract(
  server: rpc.Server,
  deployer: Keypair,
  wasmPath: string,
): Promise<string> {
  if (!existsSync(wasmPath)) {
    throw new Error(`Contract WASM not found at ${wasmPath}. Build the contracts before running the E2E test.`);
  }
  const wasm = readFileSync(wasmPath);

  const account = await server.getAccount(deployer.publicKey());
  const uploadTx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      // Upload the WASM blob to the ledger.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rpc as any).Operation
        ? undefined
        : undefined,
    )
    .setTimeout(30)
    .build();

  // The stellar-sdk exposes the upload/create operations through the
  // `Operation` namespace; import lazily to keep the top-level imports tidy.
  const { Operation } = await import('@stellar/stellar-sdk');

  const uploadAccount = await server.getAccount(deployer.publicKey());
  const upload = new TransactionBuilder(uploadAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.uploadContractWasm({ wasm }))
    .setTimeout(30)
    .build();

  upload.sign(deployer);
  const uploadResult = await server.sendTransaction(upload);
  if (uploadResult.status === 'ERROR') {
    throw new Error(`WASM upload failed: ${JSON.stringify(uploadResult)}`);
  }
  const uploadHash = await waitForTransaction(server, uploadResult.hash);
  const wasmHash = extractWasmHash(server, uploadHash);
  void uploadTx;

  const createAccount = await server.getAccount(deployer.publicKey());
  const create = new TransactionBuilder(createAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.createCustomContract({
        address: Address.fromString(deployer.publicKey()),
        wasmHash,
        salt: Buffer.from(crypto.getRandomValues(new Uint8Array(32))),
      }),
    )
    .setTimeout(30)
    .build();

  create.sign(deployer);
  const createResult = await server.sendTransaction(create);
  if (createResult.status === 'ERROR') {
    throw new Error(`Contract deployment failed: ${JSON.stringify(createResult)}`);
  }
  const createHash = await waitForTransaction(server, createResult.hash);
  const contractId = extractContractId(server, createHash);
  return contractId;
}

async function waitForTransaction(server: rpc.Server, hash: string): Promise<rpc.Api.GetTransactionResponse> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const tx = await server.getTransaction(hash);
    if (tx.status !== 'NOT_FOUND') {
      if (tx.status === 'FAILED') {
        throw new Error(`Transaction ${hash} failed: ${JSON.stringify(tx)}`);
      }
      return tx;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for transaction ${hash}`);
}

function extractWasmHash(server: rpc.Server, tx: rpc.Api.GetTransactionResponse): Buffer {
  // The upload result contains the wasm hash in the return value.
  void server;
  const retval = (tx as unknown as { returnValue?: unknown }).returnValue;
  if (!retval) {
    throw new Error('WASM upload transaction did not return a wasm hash');
  }
  const native = scValToNative(retval as never);
  return Buffer.from(native as Uint8Array);
}

function extractContractId(server: rpc.Server, tx: rpc.Api.GetTransactionResponse): string {
  void server;
  const retval = (tx as unknown as { returnValue?: unknown }).returnValue;
  if (!retval) {
    throw new Error('Contract creation transaction did not return a contract id');
  }
  const native = scValToNative(retval as never);
  return String(native);
}

async function queryCertificate(
  server: rpc.Server,
  contractId: string,
  studentAddress: string,
  courseId: string,
): Promise<unknown> {
  const contract = new Contract(contractId);
  const source = Keypair.random();
  await fundAccount(source.publicKey());

  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'get_certificate',
        Address.fromString(studentAddress).toScVal(),
        nativeToScVal(courseId, { type: 'string' }),
      ),
    )
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Certificate query simulation failed: ${sim.error}`);
  }
  const result = sim.result?.retval;
  if (!result) return null;
  return scValToNative(result);
}

describe('Certificate issuance E2E (#1554)', () => {
  let server: rpc.Server;
  let student: Keypair;
  let deployer: Keypair;
  let certificateContractId: string;
  let analyticsContractId: string;
  let startedStack = false;

  beforeAll(async () => {
    if (!existsSync(COMPOSE_FILE)) {
      throw new Error(`docker-compose.test.yml not found at ${COMPOSE_FILE}`);
    }

    // Start the local Soroban node unless one is already reachable.
    try {
      await waitForHttp(`${HORIZON_URL}/`, 2_000);
    } catch {
      runDockerCompose(['up', '-d']);
      startedStack = true;
      await waitForHttp(`${HORIZON_URL}/`);
    }

    server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });

    deployer = Keypair.random();
    student = Keypair.random();
    await fundAccount(deployer.publicKey());
    await fundAccount(student.publicKey());

    certificateContractId = await deployContract(server, deployer, CERTIFICATE_WASM_PATH);
    analyticsContractId = await deployContract(server, deployer, ANALYTICS_WASM_PATH);

    expect(certificateContractId).toBeTruthy();
    expect(analyticsContractId).toBeTruthy();
  }, 180_000);

  afterAll(async () => {
    if (startedStack) {
      try {
        runDockerCompose(['down', '-v', '--remove-orphans']);
      } catch (err) {
        // Teardown failures should not mask test results, but surface them.
        console.error('Failed to tear down Docker stack:', err);
      }
    }
  }, 120_000);

  it('issues an on-chain certificate when progress reaches 100%', async () => {
    // Seed the student and course via the backend API.
    const seedRes = await fetch(`${API_BASE_URL}/api/test/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentAddress: student.publicKey(),
        courseId: COURSE_ID,
        certificateContractId,
        analyticsContractId,
      }),
    });
    if (!seedRes.ok) {
      throw new Error(`Failed to seed student: HTTP ${seedRes.status} ${await seedRes.text()}`);
    }

    // Submit progress = 100%.
    const progressRes = await fetch(`${API_BASE_URL}/api/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentAddress: student.publicKey(),
        courseId: COURSE_ID,
        progress: 100,
      }),
    });
    expect(progressRes.ok).toBe(true);

    const progressBody = (await progressRes.json()) as {
      transactionHash?: string;
      certificateContractId?: string;
      certificateIssued?: boolean;
    };

    // Assert the backend invoked the certificate contract.
    expect(progressBody.certificateIssued).toBe(true);
    expect(progressBody.transactionHash).toBeTruthy();
    if (progressBody.certificateContractId) {
      expect(progressBody.certificateContractId).toBe(certificateContractId);
    }

    // Confirm the backend's transaction landed on-chain.
    const tx = await waitForTransaction(server, progressBody.transactionHash!);
    expect(tx.status).toBe('SUCCESS');

    // Query the certificate contract and assert the record exists.
    const certificate = await queryCertificate(
      server,
      certificateContractId,
      student.publicKey(),
      COURSE_ID,
    );

    expect(certificate).toBeTruthy();
    const record = certificate as Record<string, unknown>;
    expect(String(record.student ?? record.student_address ?? '')).toBe(student.publicKey());
    expect(String(record.course_id ?? record.courseId ?? '')).toBe(COURSE_ID);
  }, 120_000);
});