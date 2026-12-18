import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBillingRefusalMessage } from '../../src/domain/completion.ts';

test('held refusal hides misleading free credits when retry still found no source', () => {
  assert.equal(
    formatBillingRefusalMessage({
      reason: 'held',
      required: 42,
      available: 98,
      canLowerOutputLimit: true,
      onlyUnlimitedPassHeld: false,
    }),
    'Your other requests are holding credits: this one needs 42. Retry when they finish.',
  );
});
