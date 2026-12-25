import { useContext, useEffect } from 'react';
import { NonceContext } from '@/components/NonceProvider';

/**
 * Hook to get the per-request CSP nonce provided by the root layout
 */
export function useCSPNonce(): string | undefined {
  return useContext(NonceContext);
}

/**
 * Hook to safely execute inline scripts with nonce
 */
export function useInlineScript(script: string, nonce?: string) {
  useEffect(() => {
    if (!script) return;

    const scriptElement = document.createElement('script');
    if (nonce) {
      scriptElement.nonce = nonce;
    }
    scriptElement.textContent = script;
    document.body.appendChild(scriptElement);

    return () => {
      document.body.removeChild(scriptElement);
    };
  }, [script, nonce]);
}
