export const dynamic = 'force-dynamic';

import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getOwnBalance, getOwnTokenPackRemaining, getSessionWithRetry, isCurrentUserAdmin } from '@/lib/actions';
import { loginUrlForCurrentPage } from '@/lib/login-redirect';
import { getIdrPerUsd, IDR_PER_USD } from '@/lib/money';
import { DashboardShell } from '@/components/DashboardShell';

export const metadata: Metadata = {
  title: {
    default: 'Dashboard · Morphic',
    template: '%s · Morphic',
  },
};

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionWithRetry();

  if (!session) {
    redirect(await loginUrlForCurrentPage());
    return null;
  }

  // Wraps every dashboard page, so no gateway call here. Balance and role (from users.role, never the cookie) load in parallel;
  // a failed read hides the admin link. The navbar shows the wallet plus tokens left on active token packs (entitlements, not on balances).
  const [wallet, packTokens, isAdmin, idrPerUsd] = await Promise.all([
    // cache()d per request: the dashboard home and billing pages read the same row.
    getOwnBalance().then((b) => b.credits).catch((err) => {
      console.warn('[DashboardLayout] Balance read failed:', err);
      return 0;
    }),
    getOwnTokenPackRemaining().catch((err) => {
      console.warn('[DashboardLayout] Token pack read failed:', err);
      return 0;
    }),
    isCurrentUserAdmin().catch(() => false),
    getIdrPerUsd().catch((err) => {
      console.warn('[DashboardLayout] IDR/USD rate read failed:', err);
      return IDR_PER_USD;
    }),
  ]);

  return (
    // Only what the shell renders crosses to the client; the session token must not reach the page.
    <DashboardShell
      session={{ user: { name: session.user.name, email: session.user.email, image: session.user.image ?? null } }}
      balance={wallet} idrPerUsd={idrPerUsd} packTokens={packTokens} isAdmin={isAdmin}>
      {children}
    </DashboardShell>
  );
}
