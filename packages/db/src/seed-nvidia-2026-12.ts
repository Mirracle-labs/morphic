// One-off catalog seed: NVIDIA (build.nvidia.com) as a provider, a new Nemotron Lightning model, and NVIDIA
// as the failover route for three models already served elsewhere. Idempotent. Writes no credentials:
// add the nvapi- key in /admin/providers; until then the router skips every NVIDIA route.
//
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-nvidia-2026-12.ts          # dry run
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-nvidia-2026-12.ts --apply  # write
import { eq, max } from 'drizzle-orm';
import { tierCreditsPer1m } from '@morphic/shared/credits';
import { db, schema as s } from './index';

const apply = process.argv.includes('--apply');
const log = (...a: unknown[]) => console.log(apply ? '' : '[dry-run]', ...a);

const NAME = 'nvidia';
const BASE_URL = 'https://integrate.api.nvidia.com/v1';

const NEW_MODEL = {
  publicModelId: 'nemotron-3.5-lightning',
  providerModelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  displayName: 'NVIDIA Nemotron 3.5 Lightning',
  description: 'Fast 30B A3B MoE model for specialized agentic tasks.',
  contextLength: 128_000,
  maxOutputTokens: 16_384,
};

// Existing public id → NVIDIA's id for the same model.
const FAILOVER: Record<string, { providerModelId: string; vision: boolean }> = {
  'nemotron-3-ultra': { providerModelId: 'nvidia/nemotron-3-ultra-550b-a55b', vision: false },
  'nemotron-3.5-super-vl': { providerModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b', vision: true },
  'DeepSeek-V4.1-Flash-1017': { providerModelId: 'deepseek-ai/deepseek-v4.1-flash', vision: true },
};

let [provider] = await db.select({ id: s.providers.id }).from(s.providers).where(eq(s.providers.name, NAME)).limit(1);
if (provider) log(`provider ${NAME}: exists`);
else {
  log(`provider ${NAME}: create (${BASE_URL})`);
  if (apply) [provider] = await db.insert(s.providers).values({ name: NAME, baseUrl: BASE_URL, status: 'active' }).returning({ id: s.providers.id });
}

const [existingNew] = await db.select({ id: s.models.id }).from(s.models).where(eq(s.models.publicModelId, NEW_MODEL.publicModelId)).limit(1);
if (existingNew) log(`model ${NEW_MODEL.publicModelId}: exists`);
else {
  log(`model ${NEW_MODEL.publicModelId}: create, tier flash`);
  if (apply) {
    const { maxOutputTokens, ...model } = NEW_MODEL;
    const [created] = await db
      .insert(s.models)
      .values({ ...model, providerId: provider!.id, capabilities: ['chat', 'reasoning', 'coding', 'tool-calling'], ...tierCreditsPer1m('flash'), tier: 'flash', status: 'active' })
      .returning({ id: s.models.id });
    await db.insert(s.modelProviderPool).values({
      modelId: created!.id,
      providerId: provider!.id,
      providerModelId: NEW_MODEL.providerModelId,
      priority: 1,
      supportsReasoning: true,
      contextLength: NEW_MODEL.contextLength,
      maxOutputTokens,
    });
  }
}

for (const [publicModelId, nv] of Object.entries(FAILOVER)) {
  const [m] = await db
    .select({ id: s.models.id, providerId: s.models.providerId, providerModelId: s.models.providerModelId, capabilities: s.models.capabilities })
    .from(s.models)
    .where(eq(s.models.publicModelId, publicModelId))
    .limit(1);
  if (!m) {
    log(`model ${publicModelId}: not found, skipped`);
    continue;
  }
  const rows = await db.select({ providerId: s.modelProviderPool.providerId }).from(s.modelProviderPool).where(eq(s.modelProviderPool.modelId, m.id));
  if (provider && rows.some((r) => r.providerId === provider!.id)) {
    log(`model ${publicModelId}: nvidia route exists`);
    continue;
  }
  log(`model ${publicModelId}: add nvidia failover${rows.length ? '' : ' (pin current provider at priority 1 with its legacy capabilities)'}`);
  if (!apply) continue;
  // With no pool rows the model routes through its legacy provider; adding only the NVIDIA row would replace
  // that route, so the current provider is pinned first with the same capabilities the router derived for it.
  if (!rows.length) {
    // Same rule as legacyCapabilities in apps/api/src/domain/provider-capabilities.ts.
    const caps = (m.capabilities ?? []).map((c) => c.toLowerCase());
    const legacy = { supportsTools: !caps.includes('no-tools'), supportsVision: !caps.includes('no-vision'), supportsReasoning: caps.includes('reasoning') };
    await db.insert(s.modelProviderPool).values({ modelId: m.id, providerId: m.providerId, providerModelId: m.providerModelId, priority: 1, ...legacy });
  }
  const [{ top }] = await db.select({ top: max(s.modelProviderPool.priority) }).from(s.modelProviderPool).where(eq(s.modelProviderPool.modelId, m.id));
  await db.insert(s.modelProviderPool).values({
    modelId: m.id,
    providerId: provider!.id,
    providerModelId: nv.providerModelId,
    priority: (top ?? 1) + 1,
    supportsReasoning: true,
    supportsVision: nv.vision,
  });
}

console.log(apply ? 'Done.' : 'Dry run only. Re-run with --apply to write.');
process.exit(0);
