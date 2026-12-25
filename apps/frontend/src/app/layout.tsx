import type { Metadata } from 'next';
import { headers } from 'next/headers';
import './globals.css';
import { WalletButton } from '@/components/wallet/WalletButton';
import NetworkStatus from '@/components/ui/NetworkStatus';
import { TourProvider } from '@/components/ui/TourProvider';
import { BottomMobileNav } from '@/components/layout/MobileNav';
import { Navbar } from '@/components/layout/Navbar';
import { NonceProvider } from '@/components/NonceProvider';
import { ThemeProvider } from '@/components/ThemeProvider';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://scoopdope.app';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'scoopdope - Blockchain Education on Stellar',
    template: '%s | scoopdope',
  },
  description:
    'Learn blockchain development with verifiable on-chain credentials powered by the Stellar network.',
  alternates: { canonical: '/' },
  openGraph: {
    siteName: 'scoopdope',
    type: 'website',
    title: 'scoopdope - Blockchain Education on Stellar',
    description:
      'Learn blockchain development with verifiable on-chain credentials powered by the Stellar network.',
    url: SITE_URL,
  },
  twitter: {
    card: 'summary_large_image',
    title: 'scoopdope - Blockchain Education on Stellar',
    description:
      'Learn blockchain development with verifiable on-chain credentials powered by the Stellar network.',
  },
  robots: { index: true, follow: true },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // Per-request CSP nonce set in middleware. Reading it opts pages into dynamic
  // rendering, which nonces require.
  const nonce = headers().get('x-nonce') ?? undefined;

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before first paint to prevent dark-mode FOUC */}
        {/* Browsers hide the nonce attribute from the DOM, hence suppressHydrationWarning */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `
              (function () {
                try {
                  var t = localStorage.getItem('theme') || 'system';
                  var dark = t === 'dark' || (t === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
                  if (dark) document.documentElement.classList.add('dark');
                } catch (e) {}
              })();
            `,
          }}
        />
      </head>
      <body className="antialiased bg-white text-gray-900 dark:bg-gray-950 dark:text-gray-100">
        {/* Skip-to-main link — visible on focus only, for keyboard/screen-reader users */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[9999] focus:px-4 focus:py-2 focus:bg-white focus:dark:bg-gray-900 focus:text-blue-600 focus:dark:text-blue-400 focus:font-semibold focus:rounded-lg focus:shadow-lg focus:ring-2 focus:ring-blue-500 focus:outline-none"
        >
          Skip to main content
        </a>
        <NonceProvider nonce={nonce}>
          <ThemeProvider>
            <TourProvider>
              <Navbar />
              {/* pb-16 reserves space for the bottom tab bar on mobile */}
              <main
                id="main-content"
                className="pb-16 md:pb-0 bg-white text-gray-900 dark:bg-gray-950 dark:text-gray-100"
              >
                {children}
              </main>
              <BottomMobileNav />
            </TourProvider>
            <NetworkStatus />
            <WalletButton />
            <ThemeToggle />
          </ThemeProvider>
        </NonceProvider>
      </body>
    </html>
  );
}
