import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

describe('middleware', () => {
  it.each(['/', '/dashboard', '/en', '/fr/courses'])(
    'serves %s without redirecting and sets a nonce-based CSP',
    (path: string) => {
      const response = middleware(new NextRequest(`https://example.com${path}`));

      expect(response.headers.get('location')).toBeNull();
      const csp = response.headers.get('Content-Security-Policy');
      expect(csp).toMatch(/script-src 'nonce-[^']+' 'strict-dynamic'/);
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
    }
  );
});
