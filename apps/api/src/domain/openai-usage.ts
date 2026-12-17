/** Helpers for reading OpenAI-compatible usage payloads without trusting upstream shapes. */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `usage.prompt_tokens_details.cached_tokens`: non-negative integer, else 0. */
export function readCachedTokensFromUsage(usage: unknown): number {
  if (!isObject(usage)) return 0;
  const details = usage.prompt_tokens_details;
  if (!isObject(details)) return 0;
  const cached = details.cached_tokens;
  return typeof cached === 'number' && Number.isInteger(cached) && cached >= 0 ? cached : 0;
}

export function readPromptTokensFromUsage(usage: unknown): number | undefined {
  if (!isObject(usage)) return undefined;
  const value = usage.prompt_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function readCompletionTokensFromUsage(usage: unknown): number | undefined {
  if (!isObject(usage)) return undefined;
  const value = usage.completion_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
