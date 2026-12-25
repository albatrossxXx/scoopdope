/**
 * Generate a random per-request nonce for CSP.
 * Uses Web Crypto because middleware runs on the Edge runtime.
 */
export function generateNonce(): string {
  return btoa(crypto.randomUUID());
}

/** HTTP and WebSocket origins of the backend, which may differ from the site's. */
function getApiSources(apiUrl: string): string[] {
  try {
    const { origin } = new URL(apiUrl);
    return [origin, origin.replace(/^http/, 'ws')];
  } catch {
    return []; // relative URL: covered by 'self'
  }
}

/**
 * CSP directives for the current environment. `'nonce'` is a placeholder that
 * `buildCSPHeader` replaces.
 */
export function getCSPConfig(): Record<string, string[]> {
  const isProduction = process.env.NODE_ENV === 'production';
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

  return {
    'default-src': ["'self'"],
    // With 'strict-dynamic', scripts loaded by a nonced script (chunks, Stripe,
    // analytics) are trusted and host allowlists are ignored by browsers.
    'script-src': [
      "'nonce'",
      "'strict-dynamic'",
      ...(isProduction ? [] : ["'unsafe-eval'"]), // hot reload
    ],
    // No nonce here: its presence would make browsers ignore 'unsafe-inline',
    // which style attributes rely on.
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', 'https:'],
    'media-src': ["'self'", 'blob:', 'https:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': [
      "'self'",
      ...getApiSources(apiUrl),
      'https://*.stellar.org',
      'https://*.sentry.io',
      'https://api.stripe.com',
      'https://www.google-analytics.com',
      'https://*.segment.com',
      ...(isProduction ? [] : ['ws://localhost:*']),
    ],
    'frame-src': ["'self'", 'https://js.stripe.com', 'https://hooks.stripe.com'],
    'worker-src': ["'self'", 'blob:'],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'frame-ancestors': ["'none'"],
    'form-action': ["'self'"],
    // Would break calls to a plain-HTTP backend (local and CI builds)
    ...(isProduction && !apiUrl.startsWith('http://') ? { 'upgrade-insecure-requests': [] } : {}),
  };
}

/**
 * Build CSP header value from config
 */
export function buildCSPHeader(config: Record<string, string[]>, nonce: string): string {
  return Object.entries(config)
    .map(([directive, values]) =>
      [directive, ...values.map((v) => (v === "'nonce'" ? `'nonce-${nonce}'` : v))].join(' ')
    )
    .join('; ');
}
