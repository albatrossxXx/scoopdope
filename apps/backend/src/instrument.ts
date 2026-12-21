import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { Gauge, Registry } from 'prom-client';

// Initialize Sentry before any other imports
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  release: process.env.GIT_COMMIT_SHA || 'unknown',
  integrations: [nodeProfilingIntegration()],
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
  profilesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
  beforeSend(event, _hint) {
    // Filter out sensitive data
    if (event.request) {
      delete event.request.cookies;
      if (event.request.headers) {
        delete event.request.headers['authorization'];
      }
    }
    return event;
  },
});

// ---------------------------------------------------------------------------
// Prometheus gauge: stellar_account_xlm_balance
//
// Emits the native XLM balance of the deployment account (STELLAR_PUBLIC_KEY)
// so alert rules can fire continuously, complementing the nightly script check.
// ---------------------------------------------------------------------------

const STELLAR_BALANCE_REFRESH_INTERVAL_MS = 60 * 60 * 1000; // hourly

let stellarBalanceGauge: Gauge<string> | undefined;
let stellarBalanceTimer: NodeJS.Timeout | undefined;

function getOrCreateRegistry(): Registry {
  // Reuse the global default registry if the app already registered metrics there.
  const globalRegistry = (globalThis as { __prometheusRegistry?: Registry })
    .__prometheusRegistry;
  if (globalRegistry) {
    return globalRegistry;
  }
  const registry = new Registry();
  (globalThis as { __prometheusRegistry?: Registry }).__prometheusRegistry =
    registry;
  return registry;
}

function registerStellarBalanceGauge(): Gauge<string> | undefined {
  const publicKey = process.env.STELLAR_PUBLIC_KEY;
  const horizonUrl = process.env.HORIZON_URL;

  if (!publicKey || !horizonUrl) {
    // Stellar env vars absent — skip gracefully.
    return undefined;
  }

  if (stellarBalanceGauge) {
    return stellarBalanceGauge;
  }

  const registry = getOrCreateRegistry();
  stellarBalanceGauge = new Gauge({
    name: 'stellar_account_xlm_balance',
    help: 'Native XLM balance of the Stellar deployment account',
    labelNames: ['account'],
    registers: [registry],
  });

  return stellarBalanceGauge;
}

async function refreshStellarBalance(): Promise<void> {
  const publicKey = process.env.STELLAR_PUBLIC_KEY;
  const horizonUrl = process.env.HORIZON_URL;

  if (!publicKey || !horizonUrl) {
    return;
  }

  const gauge = registerStellarBalanceGauge();
  if (!gauge) {
    return;
  }

  try {
    const url = `${horizonUrl.replace(/\/$/, '')}/accounts/${publicKey}`;
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
    });

    if (!response.ok) {
      return;
    }

    const data = (await response.json()) as {
      balances?: Array<{ asset_type?: string; balance?: string }>;
    };

    const native = data.balances?.find((b) => b.asset_type === 'native');
    if (!native || native.balance === undefined) {
      return;
    }

    const balance = Number.parseFloat(native.balance);
    if (Number.isFinite(balance)) {
      gauge.set({ account: publicKey }, balance);
    }
  } catch {
    // Swallow errors — metric refresh must never crash the process.
  }
}

function startStellarBalanceRefresh(): void {
  if (stellarBalanceTimer) {
    return;
  }

  const publicKey = process.env.STELLAR_PUBLIC_KEY;
  const horizonUrl = process.env.HORIZON_URL;
  if (!publicKey || !horizonUrl) {
    return;
  }

  // Initial refresh, then hourly.
  void refreshStellarBalance();
  stellarBalanceTimer = setInterval(() => {
    void refreshStellarBalance();
  }, STELLAR_BALANCE_REFRESH_INTERVAL_MS);

  // Do not keep the event loop alive solely for this timer.
  if (typeof stellarBalanceTimer.unref === 'function') {
    stellarBalanceTimer.unref();
  }
}

startStellarBalanceRefresh();