// One-off catalog seed: the Cohere provider with their models.
// Idempotent (matches providers by name, models by public id, pool rows by model+provider).
// Writes no credentials: add each provider's API key in /admin/providers. Until then the
// models are not ready, so the gateway and the public catalog skip them.
//
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-providers-2026-12.ts          # dry run
//   pnpm --filter @morphic/db exec tsx --env-file=../../.env src/seed-providers-2026-12.ts --apply  # write
import { eq } from 'drizzle-orm';
import { db, schema as s } from './index';

const apply = process.argv.includes('--apply');

type Seed = {
  publicModelId: string;
  providerModelId: string;
  displayName: string;
  description: string;
  contextLength: number;
  maxOutput: number;
  reasoning?: boolean;
  vision?: boolean;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
};

const K = 1_000;
const PROVIDERS: { name: string; baseUrl: string; parallelTools?: false; models: Seed[] }[] = [
  {
    // Cohere's native /v2 API is not OpenAI-shaped; the compatibility endpoint is.
    name: 'cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    // Cohere answers 422 "parallel_tool_calls is not supported"; the gateway drops the field for this entry.
    parallelTools: false,
    models: [
      { publicModelId: 'cohere/command-a-plus', providerModelId: 'command-a-plus', displayName: 'Command A+', description: 'Cohere flagship 218B model for agents, tools and long documents.', contextLength: 128 * K, maxOutput: 64 * K, vision: true, inputCreditsPer1m: 87_062_000, outputCreditsPer1m: 447_070_000 },
      { publicModelId: 'cohere/command-a', providerModelId: 'command-a-03-2025', displayName: 'Command A', description: 'Cohere 111B model for enterprise chat, tools and RAG.', contextLength: 256 * K, maxOutput: 8 * K, inputCreditsPer1m: 42_354_000, outputCreditsPer1m: 164_710_000 },
      { publicModelId: 'cohere/command-a-reasoning', providerModelId: 'command-a-reasoning-08-2025', displayName: 'Command A Reasoning', description: 'Cohere reasoning model for multi-step and agentic tasks.', contextLength: 256 * K, maxOutput: 32 * K, reasoning: true, inputCreditsPer1m: 42_354_000, outputCreditsPer1m: 164_710_000 },
      { publicModelId: 'cohere/command-a-vision', providerModelId: 'command-a-vision-07-2025', displayName: 'Command A Vision', description: 'Cohere model that reads images, charts and documents.', contextLength: 128 * K, maxOutput: 8 * K, vision: true, inputCreditsPer1m: 42_354_000, outputCreditsPer1m: 164_710_000 },
    ],
  },
];

function capabilitiesOf(m: Seed): string[] {
  return ['chat', 'tool-calling', ...(m.reasoning ? ['reasoning'] : []), ...(m.vision ? ['vision', 'multimodal'] : [])];
}

const log = (...a: unknown[]) => console.log(apply ? '' : '[dry-run]', ...a);

for (const p of PROVIDERS) {
  let [provider] = await db.select({ id: s.providers.id }).from(s.providers).where(eq(s.providers.name, p.name)).limit(1);
  if (provider) log(`provider ${p.name}: exists`);
  else {
    log(`provider ${p.name}: create (${p.baseUrl})`);
    if (apply) [provider] = await db.insert(s.providers).values({ name: p.name, baseUrl: p.baseUrl, status: 'active' }).returning({ id: s.providers.id });
  }

  for (const m of p.models) {
    const pool = {
      providerModelId: m.providerModelId,
      supportsReasoning: !!m.reasoning,
      supportsVision: !!m.vision,
      supportsParallelTools: p.parallelTools ?? true,
      contextLength: m.contextLength,
      maxOutputTokens: m.maxOutput,
    };
    const [existing] = await db.select({ id: s.models.id }).from(s.models).where(eq(s.models.publicModelId, m.publicModelId)).limit(1);

    if (!existing) {
      log(`  model ${m.publicModelId}: create`);
      if (!apply) continue;
      const [created] = await db
        .insert(s.models)
        .values({
          providerId: provider!.id,
          publicModelId: m.publicModelId,
          providerModelId: m.providerModelId,
          displayName: m.displayName,
          description: m.description,
          contextLength: m.contextLength,
          capabilities: capabilitiesOf(m),
          inputCreditsPer1m: m.inputCreditsPer1m,
          outputCreditsPer1m: m.outputCreditsPer1m,
          status: 'active',
        })
        .returning({ id: s.models.id });
      await db.insert(s.modelProviderPool).values({ modelId: created!.id, providerId: provider!.id, priority: 1, ...pool });
      continue;
    }

    // Existing public id: leave its live routing alone.
    log(`  model ${m.publicModelId}: exists, skipped`);
  }
}

console.log(apply ? 'Done.' : 'Dry run only. Re-run with --apply to write.');
process.exit(0);
