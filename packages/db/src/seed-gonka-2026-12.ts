// One-off catalog seed: Gonka Broker as a provider with its own models, named "... (Gonka)" so they do not
// clash with the same models served by other providers. Idempotent. Writes no credentials: add the key in
// /admin/providers; until then these models are not ready. BGE-M3 is skipped: the gateway routes chat only.
//
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-gonka-2026-12.ts          # dry run
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-gonka-2026-12.ts --apply  # write
import { eq } from 'drizzle-orm';
import { costCreditsPer1m, IDR_PER_USD, tierCreditsPer1m, type ModelTier } from '@morphic/shared/credits';
import { db, schema as s } from './index';

const apply = process.argv.includes('--apply');
const log = (...a: unknown[]) => console.log(apply ? '' : '[dry-run]', ...a);

const NAME = 'gonka';
const BASE_URL = 'https://proxy.gonkabroker.com/v1';

// usd: upstream list price per 1M tokens (input = output), stored as provider cost for margin tracking.
const MODELS: { publicModelId: string; providerModelId: string; displayName: string; description: string; contextLength: number; vision: boolean; tier: ModelTier; usd: number }[] = [
  { publicModelId: 'gonka/minimax-m2.7', providerModelId: 'MiniMaxAI/MiniMax-M2.7', displayName: 'MiniMax M2.7 (Gonka)', description: 'MiniMax agentic coding and tool-calling model.', contextLength: 200_000, vision: false, tier: 'flash', usd: 0.12 },
  { publicModelId: 'gonka/glm-5.3-flash', providerModelId: 'zai-org/GLM-5.3-Flash', displayName: 'GLM 5.3 Flash (Gonka)', description: 'Fast Z.ai GLM model with 400K context.', contextLength: 400_000, vision: false, tier: 'flash', usd: 0.1 },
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
  const { vision, tier, usd, ...model } = m;
  // One-off catalog seed: uses the fallback constant rate explicitly, not the admin app_settings rate.
  const cost = costCreditsPer1m(usd, IDR_PER_USD);
  const [created] = await db
    .insert(s.models)
    .values({
      ...model,
      providerId: provider!.id,
      capabilities: ['chat', 'coding', 'tool-calling', ...(vision ? ['vision', 'multimodal'] : [])],
      ...tierCreditsPer1m(tier),
      tier,
      poolId,
      providerCostInputPer1m: cost,
      providerCostOutputPer1m: cost,
      status: 'active',
    })
    .returning({ id: s.models.id });
  await db.insert(s.modelProviderPool).values({
    modelId: created!.id,
    providerId: provider!.id,
    providerModelId: m.providerModelId,
    priority: 1,
    supportsVision: vision,
    contextLength: m.contextLength,
    maxOutputTokens: MAX_OUTPUT,
  });
}

console.log(apply ? 'Done.' : 'Dry run only. Re-run with --apply to write.');
process.exit(0);
