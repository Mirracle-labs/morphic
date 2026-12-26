// apps/web/src/app/dashboard/models/page.tsx
// TypeScript React / Next.js Server Component / Node.js / Linux x86_64
import { asc, eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { readyModelIds } from '@morphic/shared/model-readiness';
import { memo } from '@/lib/memo';
import { LIVE_TTL_MS } from '@/lib/refresh';
import { ModelsView } from './models-view';
import { hasStoredCredentials } from '@/lib/models-data';
import type { PoolCard } from '@/components/TierCards';

export const metadata = { title: 'Models' };

async function loadDashboardModels() {
  return memo('dashboard:models:catalog', LIVE_TTL_MS, async () => {
    const [rows, providers, pool, poolRows] = await Promise.all([
      db
        .select({
          id: s.models.id,
          providerId: s.models.providerId,
          publicModelId: s.models.publicModelId,
          displayName: s.models.displayName,
          description: s.models.description,
          contextLength: s.models.contextLength,
          capabilities: s.models.capabilities,
          inputCreditsPer1m: s.models.inputCreditsPer1m,
          outputCreditsPer1m: s.models.outputCreditsPer1m,
          cachedInputCreditsPer1m: s.models.cachedInputCreditsPer1m,
          poolId: s.models.poolId,
          circuitBreakerState: s.providers.circuitBreakerState,
          fallbackProviderId: s.models.fallbackProviderId,
        })
        .from(s.models)
        .innerJoin(s.providers, eq(s.models.providerId, s.providers.id))
        .where(eq(s.models.status, 'active')),
      db
        .select({
          id: s.providers.id,
          status: s.providers.status,
          encryptedCredentials: hasStoredCredentials,
          credentialReference: s.providers.credentialReference,
        })
        .from(s.providers),
      db
        .select({
          modelId: s.modelProviderPool.modelId,
          providerId: s.modelProviderPool.providerId,
          isEnabled: s.modelProviderPool.isEnabled,
        })
        .from(s.modelProviderPool),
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
    ]);
    const ready = readyModelIds(rows, providers, pool);
    // Provider names, base URLs, fallback ids and breaker counters stay on the server; the view needs the
    // breaker state only.
    const models = rows.map(({ id, providerId: _p, fallbackProviderId: _f, circuitBreakerState, ...m }) => ({
      ...m,
      circuitBreakerState: { state: (circuitBreakerState as { state?: string } | null)?.state ?? 'closed' },
      ready: ready.has(id),
    }));
    const pools: PoolCard[] = poolRows
      .map((poolRow) => ({
        ...poolRow,
        models: rows
          .filter((row) => ready.has(row.id) && row.poolId === poolRow.id)
          .map((row) => row.displayName),
      }))
      .filter((pool) => pool.models.length > 0);
    return { models, pools };
  });
}

export default async function ModelsPage() {
  // Read straight from Postgres with a short shared cache instead of an HTTPS hop to the gateway.
  const { models, pools } = await loadDashboardModels().catch((err) => {
    console.warn('[ModelsPage] Database read failed, showing empty catalog:', err);
    return { models: [] as any[], pools: [] as PoolCard[] };
  });

  return <ModelsView initialModels={models} pools={pools} />;
}
