import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Minimal localStorage mock used to simulate persistence across reloads.
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in store ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    get length() {
      return Object.keys(store).length;
    },
  };
})();

const STORAGE_KEY = 'wallet-storage';
const PUBLIC_KEY = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV';

async function loadStore() {
  vi.resetModules();
  const mod = await import('../walletStore');
  return mod;
}

describe('walletStore persistence', () => {
  beforeEach(() => {
    localStorageMock.clear();
    vi.stubGlobal('localStorage', localStorageMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorageMock.clear();
  });

  it('persists publicKey across store re-instantiation (simulated reload)', async () => {
    const first = await loadStore();
    first.useWalletStore.getState().setPublicKey(PUBLIC_KEY);

    // Simulate a page reload by re-importing the store module.
    const second = await loadStore();
    expect(second.useWalletStore.getState().publicKey).toBe(PUBLIC_KEY);
  });

  it('never writes private keys or secrets to localStorage', async () => {
    const { useWalletStore } = await loadStore();
    useWalletStore.getState().setPublicKey(PUBLIC_KEY);

    const raw = localStorageMock.getItem(STORAGE_KEY) ?? '';
    expect(raw).toContain(PUBLIC_KEY);
    expect(raw).not.toMatch(/secret|privateKey|seed/i);
  });

  it('clears persisted state when the 24 hour expiry has passed', async () => {
    const first = await loadStore();
    first.useWalletStore.getState().setPublicKey(PUBLIC_KEY);

    // Fast-forward past the 24 hour expiry window.
    const expired = Date.now() + 25 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(expired);

    const second = await loadStore();
    expect(second.useWalletStore.getState().publicKey).toBeNull();

    vi.restoreAllMocks();
  });

  it('exposes an isHydrated flag after hydration', async () => {
    const { useWalletStore } = await loadStore();
    expect(useWalletStore.getState().isHydrated).toBe(true);
  });
});
