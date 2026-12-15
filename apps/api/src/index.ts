import { serve } from '@hono/node-server';
import { app } from './app';
import { db, schema as s } from '@morphic/db';
import { sweepExpiredReservations } from '@morphic/db/billing';
import { lt } from 'drizzle-orm';

import { checkProviderHealth } from './lib/alert';
import { reconcileProviderCircuitStates } from './domain/circuit-breaker';
import { dbSyncIntervalMs, intervalFromEnv } from './lib/infra/interval-env';
import { setStaggeredInterval } from './lib/infra/staggered-interval';
import { reconcileOpenPayments, sweepStaleDuitkuPayments } from './lib/payments/paypal-reconcile';
import { assertDuitkuConfig } from './lib/payments/duitku';
import { assertPaypalConfig } from './lib/payments/paypal';
import { warnIfProxyTrustUnset } from './lib/ip';
import { runLeased } from './lib/infra/job-lease';
import { initDbFailoverMonitor, runFallbackSyncJob, scheduleStartupSelfCheck } from './lib/db-sync/db-failover-monitor';
import { drainSettlements } from './domain/completion';

// Validate Duitku environment config at startup. Production-mode runs must hard-exit
// on misconfiguration; development/sandbox keeps warn-and-boot for local work.
if (process.env.NODE_ENV === 'production' || process.env.DUITKU_ENV === 'production') {
  assertDuitkuConfig();
} else {
  try {
    assertDuitkuConfig();
  } catch (err: any) {
    console.warn(`[duitku] startup config check warning: ${err?.message}`);
  }
}

// Validate PayPal environment config at startup. Unlike Duitku this is unguarded:
// a misconfigured production process must crash, not silently run against sandbox.
assertPaypalConfig();
warnIfProxyTrustUnset();
initDbFailoverMonitor();
scheduleStartupSelfCheck();

const port = Number(process.env.API_PORT ?? 8787);
const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`morphic api listening on :${info.port}`);
});

// Responses no longer wait for billing, so a restart lets in-flight settlements finish first.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    void drainSettlements().finally(() => process.exit(0));
  });
}

// Every job runs through runLeased: one node wins each interval (see
// lib/infra/job-lease.ts). Same intervals, same job bodies, same per-job logging.
// `JOB_LEASE_ENABLED=false` restores single-node behavior (still no local overlap).

// Offsets within the minute. They keep the jobs apart as long as intervals are whole minutes, as the defaults
// are. The sync gets the widest gap because it runs longest (about 24s).
const JOB_OFFSET_MS = { sweep: 0, duitku: 10_000, alert: 15_000, dbSync: 25_000, purge: 55_000, paypal: 57_000 };

// Crash-safety sweep: release reservations that never settled
const SWEEP_INTERVAL_MS = 60_000;
setStaggeredInterval(() => {
  void runLeased('sweep-expired-reservations', SWEEP_INTERVAL_MS, () =>
    sweepExpiredReservations()
      .then((n: number) => {
        if (n > 0) console.log(`swept ${n} expired reservations`);
      })
      .catch((e: unknown) => console.error('sweep error', e)),
  );
}, SWEEP_INTERVAL_MS, JOB_OFFSET_MS.sweep);

// Log retention purge job: delete request logs older than threshold (default 30 days) every 24h
const LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS ?? 30);
const LOG_PURGE_INTERVAL_MS = 24 * 60 * 60_000;
setStaggeredInterval(() => {
  void runLeased('request-log-retention', LOG_PURGE_INTERVAL_MS, async () => {
    const cutoff = new Date(Date.now() - LOG_RETENTION_DAYS * 86_400_000);
    await db
      .delete(s.requestLogs)
      .where(lt(s.requestLogs.createdAt, cutoff))
      .catch((e: unknown) => console.error('[logger] purge error:', e));
  });
}, LOG_PURGE_INTERVAL_MS, JOB_OFFSET_MS.purge);

// Observability alert job: monitor provider error rates every 5 minutes (§5.7).
// The same tick recomputes the per-provider circuit aggregate (plan 1C), so a
// transition missed by a crash or Redis eviction self-heals. Both functions share
// one lease: they are one logical tick, and running either twice is harmless
// (the alert cooldown is per-process, so one lease also avoids duplicate alerts).
const ALERT_CHECK_INTERVAL_MS = intervalFromEnv('ALERT_CHECK_INTERVAL_MS', 5 * 60_000);
setStaggeredInterval(() => {
  void runLeased('provider-health-and-circuits', ALERT_CHECK_INTERVAL_MS, async () => {
    await Promise.all([
      checkProviderHealth().catch((e: unknown) => console.error('[alert] check error:', e)),
      reconcileProviderCircuitStates().catch((e: unknown) =>
        console.error('[circuit-breaker] reconcile error:', e),
      ),
    ]);
  });
}, ALERT_CHECK_INTERVAL_MS, JOB_OFFSET_MS.alert);

// Duitku QR lifetime is 5 minutes: cancel (or settle, if paid) anything still pending past it, every minute
const DUITKU_SWEEP_INTERVAL_MS = 60_000;
setStaggeredInterval(() => {
  void runLeased('duitku-stale-sweep', DUITKU_SWEEP_INTERVAL_MS, () =>
    sweepStaleDuitkuPayments()
      .then((n: number) => {
        if (n > 0) console.log(`[duitku] settled/cancelled ${n} stale payments`);
      })
      .catch((e: unknown) => console.error('[duitku] sweep error:', e)),
  );
}, DUITKU_SWEEP_INTERVAL_MS, JOB_OFFSET_MS.duitku);

// Payment reconciliation: ask the gateway about open PayPal and Duitku payments older than 15 minutes
const PAYPAL_RECONCILE_MS = intervalFromEnv('PAYPAL_RECONCILE_INTERVAL_MS', 15 * 60_000);
// Pre-existing per-process guard kept on top of the lease's own in-flight Set.
let reconcileRunning = false;
setStaggeredInterval(() => {
  if (reconcileRunning) return;
  reconcileRunning = true;
  void runLeased('paypal-reconcile', PAYPAL_RECONCILE_MS, () =>
    reconcileOpenPayments()
      .then((n: number) => {
        if (n > 0) console.log(`[paypal] reconciled ${n} payments`);
      })
      .catch((e: unknown) => console.error('[paypal] reconcile error:', e)),
  ).finally(() => {
    reconcileRunning = false;
  });
}, PAYPAL_RECONCILE_MS, JOB_OFFSET_MS.paypal);

// Periodic fallback DB sync: keeps local Termux PostgreSQL synced with Neon while primary is active.
// Every run logs one `[db-sync] ok kind=full trigger=periodic ...` line, or `[db-sync] FAIL ...`
// (Telegram alert after 3 consecutive failures). See lib/db-sync/db-failover-monitor.ts.
const DB_SYNC_INTERVAL_MS = dbSyncIntervalMs();
if (process.env.DATABASE_URL_FALLBACK && DB_SYNC_INTERVAL_MS > 0) {
  setStaggeredInterval(() => {
    void runLeased('db-fallback-sync', DB_SYNC_INTERVAL_MS, () => runFallbackSyncJob('periodic'));
  }, DB_SYNC_INTERVAL_MS, JOB_OFFSET_MS.dbSync);
}

