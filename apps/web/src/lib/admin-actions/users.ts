'use server';

import { revalidatePath } from 'next/cache';
import { eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { grantCredits, getBalance, reconcileBalance } from '@morphic/db/billing';
import { softDeleteUser } from '@/lib/account-deletion';
import { invalidate } from '@/lib/memo';
import { isUuid } from '@/lib/model-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { formatCreditAdjustmentMessage, formatReconcileMessage, parseCreditAdjustment, type AdminActionResult } from '@/lib/admin-action-result';
import { isUserRole } from '@morphic/shared/admin-rbac';
import { sendEmail } from '@morphic/shared/email';
import { audit, requireAdminPerm } from './shared';

export async function toggleUserSuspension(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('users:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  if (id === admin.id) {
    return {
      ok: false,
      message: en
        ? 'You cannot suspend or unsuspend your own account.'
        : 'Anda tidak dapat menangguhkan akun Anda sendiri.',
    };
  }
  const [u] = await db
    .select({ suspended: s.users.suspended, email: s.users.email, deletedAt: s.users.deletedAt })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!u) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  const nextSuspended = !u.suspended;
  await db.update(s.users).set({ suspended: nextSuspended }).where(eq(s.users.id, id));
  await audit(admin.id, u.suspended ? 'unsuspend' : 'suspend', 'user', id);
  if (nextSuspended && !u.deletedAt && u.email) {
    void sendEmail({
      to: u.email,
      subject: 'Akun Morphic Anda ditangguhkan (suspended)',
      text: 'Akun Morphic Anda telah ditangguhkan sementara oleh administrator sehingga akses API key dan dashboard dihentikan.\n\nJika Anda merasa ini adalah kekeliruan atau ingin mengajukan klarifikasi, hubungi tim dukungan kami di support@morphic.id.',
      html: '<p>Akun Morphic Anda telah <b>ditangguhkan sementara</b> oleh administrator sehingga akses API key dan dashboard dihentikan.</p><p>Jika Anda merasa ini adalah kekeliruan atau ingin mengajukan klarifikasi, hubungi tim dukungan kami di <a href="mailto:support@morphic.id">support@morphic.id</a>.</p>',
    }).catch((err) => console.error('[toggleUserSuspension] suspension email failed:', err));
  }
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: nextSuspended
      ? en
        ? `Account ${u.email} suspended.`
        : `Akun ${u.email} ditangguhkan.`
      : en
        ? `Account ${u.email} restored (unsuspended).`
        : `Akun ${u.email} diaktifkan kembali.`,
  };
}

export async function updateUserRole(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('users:role');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  const nextRole = String(formData.get('role') ?? '').trim();
  if (!isUuid(id) || !isUserRole(nextRole)) {
    return {
      ok: false,
      message: en ? 'Invalid user ID or role.' : 'ID pengguna atau role tidak valid.',
    };
  }
  if (id === admin.id) {
    return {
      ok: false,
      message: en
        ? 'You cannot change your own account role.'
        : 'Anda tidak dapat mengubah role akun Anda sendiri.',
    };
  }
  const [target] = await db
    .select({ id: s.users.id, email: s.users.email, role: s.users.role })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!target) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  if (target.role === nextRole) {
    return {
      ok: true,
      message: en
        ? `Role for ${target.email} is already ${nextRole}.`
        : `Role ${target.email} sudah ${nextRole}.`,
    };
  }
  await db
    .update(s.users)
    .set({ role: nextRole, updatedAt: new Date() })
    .where(eq(s.users.id, id));
  await audit(admin.id, 'update_role', 'user', id, {
    email: target.email,
    previousRole: target.role,
    newRole: nextRole,
  });
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: en
      ? `Role for ${target.email} changed from ${target.role} to ${nextRole}.`
      : `Role ${target.email} diubah dari ${target.role} menjadi ${nextRole}.`,
  };
}

export async function adjustUserCredits(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  const parsed = parseCreditAdjustment(String(formData.get('amount') ?? ''), en);
  if (!parsed.ok) return parsed;

  const [user] = await db
    .select({ id: s.users.id, email: s.users.email })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!user) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }

  await grantCredits({
    userId: id,
    amount: parsed.amount,
    entryType: 'admin_adjustment',
    reference: `admin:${admin.id}`,
  });
  const newBalance = await getBalance(id);
  await audit(admin.id, 'adjust_credits', 'user', id, { amount: parsed.amount, newBalance });
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: formatCreditAdjustmentMessage({
      email: user.email,
      amount: parsed.amount,
      newBalance,
      en,
    }),
  };
}

export async function deleteUserByAdmin(formData: FormData) {
  const admin = await requireAdminPerm('users:delete');
  const id = String(formData.get('id') || '');
  if (!id) return;

  if (id === admin.id) {
    throw new Error('Anda tidak dapat menghapus akun admin Anda sendiri.');
  }

  const [target] = await db
    .select({ id: s.users.id, email: s.users.email, role: s.users.role })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);

  if (!target) return;

  // Soft-delete: a hard delete would be refused by the ledger/payments FKs (financial retention).
  await softDeleteUser(id);
  await audit(admin.id, 'delete', 'user', id, { email: target.email, role: target.role });

  revalidatePath('/admin/users');
}

/** Rebuild one user's cached balance from the ledger (the source of truth). */
export async function reconcileUserBalance(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const userId = String(formData.get('userId') || '').trim();
  if (!isUuid(userId)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  const [user] = await db
    .select({ id: s.users.id, email: s.users.email })
    .from(s.users)
    .where(eq(s.users.id, userId))
    .limit(1);
  if (!user) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  const before = await getBalance(userId);
  const after = await reconcileBalance(userId);
  await audit(admin.id, 'reconcile', 'balance', userId, { before, after });
  invalidate('admin:alerts');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatReconcileMessage({ email: user.email, before, after, en }),
  };
}
