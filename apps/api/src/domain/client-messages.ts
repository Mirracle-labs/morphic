/** The sentences clients read when a provider request fails. No provider text, status or internal wording. */
import type { NormalizedError } from './router';

export const IMAGE_UNSUPPORTED = 'This model does not accept images.';
export const IMAGE_NOTICE = '⚠️ This model cannot see images, so this answer is based on your text only.';
export const TEMPORARILY_UNAVAILABLE = 'The model is temporarily unavailable. Please retry.';
const TOO_SLOW = 'The model took too long to respond. Please retry.';
const NOT_PROCESSED = 'The model could not process this request.';

export function clientErrorMessage(norm: NormalizedError): string {
  if (norm.code === 'unsupported_capability') return IMAGE_UNSUPPORTED;
  if (norm.code === 'provider_timeout') return TOO_SLOW;
  // Neither another candidate nor a retry would change the answer: the request itself was refused.
  if (norm.code === 'provider_error' && !norm.failover && !norm.countAsFailure) return NOT_PROCESSED;
  return TEMPORARILY_UNAVAILABLE;
}
