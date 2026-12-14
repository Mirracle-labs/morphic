export const MODEL_ALIASES: Record<string, string> = {
  'claude-3-5': 'claude-3-5-sonnet-20241022',
  'claude-3-5-sonnet': 'claude-3-5-sonnet-20241022',
  'claude-3.5-sonnet': 'claude-3-5-sonnet-20241022',
  'claude-3.5-sonnet-proxy': 'claude-3-5-sonnet-20241022',
  'deepseek-chat': 'deepseek-v4',
  'deepseek-coder': 'deepseek-v4',
  'qwen-2-5-max': 'qwen-2.5-max',
  'qwen-max': 'qwen-2.5-max',
  'kimi-coding': 'kimi-k1.5',
  'kimi-k1-5': 'kimi-k1.5',
};

export function normalizeModelId(modelId: string): string {
  const clean = modelId.trim().toLowerCase();
  return MODEL_ALIASES[clean] ?? clean;
}
