import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

const PERSIST_KEY = 'wallet-store';
const EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

interface PersistedWalletState {
  publicKey: string | null;
  expiry: number | null;
}

interface WalletState {
  publicKey: string | null;
  expiry: number | null;
  isHydrated: boolean;
  connect: (publicKey: string) => void;
  disconnect: () => void;
  setHydrated: (hydrated: boolean) => void;
}

export const useWalletStore = create<WalletState>()(
  persist(
    (set) => ({
      publicKey: null,
      expiry: null,
      isHydrated: false,
      connect: (publicKey: string) =>
        set({ publicKey, expiry: Date.now() + EXPIRY_MS }),
      disconnect: () => set({ publicKey: null, expiry: null }),
      setHydrated: (hydrated: boolean) => set({ isHydrated: hydrated }),
    }),
    {
      name: PERSIST_KEY,
      storage: createJSONStorage(() => localStorage),
      // Persist only the public key and expiry — never keypairs, seeds, or secrets.
      partialize: (state): PersistedWalletState => ({
        publicKey: state.publicKey,
        expiry: state.expiry,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        const { publicKey, expiry } = state;
        if (publicKey && expiry && Date.now() > expiry) {
          state.disconnect();
        }
        state.setHydrated(true);
      },
    }
  )
);
