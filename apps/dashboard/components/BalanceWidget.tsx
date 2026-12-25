import { TruncatedAddress } from './TruncatedAddress';

interface BalanceWidgetProps {
  publicKey: string;
  balance: string;
}

export function BalanceWidget({ publicKey, balance }: BalanceWidgetProps) {
  return (
    <div className="rounded-lg border p-4">
      <div className="text-sm text-gray-500">
        <TruncatedAddress address={publicKey} />
      </div>
      <div className="mt-2 text-2xl font-semibold">{balance}</div>
    </div>
  );
}

export function TokenBalanceWidget({ publicKey, balance }: BalanceWidgetProps) {
  return (
    <div className="rounded-lg border p-4">
      <div className="text-sm text-gray-500">
        <TruncatedAddress address={publicKey} />
      </div>
      <div className="mt-2 text-2xl font-semibold">{balance}</div>
    </div>
  );
}
