import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { generateNonce, buildCSPHeader, getCSPConfig } from '@/lib/csp';
import { routing } from '@/i18n/routing';

// NOTE: Next.js only loads this file from `src/` because the app lives in `src/app`.

const handleI18nRouting = createMiddleware(routing);
const LOCALE_PATH = new RegExp(`^/(?:${routing.locales.join('|')})(?:/|$)`);

export function middleware(request: NextRequest) {
  const nonce = generateNonce();
  const cspHeader = buildCSPHeader(getCSPConfig(), nonce);

  // Next.js reads the nonce from the *request* CSP header and applies it to its
  // own scripts; `x-nonce` exposes it to server components.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', cspHeader);

  // Only paths under `app/[locale]` go through i18n routing. Most pages exist
  // solely without a prefix, so redirecting them to `/<locale>/...` would 404.
  const response = LOCALE_PATH.test(request.nextUrl.pathname)
    ? handleI18nRouting(new NextRequest(request, { headers: requestHeaders }))
    : NextResponse.next({ request: { headers: requestHeaders } });

  response.headers.set('Content-Security-Policy', cspHeader);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-XSS-Protection', '1; mode=block');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), interest-cohort=()'
  );

  return response;
}

export const config = {
  // Everything except static assets and optimized images
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
