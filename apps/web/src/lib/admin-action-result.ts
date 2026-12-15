export interface AdminActionResult {
  ok: boolean;
  message: string;
}

/**
 * Detects Next.js internal control-flow errors (redirect / notFound / HTTP fallback)
 * so client-side catch blocks never swallow them.
 */
export function isNextNavigationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { digest?: unknown; message?: unknown };
  if (typeof rec.digest === 'string') {
    if (
      rec.digest.startsWith('NEXT_REDIRECT') ||
      rec.digest === 'NEXT_NOT_FOUND' ||
      rec.digest.startsWith('NEXT_HTTP_ERROR_FALLBACK')
    ) {
      return true;
    }
  }
  if (rec.message === 'NEXT_REDIRECT' || rec.message === 'NEXT_NOT_FOUND') {
    return true;
  }
  return false;
}

/** Formats a caught client/server error into a concise user-facing message. */
export function formatActionError(err: unknown, en: boolean): string {
  const fallback = en
    ? 'Action failed. Please try again.'
    : 'Terjadi kesalahan saat memproses aksi. Coba lagi.';
  if (!(err instanceof Error)) return fallback;
  const msg = err.message.trim();
  if (!msg) return fallback;
  if (
    msg.startsWith('An error occurred in the Server Components render') ||
    msg.includes('specific message is omitted in production')
  ) {
    return fallback;
  }
  return msg;
}

export function parseCreditAdjustment(
  raw: string,
  en: boolean,
): { ok: true; amount: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: en
        ? 'Enter a credit amount (positive to add, negative to deduct).'
        : 'Masukkan jumlah kredit (positif untuk tambah, negatif untuk kurangi).',
    };
  }
  const amount = Number(trimmed);
  if (!Number.isSafeInteger(amount) || amount === 0) {
    return {
      ok: false,
      message: en
        ? 'Credit adjustment must be a non-zero whole number.'
        : 'Jumlah penyesuaian kredit harus bilangan bulat selain 0.',
    };
  }
  return { ok: true, amount };
}

export function parseAnnouncementInput(
  rawTitle: string,
  rawBody: string,
  rawLink: string,
  en: boolean,
):
  | { ok: true; title: string; body: string; linkUrl: string | null }
  | { ok: false; message: string } {
  const title = rawTitle.trim().slice(0, 200);
  const body = rawBody.trim().slice(0, 4000);
  const link = rawLink.trim();
  if (!title || !body) {
    return {
      ok: false,
      message: en ? 'Title and body are required.' : 'Judul dan isi pengumuman wajib diisi.',
    };
  }
  if (link) {
    const valid = /^\/(?!\/)/.test(link) || /^https?:\/\//.test(link);
    if (!valid) {
      return {
        ok: false,
        message: en
          ? 'Link must start with "/" or "https://".'
          : 'Link harus diawali "/" atau "https://".',
      };
    }
    return { ok: true, title, body, linkUrl: link.slice(0, 500) };
  }
  return { ok: true, title, body, linkUrl: null };
}

function fmtNum(n: number, en: boolean): string {
  return n.toLocaleString(en ? 'en-US' : 'id-ID');
}

export function formatCreditAdjustmentMessage(input: {
  email: string;
  amount: number;
  newBalance: number;
  en: boolean;
}): string {
  const sign = input.amount > 0 ? '+' : '';
  const delta = `${sign}${fmtNum(input.amount, input.en)}`;
  const bal = fmtNum(input.newBalance, input.en);
  return input.en
    ? `Credits ${delta} for ${input.email}; new balance ${bal}.`
    : `Kredit ${delta} ke ${input.email}; saldo baru ${bal}.`;
}

export function formatReconcileMessage(input: {
  email: string;
  before: number;
  after: number;
  en: boolean;
}): string {
  const before = fmtNum(input.before, input.en);
  const after = fmtNum(input.after, input.en);
  if (input.before === input.after) {
    return input.en
      ? `Balance for ${input.email} already matches ledger (${after}).`
      : `Saldo ${input.email} sudah sesuai ledger (${after}).`;
  }
  return input.en
    ? `Balance for ${input.email} reconciled from ${before} to ${after}.`
    : `Saldo ${input.email} disinkronkan dari ${before} menjadi ${after}.`;
}

export function formatReleaseStuckMessage(released: number, en: boolean): string {
  if (released === 0) {
    return en
      ? 'No expired reservations to release.'
      : 'Tidak ada reservasi kedaluwarsa yang perlu dilepas.';
  }
  return en
    ? `Released ${released} expired reservation(s).`
    : `${released} reservasi kedaluwarsa berhasil dilepas.`;
}

export function formatSyncAbuseMessage(input: {
  candidates: number;
  inserted: number;
  en: boolean;
}): string {
  if (input.candidates === 0) {
    return input.en
      ? 'No active anomaly signals found.'
      : 'Tidak ada sinyal anomali aktif yang ditemukan.';
  }
  if (input.inserted === 0) {
    return input.en
      ? `Checked ${input.candidates} signal(s); all already have active cases.`
      : `${input.candidates} sinyal diperiksa; semua sudah memiliki kasus aktif.`;
  }
  return input.en
    ? `Created ${input.inserted} new abuse case(s) from ${input.candidates} signal(s).`
    : `${input.inserted} kasus abuse baru dibuat dari ${input.candidates} sinyal.`;
}
