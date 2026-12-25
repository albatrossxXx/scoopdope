/**
 * Global mocks for external services used by the backend test suites.
 *
 * Tests must never reach Stellar Horizon, Soroban RPC or a real SMTP server.
 * Registered via `setupFiles` in the Jest configs; individual specs can still
 * override any of these with their own `jest.mock(...)` call.
 *
 * Set USE_REAL_EXTERNAL_SERVICES=true to opt out (e.g. manual testnet runs).
 */
if (process.env.USE_REAL_EXTERNAL_SERVICES !== 'true') {
  jest.mock('nodemailer', () => {
    const transporter = {
      sendMail: jest.fn().mockResolvedValue({ messageId: 'mock-message-id', accepted: [], rejected: [] }),
      verify: jest.fn().mockResolvedValue(true),
      close: jest.fn(),
    };
    return {
      __esModule: true,
      createTransport: jest.fn(() => transporter),
      default: { createTransport: jest.fn(() => transporter) },
    };
  });

  jest.mock('@stellar/stellar-sdk', () => {
    const actual = jest.requireActual('@stellar/stellar-sdk');

    const callBuilder = () => {
      const builder: Record<string, jest.Mock> = {};
      for (const method of ['forAccount', 'forLedger', 'forTransaction', 'limit', 'order', 'cursor', 'join']) {
        builder[method] = jest.fn(() => builder);
      }
      builder.call = jest.fn().mockResolvedValue({ records: [], next: jest.fn(), prev: jest.fn() });
      builder.stream = jest.fn(() => jest.fn());
      return builder;
    };

    // Shared spies so individual specs (e.g. Pact provider states) can drive
    // the mocked Horizon behaviour without re-mocking the SDK:
    //   - resolve with a valid account/balance (default)
    //   - reject with an account-not-found error (404 / account_not_found)
    //   - reject with an RPC-unavailable error (503 / stellar_unavailable)
    // Access them via `(HorizonServer as any).__spies` or by grabbing the
    // instance returned from `new Horizon.Server(...)`.
    const horizonSpies = {
      loadAccount: jest.fn((publicKey: string) =>
        Promise.resolve(new actual.Account(publicKey, '0')),
      ),
    };

    const HorizonServer = jest.fn().mockImplementation(() => ({
      loadAccount: horizonSpies.loadAccount,
      submitTransaction: jest
        .fn()
        .mockResolvedValue({ hash: 'mock-tx-hash', ledger: 1, successful: true }),
      fetchBaseFee: jest.fn().mockResolvedValue(Number(actual.BASE_FEE)),
      fetchTimebounds: jest.fn().mockResolvedValue({ minTime: 0, maxTime: 0 }),
      feeStats: jest.fn().mockResolvedValue({}),
      accounts: jest.fn(callBuilder),
      transactions: jest.fn(callBuilder),
      operations: jest.fn(callBuilder),
      payments: jest.fn(callBuilder),
      ledgers: jest.fn(callBuilder),
      effects: jest.fn(callBuilder),
    }));
    (HorizonServer as unknown as { __spies: typeof horizonSpies }).__spies = horizonSpies;

    // Shared spies for the Soroban RPC mock, exposed the same way as
    // `HorizonServer.__spies` so provider states can simulate an unreachable
    // RPC node (e.g. `getHealth`/`getAccount` rejecting).
    const rpcSpies = {
      getHealth: jest.fn().mockResolvedValue({ status: 'healthy' }),
      getAccount: jest.fn((publicKey: string) =>
        Promise.resolve(new actual.Account(publicKey, '0')),
      ),
    };

    const RpcServer = jest.fn().mockImplementation(() => ({
      getHealth: rpcSpies.getHealth,
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 1 }),
      getEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 1 }),
      getAccount: rpcSpies.getAccount,
      simulateTransaction: jest.fn().mockResolvedValue({}),
      sendTransaction: jest.fn().mockResolvedValue({ status: 'PENDING', hash: 'mock-tx-hash' }),
      getTransaction: jest.fn().mockResolvedValue({ status: 'SUCCESS' }),
    }));
    (RpcServer as unknown as { __spies: typeof rpcSpies }).__spies = rpcSpies;

    return {
      ...actual,
      Horizon: { ...actual.Horizon, Server: HorizonServer },
      SorobanRpc: { ...actual.SorobanRpc, Server: RpcServer },
      rpc: { ...actual.rpc, Server: RpcServer },
    };
  });

  // StellarService is the thin wrapper the wallet balance endpoint calls.
  // Mock it globally so provider states can stub `getAccountBalance` (and
  // `loadAccount`) to resolve with balances, reject with an account-not-found
  // error, or reject with an RPC-unavailable error. Defaults keep returning a
  // valid balance so existing tests are unaffected.
  jest.mock('../../src/services/stellar.service', () => {
    const defaultBalance = {
      asset_type: 'native',
      balance: '100.0000000',
      buying_liabilities: '0.0000000',
      selling_liabilities: '0.0000000',
    };

    const stellarServiceMock = {
      getAccountBalance: jest.fn().mockResolvedValue([defaultBalance]),
      loadAccount: jest.fn((publicKey: string) =>
        Promise.resolve({ accountId: () => publicKey, sequenceNumber: () => '0', balances: [defaultBalance] }),
      ),
      getBalances: jest.fn().mockResolvedValue([defaultBalance]),
      getAccount: jest.fn((publicKey: string) =>
        Promise.resolve({ accountId: () => publicKey, sequenceNumber: () => '0', balances: [defaultBalance] }),
      ),
    };

    return {
      __esModule: true,
      StellarService: stellarServiceMock,
      default: stellarServiceMock,
    };
  });
}
