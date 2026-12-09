import { MirrorBlockedError, checkMirrorStatus, getDbFailoverState, getFallbackConnectionString, type MirrorStatus } from '@morphic/db';
import { consoleSyncLogger, dbSyncTracker, type SyncLogger, type SyncTracker } from './db-sync-log';

const LAG_ALERT_BYTES = 64 * 1024 * 1024;
const STALL_MIN_LAG_BYTES = 1024 * 1024;

// confirmed_flush_lsn from the previous check, to see whether the subscriber is still making progress.
let lastConfirmedLsn: string | null = null;

export function resetMirrorHealthStateForTests(): void {
  lastConfirmedLsn = null;
}

export interface MirrorHealthDeps {
  check?: () => Promise<MirrorStatus>;
  log?: SyncLogger;
  tracker?: SyncTracker;
}

/** Never throws. Every outcome is logged; every unhealthy outcome goes through tracker.fail or tracker.block. */
export async function runMirrorHealthJob(trigger: 'periodic' | 'boot', deps: MirrorHealthDeps = {}): Promise<void> {
  const check = deps.check ?? (() => checkMirrorStatus());
  const log = deps.log ?? consoleSyncLogger;
  const tracker = deps.tracker ?? dbSyncTracker;
  const alertAfter = trigger === 'boot' ? 1 : 3;
  if (!getFallbackConnectionString()) {
    log.info(`[db-sync] skip kind=replication trigger=${trigger} reason=fallback-not-configured`);
    return;
  }
  if (getDbFailoverState().activeTarget !== 'primary') {
    log.info(`[db-sync] skip kind=replication trigger=${trigger} reason=failover-active`);
    return;
  }
  try {
    const s = await check();
    if (!s.slotExists) {
      lastConfirmedLsn = null;
      tracker.block('kind=replication', { trigger }, new MirrorBlockedError('no-subscriber', 'run pnpm db:mirror-bootstrap'), 'no-subscriber');
      return;
    }
    if (!s.active) {
      tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error('subscriber disconnected (Neon drops the slot after ~40 h)'), { alertAfter });
      return;
    }
    if (s.lagBytes === null || s.confirmedLsn === null) {
      tracker.fail('kind=replication', { trigger }, new Error('slot has no confirmed position'), { alertAfter });
      return;
    }
    // ok() resets the failure count and raises no failure alert. A subscriber whose apply worker keeps failing reconnects and can
    // look "active", so progress is the real health signal: the confirmed position must move when WAL is waiting.
    const stalled = lastConfirmedLsn !== null && s.confirmedLsn === lastConfirmedLsn && s.lagBytes > STALL_MIN_LAG_BYTES;
    lastConfirmedLsn = s.confirmedLsn;
    if (stalled) {
      tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error('replication stalled: confirmed position did not move since the last check'), { alertAfter: 1 });
      return;
    }
    if (s.lagBytes > LAG_ALERT_BYTES) {
      tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error(`replication lag ${s.lagBytes} bytes exceeds ${LAG_ALERT_BYTES}`), { alertAfter: 1 });
      return;
    }
    tracker.ok('kind=replication', { trigger, lagBytes: s.lagBytes });
  } catch (err) {
    tracker.fail('kind=replication', { trigger }, err, { alertAfter });
  }
}
