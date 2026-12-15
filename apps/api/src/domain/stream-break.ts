/** What the client and the server log are told when a provider stream breaks after it has started. */

export type StreamBreakReason = 'idle_timeout' | 'disconnected' | 'error_payload' | 'empty_stream';

/** 200 → "0.2 seconds", 1000 → "1 second", 60000 → "60 seconds". */
function duration(ms: number): string {
  const seconds = Number((ms / 1000).toFixed(2));
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

export function idleTimeoutMessage(idleMs: number): string {
  return `The model sent no data for ${duration(idleMs)}, so the response was cut. Retry, or ask for a smaller output.`;
}

/** Metadata only: never prompts, credentials or upstream text. */
export function warnStreamBroke(input: {
  requestId: string;
  model: string;
  provider: string;
  reason: StreamBreakReason;
  idleMs?: number;
  outputTokens: number;
}): void {
  const { requestId, model, provider, reason, idleMs, outputTokens } = input;
  console.warn('[gateway] upstream stream broke', {
    requestId,
    model,
    provider,
    reason,
    ...(idleMs === undefined ? {} : { idleMs }),
    outputTokens,
  });
}
