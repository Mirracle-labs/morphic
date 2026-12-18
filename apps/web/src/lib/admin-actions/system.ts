'use server';

import { revalidatePath } from 'next/cache';
import { eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { sweepExpiredReservations } from '@morphic/db/billing';
import { invalidate } from '@/lib/memo';
import { isUuid } from '@/lib/model-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { formatReleaseStuckMessage, parseAnnouncementInput, type AdminActionResult } from '@/lib/admin-action-result';
import { audit, requireAdminPerm } from './shared';

/** Release every reservation past its expiry, returning the held credits. Same path as the API's sweep. */
export async function releaseStuckReservations(): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const released = await sweepExpiredReservations();
  await audit(admin.id, 'release_stuck', 'reservation', null, { released });
  invalidate('admin:alerts');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatReleaseStuckMessage(released, en),
  };
}

/** Changelog entry for the dashboard notification drawer. Links must be site paths or http(s). */
export async function createAnnouncement(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('announcements:write');
  const en = (await getServerTranslation()).locale === 'en';
  const parsed = parseAnnouncementInput(
    String(formData.get('title') ?? ''),
    String(formData.get('body') ?? ''),
    String(formData.get('linkUrl') ?? ''),
    en,
  );
  if (!parsed.ok) return parsed;
  const [row] = await db
    .insert(s.announcements)
    .values({ title: parsed.title, body: parsed.body, linkUrl: parsed.linkUrl, createdBy: admin.id })
    .returning({ id: s.announcements.id });
  await audit(admin.id, 'create_announcement', 'announcement', row!.id, { title: parsed.title });
  revalidatePath('/admin/announcements');
  revalidatePath('/dashboard', 'layout');
  return {
    ok: true,
    message: en
      ? `Announcement "${parsed.title}" published.`
      : `Pengumuman "${parsed.title}" berhasil diterbitkan.`,
  };
}

export async function deleteAnnouncement(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('announcements:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid announcement ID.' : 'ID pengumuman tidak valid.' };
  }
  const [deleted] = await db
    .delete(s.announcements)
    .where(eq(s.announcements.id, id))
    .returning({ id: s.announcements.id, title: s.announcements.title });
  if (!deleted) {
    return { ok: false, message: en ? 'Announcement not found.' : 'Pengumuman tidak ditemukan.' };
  }
  await audit(admin.id, 'delete_announcement', 'announcement', id, { title: deleted.title });
  revalidatePath('/admin/announcements');
  revalidatePath('/dashboard', 'layout');
  return {
    ok: true,
    message: en
      ? `Announcement "${deleted.title}" deleted.`
      : `Pengumuman "${deleted.title}" berhasil dihapus.`,
  };
}
