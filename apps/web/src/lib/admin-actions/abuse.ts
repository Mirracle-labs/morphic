'use server';

import { revalidatePath } from 'next/cache';
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { ALERTS_TTL_MS, loadAlerts } from '@/lib/admin-insights';
import { memo } from '@/lib/memo';
import { getServerTranslation } from '@/lib/i18n/server';
import { formatSyncAbuseMessage, type AdminActionResult } from '@/lib/admin-action-result';
import { audit, randomCodeSuffix, requireAdminPerm } from './shared';

const VALID_ABUSE_SIGNAL_TYPES = new Set([
  'traffic_spike',
  'high_error_rate',
  'credit_burn_spike',
  'shared_ip_farming',
  'manual',
] as const);

const VALID_ABUSE_SEVERITIES = new Set(['low', 'medium', 'high', 'critical'] as const);

const VALID_ABUSE_STATUSES = new Set(['open', 'investigating', 'resolved', 'dismissed'] as const);

/**
 * Pulls active anomaly signals from `loadAlerts()` (metadata only — zero prompt content)
 * and creates `open` rows in `abuse_cases` for any signal fingerprint that doesn't already
 * have an active (`open` or `investigating`) case.
 */
export async function syncAbuseCasesFromSignals(): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('security:write');
  const en = (await getServerTranslation()).locale === 'en';
  const a = await memo('admin:alerts', ALERTS_TTL_MS, () => loadAlerts());

  type Candidate = {
    userId: string | null;
    apiKeyId: string | null;
    signalType: 'traffic_spike' | 'high_error_rate' | 'credit_burn_spike' | 'shared_ip_farming';
    severity: 'low' | 'medium' | 'high' | 'critical';
    fingerprint: string;
    summary: string;
    metadata: Record<string, unknown>;
  };

  const candidates: Candidate[] = [];

  for (const k of a.spikes) {
    candidates.push({
      userId: k.userId,
      apiKeyId: k.keyId,
      signalType: 'traffic_spike',
      severity: k.lastHour >= 500 ? 'high' : 'medium',
      fingerprint: `spike:${k.keyId}`,
      summary: `Lonjakan trafik key "${k.keyName}" (${k.keyPrefix}…): ${k.lastHour} req/jam vs rata-rata ${Number(k.perHour).toFixed(1)}/jam`,
      metadata: {
        lastHour: k.lastHour,
        usualPerHour: Number(k.perHour),
        keyPrefix: k.keyPrefix,
        keyName: k.keyName,
      },
    });
  }

  for (const k of a.errorKeys) {
    candidates.push({
      userId: k.userId,
      apiKeyId: k.keyId,
      signalType: 'high_error_rate',
      severity: k.errors / Math.max(1, k.requests) >= 0.8 ? 'high' : 'medium',
      fingerprint: `error:${k.keyId}`,
      summary: `Error rate tinggi pada key "${k.keyName}" (${k.keyPrefix}…): ${k.errors}/${k.requests} gagal (${((k.errors / Math.max(1, k.requests)) * 100).toFixed(0)}%)`,
      metadata: {
        errors: k.errors,
        requests: k.requests,
        topError: k.topError ?? 'unknown',
        keyPrefix: k.keyPrefix,
      },
    });
  }

  for (const u of a.burners) {
    candidates.push({
      userId: u.userId,
      apiKeyId: null,
      signalType: 'credit_burn_spike',
      severity: 'high',
      fingerprint: `burn:${u.userId}`,
      summary: `Lonjakan konsumsi kredit 24 jam (${u.requests} request, ${Math.round(u.last24h).toLocaleString('id-ID')} kredit vs rata-rata ${Math.round(Number(u.perDay)).toLocaleString('id-ID')}/hari)`,
      metadata: {
        credits24h: u.last24h,
        usualPerDay: Number(u.perDay),
        requests24h: u.requests,
        balanceNow: u.balance,
      },
    });
  }

  for (const ip of a.sharedIps) {
    candidates.push({
      userId: null,
      apiKeyId: null,
      signalType: 'shared_ip_farming',
      severity: ip.users >= 5 ? 'critical' : 'high',
      fingerprint: `shared_ip:${ip.ip}`,
      summary: `Indikasi multi-akun dari IP ${ip.ip}: ${ip.users} akun berbeda login dalam 30 hari`,
      metadata: {
        ip: ip.ip,
        accountCount: ip.users,
        emails: ip.emails.filter(Boolean),
        agents: ip.agents.filter(Boolean).slice(0, 3),
      },
    });
  }

  if (candidates.length === 0) {
    revalidatePath('/admin/abuse');
    return {
      ok: true,
      message: formatSyncAbuseMessage({ candidates: 0, inserted: 0, en }),
    };
  }

  const existing = await db
    .select({ fingerprint: s.abuseCases.fingerprint })
    .from(s.abuseCases)
    .where(
      and(
        inArray(
          s.abuseCases.fingerprint,
          candidates.map((c) => c.fingerprint),
        ),
        inArray(s.abuseCases.status, ['open', 'investigating']),
      ),
    );
  const activeFingerprints = new Set(existing.map((r) => r.fingerprint));
  const toInsert = candidates.filter((c) => !activeFingerprints.has(c.fingerprint));

  if (toInsert.length > 0) {
    await db.insert(s.abuseCases).values(
      toInsert.map((c) => ({
        userId: c.userId,
        apiKeyId: c.apiKeyId,
        signalType: c.signalType,
        severity: c.severity,
        status: 'open' as const,
        fingerprint: c.fingerprint,
        summary: c.summary,
        metadata: c.metadata,
      })),
    );
    await audit(admin.id, 'sync_abuse_cases', 'abuse_case', null, {
      inserted: toInsert.length,
      fingerprints: toInsert.map((c) => c.fingerprint),
    });
  }

  revalidatePath('/admin/abuse');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatSyncAbuseMessage({
      candidates: candidates.length,
      inserted: toInsert.length,
      en,
    }),
  };
}

export async function createAbuseCase(formData: FormData) {
  const admin = await requireAdminPerm('security:write');
  const rawSignal = String(formData.get('signalType') ?? 'manual').trim();
  const rawSeverity = String(formData.get('severity') ?? 'medium').trim();
  const summary = String(formData.get('summary') ?? '').trim().slice(0, 500);
  const userIdRaw = String(formData.get('userId') ?? '').trim();
  const apiKeyIdRaw = String(formData.get('apiKeyId') ?? '').trim();
  const fingerprintRaw = String(formData.get('fingerprint') ?? '').trim();

  if (!summary) return;

  const signalType = VALID_ABUSE_SIGNAL_TYPES.has(rawSignal as any)
    ? (rawSignal as 'traffic_spike' | 'high_error_rate' | 'credit_burn_spike' | 'shared_ip_farming' | 'manual')
    : 'manual';
  const severity = VALID_ABUSE_SEVERITIES.has(rawSeverity as any)
    ? (rawSeverity as 'low' | 'medium' | 'high' | 'critical')
    : 'medium';

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const userId = uuidRegex.test(userIdRaw) ? userIdRaw : null;
  const apiKeyId = uuidRegex.test(apiKeyIdRaw) ? apiKeyIdRaw : null;
  const fingerprint = fingerprintRaw || `manual:${Date.now()}:${randomCodeSuffix(6)}`;

  const [created] = await db
    .insert(s.abuseCases)
    .values({
      userId,
      apiKeyId,
      signalType,
      severity,
      status: 'open',
      fingerprint,
      summary,
      metadata: { createdByAdminId: admin.id },
    })
    .returning({ id: s.abuseCases.id });

  await audit(admin.id, 'create_abuse_case', 'abuse_case', created!.id, {
    signalType,
    severity,
    userId,
    apiKeyId,
    summary,
  });

  revalidatePath('/admin/abuse');
}

export async function updateAbuseCaseStatus(formData: FormData) {
  const admin = await requireAdminPerm('security:write');
  const id = String(formData.get('id') ?? '').trim();
  const rawStatus = String(formData.get('status') ?? '').trim();
  const resolutionNote = String(formData.get('resolutionNote') ?? '').trim().slice(0, 2000) || null;
  const quickAction = String(formData.get('quickAction') ?? 'none').trim();

  if (!id || !VALID_ABUSE_STATUSES.has(rawStatus as any)) return;
  const status = rawStatus as 'open' | 'investigating' | 'resolved' | 'dismissed';

  const [caseRow] = await db
    .select({
      id: s.abuseCases.id,
      status: s.abuseCases.status,
      userId: s.abuseCases.userId,
      apiKeyId: s.abuseCases.apiKeyId,
    })
    .from(s.abuseCases)
    .where(eq(s.abuseCases.id, id))
    .limit(1);
  if (!caseRow) return;

  const isTerminal = status === 'resolved' || status === 'dismissed';
  const now = new Date();

  await db
    .update(s.abuseCases)
    .set({
      status,
      resolutionNote,
      resolvedBy: isTerminal ? admin.id : null,
      resolvedAt: isTerminal ? now : null,
      updatedAt: now,
    })
    .where(eq(s.abuseCases.id, id));

  let executedQuickAction: string | null = null;

  if (quickAction === 'revoke_key' && caseRow.apiKeyId) {
    await db
      .update(s.apiKeys)
      .set({ status: 'revoked' })
      .where(eq(s.apiKeys.id, caseRow.apiKeyId));
    await audit(admin.id, 'revoke_key', 'api_key', caseRow.apiKeyId, {
      abuseCaseId: id,
    });
    executedQuickAction = 'revoke_key';
    revalidatePath('/admin/api-keys');
  } else if (quickAction === 'suspend_user' && caseRow.userId && caseRow.userId !== admin.id) {
    await db
      .update(s.users)
      .set({ suspended: true, updatedAt: now })
      .where(eq(s.users.id, caseRow.userId));
    await db.delete(s.sessions).where(eq(s.sessions.userId, caseRow.userId));
    await audit(admin.id, 'suspend_user', 'user', caseRow.userId, {
      abuseCaseId: id,
    });
    executedQuickAction = 'suspend_user';
    revalidatePath('/admin/users');
  }

  await audit(admin.id, 'update_abuse_case', 'abuse_case', id, {
    previousStatus: caseRow.status,
    status,
    resolutionNote,
    quickAction: executedQuickAction,
  });

  revalidatePath('/admin/abuse');
}
