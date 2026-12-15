import type { AnyColumn } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import * as s from './schema.ts';

// Do not import index.ts or sync.ts here. mirror-shared.ts reads SYNC_PLAN while it loads, so an import cycle
// through this file fails with "Cannot access 'SYNC_PLAN' before initialization".

export interface TableSyncSpec {
  tableName: string;
  table: PgTable;
  pkProp: string;
  pkCol: AnyColumn;
  mode: 'upsert' | 'append_watermark';
  tsProp?: string;
  tsCol?: AnyColumn;
  tsColSql?: string;
}

/**
 * Sync order respects Foreign Key hierarchy strictly (Tier 1 -> Tier 5)
 * so incremental/full upserts into the local fallback DB never violate FKs.
 */
export const SYNC_PLAN: readonly TableSyncSpec[] = [
  // Tier 1: No foreign key dependencies
  { tableName: 'users', table: s.users, pkProp: 'id', pkCol: s.users.id, mode: 'upsert' },
  { tableName: 'providers', table: s.providers, pkProp: 'id', pkCol: s.providers.id, mode: 'upsert' },
  { tableName: 'verifications', table: s.verifications, pkProp: 'id', pkCol: s.verifications.id, mode: 'upsert' },
  { tableName: 'job_leases', table: s.jobLeases, pkProp: 'job', pkCol: s.jobLeases.job, mode: 'upsert' },

  // Tier 2: Depends on Tier 1
  { tableName: 'accounts', table: s.accounts, pkProp: 'id', pkCol: s.accounts.id, mode: 'upsert' },
  { tableName: 'sessions', table: s.sessions, pkProp: 'id', pkCol: s.sessions.id, mode: 'upsert' },
  { tableName: 'two_factor', table: s.twoFactors, pkProp: 'id', pkCol: s.twoFactors.id, mode: 'upsert' },
  { tableName: 'api_keys', table: s.apiKeys, pkProp: 'id', pkCol: s.apiKeys.id, mode: 'upsert' },
  // models.pool_id references model_pools (restrict), so pools must be upserted first.
  { tableName: 'model_pools', table: s.modelPools, pkProp: 'id', pkCol: s.modelPools.id, mode: 'upsert' },
  { tableName: 'models', table: s.models, pkProp: 'id', pkCol: s.models.id, mode: 'upsert' },
  { tableName: 'balances', table: s.balances, pkProp: 'userId', pkCol: s.balances.userId, mode: 'upsert' },
  { tableName: 'announcements', table: s.announcements, pkProp: 'id', pkCol: s.announcements.id, mode: 'upsert' },
  { tableName: 'app_settings', table: s.appSettings, pkProp: 'key', pkCol: s.appSettings.key, mode: 'upsert' },
  {
    tableName: 'admin_audit_log',
    table: s.adminAuditLog,
    pkProp: 'id',
    pkCol: s.adminAuditLog.id,
    mode: 'append_watermark',
    tsProp: 'createdAt',
    tsCol: s.adminAuditLog.createdAt,
    tsColSql: 'created_at',
  },
  { tableName: 'dsar_requests', table: s.dsarRequests, pkProp: 'id', pkCol: s.dsarRequests.id, mode: 'upsert' },

  // Tier 3: Depends on Tier 1 & 2
  {
    tableName: 'model_provider_pool',
    table: s.modelProviderPool,
    pkProp: 'id',
    pkCol: s.modelProviderPool.id,
    mode: 'upsert',
  },
  { tableName: 'packages', table: s.packages, pkProp: 'id', pkCol: s.packages.id, mode: 'upsert' },
  { tableName: 'redeem_codes', table: s.redeemCodes, pkProp: 'id', pkCol: s.redeemCodes.id, mode: 'upsert' },
  { tableName: 'reservations', table: s.reservations, pkProp: 'id', pkCol: s.reservations.id, mode: 'upsert' },
  {
    tableName: 'usage_records',
    table: s.usageRecords,
    pkProp: 'id',
    pkCol: s.usageRecords.id,
    mode: 'append_watermark',
    tsProp: 'createdAt',
    tsCol: s.usageRecords.createdAt,
    tsColSql: 'created_at',
  },
  { tableName: 'abuse_cases', table: s.abuseCases, pkProp: 'id', pkCol: s.abuseCases.id, mode: 'upsert' },

  // Tier 4: Depends on Tier 1-3
  { tableName: 'entitlements', table: s.entitlements, pkProp: 'id', pkCol: s.entitlements.id, mode: 'upsert' },
  { tableName: 'payments', table: s.payments, pkProp: 'id', pkCol: s.payments.id, mode: 'upsert' },
  {
    tableName: 'payment_events',
    table: s.paymentEvents,
    pkProp: 'id',
    pkCol: s.paymentEvents.id,
    mode: 'append_watermark',
    tsProp: 'processedAt',
    tsCol: s.paymentEvents.processedAt,
    tsColSql: 'created_at',
  },
  {
    tableName: 'credit_ledger',
    table: s.creditLedger,
    pkProp: 'id',
    pkCol: s.creditLedger.id,
    mode: 'append_watermark',
    tsProp: 'createdAt',
    tsCol: s.creditLedger.createdAt,
    tsColSql: 'created_at',
  },
  { tableName: 'redemptions', table: s.redemptions, pkProp: 'id', pkCol: s.redemptions.id, mode: 'upsert' },
  { tableName: 'gift_cards', table: s.giftCards, pkProp: 'id', pkCol: s.giftCards.id, mode: 'upsert' },

  // Tier 5: High-volume request logs (can be skipped via skipLogs=true)
  {
    tableName: 'request_logs',
    table: s.requestLogs,
    pkProp: 'id',
    pkCol: s.requestLogs.id,
    mode: 'append_watermark',
    tsProp: 'createdAt',
    tsCol: s.requestLogs.createdAt,
    tsColSql: 'created_at',
  },
];
