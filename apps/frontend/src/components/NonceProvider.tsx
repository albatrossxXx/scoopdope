'use client';

import { createContext } from 'react';

export const NonceContext = createContext<string | undefined>(undefined);

/** Makes the per-request CSP nonce, read in the root layout, available to client components. */
export function NonceProvider({
  nonce,
  children,
}: {
  nonce?: string;
  children: React.ReactNode;
}) {
  return <NonceContext.Provider value={nonce}>{children}</NonceContext.Provider>;
}
