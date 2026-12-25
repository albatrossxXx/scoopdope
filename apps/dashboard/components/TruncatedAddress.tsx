import { useState } from 'react';

export function TruncatedAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);

  const truncated = `${address.slice(0, 4)}...${address.slice(-4)}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access may be unavailable; fail silently.
    }
  };

  return (
    <span className="inline-flex items-center gap-1">
      <span title={address}>{truncated}</span>
      <button
        type="button"
        onClick={handleCopy}
        aria-label="Copy Stellar address"
        className="text-xs text-gray-500 hover:text-gray-700"
      >
        {copied ? '✓ Copied' : 'Copy'}
      </button>
    </span>
  );
}
