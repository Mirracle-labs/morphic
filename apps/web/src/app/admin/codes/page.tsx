import { desc, eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { requireAdmin } from '@/lib/actions';
import { toggleRedeemCode } from '@/lib/admin-actions/codes';
import { ActionForm } from '../_components/action-form';
import { RedeemCodeGenerator } from '@/components/RedeemCodeGenerator';
import { getServerTranslation } from '@/lib/i18n/server';
import { formatCredits } from '@/lib/utils';
import { loadPage, readPage } from '@/lib/page-numbers';
import { cappedCount } from '@/lib/capped-count';
import { Pager } from '@/components/Pager';
import { Ticket, Plus } from 'lucide-react';

export default async function AdminCodes({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  await requireAdmin('codes:read');
  const { t, locale } = await getServerTranslation();
  const pageNo = readPage((await searchParams).page);

  const [page, packages] = await Promise.all([
    loadPage(
      pageNo,
      (offset, limit) =>
        db
          .select({
            id: s.redeemCodes.id,
            code: s.redeemCodes.code,
            rewardType: s.redeemCodes.rewardType,
            creditAmount: s.redeemCodes.creditAmount,
            durationHours: s.redeemCodes.durationHours,
            packageName: s.packages.name,
            redeemedCount: s.redeemCodes.redeemedCount,
            maxRedemptions: s.redeemCodes.maxRedemptions,
            expiresAt: s.redeemCodes.expiresAt,
            active: s.redeemCodes.active,
            giftPaymentStatus: s.payments.status,
            giftRefunded: s.payments.refundedAmountMinorUnits,
          })
          .from(s.redeemCodes)
          .leftJoin(s.packages, eq(s.redeemCodes.packageId, s.packages.id))
          .leftJoin(s.giftCards, eq(s.giftCards.redeemCodeId, s.redeemCodes.id))
          .leftJoin(s.payments, eq(s.payments.id, s.giftCards.paymentId))
          .orderBy(desc(s.redeemCodes.createdAt), desc(s.redeemCodes.id))
          .limit(limit)
          .offset(offset),
      () => cappedCount(db.select({ id: s.redeemCodes.id }).from(s.redeemCodes).$dynamic()),
    ),
    db
      .select({ id: s.packages.id, name: s.packages.name, creditAllowance: s.packages.creditAllowance })
      .from(s.packages)
      .where(eq(s.packages.status, 'active')),
  ]);
  const codes = page.items;

  return (
    <div className="space-y-6 w-full">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-5 border-b border-neutral-200/80">
        <div>
          <h1 className="text-xl sm:text-2xl font-heading font-extrabold tracking-tight text-neutral-950 flex items-center gap-2">
            <Ticket className="w-5 h-5 text-neutral-700" />
            {t.admin.codes.title}
          </h1>
          <p className="text-xs sm:text-sm text-neutral-500 mt-0.5">
            {t.admin.codes.desc} ({codes.length} {t.admin.codes.recentVouchers}).
          </p>
        </div>
      </div>

      {/* Generate Codes Card */}
      <div className="bg-white p-6 rounded-2xl border border-neutral-200/90 shadow-xs">
        <div className="flex items-center gap-2 mb-4 pb-3 border-b border-neutral-100">
          <Plus className="w-4 h-4 text-neutral-700" />
          <h2 className="text-sm font-heading font-bold text-neutral-950">{t.admin.codes.generateTitle}</h2>
        </div>
        <RedeemCodeGenerator packages={packages} />
      </div>

      {/* Codes Table Card */}
      <div className="bg-white rounded-2xl border border-neutral-200/90 shadow-xs overflow-hidden">
        {codes.length === 0 ? (
          <div className="p-8 text-center text-xs text-neutral-500">{t.admin.codes.noCodes}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-neutral-200/80 bg-neutral-50/50">
                  <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-4">{t.admin.codes.thCode}</th>
                  <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.codes.thReward}</th>
                  <th className="text-right font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.codes.thRedeemed}</th>
                  <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.codes.thExpires}</th>
                  <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.codes.thStatus}</th>
                  <th className="text-right font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-4">{t.admin.codes.thAction}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {codes.map((c) => {
                  // A gift code whose payment is not `paid`, or was refunded even in part, cannot be redeemed,
                  // whatever the admin switch says.
                  const unpaidGift =
                    c.giftPaymentStatus && c.giftPaymentStatus !== 'paid'
                      ? c.giftPaymentStatus
                      : c.giftRefunded
                        ? 'partial refund'
                        : null;
                  const usable = c.active && !unpaidGift;
                  return (
                  <tr key={c.id} className="hover:bg-neutral-50/60 transition-colors">
                    <td className="py-3 px-4 font-mono font-semibold text-neutral-950">{c.code}</td>
                    <td className="py-3 px-3">
                      <span className="font-medium text-neutral-900">
                        {c.rewardType === 'credits'
                          ? `${formatCredits(c.creditAmount ?? 0)} ${t.admin.codes.creditsReward}`
                          : c.packageName
                            ? c.packageName
                            : `${formatCredits(c.creditAmount ?? 0)} cr · ${c.durationHours ?? 24}h`}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right font-mono text-neutral-700">
                      {c.redeemedCount}{c.maxRedemptions ? ` / ${c.maxRedemptions}` : ''}
                    </td>
                    <td className="py-3 px-3 font-mono text-neutral-500 text-[11px]">
                      {c.expiresAt ? c.expiresAt.toLocaleDateString() : t.admin.codes.neverExpires}
                    </td>
                    <td className="py-3 px-3">
                      <span className="inline-flex items-center gap-1.5 text-xs font-mono font-medium text-neutral-700">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${usable ? 'bg-emerald-500' : 'bg-neutral-400'}`} />
                        {unpaidGift
                          ? `${t.admin.codes.blockedByPayment} · ${unpaidGift}`
                          : c.active
                            ? t.admin.status.active
                            : t.admin.status.disabled}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <ActionForm
                        action={toggleRedeemCode}
                        className="inline-block"
                        submitLabel={c.active ? t.admin.codes.disableBtn : t.admin.codes.enableBtn}
                        submitClassName="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg border border-neutral-200 bg-white hover:bg-neutral-100 text-neutral-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 cursor-pointer shadow-2xs"
                      >
                        <input type="hidden" name="id" value={c.id} />
                        <input type="hidden" name="active" value={String(!c.active)} />
                      </ActionForm>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <Pager {...page} en={locale === 'en'} href={(p) => (p > 1 ? `/admin/codes?page=${p}` : '/admin/codes')} />
    </div>
  );
}

