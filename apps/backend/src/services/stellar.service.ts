import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Horizon,
  Networks,
  Keypair,
  TransactionBuilder,
  Asset,
  Operation,
  Memo,
  BASE_FEE,
  SorobanRpc,
  Transaction,
} from '@stellar/stellar-sdk';

export interface SimulationResult {
  success: boolean;
  error?: string;
  latestLedger?: number;
  minResourceFee?: string;
  events?: unknown[];
}

@Injectable()
export class StellarService {
  private readonly logger = new Logger(StellarService.name);
  private readonly server: Horizon.Server;
  private readonly sorobanServer: SorobanRpc.Server;
  private readonly networkPassphrase: string;

  constructor(private readonly configService: ConfigService) {
    const network = (
      this.configService.get<string>('STELLAR_NETWORK') ?? 'testnet'
    ).toLowerCase();

    const isMainnet = network === 'mainnet' || network === 'public';

    this.networkPassphrase = isMainnet
      ? Networks.PUBLIC
      : Networks.TESTNET;

    const horizonUrl = isMainnet
      ? 'https://horizon.stellar.org'
      : 'https://horizon-testnet.stellar.org';

    const sorobanUrl = isMainnet
      ? 'https://mainnet.sorobanrpc.com'
      : 'https://soroban-testnet.stellar.org';

    this.server = new Horizon.Server(horizonUrl);
    this.sorobanServer = new SorobanRpc.Server(sorobanUrl);

    this.logger.log(
      `Stellar service initialized on ${isMainnet ? 'mainnet' : 'testnet'} (${horizonUrl})`,
    );
  }

  getNetworkPassphrase(): string {
    return this.networkPassphrase;
  }

  getServer(): Horizon.Server {
    return this.server;
  }

  async getAccount(publicKey: string): Promise<Horizon.AccountResponse> {
    return this.server.loadAccount(publicKey);
  }

  /**
   * Simulate a transaction envelope (base64 XDR) without submitting it.
   * Returns a normalized result describing success or the simulation error.
   */
  async simulateTransaction(envelopeXdr: string): Promise<SimulationResult> {
    let transaction: Transaction;
    try {
      transaction = new Transaction(envelopeXdr, this.networkPassphrase);
    } catch (error) {
      throw new BadRequestException({
        code: 'STELLAR_INVALID_ENVELOPE',
        detail:
          error instanceof Error ? error.message : 'Invalid transaction envelope',
      });
    }

    const simulation = await this.sorobanServer.simulateTransaction(transaction);

    if (SorobanRpc.Api.isSimulationError(simulation)) {
      return {
        success: false,
        error: simulation.error,
        latestLedger: simulation.latestLedger,
      };
    }

    return {
      success: true,
      latestLedger: simulation.latestLedger,
      minResourceFee: simulation.minResourceFee,
      events: simulation.events,
    };
  }

  async getBalance(publicKey: string): Promise<string> {
    const account = await this.server.loadAccount(publicKey);
    const nativeBalance = account.balances.find(
      (balance) => balance.asset_type === 'native',
    );
    return nativeBalance ? nativeBalance.balance : '0';
  }

  async sendPayment(
    sourceSecret: string,
    destination: string,
    amount: string,
    asset: Asset = Asset.native(),
    memo?: string,
  ): Promise<Horizon.HorizonApi.SubmitTransactionResponse> {
    const sourceKeypair = Keypair.fromSecret(sourceSecret);
    const sourceAccount = await this.server.loadAccount(
      sourceKeypair.publicKey(),
    );

    const transactionBuilder = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    }).addOperation(
      Operation.payment({
        destination,
        asset,
        amount,
      }),
    );

    if (memo) {
      transactionBuilder.addMemo(Memo.text(memo));
    }

    const transaction = transactionBuilder.setTimeout(30).build();

    // Validate the transaction via simulation before signing and submitting.
    const simulation = await this.sorobanServer.simulateTransaction(transaction);
    if (SorobanRpc.Api.isSimulationError(simulation)) {
      this.logger.warn(
        `Transaction simulation failed: ${simulation.error} (ledger ${simulation.latestLedger})`,
      );
      throw new BadRequestException({
        code: 'STELLAR_SIMULATION_FAILED',
        detail: simulation.error,
        ledger: simulation.latestLedger,
      });
    }

    const assembled = SorobanRpc.assembleTransaction(
      transaction,
      simulation,
    ).build();
    assembled.sign(sourceKeypair);

    return this.server.submitTransaction(assembled);
  }
}
