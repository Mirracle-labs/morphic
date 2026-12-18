import { type ModelDeleteBlockers } from '@morphic/db/catalog-delete';

export function formatModelBlockers(blockers: ModelDeleteBlockers, en: boolean): string[] {
  return [
    blockers.activeEntitlements > 0 &&
      (en
        ? `${blockers.activeEntitlements} active entitlement(s) for this model`
        : `${blockers.activeEntitlements} jatah (entitlement) aktif untuk model ini`),
    blockers.activeReservations > 0 &&
      (en
        ? `${blockers.activeReservations} in-flight reservation(s)`
        : `${blockers.activeReservations} reservasi masih berjalan`),
    blockers.openPayments > 0 &&
      (en
        ? `${blockers.openPayments} open payment(s) for this model's packages`
        : `${blockers.openPayments} pembayaran masih terbuka untuk paket model ini`),
    blockers.unredeemedGiftCards > 0 &&
      (en
        ? `${blockers.unredeemedGiftCards} unredeemed gift card(s) for this model/package`
        : `${blockers.unredeemedGiftCards} gift card belum ditukar untuk model/paket ini`),
  ].filter((x): x is string => Boolean(x));
}

export function formatMissingConsents(
  missing: Array<'deactivatePackages' | 'deactivateRedeemCodes'> | undefined,
  en: boolean,
): string {
  const parts = (missing ?? []).map((item) =>
    item === 'deactivatePackages'
      ? en
        ? 'deactivate active packages'
        : 'nonaktifkan paket aktif'
      : en
        ? 'disable active redeem codes'
        : 'matikan kode redeem aktif',
  );
  return parts.join(en ? ' and ' : ' dan ');
}
