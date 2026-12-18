import { db, schema as s } from '@morphic/db';
import { requireAdmin } from '@/lib/actions';
import { getServerTranslation } from '@/lib/i18n/server';
import { sql, gte } from 'drizzle-orm';
import { Server } from 'lucide-react';
import { memo } from '@/lib/memo';
import { LIVE_TTL_MS } from '@/lib/refresh';
import { ProvidersClient } from './providers-client';
import type { ProviderRow, ProviderStat } from './provider-types';
import { maskProviderKey, providerKeyId, resolveProviderCredentials } from '@morphic/shared/provider-crypto';

/** Masked stored keys, so the admin can tell them apart and remove one. Full keys never leave the server. */
function keyHints(encrypted: string | null): { id: string; hint: string }[] {
  if (!encrypted) return [];
  try {
    return resolveProviderCredentials(encrypted, null).map((key) => ({ id: providerKeyId(key), hint: maskProviderKey(key) }));
  } catch {
    return [{ id: '', hint: '(tidak bisa didekripsi)' }];
  }
}

export const dynamic = 'force-dynamic';

export default async function AdminProviders() {
  await requireAdmin('catalog:read');
  const { t } = await getServerTranslation();

  // 5-minute live health monitoring for Observability Alerts (§5.7)
  const fiveMinCutoff = new Date(Date.now() - 5 * 60_000);
  const [providers, liveStats] = await Promise.all([
    db
      .select({
        id: s.providers.id,
        name: s.providers.name,
        baseUrl: s.providers.baseUrl,
        encryptedCredentials: s.providers.encryptedCredentials,
        credentialReference: s.providers.credentialReference,
        status: s.providers.status,
      })
      .from(s.providers),
    memo('admin:overview:alerts', LIVE_TTL_MS, () =>
      db
        .select({
          providerName: s.requestLogs.providerName,
          total: sql<number>`count(*)::int`,
          errors: sql<number>`count(case when ${s.requestLogs.status} = 'error' then 1 end)::int`,
        })
        .from(s.requestLogs)
        .where(gte(s.requestLogs.createdAt, fiveMinCutoff))
        .groupBy(s.requestLogs.providerName),
    ),
  ]);

  const stats: ProviderStat[] = liveStats
    .filter((s): s is typeof s & { providerName: string } => Boolean(s.providerName))
    .map((s) => ({
      providerName: s.providerName,
      totalRequests: s.total,
      errorRequests: s.errors,
    }));

  const formattedProviders: ProviderRow[] = providers.map((p) => ({
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    hasEncryptedCredential: Boolean(p.encryptedCredentials),
    keyHints: keyHints(p.encryptedCredentials),
    credentialReference: p.credentialReference,
    status: p.status as 'active' | 'disabled',
  }));

  return (
    <div className="space-y-6 w-full">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-5 border-b border-neutral-200/80">
        <div>
          <h1 className="text-xl sm:text-2xl font-heading font-extrabold tracking-tight text-neutral-950 flex items-center gap-2">
            <Server className="w-5 h-5 text-neutral-700" />
            {t.admin.providers.title}
          </h1>
          <p className="text-xs sm:text-sm text-neutral-500 mt-0.5">
            {t.admin.providers.desc}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-neutral-700 font-mono font-medium bg-neutral-100 px-3 py-1.5 rounded-full border border-neutral-200 self-start sm:self-auto">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
          <span>{t.admin.providers.liveMonitor}</span>
        </div>
      </div>

      <ProvidersClient initialProviders={formattedProviders} stats={stats} />
    </div>
  );
}
