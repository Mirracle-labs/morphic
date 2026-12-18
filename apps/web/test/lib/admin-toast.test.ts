import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_TOAST_MAX,
  ADMIN_TOAST_SUCCESS_MS,
  createAdminToastStore,
} from '../../src/lib/admin-toast.ts';

test('publish notifies subscribers and unsubscribe stops notifications', () => {
  const store = createAdminToastStore();
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });

  const id = store.publish({ type: 'error', text: 'Failed to save' });
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().length, 1);
  assert.equal(store.getSnapshot()[0]!.id, id);
  assert.equal(store.getSnapshot()[0]!.text, 'Failed to save');

  unsub();
  store.publish({ type: 'error', text: 'Second error' });
  assert.equal(calls, 1, 'unsubscribed listener must not be called again');
  assert.equal(store.getSnapshot().length, 2);

  store.clear();
});

test('enforces maximum of 3 toasts by evicting the oldest', () => {
  const store = createAdminToastStore();
  assert.equal(ADMIN_TOAST_MAX, 3);

  store.publish({ type: 'error', text: 'one' });
  store.publish({ type: 'error', text: 'two' });
  store.publish({ type: 'error', text: 'three' });
  store.publish({ type: 'error', text: 'four' });

  const texts = store.getSnapshot().map((t) => t.text);
  assert.deepEqual(texts, ['two', 'three', 'four']);

  store.clear();
});

test('success toast auto-dismisses after ~8s while error toast stays until manually dismissed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createAdminToastStore();

  const okId = store.publish({ type: 'success', text: 'Pool entry deleted.' });
  const errId = store.publish({ type: 'error', text: 'Permission denied.' });
  assert.equal(store.getSnapshot().length, 2);

  // Just before timeout: both still visible
  t.mock.timers.tick(ADMIN_TOAST_SUCCESS_MS - 1);
  assert.equal(store.getSnapshot().length, 2);

  // At timeout: success toast dismissed, error toast remains
  t.mock.timers.tick(1);
  assert.deepEqual(
    store.getSnapshot().map((item) => item.id),
    [errId],
  );

  // Even much later, error toast does not auto-dismiss
  t.mock.timers.tick(ADMIN_TOAST_SUCCESS_MS * 10);
  assert.deepEqual(
    store.getSnapshot().map((item) => item.id),
    [errId],
  );

  // Manual dismiss removes error toast; dismissing already-gone okId is a no-op
  store.dismiss(okId);
  assert.equal(store.getSnapshot().length, 1);
  store.dismiss(errId);
  assert.equal(store.getSnapshot().length, 0);
});

test('clearTimers cancels pending auto-dismiss timers without throwing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createAdminToastStore();

  store.publish({ type: 'success', text: 'Saved.' });
  assert.equal(store.getSnapshot().length, 1);

  store.clearTimers();
  t.mock.timers.tick(ADMIN_TOAST_SUCCESS_MS * 2);
  // Timer was cleared on host unmount, so no late dismissal fires
  assert.equal(store.getSnapshot().length, 1);

  store.clear();
});
