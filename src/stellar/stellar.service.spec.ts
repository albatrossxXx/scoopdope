import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { StellarService } from './stellar.service';
import { StellarTracer } from './stellar.tracer';

jest.mock('@opentelemetry/api', () => {
  const span = {
    setAttribute: jest.fn(),
    setStatus: jest.fn(),
    end: jest.fn(),
  };
  return {
    trace: {
      getTracer: jest.fn(() => ({
        startActiveSpan: jest.fn((_name: string, fn: (s: typeof span) => unknown) => fn(span)),
      })),
    },
    SpanStatusCode: { ERROR: 2, OK: 1 },
    SpanKind: { CLIENT: 2 },
    __mockSpan: span,
  };
});

const otel = jest.requireMock('@opentelemetry/api');

const mockServer = {
  simulateTransaction: jest.fn(),
  sendTransaction: jest.fn(),
  getTransaction: jest.fn(),
};

jest.mock('@stellar/stellar-sdk', () => {
  const actual = jest.requireActual('@stellar/stellar-sdk');
  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: jest.fn(() => mockServer),
    },
  };
});

describe('StellarService tracing', () => {
  let service: StellarService;
  let tracer: StellarTracer;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StellarService,
        StellarTracer,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'STELLAR_NETWORK') return 'testnet';
              if (key === 'STELLAR_RPC_URL') return 'https://soroban-testnet.stellar.org';
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<StellarService>(StellarService);
    tracer = module.get<StellarTracer>(StellarTracer);
  });

  it('creates a child span with attributes on successful sendTransaction', async () => {
    mockServer.sendTransaction.mockResolvedValue({ hash: 'abc123', status: 'PENDING' });
    const spy = jest.spyOn(tracer, 'traceRpc');

    const result = await service.sendTransaction('CONTRACT_ID', 'XDR_PAYLOAD');

    expect(spy).toHaveBeenCalledWith(
      'sendTransaction',
      expect.objectContaining({
        contractId: 'CONTRACT_ID',
        network: 'testnet',
      }),
      expect.any(Function),
    );
    expect(result).toEqual({ hash: 'abc123', status: 'PENDING' });
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.rpc.method', 'sendTransaction');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.contract_id', 'CONTRACT_ID');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.network', 'testnet');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.transaction_hash', 'abc123');
    expect(otel.__mockSpan.end).toHaveBeenCalled();
  });

  it('sets span status ERROR with redacted message on failed sendTransaction', async () => {
    mockServer.sendTransaction.mockRejectedValue(new Error('RPC failed for secret=supersecret'));

    await expect(service.sendTransaction('CONTRACT_ID', 'XDR_PAYLOAD')).rejects.toThrow();

    expect(otel.__mockSpan.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ code: otel.SpanStatusCode.ERROR }),
    );
    const statusArg = otel.__mockSpan.setStatus.mock.calls[0][0];
    expect(statusArg.message).not.toContain('supersecret');
    expect(otel.__mockSpan.end).toHaveBeenCalled();
  });

  it('creates a child span for simulateTransaction', async () => {
    mockServer.simulateTransaction.mockResolvedValue({ results: [] });

    await service.simulateTransaction('CONTRACT_ID', 'XDR_PAYLOAD');

    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.rpc.method', 'simulateTransaction');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.contract_id', 'CONTRACT_ID');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.network', 'testnet');
    expect(otel.__mockSpan.end).toHaveBeenCalled();
  });

  it('creates a child span for getTransaction with transaction hash', async () => {
    mockServer.getTransaction.mockResolvedValue({ status: 'SUCCESS' });

    await service.getTransaction('abc123');

    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.rpc.method', 'getTransaction');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.transaction_hash', 'abc123');
    expect(otel.__mockSpan.setAttribute).toHaveBeenCalledWith('stellar.network', 'testnet');
    expect(otel.__mockSpan.end).toHaveBeenCalled();
  });
});
