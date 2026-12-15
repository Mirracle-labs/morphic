import { and, asc, desc, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';
import { db, withTransaction } from './index.ts';
import * as s from './schema.ts';

type Executor = typeof db;

export interface ModelDeleteBlockers {
  activeEntitlements: number;
  activeReservations: number;
  openPayments: number;
  unredeemedGiftCards: number;
}

export interface ModelDeletePreview {
  model: {
    id: string;
    publicModelId: string;
    displayName: string;
    status: 'active' | 'inactive' | 'deprecated';
    providerId: string;
  };
  poolEntryCount: number;
  activePackages: Array<{ id: string; name: string; kind: 'balance' | 'tokens' | 'unlimited' }>;
  activeRedeemCodes: Array<{ id: string; code: string; name: string | null }>;
  replacementReferencers: Array<{ id: string; publicModelId: string; displayName: string }>;
  blockers: ModelDeleteBlockers;
  canDelete: boolean;
  /** True when the model has any usage_records, request_logs, or reservations history. */
  hasHistory: boolean;
  usageCount: number;
  requestLogCount: number;
  reservationCount: number;
}

export interface DeleteModelOptions {
  deactivatePackages?: boolean;
  deactivateRedeemCodes?: boolean;
}

export type DeleteModelResult =
  | {
      ok: true;
      deletedModel: { id: string; publicModelId: string; displayName: string };
      deletedPoolEntryCount: number;
      deactivatedPackageIds: string[];
      deactivatedRedeemCodeIds: string[];
    }
  | {
      ok: false;
      reason: 'not_found' | 'blocked' | 'consent_required';
      preview?: ModelDeletePreview;
      missingConsents?: Array<'deactivatePackages' | 'deactivateRedeemCodes'>;
    };

export interface ProviderModelAlternative {
  poolEntryId: string;
  providerId: string;
  providerName: string;
  providerModelId: string;
  priority: number;
  weight: number;
  isEnabled: boolean;
}

export interface ProviderPrimaryModelPreview {
  model: ModelDeletePreview['model'];
  alternatives: ProviderModelAlternative[];
  deletePreview: ModelDeletePreview;
}

export interface ProviderDeletePreview {
  provider: {
    id: string;
    name: string;
    baseUrl: string;
    status: 'active' | 'disabled';
  };
  poolEntryCount: number;
  fallbackModelCount: number;
  primaryModels: ProviderPrimaryModelPreview[];
}

export type ProviderModelAction =
  | { action: 'reassign'; targetProviderId: string }
  | { action: 'delete'; deactivatePackages?: boolean; deactivateRedeemCodes?: boolean };

export interface DeleteProviderOptions {
  /** Explicit decision for every model whose primary provider_id is this provider. */
  modelActions?: Record<string, ProviderModelAction>;
}

export type DeleteProviderResult =
  | {
      ok: true;
      deletedProvider: { id: string; name: string };
      deletedPoolEntryCount: number;
      reassignedModels: Array<{
        modelId: string;
        publicModelId: string;
        targetProviderId: string;
        targetProviderModelId: string;
      }>;
      deletedModels: Array<{
        modelId: string;
        publicModelId: string;
        deactivatedPackageIds: string[];
        deactivatedRedeemCodeIds: string[];
      }>;
    }
  | {
      ok: false;
      reason: 'not_found' | 'missing_model_action' | 'invalid_reassign_target' | 'blocked' | 'consent_required';
      modelId?: string;
      publicModelId?: string;
      preview?: ProviderDeletePreview;
      missingConsents?: Array<'deactivatePackages' | 'deactivateRedeemCodes'>;
    };

class AbortDelete<T> extends Error {
  constructor(public readonly result: T) {
    super('catalog_delete_aborted');
  }
}

export function hasModelDeleteBlockers(blockers: ModelDeleteBlockers): boolean {
  return (
    blockers.activeEntitlements > 0 ||
    blockers.activeReservations > 0 ||
    blockers.openPayments > 0 ||
    blockers.unredeemedGiftCards > 0
  );
}

async function buildModelDeletePreview(
  executor: Executor,
  model: ModelDeletePreview['model'],
  inTx = false,
): Promise<ModelDeletePreview> {
  const queryPoolCount = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.modelProviderPool)
      .where(eq(s.modelProviderPool.modelId, model.id));

  const queryPackages = () => {
    const base = executor
      .select({
        id: s.packages.id,
        name: s.packages.name,
        kind: s.packages.kind,
        status: s.packages.status,
      })
      .from(s.packages)
      .where(eq(s.packages.modelId, model.id));
    // Lock package rows FOR UPDATE inside a delete transaction so a concurrent checkout
    // (which takes FOR KEY SHARE on packages when inserting into payments) cannot slip in
    // between counting open payments and committing the delete.
    return inTx ? base.orderBy(asc(s.packages.id)).for('update') : base.orderBy(asc(s.packages.name));
  };

  const queryReplacementReferencers = () =>
    executor
      .select({
        id: s.models.id,
        publicModelId: s.models.publicModelId,
        displayName: s.models.displayName,
      })
      .from(s.models)
      .where(and(ne(s.models.id, model.id), eq(s.models.replacementModelAlias, model.publicModelId)))
      .orderBy(asc(s.models.publicModelId));

  const queryActiveEnts = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.entitlements)
      .where(
        and(
          eq(s.entitlements.modelId, model.id),
          eq(s.entitlements.status, 'active'),
          sql`${s.entitlements.expiresAt} > now()`,
        ),
      );

  const queryActiveRes = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.reservations)
      .where(and(eq(s.reservations.modelId, model.id), eq(s.reservations.status, 'reserved')));

  const queryUsageCount = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.usageRecords)
      .where(eq(s.usageRecords.modelId, model.id));

  const queryRequestLogCount = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.requestLogs)
      .where(eq(s.requestLogs.resolvedModelId, model.id));

  const queryReservationCount = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.reservations)
      .where(eq(s.reservations.modelId, model.id));

  let poolCount: { n: number } | undefined;
  let allPackages: Array<{ id: string; name: string; kind: 'balance' | 'tokens' | 'unlimited'; status: 'active' | 'inactive' }>;
  let replacementReferencers: Array<{ id: string; publicModelId: string; displayName: string }>;
  let activeEnts: { n: number } | undefined;
  let activeRes: { n: number } | undefined;
  let usageCount: { n: number } | undefined;
  let requestLogCount: { n: number } | undefined;
  let reservationCount: { n: number } | undefined;

  if (inTx) {
    // Sequential queries on a single transaction connection (pg / Neon Pool).
    // Lock packages first before counting payments/codes.
    allPackages = await queryPackages();
    [poolCount] = await queryPoolCount();
    replacementReferencers = await queryReplacementReferencers();
    [activeEnts] = await queryActiveEnts();
    [activeRes] = await queryActiveRes();
    [usageCount] = await queryUsageCount();
    [requestLogCount] = await queryRequestLogCount();
    [reservationCount] = await queryReservationCount();
  } else {
    const [
      [pc],
      pkgs,
      refs,
      [ents],
      [res],
      [uc],
      [rlc],
      [rc],
    ] = await Promise.all([
      queryPoolCount(),
      queryPackages(),
      queryReplacementReferencers(),
      queryActiveEnts(),
      queryActiveRes(),
      queryUsageCount(),
      queryRequestLogCount(),
      queryReservationCount(),
    ]);
    poolCount = pc;
    allPackages = pkgs;
    replacementReferencers = refs;
    activeEnts = ents;
    activeRes = res;
    usageCount = uc;
    requestLogCount = rlc;
    reservationCount = rc;
  }

  const allPackageIds = allPackages.map((p) => p.id);
  const unlimitedPackageIds = allPackages.filter((p) => p.kind === 'unlimited').map((p) => p.id);
  const activePackages = allPackages
    .filter((p) => p.status === 'active')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ id, name, kind }) => ({ id, name, kind }));

  const codeScope =
    allPackageIds.length > 0
      ? or(eq(s.redeemCodes.modelId, model.id), inArray(s.redeemCodes.packageId, allPackageIds))
      : eq(s.redeemCodes.modelId, model.id);

  const notExpiredAndUnredeemed = and(
    sql`(${s.redeemCodes.expiresAt} is null or ${s.redeemCodes.expiresAt} > now())`,
    sql`(${s.redeemCodes.maxRedemptions} is null or ${s.redeemCodes.redeemedCount} < ${s.redeemCodes.maxRedemptions})`,
  );

  const queryActiveRedeemCodes = () =>
    executor
      .select({
        id: s.redeemCodes.id,
        code: s.redeemCodes.code,
        name: s.redeemCodes.name,
      })
      .from(s.redeemCodes)
      .where(
        and(
          codeScope,
          eq(s.redeemCodes.active, true),
          notExpiredAndUnredeemed,
          sql`not exists (select 1 from ${s.giftCards} where ${s.giftCards.redeemCodeId} = ${s.redeemCodes.id})`,
        ),
      )
      .orderBy(asc(s.redeemCodes.code));

  // Refunded gift cards are excluded (no longer spendable user funds); disputed ones still block.
  const queryUnredeemedGiftCards = () =>
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.redeemCodes)
      .where(
        and(
          codeScope,
          notExpiredAndUnredeemed,
          sql`exists (
            select 1
            from ${s.giftCards}
            inner join ${s.payments} on ${s.payments.id} = ${s.giftCards.paymentId}
            where ${s.giftCards.redeemCodeId} = ${s.redeemCodes.id}
              and ${s.payments.status} <> 'refunded'
          )`,
        ),
      );

  // Include recent (<24h) failed/expired payments for unlimited packages because
  // processPaymentSuccess can rescue them on a late webhook and grantPackage throws
  // if an unlimited package lost its model_id.
  const queryOpenPayments = () => {
    if (allPackageIds.length === 0) return Promise.resolve([{ n: 0 }]);
    const openStandard = and(
      inArray(s.payments.packageId, allPackageIds),
      inArray(s.payments.status, ['pending', 'pending_paypal', 'capturing']),
    );
    const recentRescueableUnlimited =
      unlimitedPackageIds.length > 0
        ? and(
            inArray(s.payments.packageId, unlimitedPackageIds),
            inArray(s.payments.status, ['failed', 'expired']),
            sql`${s.payments.createdAt} > now() - interval '24 hours'`,
          )
        : null;

    return executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.payments)
      .where(recentRescueableUnlimited ? or(openStandard, recentRescueableUnlimited) : openStandard);
  };

  let activeRedeemCodes: Array<{ id: string; code: string; name: string | null }>;
  let unredeemedGiftCards: { n: number } | undefined;
  let openPayments: { n: number } | undefined;

  if (inTx) {
    activeRedeemCodes = await queryActiveRedeemCodes();
    [unredeemedGiftCards] = await queryUnredeemedGiftCards();
    [openPayments] = await queryOpenPayments();
  } else {
    const [codes, [gifts], [pays]] = await Promise.all([
      queryActiveRedeemCodes(),
      queryUnredeemedGiftCards(),
      queryOpenPayments(),
    ]);
    activeRedeemCodes = codes;
    unredeemedGiftCards = gifts;
    openPayments = pays;
  }

  const blockers: ModelDeleteBlockers = {
    activeEntitlements: activeEnts?.n ?? 0,
    activeReservations: activeRes?.n ?? 0,
    openPayments: openPayments?.n ?? 0,
    unredeemedGiftCards: unredeemedGiftCards?.n ?? 0,
  };

  const uCount = usageCount?.n ?? 0;
  const rCount = requestLogCount?.n ?? 0;
  const resCount = reservationCount?.n ?? 0;

  return {
    model,
    poolEntryCount: poolCount?.n ?? 0,
    activePackages,
    activeRedeemCodes,
    replacementReferencers,
    blockers,
    canDelete: !hasModelDeleteBlockers(blockers),
    hasHistory: uCount > 0 || rCount > 0 || resCount > 0,
    usageCount: uCount,
    requestLogCount: rCount,
    reservationCount: resCount,
  };
}

async function deleteModelInTx(
  tx: Executor,
  model: ModelDeletePreview['model'],
  options: DeleteModelOptions = {},
): Promise<DeleteModelResult> {
  const preview = await buildModelDeletePreview(tx, model, true);
  if (!preview.canDelete) {
    return { ok: false, reason: 'blocked', preview };
  }

  const missingConsents: Array<'deactivatePackages' | 'deactivateRedeemCodes'> = [];
  if (preview.activePackages.length > 0 && !options.deactivatePackages) {
    missingConsents.push('deactivatePackages');
  }
  if (preview.activeRedeemCodes.length > 0 && !options.deactivateRedeemCodes) {
    missingConsents.push('deactivateRedeemCodes');
  }
  if (missingConsents.length > 0) {
    return { ok: false, reason: 'consent_required', preview, missingConsents };
  }

  const deactivatedPackageIds = preview.activePackages.map((p) => p.id);
  if (deactivatedPackageIds.length > 0) {
    await tx
      .update(s.packages)
      .set({ status: 'inactive', updatedAt: new Date() })
      .where(inArray(s.packages.id, deactivatedPackageIds));
  }

  const deactivatedRedeemCodeIds = preview.activeRedeemCodes.map((c) => c.id);
  if (deactivatedRedeemCodeIds.length > 0) {
    await tx
      .update(s.redeemCodes)
      .set({ active: false })
      .where(inArray(s.redeemCodes.id, deactivatedRedeemCodeIds));
  }

  // Mark any already-expired 'active' entitlements for this model as 'expired' before ON DELETE SET NULL
  // clears model_id, so no row can linger as status='active' with model_id IS NULL.
  await tx
    .update(s.entitlements)
    .set({ status: 'expired' })
    .where(
      and(
        eq(s.entitlements.modelId, model.id),
        eq(s.entitlements.status, 'active'),
        lte(s.entitlements.expiresAt, new Date()),
      ),
    );

  const deletedPool = await tx
    .delete(s.modelProviderPool)
    .where(eq(s.modelProviderPool.modelId, model.id))
    .returning({ id: s.modelProviderPool.id });

  await tx.delete(s.models).where(eq(s.models.id, model.id));

  return {
    ok: true,
    deletedModel: {
      id: model.id,
      publicModelId: model.publicModelId,
      displayName: model.displayName,
    },
    deletedPoolEntryCount: deletedPool.length,
    deactivatedPackageIds,
    deactivatedRedeemCodeIds,
  };
}

export async function previewModelDelete(modelId: string): Promise<ModelDeletePreview | null> {
  const [model] = await db
    .select({
      id: s.models.id,
      publicModelId: s.models.publicModelId,
      displayName: s.models.displayName,
      status: s.models.status,
      providerId: s.models.providerId,
    })
    .from(s.models)
    .where(eq(s.models.id, modelId))
    .limit(1);

  if (!model) return null;
  return buildModelDeletePreview(db, model);
}

export async function deleteModelSafe(
  modelId: string,
  options: DeleteModelOptions = {},
): Promise<DeleteModelResult> {
  try {
    return await withTransaction(async (tx: Executor) => {
      const [model] = await tx
        .select({
          id: s.models.id,
          publicModelId: s.models.publicModelId,
          displayName: s.models.displayName,
          status: s.models.status,
          providerId: s.models.providerId,
        })
        .from(s.models)
        .where(eq(s.models.id, modelId))
        .for('update');

      if (!model) {
        throw new AbortDelete<DeleteModelResult>({ ok: false, reason: 'not_found' });
      }

      const result = await deleteModelInTx(tx, model, options);
      if (!result.ok) {
        throw new AbortDelete<DeleteModelResult>(result);
      }
      return result;
    });
  } catch (err) {
    if (err instanceof AbortDelete) {
      return err.result as DeleteModelResult;
    }
    throw err;
  }
}

async function buildProviderDeletePreview(
  executor: Executor,
  provider: ProviderDeletePreview['provider'],
): Promise<ProviderDeletePreview> {
  const [[poolCount], [fallbackCount], primaryModelRows] = await Promise.all([
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.modelProviderPool)
      .where(eq(s.modelProviderPool.providerId, provider.id)),
    executor
      .select({ n: sql<number>`count(*)::int` })
      .from(s.models)
      .where(eq(s.models.fallbackProviderId, provider.id)),
    executor
      .select({
        id: s.models.id,
        publicModelId: s.models.publicModelId,
        displayName: s.models.displayName,
        status: s.models.status,
        providerId: s.models.providerId,
      })
      .from(s.models)
      .where(eq(s.models.providerId, provider.id))
      .orderBy(asc(s.models.publicModelId)),
  ]);

  const primaryModels: ProviderPrimaryModelPreview[] = [];
  for (const model of primaryModelRows) {
    const [alternatives, deletePreview] = await Promise.all([
      executor
        .select({
          poolEntryId: s.modelProviderPool.id,
          providerId: s.modelProviderPool.providerId,
          providerName: s.providers.name,
          providerModelId: s.modelProviderPool.providerModelId,
          priority: s.modelProviderPool.priority,
          weight: s.modelProviderPool.weight,
          isEnabled: s.modelProviderPool.isEnabled,
        })
        .from(s.modelProviderPool)
        .innerJoin(s.providers, eq(s.modelProviderPool.providerId, s.providers.id))
        .where(
          and(
            eq(s.modelProviderPool.modelId, model.id),
            ne(s.modelProviderPool.providerId, provider.id),
          ),
        )
        .orderBy(
          desc(s.modelProviderPool.isEnabled),
          asc(s.modelProviderPool.priority),
          desc(s.modelProviderPool.weight),
        ),
      buildModelDeletePreview(executor, model),
    ]);

    primaryModels.push({ model, alternatives, deletePreview });
  }

  return {
    provider,
    poolEntryCount: poolCount?.n ?? 0,
    fallbackModelCount: fallbackCount?.n ?? 0,
    primaryModels,
  };
}

export async function previewProviderDelete(providerId: string): Promise<ProviderDeletePreview | null> {
  const [provider] = await db
    .select({
      id: s.providers.id,
      name: s.providers.name,
      baseUrl: s.providers.baseUrl,
      status: s.providers.status,
    })
    .from(s.providers)
    .where(eq(s.providers.id, providerId))
    .limit(1);

  if (!provider) return null;
  return buildProviderDeletePreview(db, provider);
}

export async function deleteProviderSafe(
  providerId: string,
  options: DeleteProviderOptions = {},
): Promise<DeleteProviderResult> {
  const modelActions = options.modelActions ?? {};

  try {
    return await withTransaction(async (tx: Executor) => {
      const [provider] = await tx
        .select({
          id: s.providers.id,
          name: s.providers.name,
          baseUrl: s.providers.baseUrl,
          status: s.providers.status,
        })
        .from(s.providers)
        .where(eq(s.providers.id, providerId))
        .for('update');

      if (!provider) {
        throw new AbortDelete<DeleteProviderResult>({ ok: false, reason: 'not_found' });
      }

      const primaryModels = await tx
        .select({
          id: s.models.id,
          publicModelId: s.models.publicModelId,
          displayName: s.models.displayName,
          status: s.models.status,
          providerId: s.models.providerId,
        })
        .from(s.models)
        .where(eq(s.models.providerId, providerId))
        .orderBy(asc(s.models.id))
        .for('update');

      // Validate that every primary model has an explicit decision before mutating anything.
      for (const model of primaryModels) {
        const decision = modelActions[model.id];
        if (!decision) {
          throw new AbortDelete<DeleteProviderResult>({
            ok: false,
            reason: 'missing_model_action',
            modelId: model.id,
            publicModelId: model.publicModelId,
          });
        }
      }

      const reassignedModels: Array<{
        modelId: string;
        publicModelId: string;
        targetProviderId: string;
        targetProviderModelId: string;
      }> = [];
      const deletedModels: Array<{
        modelId: string;
        publicModelId: string;
        deactivatedPackageIds: string[];
        deactivatedRedeemCodeIds: string[];
      }> = [];

      let deletedPoolEntryCount = 0;

      for (const model of primaryModels) {
        const decision = modelActions[model.id]!;
        if (decision.action === 'reassign') {
          if (!decision.targetProviderId || decision.targetProviderId === providerId) {
            throw new AbortDelete<DeleteProviderResult>({
              ok: false,
              reason: 'invalid_reassign_target',
              modelId: model.id,
              publicModelId: model.publicModelId,
            });
          }

          const [targetEntry] = await tx
            .select({
              providerId: s.modelProviderPool.providerId,
              providerModelId: s.modelProviderPool.providerModelId,
            })
            .from(s.modelProviderPool)
            .where(
              and(
                eq(s.modelProviderPool.modelId, model.id),
                eq(s.modelProviderPool.providerId, decision.targetProviderId),
              ),
            )
            .limit(1);

          if (!targetEntry) {
            throw new AbortDelete<DeleteProviderResult>({
              ok: false,
              reason: 'invalid_reassign_target',
              modelId: model.id,
              publicModelId: model.publicModelId,
            });
          }

          await tx
            .update(s.models)
            .set({
              providerId: targetEntry.providerId,
              providerModelId: targetEntry.providerModelId,
              updatedAt: new Date(),
            })
            .where(eq(s.models.id, model.id));

          reassignedModels.push({
            modelId: model.id,
            publicModelId: model.publicModelId,
            targetProviderId: targetEntry.providerId,
            targetProviderModelId: targetEntry.providerModelId,
          });
        } else {
          const delRes = await deleteModelInTx(tx, model, {
            deactivatePackages: decision.deactivatePackages,
            deactivateRedeemCodes: decision.deactivateRedeemCodes,
          });
          if (!delRes.ok) {
            throw new AbortDelete<DeleteProviderResult>({
              ok: false,
              reason: delRes.reason === 'not_found' ? 'not_found' : delRes.reason,
              modelId: model.id,
              publicModelId: model.publicModelId,
              missingConsents: delRes.missingConsents,
            });
          }
          deletedPoolEntryCount += delRes.deletedPoolEntryCount;
          deletedModels.push({
            modelId: model.id,
            publicModelId: model.publicModelId,
            deactivatedPackageIds: delRes.deactivatedPackageIds,
            deactivatedRedeemCodeIds: delRes.deactivatedRedeemCodeIds,
          });
        }
      }

      // Remove all remaining pool entries belonging to this provider (including non-primary models).
      const deletedProviderPool = await tx
        .delete(s.modelProviderPool)
        .where(eq(s.modelProviderPool.providerId, providerId))
        .returning({ id: s.modelProviderPool.id });
      deletedPoolEntryCount += deletedProviderPool.length;

      // Guard against any model still referencing this provider as primary (never allow implicit CASCADE).
      const [remainingPrimary] = await tx
        .select({ id: s.models.id, publicModelId: s.models.publicModelId })
        .from(s.models)
        .where(eq(s.models.providerId, providerId))
        .limit(1);
      if (remainingPrimary) {
        throw new AbortDelete<DeleteProviderResult>({
          ok: false,
          reason: 'missing_model_action',
          modelId: remainingPrimary.id,
          publicModelId: remainingPrimary.publicModelId,
        });
      }

      // fallback_provider_id is left to ON DELETE SET NULL.
      await tx.delete(s.providers).where(eq(s.providers.id, providerId));

      return {
        ok: true,
        deletedProvider: { id: provider.id, name: provider.name },
        deletedPoolEntryCount,
        reassignedModels,
        deletedModels,
      };
    });
  } catch (err) {
    if (err instanceof AbortDelete) {
      const result = err.result as DeleteProviderResult;
      if (!result.ok && result.reason !== 'not_found') {
        // Build preview after the transaction has rolled back so every primary model
        // (including any that had been reassigned before abort) is accurately reflected.
        const preview = await previewProviderDelete(providerId);
        return { ...result, preview: preview ?? undefined };
      }
      return result;
    }
    throw err;
  }
}
