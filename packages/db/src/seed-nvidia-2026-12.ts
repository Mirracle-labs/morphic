// One-off catalog seed: NVIDIA (build.nvidia.com) as a provider with its own models, named "... (NVIDIA)" so
// they do not clash with the same models served by other providers. Idempotent. Writes no credentials:
// add the nvapi- key in /admin/providers; until then these models are not ready.
//
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-nvidia-2026-12.ts          # dry run
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-nvidia-2026-12.ts --apply  # write
import { eq } from 'drizzle-orm';
import { tierCreditsPer1m, type ModelTier } from '@morphic/shared/credits';
import { db, schema as s } from './index';

const apply = process.argv.includes('--apply');
const log = (...a: unknown[]) => console.log(apply ? '' : '[dry-run]', ...a);

const NAME = 'nvidia';
const BASE_URL = 'https://integrate.api.nvidia.com/v1';

const MODELS: { publicModelId: string; providerModelId: string; displayName: string; description: string; contextLength: number; vision: boolean; tier: ModelTier }[] = [
  { publicModelId: 'nvidia/nemotron-3-ultra', providerModelId: 'nvidia/nemotron-3-ultra-550b-a55b', displayName: 'Nemotron 3 Ultra (NVIDIA)', description: 'Hybrid Mamba-Transformer MoE with 1M context for agentic reasoning, coding and tool calling.', contextLength: 1_000_000, vision: false, tier: 'thinking' },
  { publicModelId: 'nvidia/nemotron-3.5-super-vl', providerModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b', displayName: 'Nemotron 3.5 Super VL (NVIDIA)', description: 'Reasoning model for agentic, coding, tool-calling and multimodal work.', contextLength: 32_000, vision: true, tier: 'thinking' },
  { publicModelId: 'nvidia/nemotron-3.5-lightning', providerModelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', displayName: 'Nemotron 3.5 Lightning (NVIDIA)', description: 'Fast 30B A3B MoE model for specialized agentic tasks.', contextLength: 128_000, vision: false, tier: 'flash' },
];
const MAX_OUTPUT = 16_384;

const poolRows = await db.select({ id: s.modelPools.id, slug: s.modelPools.slug }).from(s.modelPools);
const poolIdBySlug = new Map(poolRows.map((pool) => [pool.slug, pool.id]));
function poolIdForTier(tier: ModelTier): string {
  const poolId = poolIdBySlug.get(tier);
  if (!poolId) throw new Error(`model_pools row for slug "${tier}" not found; run migrations first`);
  return poolId;
}

let [provider] = await db.select({ id: s.providers.id }).from(s.providers).where(eq(s.providers.name, NAME)).limit(1);
if (provider) log(`provider ${NAME}: exists`);
else {
  log(`provider ${NAME}: create (${BASE_URL})`);
  if (apply) [provider] = await db.insert(s.providers).values({ name: NAME, baseUrl: BASE_URL, status: 'active' }).returning({ id: s.providers.id });
}

for (const m of MODELS) {
  const [existing] = await db.select({ id: s.models.id }).from(s.models).where(eq(s.models.publicModelId, m.publicModelId)).limit(1);
  if (existing) {
    log(`model ${m.publicModelId}: exists`);
    continue;
  }
  const poolId = poolIdForTier(m.tier);
  log(`model ${m.publicModelId}: create, tier ${m.tier}`);
  if (!apply) continue;
  const { vision, tier, ...model } = m;
  const [created] = await db
    .insert(s.models)
    .values({
      ...model,
      providerId: provider!.id,
      capabilities: ['chat', 'reasoning', 'coding', 'tool-calling', ...(vision ? ['vision', 'multimodal'] : [])],
      ...tierCreditsPer1m(tier),
      tier,
      poolId,
      status: 'active',
    })
    .returning({ id: s.models.id });
  await db.insert(s.modelProviderPool).values({
    modelId: created!.id,
    providerId: provider!.id,
    providerModelId: m.providerModelId,
    priority: 1,
    supportsReasoning: true,
    supportsVision: vision,
    contextLength: m.contextLength,
    maxOutputTokens: MAX_OUTPUT,
  });
}

console.log(apply ? 'Done.' : 'Dry run only. Re-run with --apply to write.');
process.exit(0);
