export const dynamic = 'force-dynamic';

import { redirect } from 'next/navigation';
import { getOwnBalance, getOwnTokenPackRemaining, getSessionWithRetry, isCurrentUserAdmin } from '@/lib/actions';
import { loginUrlForCurrentPage } from '@/lib/login-redirect';
import { getIdrPerUsd, IDR_PER_USD } from '@/lib/money';
import { DashboardShell } from '@/components/DashboardShell';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionWithRetry();

  if (!session) {
    redirect(await loginUrlForCurrentPage());
    return null;
  }

  // This layout wraps every dashboard page, so the gateway call that used to sit here was
  // paid on every single navigation. It read the same balances row this does.
  // Balance and admin role are read in parallel; the role comes from the DB (users.role),
  // never from the session cookie, and a failed read simply hides the admin link.
  // Notifications load in the drawer itself, once per visit, instead of on every navigation.
  // The navbar shows the wallet as money (as Overview and Billing do) plus tokens left on active
  // token packs, which are entitlements and never touch the balances row.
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
