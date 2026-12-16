import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { getActivePassesPageAction, getLedgerPageAction, getOwnBalance, getPaymentsPageAction, requireUser } from '@/lib/actions';
import { readyModelIds } from '@morphic/shared/model-readiness';
import { BillingView } from './billing-view';
import { hasStoredCredentials, loadPublicModels } from '@/lib/models-data';
import { loadActivePackages } from '@/lib/public-packages';
import { memo } from '@/lib/memo';
import { getIdrPerUsd, IDR_PER_USD } from '@/lib/money';
import { LIVE_TTL_MS } from '@/lib/refresh';
import type { PoolCard } from '@/components/TierCards';

const EMPTY_PAGE = { items: [], page: 1, lastPage: 1, total: 0, capped: false, hasNext: false };

/** Four routable models spread from cheapest to dearest output, for the "how far do N tokens go" strip.
 *  The same for every user, so one read serves all billing pages for a while. */
const loadShowcase = () => memo('dashboard:model-showcase', LIVE_TTL_MS, async () => {
  const [models, providers, pool] = await Promise.all([
    db
      .select({
        id: s.models.id,
        providerId: s.models.providerId,
        fallbackProviderId: s.models.fallbackProviderId,
        publicModelId: s.models.publicModelId,
        name: s.models.displayName,
        out: s.models.outputCreditsPer1m,
      })
      .from(s.models)
      .where(eq(s.models.status, 'active')),
    // Credential columns only decide readiness; they never reach the page.
    db
      .select({
        id: s.providers.id,
        status: s.providers.status,
        encryptedCredentials: hasStoredCredentials,
        credentialReference: s.providers.credentialReference,
      })
      .from(s.providers),
    db
      .select({ modelId: s.modelProviderPool.modelId, providerId: s.modelProviderPool.providerId, isEnabled: s.modelProviderPool.isEnabled })
      .from(s.modelProviderPool),
  ]);
  const ids = readyModelIds(models, providers, pool);
  // Skip near-free local models: "10M tokens buy 100 billion" would only mislead.
  const ready = models.filter((m) => ids.has(m.id) && m.out >= 1_000_000).sort((a, b) => a.out - b.out);
  const picks = ready.length <= 4 ? ready : [0, 1, 2, 3].map((i) => ready[Math.round((i * (ready.length - 1)) / 3)]!);
  return picks.map((m) => ({ id: m.publicModelId, name: m.name, out: m.out }));
});

/** Active model pools in sort order with their active member model names, for the pool cards. */
const loadPools = async (): Promise<PoolCard[]> => {
  const [pools, members] = await Promise.all([
    db
      .select({
        id: s.modelPools.id,
        slug: s.modelPools.slug,
        displayName: s.modelPools.displayName,
        description: s.modelPools.description,
          descriptionId: s.modelPools.descriptionId,
        inputCreditsPer1m: s.modelPools.inputCreditsPer1m,
        outputCreditsPer1m: s.modelPools.outputCreditsPer1m,
        cachedInputCreditsPer1m: s.modelPools.cachedInputCreditsPer1m,
      })
      .from(s.modelPools)
      .where(eq(s.modelPools.status, 'active'))
      .orderBy(asc(s.modelPools.sortOrder), asc(s.modelPools.slug)),
    db
      .select({ poolId: s.models.poolId, name: s.models.displayName })
      .from(s.models)
      .where(and(eq(s.models.status, 'active'), isNotNull(s.models.poolId))),
  ]);
  return pools
    .map((pool) => ({
      ...pool,
      models: members.filter((member) => member.poolId === pool.id).map((member) => member.name),
    }))
    .filter((pool) => pool.models.length > 0);
};

const PACKAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function BillingPage(props: {
  searchParams?: Promise<{ tab?: string; pkg?: string }>;
}) {
  const searchParams = await props.searchParams;
  const initialTab =
    searchParams?.tab === 'payments' || searchParams?.tab === 'ledger'
      ? searchParams.tab
      : 'packages';
  // From a pricing card: `?pkg=<id>` opens that package's checkout once the page is up.
  const initialPackageId = PACKAGE_ID_PATTERN.test(searchParams?.pkg ?? '') ? searchParams!.pkg : undefined;
  const user = await requireUser();

  // Read straight from Postgres. These reads used to go through the gateway, whose
  // matching endpoints run exactly these queries against the same rows, so each one cost an
  // HTTPS round trip to another region for data this process can already reach. The gateway
  // still owns every write (minting keys, redeeming codes, creating payments).
  const [balance, packages, entitlements, payments, ledger, showcase, sampleModelId, pools, idrPerUsd] = await Promise.all([
    getOwnBalance().then((b) => b.credits).catch((err) => {
      console.warn('[BillingPage] Balance read failed:', err);
      return 0;
    }),
    loadActivePackages().catch((err) => {
      console.warn('[BillingPage] Package catalogue read failed:', err);
      return [];
    }),
    getActivePassesPageAction().catch((err) => {
      console.warn('[BillingPage] Entitlement read failed:', err);
      return EMPTY_PAGE;
    }),
    // Page 1 of each list; the view asks the same actions for other pages, one list at a time.
    getPaymentsPageAction().catch((err) => {
      console.warn('[BillingPage] Payment history read failed:', err);
      return { data: [], nextCursor: null };
    }),
    getLedgerPageAction().catch((err) => {
      console.warn('[BillingPage] Credit ledger read failed:', err);
      return { data: [], nextCursor: null };
    }),
    // Real multipliers for the "how far do 10M tokens go" strip, cheap to expensive.
    loadShowcase().catch(() => [] as { id: string; name: string; out: number }[]),
    // Setup snippets after a top-up name a model we really serve.
    loadPublicModels()
      .then((l) => l.models[0]?.id ?? null)
      .catch(() => null),
    loadPools().catch((err) => {
      console.warn('[BillingPage] Pool read failed:', err);
      return [];
    }),
    getIdrPerUsd().catch((err) => {
      console.warn('[BillingPage] IDR/USD rate read failed:', err);
      return IDR_PER_USD;
    }),
  ]);

  return (
    <BillingView
      balance={balance}
      packages={packages}
      entitlements={entitlements}
      payments={payments}
      ledger={ledger}
      showcase={showcase}
      pools={pools}
      sampleModelId={sampleModelId}
      initialTab={initialTab}
      initialPackageId={initialPackageId}
      idrPerUsd={idrPerUsd}
    />
  );
}
