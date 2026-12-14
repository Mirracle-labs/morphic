# Panduan Lengkap Migrasi & Failover Database: Neon Primary ↔ PostgreSQL Lokal

Dokumen ini dibagi menjadi dua skenario utama agar jelas dari awal hingga akhir:
1. **[Section 1 — Primary (Neon) → Fallback (PostgreSQL Lokal)](#section-1--primary-neon--fallback-postgresql-lokal)**: dipakai sebagai cadangan harian dan saat Neon terkena kuota limit.
2. **[Section 2 — Fallback (PostgreSQL Lokal) → Primary (Neon)](#section-2--fallback-postgresql-lokal--primary-neon-saat-limit-selesai)**: dipakai untuk memulihkan data transaksi ke Neon ketika kuota/limit sudah reset.

> [!IMPORTANT]
> **Setup saat ini: web di Vercel, API + Postgres lokal di HP.** Pakai [Section 0](#section-0--pindah-neon-a--lokal--neon-b-web-di-vercel).
> Di Vercel `127.0.0.1` bukan HP, jadi web tidak bisa memakai Postgres lokal. `DB_FAILOVER_ENABLED=false` dan `DB_FORCE_FALLBACK=false` wajib; langkah `DB_FORCE_FALLBACK=true` di Section 1.5 dan 2 hanya untuk web dan API di satu mesin. Variabel `DATABASE_URL_FALLBACK` tidak perlu ada di Vercel.

---

## Section 0 — Pindah Neon A → lokal → Neon B (web di Vercel)

> Bila DB_SYNC_ENGINE=replication, pakai Section 4.

### 0.1 Pengaman

- Query baca Neon diulang maksimal 3 kali. Tulis yang mungkin sudah sampai **tidak diulang**. Alert Telegram maksimal sekali per 10 menit.
- Sync Neon → lokal ditolak (`[db-sync] BLOCKED reason=primary-behind`) bila Neon kosong, atau ledger/usage lokal lebih banyak atau lebih baru. Data lokal tidak diubah.
- `db:sync-to-primary` ditolak bila tujuan punya baris yang tidak ada di lokal. Operator mengetik host tujuan.
- Setiap prune, sync-to-primary, dan deep parity menulis laporan ke `DB_AUDIT_DIR` (default `~/.morphic-audit`).

Batasan pengaman: perubahan yang tidak menambah ledger atau usage (misalnya profil user) tidak terdeteksi sebagai "lokal lebih baru".

### 0.2 Persiapan, Neon A masih sehat

1. Ganti password `morphic_app`. Simpan kredensial pg di `~/.pgpass` (izin 0600).
2. B baru dan kosong: `DATABASE_URL='<B>' pnpm db:migrate`. **Jangan `db:seed`.** Migrasi lokal juga harus sama.
3. `pnpm db:sync-fallback --prune-deleted --dry-run`, periksa ID-nya, lalu jalankan tanpa `--dry-run`.
4. Bereskan baris yang hanya ada di lokal, per ID. Payment `expired`: cek Duitku dulu. Tidak dibayar, hapus dari lokal. Sudah dibayar, salin baris itu ke A dan proses lewat webhook.
5. Buat backup (0.4) dan lulus uji restore.
6. Latihan sekali dengan B sekali pakai.

### 0.3 Hari pindah

Sejak langkah 1 sampai pengujian selesai, jangan membuat refund di PayPal/Duitku, dan matikan semua mesin dev yang memakai Neon A.

1. Vercel: `MAINTENANCE_MODE=true`, redeploy, pastikan situs membalas 503. URL deployment lama tetap memakai env lama, jadi aktifkan Deployment Protection.
2. Tunggu stream selesai, stop API.
3. `pnpm db:sync-fallback --prune-deleted`, lalu `pnpm db:parity --deep`. Harus `MATCH`. Bila A tidak bisa diakses, langkah ini dilewati dan dicatat sebagai tidak terverifikasi.
4. Backup lokal dan uji restore (0.4).
5. Di HP ganti `DATABASE_URL` ke B. **API tetap mati.**
6. `pnpm db:sync-to-primary --dry-run`, lalu `pnpm db:sync-to-primary --force-full`.
7. `pnpm db:parity --deep`. Selain `MATCH`, berhenti: jangan lepas maintenance.
8. Vercel: `DATABASE_URL` ke B, redeploy, maintenance masih aktif.
9. Start API. Log: host B, `activeTarget=primary`, tanpa `BLOCKED`.
10. Salin `~/.morphic-audit` ke luar HP. Hapus `MAINTENANCE_MODE`, redeploy. Uji login, saldo, satu request API, satu checkout kecil.
11. Cek refund/dispute PayPal selama maintenance dan kirim ulang webhook yang belum masuk. Cocokkan order dan refund Duitku.

Rollback sebelum langkah 9: kembalikan `DATABASE_URL` ke A di HP dan Vercel, start API, lalu lepas maintenance. Setelah API menulis ke B, kembali ke A hanya lewat B → lokal → A dengan A yang sudah dikosongkan.

`BETTER_AUTH_SECRET` dan kunci enkripsi tidak boleh berubah.

### 0.4 Backup terenkripsi dan uji restore

```bash
set -o pipefail; umask 077
F=morphic-$(date +%Y%m%d-%H%M).dump.gpg
pg_dump -Fc -h 127.0.0.1 -U morphic_app -d morphic \
  | gpg --pinentry-mode loopback --no-symkey-cache --symmetric --cipher-algo AES256 -o "$F"
echo "hasil: $?"   # harus 0

# Uji restore. Buat database uji sebagai superuser, pemiliknya morphic_app.
gpg --pinentry-mode loopback --no-symkey-cache -d "$F" \
  | pg_restore --no-owner --no-privileges -h 127.0.0.1 -U morphic_app -d morphic_restore_test
echo "hasil: $?"   # harus 0
DATABASE_URL='postgresql://morphic_app:<password>@127.0.0.1:5432/morphic_restore_test?sslmode=disable' \
  pnpm db:parity --deep   # harus MATCH
```

Simpan passphrase dan satu salinan backup di luar HP. Hapus database uji setelah selesai, dan backup setelah 14 hari.

### 0.5 Bila `--deep` tidak cocok

- **Baris hanya ada di lokal:** lihat 0.2 langkah 4.
- **`usage_records` atau `payment_events` berbeda isi:** tabel append tidak ditimpa. Bila model atau provider dihapus di A, kolom terkait di A menjadi kosong sedangkan lokal masih terisi. Hapus model/provider yang sama di lokal (periksa FK-nya), lalu ulangi.
- **Ledger berbeda:** jangan lanjut. Cari user yang tercantum sebelum memindahkan apa pun.

---

## Section 1 — Primary (Neon) → Fallback (PostgreSQL Lokal)

### 1.1 Cara Kerja

Selama sistem berjalan normal dengan Neon sebagai database utama (`activeTarget=primary`), aplikasi menjaga PostgreSQL lokal tetap sinkron lewat 4 mekanisme (`packages/db/src/index.ts`, `packages/db/src/sync.ts`, `apps/api/src/lib/db-sync/db-failover-monitor.ts`, `apps/api/src/lib/db-sync/db-sync-queue.ts`):

1. **Startup Self-Check & Sync on Boot (`DB_SYNC_ON_BOOT`)**
   - 3 detik setelah API menyala, `scheduleStartupSelfCheck()` memeriksa konektivitas, izin role, jumlah/hash migrasi Drizzle, dan parity antara Neon vs lokal.
   - Jika Postgres lokal belum siap (unreachable, izin kurang, atau migrasi belum cocok), server mengirim alert Telegram dan **tidak** menjalankan sync.
   - Jika sehat dan Neon online, `runFallbackSyncJob('boot')` menjalankan `syncPrimaryToFallback({ skipLogs: true })` (dikelola lease `runLeased` agar tidak bentrok antar node).

2. **Sync on Write untuk Transaksi Kritis (`DB_SYNC_ON_WRITE`)**
   - Tepat setelah transaksi **payment** (`apps/api/src/lib/notify.ts`, `apps/api/src/routes/webhooks.ts`) atau **redeem** (`apps/api/src/handlers/redeem.ts`) commit di Neon, API memanggil `scheduleTargetedSync()` secara *fire-and-forget* (tidak memblokir response user).
   - Antrean melakukan debounce (`1500 ms`), mencoba `syncTargetedToFallback` (hanya menyalin baris user/payment/redeem terkait), retry `1×` setelah `2000 ms`, dan otomatis eskalasi ke `syncPrimaryToFallback({ skipLogs: true })` jika gagal. Jika tetap gagal, alert `GIVE-UP` dikirim ke Telegram.

3. **Sync Periodik (`DB_SYNC_INTERVAL_MS`)**
   - Setiap 10 menit (default `600000 ms`), job terjadwal di `apps/api/src/index.ts` menjalankan `syncPrimaryToFallback({ skipLogs: true })` untuk menjaga seluruh tabel tetap up-to-date.
   - Seluruh job sync (targeted, boot, periodic, escalation) memakai mutex serial `runExclusiveSync` agar tidak pernah tumpang tindih.

4. **Auto-Failover Sticky (`DB_FAILOVER_ENABLED`)**
   - Proxy `db` dan `withTransaction()` di `packages/db/src/index.ts` mendeteksi error kuota/koneksi Neon lewat `isNeonFailoverError()` (mis. kuota habis, HTTP `402`/`429`/`502`/`503`/`504`, `ECONNREFUSED`, `ETIMEDOUT`, PG code `53300`/`08*`/`57P*`). Error SQL aplikasi (mis. constraint `23*`, `InsufficientCreditsError`) **tidak** memicu failover.
   - Begitu sekali failover aktif:
     - Target berpindah menjadi `fallback` secara **sticky** di memori proses sampai server direstart atau mode dipaksa via env.
     - Semua job `primary → fallback` yang sedang berjalan otomatis dibatalkan (`SyncAbortedError`) agar data baru di lokal tidak pernah tertimpa data Neon yang tertinggal.
     - API mengirim alert Telegram `🚨 [DB FAILOVER]` beserta ringkasan parity terakhir.

**Cara copy per jenis tabel (`SYNC_PLAN` di `packages/db/src/sync.ts`):**
- **Tabel `upsert`** (`users`, `balances`, `payments`, `entitlements`, `reservations`, `packages`, `models`, `providers`, dll): disalin berdasarkan PK dengan `ON CONFLICT (pk) DO UPDATE`.
- **Tabel `append_watermark`** (`admin_audit_log`, `usage_records`, `payment_events`, `credit_ledger`, `request_logs`): membaca `max(created_at)` di tujuan, mundur 60 menit (*overlap window*), lalu `INSERT ... ON CONFLICT DO NOTHING`.
- **Default tidak menghapus row.** Sync `primary → fallback` hanya menghapus bila `--prune-deleted` atau `DB_SYNC_PRUNE=true`, dan hanya di `api_keys`, `sessions`, `verifications`, `accounts`, `two_factor`. Payment, ledger, dan usage tidak pernah dihapus.

---

### 1.2 Variabel `.env` / `.env.production` untuk Primary → Fallback

| Variabel | Contoh / Nilai | Fungsi |
|---|---|---|
| `DATABASE_URL` | `postgresql://neondb_owner:...@ep-...neon.tech/neondb?sslmode=require` | Koneksi Neon Primary |
| `DATABASE_URL_FALLBACK` | `postgresql://morphic_app:...@127.0.0.1:5432/morphic?sslmode=disable` | Koneksi PostgreSQL Lokal (jika kosong, sync & failover mati total) |
| `DB_FAILOVER_ENABLED` | `true` *(default aktif bila fallback diset)* | Izinkan auto-failover saat Neon error kuota/jaringan (`false` untuk mematikan) |
| `DB_FORCE_FALLBACK` | `false` *(ubah ke `true` saat Neon limit!)* | Memaksa API langsung memakai Postgres lokal sejak boot |
| `DB_SYNC_ON_BOOT` | `true` *(default aktif)* | Jalankan parity self-check + sync awal 3 detik setelah boot (`false` untuk matikan boot sync) |
| `DB_SYNC_ON_WRITE` | `true` *(default aktif)* | Mirror payment & redeem secara langsung setelah commit (`false` untuk matikan) |
| `DB_SYNC_ON_WRITE_DEBOUNCE_MS` | `1500` *(default `1500`)* | Jeda debounce antrean targeted sync dalam milidetik |
| `DB_SYNC_PRUNE` | `false` *(default mati)* | `true`: sync periodik ikut menghapus baris akses lokal yang sudah dihapus di Neon |
| `DB_SYNC_INTERVAL_MS` | `600000` *(default `600000` = 10 menit)* | Interval sync periodik (`0` untuk mematikan sync periodik) |

> [!IMPORTANT]
> **Yang wajib diubah di `.env` / `.env.production` saat Neon resmi masuk masa limit:**
> ```env
> DB_FORCE_FALLBACK=true
> ```
> **Kenapa wajib?** Tanpa `DB_FORCE_FALLBACK=true`, jika proses API restart di tengah bulan atau tepat ketika Neon baru reset sesaat, API akan boot dalam mode `primary` dan menjalankan `boot sync` (`Neon → Local`) yang bisa menimpa data baru di PostgreSQL lokal atau kembali membakar kuota Neon.

---

### 1.3 Prasyarat Migrasi & Izin PostgreSQL Lokal (Setup Awal Fallback)

Sebelum fallback bisa dipakai, PostgreSQL lokal harus memiliki skema Drizzle yang sama persis dengan Neon dan role aplikasi harus punya hak baca/tulis:

1. **Jalankan migrasi Drizzle ke PostgreSQL lokal:**
   `packages/db/drizzle.config.ts` membaca `process.env.DATABASE_URL` (dengan `dotenv` yang tidak menimpa variabel shell). Untuk memigrasi database lokal tanpa mengubah file `.env`, set `DATABASE_URL` di shell sementara:
   ```bash
   DATABASE_URL="postgresql://postgres:PASSWORD@127.0.0.1:5432/morphic?sslmode=disable" pnpm db:migrate
   ```
2. **Pastikan role `DATABASE_URL_FALLBACK` punya izin `USAGE` di schema `public` dan `SELECT, INSERT, UPDATE, DELETE` di semua tabel**, lalu cek dengan `pnpm db:parity --no-fail` sampai muncul:
   ```text
   Fallback Host: 127.0.0.1:5432 (ONLINE, perms=OK)
   Migrations:    MATCH (primary=..., fallback=...)
   ```

---

### 1.4 Daftar Perintah CLI (Primary → Fallback & Cek Parity)

#### A. `pnpm db:parity` (`packages/db/src/cli-parity.ts`)
Memeriksa konektivitas kedua DB, permission lokal, kecocokan migrasi Drizzle, 26 tabel skema, lag maksimum, dan kecocokan finansial/auth (`balances`, `payments`, `credit_ledger`, `api_keys`).

| Perintah | Keterangan |
|---|---|
| `pnpm db:parity` | Tampilkan laporan tabel & finansial lengkap; **exit 1** jika `isCriticalMatch` = `false` (DRIFT) |
| `pnpm db:parity --no-fail` | Sama, namun tetap **exit 0** walaupun masih DRIFT (cocok untuk monitoring manual / saat Neon offline) |
| `pnpm db:parity --deep` | Bandingkan **isi baris** dan saldo terhadap ledger. Jalankan saat web maintenance dan API berhenti; **exit 1** bila berbeda |
| `pnpm db:parity --verify-audit` | Periksa rantai laporan audit |
| `pnpm db:parity --json` | Output laporan dalam format JSON |

#### B. `pnpm db:sync-fallback` (`packages/db/src/cli-sync.ts`)
Menyalin data secara manual satu arah **Neon Primary → Local Fallback**, lalu otomatis mencetak laporan parity sesudahnya.

| Flag | Keterangan |
|---|---|
| *(tanpa flag)* | Sync incremental (tabel append pakai watermark `max(created_at) - 60m`) termasuk `request_logs` |
| `--dry-run` | Simulasi: hanya menghitung row yang akan dibaca, **tidak menulis** ke Postgres lokal |
| `--skip-logs` | Lewati tabel `request_logs` (lebih cepat karena log request paling besar) |
| `--force-full` | Abaikan watermark pada tabel append; scan seluruh row dari awal untuk menambal gap lama |
| `--prune-deleted` | Hapus baris lokal `api_keys`, `sessions`, `verifications`, `accounts`, `two_factor` yang sudah tidak ada di Neon |
| `--allow-empty-prune` | Izinkan prune saat tabel di Neon kosong |
| `--allow-behind` | Tetap salin walau Neon tampak lebih lama (**menimpa data lokal**) |
| `--json` | Output ringkasan sync + parity sesudah sync dalam format JSON |

---

### 1.5 Urutan Operasional Saat Neon Mulai Limit

1. Cek apakah alert failover sudah masuk di Telegram (`🚨 [DB FAILOVER] ...`), atau cek `pnpm db:parity --no-fail`.
2. Tambahkan / ubah di `.env` / `.env.production`:
   ```env
   DB_FORCE_FALLBACK=true
   ```
3. Restart API agar status `activeTarget=fallback` permanen sejak boot. Pastikan log startup menampilkan:
   ```text
   [db-sync] startup ... activeTarget=fallback ...
   [db-sync] startup WARNING: DB_FORCE_FALLBACK=true — serving from the fallback DB; primary->fallback syncing is DISABLED
   ```
4. Selama masa `DB_FORCE_FALLBACK=true`, **jangan** ubah data di dashboard Neon secara langsung. Semua transaksi user berjalan normal di PostgreSQL lokal.

---
---

## Section 2 — Fallback (PostgreSQL Lokal) → Primary (Neon) *(Saat Limit Selesai)*

### 2.1 Cara Kerja

Ketika kuota Neon sudah reset bulan depan, data transaksi yang menumpuk di PostgreSQL lokal selama masa limit dipindahkan balik ke Neon menggunakan CLI **semi-otomatis** `pnpm db:sync-to-primary` (`packages/db/src/cli-sync-to-primary.ts` → `syncFallbackToPrimary()` di `packages/db/src/sync.ts`).

**Kenapa sengaja dibuat semi-otomatis (bukan otomatis di background)?**
- Mencegah *split-brain* jika Neon hanya pulih sebentar lalu gagal lagi di tengah jalan.
- Memberi kesempatan operator menghentikan write sebentar, melihat diff parity terlebih dahulu, dan mengonfirmasi penulisan ke database production Neon.

**Yang terjadi saat `pnpm db:sync-to-primary` dijalankan:**
1. **Guard Statis (sebelum membuka koneksi DB):**
   - Memastikan flag CLI valid (`parseArgs` dengan `strict: true`; flag typo/asing langsung `exit 1`).
   - Memastikan `DATABASE_URL_FALLBACK` ada dan tidak identik dengan `DATABASE_URL`.
   - Untuk mode live write, mewajibkan konfirmasi interaktif `"yes"` (atau `--yes`); jika dijalankan non-interaktif / `--json` tanpa `--yes`, script langsung `exit 1`.
2. **Pre-Flight Check & Pre-Sync Parity (`checkDatabaseParity`):**
   - Mengecek `primaryReachable` (Neon sudah online), `fallbackReachable`, `fallbackPermissionsOk`, dan `migrationsMatch`.
   - Jika seluruh jumlah row & saldo per user sudah `EXACT MATCH` (dan tidak pakai `--force-full`), script berhenti tanpa menulis ke Neon.
   - Jika ada tabel `upsert` yang jumlah row lokalnya **lebih banyak** daripada Neon (`deltaRows < 0`, misalnya `packages` atau `sessions`), CLI menampilkan peringatan **`Reverse upsert notice`** sebelum prompt konfirmasi.
3. **Eksekusi Copy (Local → Neon, urutan FK Tier 1 → Tier 5):**
   - Tabel `upsert`: membaca dari lokal dan menulis ke Neon dengan `ON CONFLICT (pk) DO UPDATE` (data lokal terbaru menimpa data Neon yang tertinggal).
   - Tabel `append_watermark`: membaca row sejak `max(created_at) - 60 menit` milik Neon (atau semua row jika `--force-full`), lalu menulis dengan `ON CONFLICT DO NOTHING`.
   - **Tidak pernah menjalankan `DELETE`** di Neon.
4. **Post-Sync Parity:**
   - Otomatis menjalankan `checkDatabaseParity()` lagi sesudah sync selesai dan memberi hint `--force-full` jika tabel append masih memiliki gap historis yang lebih tua dari timestamp terakhir di Neon.

> [!WARNING]
> **Perhatian Khusus: Asimetri Row Terhapus & Unique Constraint Non-PK (`packages`, dll.)**
> Karena sync tidak pernah menghapus row:
> - Jika di masa lalu ada row yang **sudah dihapus di Neon**, tetapi masih tersisa di PostgreSQL lokal (mis. `packages` lokal ada `20` row sedangkan Neon `9` row), menjalankan `sync-to-primary` akan **meng-upsert seluruh 20 row lokal ke Neon** (memunculkan kembali 11 paket lama, **atau gagal dengan error `[23505] duplicate key value violates unique constraint "packages_name_unique"`** jika ada row berbeda `id` tetapi sama `name`).
> - Jika hal ini terjadi, bersihkan dulu row stale di tabel lokal terkait (atau selesaikan duplikatnya), baru ulangi `pnpm db:sync-to-primary`.

---

### 2.2 Variabel `.env` / `.env.production` untuk Cutover Balik

**Kapan mengubah `.env` sangat krusial!**

- **SEBELUM & SELAMA menjalankan `pnpm db:sync-to-primary`:**
  **TETAP pertahankan:**
  ```env
  DB_FORCE_FALLBACK=true
  ```
  Jangan ubah ke `false` dulu! `pnpm db:sync-to-primary` tetap membaca `DATABASE_URL` (Neon) dan `DATABASE_URL_FALLBACK` (Lokal) secara langsung meskipun `DB_FORCE_FALLBACK=true`. Membiarkannya `true` menjamin jika API tidak sengaja menyala, API tidak akan menimpa lokal dari Neon.

- **SETELAH `pnpm db:sync-to-primary` dan `pnpm db:parity` selesai & cocok:**
  Barulah ubah di `.env` / `.env.production`:
  ```env
  DB_FORCE_FALLBACK=false
  ```
  *(atau hapus baris `DB_FORCE_FALLBACK`), pastikan juga `DB_FAILOVER_ENABLED=true`, `DB_SYNC_ON_WRITE=true`, `DB_SYNC_ON_BOOT=true`, dan `DB_SYNC_INTERVAL_MS=600000` aktif, lalu start ulang API.*

---

### 2.3 Daftar Perintah CLI (Fallback → Primary)

#### `pnpm db:sync-to-primary` (`packages/db/src/cli-sync-to-primary.ts`)

| Flag | Default | Fungsi |
|---|---|---|
| `--dry-run` | `false` | Pre-sync parity + hitung jumlah row yang akan ditarik **tanpa menulis ke Neon** |
| `--skip-logs` | `false` | Lewati tabel `request_logs` agar sinkronisasi tabel auth & finansial selesai cepat |
| `--force-full` | `false` | Abaikan watermark `max(created_at)` pada tabel append (menambal gap historis) & tetap jalankan sync walau hitungan row `EXACT MATCH` |
| `--allow-extra` | `false` | Tetap tulis walau tujuan punya baris yang tidak ada di lokal |
| `--yes` | `false` | Lewati prompt konfirmasi mengetik host tujuan |
| `--json` | `false` | Output JSON (`preParity` + `syncReport`); untuk live write **wajib** digabung dengan `--yes` |
| `-- --help` | `false` | Menampilkan ringkasan bantuan CLI (gunakan `--` agar tidak dicegat oleh `pnpm`) |

---

### 2.4 Prosedur Lengkap Langkah-demi-Langkah (Saat Limit Neon Selesai)

```mermaid
flowchart TD
    A["1. Pastikan DB_FORCE_FALLBACK=true masih aktif"] --> B["2. Cek Neon ONLINE & migrasi MATCH:<br/>pnpm db:parity --no-fail"]
    B --> C["3. Stop proses API sementara<br/>(hentikan write baru ke Postgres lokal)"]
    C --> D["4. Jalankan dry-run:<br/>pnpm db:sync-to-primary --dry-run"]
    D --> E["5. Jalankan live sync:<br/>pnpm db:sync-to-primary"]
    E --> F{"6. Tabel append masih DRIFT?"}
    F -- "Ya (ada gap lama)" --> G["Jalankan:<br/>pnpm db:sync-to-primary --force-full"]
    G --> H["7. Verifikasi akhir:<br/>pnpm db:parity"]
    F -- "Tidak" --> H
    H --> I["8. Ubah DB_FORCE_FALLBACK=false di .env<br/>& nyalakan ulang API"]
```

1. **Verifikasi kondisi awal & cek Neon sudah online:**
   Pastikan `.env` masih memakai `DB_FORCE_FALLBACK=true`, lalu jalankan:
   ```bash
   pnpm db:parity --no-fail
   ```
   Pastikan `Primary Host` sudah `ONLINE`, `Fallback Host` `ONLINE, perms=OK`, dan `Migrations: MATCH`. Jika `Migrations` berbeda, samakan dulu dengan `pnpm db:migrate`.

2. **Hentikan server API sementara (maintenance singkat):**
   Stop proses API (mis. `pm2 stop morphic-api` atau proses Node yang berjalan) supaya tidak ada transaksi baru masuk ke Postgres lokal sementara data sedang disalin ke Neon.

3. **Simulasi dulu dengan `--dry-run`:**
   ```bash
   pnpm db:sync-to-primary --dry-run
   ```
   Perhatikan:
   - Total row yang akan ditarik.
   - Apakah ada tabel `upsert` dengan `deltaRows < 0` (seperti `packages` atau `sessions`). Bila ada row lama di lokal yang memang tidak ingin dibangkitkan lagi di Neon, bersihkan dari lokal terlebih dahulu sebelum step 4.

4. **Jalankan sinkronisasi live Local → Neon:**
   ```bash
   pnpm db:sync-to-primary
   ```
   *(Jika `request_logs` sangat besar dan ingin mendahulukan data transaksi/saldo dulu, bisa jalankan `pnpm db:sync-to-primary --skip-logs`, lalu lanjutkan `pnpm db:sync-to-primary` penuh setelahnya.)*
   Saat diminta konfirmasi, tinjau target source/destination lalu ketik `yes`.

5. **Jalankan `--force-full` bila masih ada gap historis pada tabel append:**
   Jika post-sync parity masih menunjukkan selisih pada `credit_ledger`, `payment_events`, `usage_records`, `request_logs`, atau `admin_audit_log` (karena ada gap sebelum `max(created_at)` di Neon), jalankan:
   ```bash
   pnpm db:sync-to-primary --force-full
   ```

6. **Validasi parity akhir:**
   ```bash
   pnpm db:parity
   ```
   Pastikan bagian `Financial & Auth Integrity` menunjukkan `delta=0` untuk Total Credits Balance, Paid Payments, Credit Ledger Entries, dan Active API Keys, serta verdict sudah `EXACT MATCH` atau `CRITICAL MATCH`.

7. **Aktifkan kembali Neon Primary di `.env` & nyalakan API:**
   Ubah `.env` / `.env.production`:
   ```env
   DB_FORCE_FALLBACK=false
   ```
   Lalu nyalakan ulang proses API. Cek log startup API harus kembali ke mode normal:
   ```text
   [db-sync] startup primary=ep-...neon.tech fallback=127.0.0.1:5432 activeTarget=primary failover=on syncOnWrite=on debounceMs=1500 periodicIntervalMs=600000 syncOnBoot=on
   [db-sync] startup check primary=ONLINE fallback=ONLINE permissions=ok migrations=match parity=...
   ```

---

## Section 3 — Troubleshooting & Aturan Larangan

| Situasi / Error | Penyebab & Cara Mengatasi |
|---|---|
| Jangan restart API ke `DB_FORCE_FALLBACK=false` sebelum `db:sync-to-primary` selesai | `runStartupSelfCheck` & `runPeriodicFallbackSync` otomatis menjalankan `syncPrimaryToFallback`, sehingga Neon yang datanya tertinggal akan menimpa data baru di Postgres lokal. |
| `[23505] duplicate key value violates unique constraint "..."` saat `sync-to-primary` | Ada dua row berbeda `id` (PK) antara lokal dan Neon yang memiliki nilai kolom `UNIQUE` sama (mis. `packages.name`, `users.email`, `redeem_codes.code`). Selesaikan duplikat di Postgres lokal, lalu jalankan ulang `pnpm db:sync-to-primary` (aman diulang karena idempotent). |
| `Live sync in non-interactive/--json mode requires --yes` | Menjalankan live write tanpa TTY interaktif atau memakai `--json` tanpa `--yes`. Gunakan `--dry-run` untuk simulasi atau tambahkan `--yes` jika yakin menulis ke Neon. |
| `Row counts & balances already match (EXACT MATCH)` padahal ada perubahan isi kolom | `checkDatabaseParity` membandingkan jumlah row & saldo `balances`, bukan isi kolom non-saldo (mis. revokasi `api_keys` atau update profil `users`), serta mengecualikan `sessions` dan `job_leases`. Gunakan `pnpm db:sync-to-primary --force-full` untuk memaksa upsert seluruh row. |
| `Unknown option '...'` | `cli-sync-to-primary.ts` memakai `parseArgs` dengan `strict: true` agar typo flag (mis. `--dryrun`) tidak pernah salah mengeksekusi mode live. Cek ejaan flag dengan `pnpm db:sync-to-primary -- --help`. |

---

## Section 4 — Mirror replication + switch-to-cold (DB_SYNC_ENGINE=replication)

- **Mirror (Neon aktif → lokal):** logical replication bawaan Postgres. Perubahan sampai ke lokal dalam hitungan detik. API tidak menyalin data, hanya memeriksa kesehatan mirror.
- **Pindah bulanan (lokal → Neon cold):** `pnpm db:switch-to-cold` menyalin lokal ke Neon cold, memverifikasi isinya, lalu mengarahkan mirror ke Neon cold.
- Dari 26 tabel, 22 di-mirror dan disalin. `request_logs`, `sessions`, `verifications`, dan `job_leases` tidak. Keempatnya dikosongkan di database tujuan saat pindah, dan di lokal saat bootstrap.
- Setelah pindah, semua user harus login ulang di web (API key tetap berlaku). Riwayat `request_logs` mulai dari nol di database baru. Log lama hanya ada di Neon sebelumnya (sampai dipakai lagi) dan di backup.

### 4.1 H0 — Aktifkan logical replication

1. **Neon A (aktif):** Settings → Postgres → Logical replication → Enable. Lakukan di jam sepi. **Compute akan restart (koneksi putus) dan pengaturan ini tidak bisa dibatalkan.** Bila opsinya tidak ada di Free plan, berhenti: cara di Section 4 tidak bisa dipakai.
2. **Neon B (cold):** lakukan hal yang sama (tidak ada traffic, jadi boleh kapan saja).
3. Di SQL Editor **masing-masing** project, hasil perintah ini harus `logical`:
   ```sql
   SHOW wal_level;
   ```
4. Postgres lokal (HP) harus versi 13 atau lebih baru. Connection string subscription tetap membawa `channel_binding`, yang baru diterima libpq sejak versi 13.

### 4.2 H1 — Database tes (Postgres native di WSL)

Diperlukan sebelum menjalankan `pnpm --filter @morphic/api test`.

1. Nyalakan cluster. `pg_lsclusters` harus menampilkan `online`:
   ```bash
   sudo pg_ctlcluster 16 main start
   pg_lsclusters
   ```
2. Aktifkan logical WAL, lalu pastikan hasilnya `logical`:
   ```bash
   sudo -u postgres psql -c "ALTER SYSTEM SET wal_level = logical;"
   sudo pg_ctlcluster 16 main restart
   sudo -u postgres psql -c "SHOW wal_level;"
   ```
3. Role tes `morphic` (password sesuai `.env.test`) harus ada dan **superuser**, karena tes membuat subscription:
   ```bash
   sudo -u postgres psql -c "ALTER ROLE morphic SUPERUSER;"
   ```
4. Database berikut harus ada:
   - `morphic_test`
   - `morphic_a_test`, `morphic_local_test`, `morphic_b_test`
   - `morphic_mirror_a_test`, `morphic_mirror_local_test`, `morphic_mirror_b_test` (dipakai tes mirror; bila tidak ada, tes mirror di-skip)

   Buat yang belum ada:
   ```bash
   sudo -u postgres psql -c "CREATE DATABASE <nama> OWNER morphic"
   ```
5. Migrasi setiap database di atas:
   ```bash
   DATABASE_URL="postgresql://morphic:<password>@localhost:5432/<nama>" pnpm db:migrate
   ```
   `drizzle/0005_sweet_api_key_encrypted.sql` dan `drizzle/0006_drop_api_key_encrypted.sql` tidak ada di journal Drizzle, jadi tidak pernah dijalankan.
6. **Setiap kali WSL restart**, ulangi `sudo pg_ctlcluster 16 main start` sebelum menjalankan tes (WSL di sini berjalan tanpa systemd).

### 4.3 H2 — Setup lokal (HP), sekali saja

1. Backup database lokal dan lulus uji restore (0.4). **Bootstrap mengosongkan lokal, termasuk `request_logs` lama.**

   **Versi `pg_dump` dan `pg_restore` tidak boleh lebih lama dari server.** Bila server Postgres-nya lebih baru dari klien (misalnya server 18.7 di Termux dan `pg_dump` 15.18 di Debian), `pg_dump` berhenti dengan `aborting because of server version mismatch`. Jalankan backup dan uji restore dengan klien yang versinya sama atau lebih baru dari server (di Termux, biasanya dari shell Termux sendiri), atau pasang klien yang sesuai. Cek dengan `pg_dump --version` dan `psql -h 127.0.0.1 -d postgres -Atc "select version()"`.

   Di Debian 12, repo bawaan hanya punya klien 15. Klien 18 tersedia dari repo resmi PostgreSQL (PGDG). Dengan cara ini, semua perintah bisa dijalankan dari shell Debian, termasuk saat server Postgres-nya berjalan di Termux:
   ```bash
   install -d /usr/share/postgresql-common/pgdg
   curl -fsS -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
   echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list
   apt-get update && apt-get install -y postgresql-client-18
   ```
   Cara ini berhasil di Debian 12 arm64 (proot di Termux), dengan klien 18.7.

   Catatan uji restore:
   - `morphic_app` tidak punya hak `CREATEDB`. Buat database uji sebagai superuser (`createdb -h 127.0.0.1 -U <superuser> -O morphic_app morphic_restore_test`), lalu restore sebagai `morphic_app`.
   - Jalankan `pnpm db:parity --deep` dari folder repo, bukan dari folder backup. Perintah ini membandingkan `DATABASE_URL` (diisi URL database uji) dengan `DATABASE_URL_FALLBACK` dari `.env`. Tabel `request_logs` dan `sessions` tidak ikut dibandingkan.
   - gpg gagal dengan `Invalid passphrase` bila passphrase kosong. Ulangi, dan isi passphrase.
2. Migrasi database lokal sebagai owner:
   ```bash
   DATABASE_URL='<URL owner lokal>' pnpm db:migrate
   ```
3. Sebagai superuser lokal, beri role aplikasi akses ke tabel milik owner tersebut, untuk tabel yang sudah ada dan tabel dari migrasi berikutnya:
   ```sql
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO morphic_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE <role owner yang dipakai db:migrate> IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO morphic_app;
   ```
   Tanpa ini, `pnpm db:mirror-verify` dan `pnpm db:switch-to-cold` (membaca lokal sebagai `morphic_app`) gagal dengan `42501 permission denied`.

   **Langkah 3 dilewati bila `morphic_app` sendiri pemilik tabel**, yaitu bila migrasi selalu dijalankan sebagai `morphic_app`. Cek dengan `SELECT tableowner, count(*) FROM pg_tables WHERE schemaname = 'public' GROUP BY 1;`. Migrasi berikutnya juga harus dijalankan sebagai `morphic_app`. Bila dijalankan role lain, `GRANT` ini diperlukan.
4. Tambahkan `DATABASE_URL_FALLBACK_ADMIN=<URL superuser lokal>` **hanya** di `.env` HP. Jangan pernah di Vercel.

   URL ini harus menunjuk ke database lokal yang sama dengan `DATABASE_URL_FALLBACK` (host, port, dan nama database sama), tetapi memakai role superuser. Role ini hanya dipakai CLI mirror untuk membuat dan menghapus subscription. Jangan dipakai API.

   **Bila Postgres lokal berjalan di Termux (Android):**
   - Superuser-nya bukan `postgres`, melainkan user Termux (bentuknya `u0_aXXX`). Cek dengan `psql -h 127.0.0.1 -d postgres -c "select current_user"`.
   - Bentuk URL, dengan asumsi login superuser lokal tanpa password (trust, hanya loopback). Cocokkan dengan pengaturan Anda:
     ```env
     DATABASE_URL_FALLBACK_ADMIN=postgresql://u0_aXXX@127.0.0.1:5432/morphic?sslmode=disable
     ```
   - `wal_level=replica` di lokal sudah cukup, karena `logical` hanya wajib di sisi Neon.
   - Android bisa menghentikan Termux di latar belakang. Bila Postgres berhenti, replikasi ikut berhenti dan Neon menahan WAL. Cegah dengan `termux-wake-lock` dan pengecualian optimasi baterai untuk Termux. Cara ini belum diuji di sini.
5. Migrasi kedua project Neon:
   ```bash
   pnpm db:migrate                               # Neon aktif
   DATABASE_URL='<Neon satunya>' pnpm db:migrate
   ```
   Bila gagal, lihat "Bila `pnpm db:migrate` gagal" di 4.8.

   **Beri tanda kutip tunggal pada URL, dan awali baris dengan spasi.** URL Neon berisi `&channel_binding=require`. Tanpa tanda kutip, bash membaca `&` sebagai "jalankan di background". Akibatnya `db:migrate` berjalan dengan `DATABASE_URL` dari `.env` (Neon aktif), dan Neon satunya tidak tersentuh. Cek bahwa log menampilkan host yang dimaksud (`Applying migrations to <host> ...`). Spasi di awal baris mencegah URL berpassword masuk ke history bash, bila `HISTCONTROL` berisi `ignorespace`. Bila password terlanjur masuk ke history, ganti password role itu di Neon.

   Bila sebuah tabel sudah ada tetapi migrasinya belum tercatat, `db:migrate` menampilkan NOTICE `relation "..." already exists, skipping` lalu mencatat migrasi itu. Ini terjadi pada `dsar_requests` di Neon cold.

### 4.4 H3 — Bootstrap pertama

1. Stop API.
2. Jalankan dry-run, lalu bootstrap:
   ```bash
   pnpm db:mirror-bootstrap -- --dry-run
   pnpm db:mirror-bootstrap
   ```
3. Hasil verifikasi harus `Verdict: MATCH`:
   ```bash
   pnpm db:mirror-verify
   ```

**Yang hilang dari lokal saat bootstrap.** Bootstrap mengosongkan ke-26 tabel lalu menyalin ulang 22 tabel dari Neon aktif:
- `request_logs`, `sessions`, `verifications` dan `job_leases` menjadi kosong di lokal.
- Baris yang hanya ada di lokal juga hilang. Sync `legacy` hanya upsert, jadi baris yang sudah dihapus di Neon (misalnya model, paket, atau API key) tetap tertinggal di lokal. Log sync `legacy` menandainya sebagai `drifted=[tabel:Δ-N]`: Δ adalah jumlah di Neon dikurangi jumlah di lokal, jadi angka negatif berarti lokal lebih banyak.
- Penjaga "lokal lebih baru" di bootstrap hanya memeriksa `users`, `credit_ledger` dan `usage_records`. Sebelum bootstrap, pastikan baris yang hanya ada di lokal memang boleh hilang. Isinya tetap ada di backup H2.
- Selisih presisi timestamp (lokal `.294`, Neon `.294911`) berasal dari sync `legacy` dan tidak perlu dikhawatirkan. Bootstrap merapikannya.

**Bila koneksi Node ke Neon timeout (`ETIMEDOUT`, IPv6 `ENETUNREACH`).** Bootstrap memakai endpoint direct Neon (tanpa `-pooler`). Node 24 hanya memberi 250 ms untuk tiap alamat IP, dan dari HP ke us-east-2 batas ini bisa terlewati. Naikkan batasnya dengan variabel environment:
```bash
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=3000 pnpm db:mirror-bootstrap
```
Bootstrap pertama berjalan dengan pengaturan ini. Subscription-nya sendiri memakai libpq dari Postgres, jadi tidak terkena batas ini.

Bootstrap meminta Anda mengetik host lokal (`127.0.0.1`) sebagai konfirmasi.

### 4.5 H4 — Nyalakan engine replication

1. Pastikan alert ops Telegram masih masuk, karena health check mirror hanya melapor lewat Telegram. Cari alert terbaru di chat, atau tanyakan ke maintainer cara memicu alert uji.
2. Di `.env` HP, set nilai berikut dan biarkan `DB_SYNC_INTERVAL_MS=600000`:
   ```env
   DB_SYNC_ENGINE=replication
   DB_FAILOVER_ENABLED=false
   ```
3. **Bangun ulang API sebelum start.** Bila API dijalankan dari hasil build (`pnpm --filter @morphic/api start` memakai `dist/index.js`), `git pull` saja tidak mengubah kode yang berjalan:
   ```bash
   pnpm --filter @morphic/api build
   ```
   Cek bahwa `apps/api/dist/index.js` berwaktu baru. Build menjalankan `tsc --noEmit` lalu `tsup`, dan di perangkat dengan memori kecil bisa lambat atau gagal.
4. Start API. Log harus menampilkan kedua baris ini:
   ```text
   [db-sync] startup ... engine=replication
   [db-sync] ok kind=replication trigger=boot
   ```
5. Buat satu pembayaran uji kecil. Dalam beberapa detik, baris payment harus ada di lokal. Cek dengan `pnpm db:mirror-verify` saat situs sepi, atau cari barisnya berdasarkan ID.

Catatan H4:
- Setelah bootstrap, log startup menampilkan `parity=CRITICAL driftedTables=4`. `CRITICAL` berarti tabel keuangan dan katalog cocok, tetapi ada tabel operasional yang berbeda. Kemungkinan besar keempat tabel itu adalah tabel yang tidak di-mirror (lihat H3). Ini belum dicek per tabel.
- Saat pembayaran masuk, log menampilkan `[db-sync] skip kind=targeted reason=replication-engine`. Itu benar: data dibawa replikasi, bukan sync.
- Jalankan API di tmux atau dengan process manager. Bila API berjalan di foreground sesi SSH, API ikut mati saat SSH putus.

#### Rollback ke `legacy`

> [!WARNING]
> **Jangan hanya mengganti `DB_SYNC_ENGINE` lalu restart.** Selama subscription masih aktif, sync `legacy` dan replikasi sama-sama menulis ke lokal. Bila sync lebih dulu menyimpan sebuah baris, replikasi bisa gagal terus karena duplicate key. Dalam mode `legacy`, health check mirror tidak berjalan, jadi tidak ada alert mirror, sementara Neon bisa terus menahan WAL. Lepas subscription dulu.

Rollback bisa dilakukan kapan saja:

1. Stop API.
2. Masuk ke database lokal tempat subscription dibuat (contoh: `morphic`) dengan **superuser Postgres**, yaitu user di `DATABASE_URL_FALLBACK_ADMIN`:
   ```bash
   psql -h 127.0.0.1 -U <superuser> -d morphic
   ```
3. Lepas subscription, satu perintah demi satu perintah. Bila ada yang error, berhenti.
   ```sql
   ALTER SUBSCRIPTION morphic_mirror DISABLE;
   ALTER SUBSCRIPTION morphic_mirror SET (slot_name = NONE);
   DROP SUBSCRIPTION morphic_mirror;
   ```
4. Di SQL Editor **Neon aktif**, periksa slot yang tersisa:
   ```sql
   SELECT slot_name, active FROM pg_replication_slots WHERE slot_type = 'logical';
   ```
5. Bila `morphic_mirror` sudah `active = false`, hapus. Bila masih `true`, tunggu sebentar lalu periksa lagi.
   ```sql
   SELECT pg_drop_replication_slot('morphic_mirror');
   ```
   Bila copy awal pernah terputus, bisa ada juga slot bernama `pg_<angka>_sync_<angka>_<angka>`. Hapus dengan cara yang sama, hanya bila `active = false`.
6. Di `.env` HP set `DB_SYNC_ENGINE=legacy`, lalu start API. Log startup harus menampilkan `engine=legacy`.

Untuk kembali ke `replication`: stop API, jalankan `pnpm db:mirror-bootstrap` (mengosongkan lokal), lalu ulangi H4.

### 4.6 H5 — Ukuran compute Neon dan kapan pindah

1. Di kedua project Neon, kunci ukuran compute di **0.25 CU** (tanpa autoscaling). Neon menyala 24/7 (job 60 detik ditambah subscriber replication), jadi tiap project memakai 6 CU-hour per hari dan cukup untuk 100 ÷ 6 ≈ **16,7 hari**.
2. Pastikan di console bahwa kuota kedua project reset pada **hari yang sama** (organization / billing period yang sama).
3. **Jendela waktu pindahnya sempit.** Bulan 31 hari butuh 186 CU-hour dari 200 yang tersedia. Project kedua harus bertahan dari hari pindah sampai reset. Karena itu, saat pindah, project aktif harus sudah memakai **minimal 86 CU-hour** dan masih di bawah 100 (di angka 100 ia mati lebih dulu).
   - Pindah saat project aktif menunjukkan pemakaian **88 sampai 96 CU-hour** (sekitar hari ke-15 sampai 16). Mulai hari ke-13, cek pemakaian di console setiap hari.
   - Pindah terlalu awal (misalnya di 80 CU-hour) membuat project kedua habis **sebelum** reset, sehingga keduanya ter-suspend.
4. Opsional, sebagai cadangan: siapkan project Neon gratis **ketiga** yang sudah dimigrasi (Free plan mengizinkan sampai 100 project). Total kuota menjadi 300 CU-hour per bulan, sehingga jendela waktunya jauh lebih longgar. Pakai langkah `db:switch-to-cold` yang sama.

### 4.7 Pindah bulanan (Neon aktif → lokal → Neon cold)

#### Penjelasan singkat

Ada tiga database:

```text
 Neon A (aktif)  ──replikasi real-time──▶  Lokal (Postgres di HP / Termux)
 Neon B (cold)      tidur, menunggu giliran
```

- **Neon aktif**: dipakai web (Vercel) dan API.
- **Lokal**: salinan (mirror) Neon aktif. Setiap perubahan di Neon aktif sampai di lokal dalam hitungan detik.
- **Neon cold**: project Neon kedua. Tidak dipakai sampai hari pindah.

Kuota gratis satu project Neon tidak cukup untuk sebulan, jadi di tengah bulan (lihat 4.6) backend pindah ke Neon cold. `db:switch-to-cold` menyalin data **dari lokal** ke Neon cold, lalu mengarahkan mirror lokal ke Neon cold. Setelah itu, URL di HP dan Vercel ditukar.

```text
Sebelum:  Neon A (aktif) ──▶ Lokal          Neon B (cold)
Sesudah:  Neon A (cold)        Lokal ◀── Neon B (aktif)
```

Bulan berikutnya, perannya bertukar lagi.

**Hal yang wajib diingat:**
1. **URL selalu diberi tanda kutip tunggal** (`DATABASE_URL='postgresql://...&channel_binding=require'`). Tanpa tanda kutip, bash memotong perintah di `&` dan perintahnya jalan ke database yang salah.
2. **Awali baris yang berisi password dengan spasi**, supaya tidak tersimpan di history bash.
3. Bila satu langkah gagal, **berhenti**. Jangan lompat ke langkah berikutnya.
4. Jalankan API di tmux (misalnya `tmux new -s api`), dan jalankan perintah lain di window atau sesi SSH lain.
5. Jangan start API dengan `DB_SYNC_ENGINE=legacy` selama mirror aktif.
6. Semua perintah `pnpm` dijalankan dari folder repo.

**Ringkasan hari pindah.** Rinciannya ada di M1–M7 di bawah. Situs dalam maintenance dari M2 sampai M7; lamanya belum pernah diukur.

| Langkah | Yang dilakukan | Hasil yang harus terlihat |
|---|---|---|
| M1 (sehari sebelumnya) | `DATABASE_URL_COLD` di `.env` HP, lalu `pnpm db:switch-to-cold -- --prepare` | Selesai tanpa error. Situs tetap live |
| M2 | Vercel: `MAINTENANCE_MODE=true`, lalu redeploy | Situs membalas 503 |
| M3 | Stop API (Ctrl+C di tmux `api`) | API berhenti |
| M4 | `pnpm db:switch-to-cold -- --dry-run`, lalu `pnpm db:switch-to-cold` | Tercetak `NEXT (manual):` |
| M5 | Tukar URL di HP dan Vercel | Maintenance masih aktif |
| M6 | Start API, lalu `pnpm db:mirror-verify` | Log menampilkan `ok kind=replication`, lalu `Verdict: MATCH` |
| M7 | Matikan maintenance, lalu uji login, saldo, satu request API, dan satu checkout | Semua berhasil |

**Istilah:**
- **Subscription**: "langganan" di Postgres lokal yang menarik perubahan dari Neon. Namanya `morphic_mirror`.
- **Slot**: penanda di Neon yang mengingat sampai mana lokal sudah membaca. Bila lokal mati lama, Neon terus menyimpan perubahan (WAL) untuk lokal, sehingga storage naik.
- **CU-hour**: satuan kuota compute Neon. Compute 0.25 CU yang menyala 24 jam memakai 6 CU-hour.

#### Langkah lengkap

- **M1 (sehari sebelumnya, situs tetap live):**
  1. Tambahkan `DATABASE_URL_COLD=<cold>` **hanya** di `.env` HP.
  2. Siapkan Neon cold:
     ```bash
     pnpm db:switch-to-cold -- --prepare
     ```
  3. Opsional, untuk memperpendek downtime: build deployment Vercel dengan `DATABASE_URL=<cold>` dan maintenance mati, tetapi **jangan** pasang ke domain dulu. Di M5, promote deployment ini sebagai pengganti redeploy. Coba sekali sebelum mengandalkannya.
- **M2:** di Vercel set `MAINTENANCE_MODE=true`, redeploy, pastikan situs membalas 503. Jangan membuat refund sampai M7 selesai.
- **M3:** stop API.
- **M4:** jalankan dry-run, lalu pindah:
  ```bash
  pnpm db:switch-to-cold -- --dry-run
  pnpm db:switch-to-cold
  ```
  Dry-run benar-benar meng-COPY ke-22 tabel ke cold lalu rollback, sehingga cold menerima data dua kali di WAL/history. Tidak masalah selama database masih kecil. Bila ukuran database mendekati setengah batas storage project Neon, lewati dry-run di langkah ini.

  > [!WARNING]
  > **Bila pindah (tanpa `--dry-run`) gagal, jangan anggap cold tidak berubah.** Ada kasus yang diketahui: data sudah ter-commit di cold, tetapi perintahnya melaporkan error dan laporan audit berstatus `failed`. Output tidak menunjukkan apakah error terjadi sebelum atau sesudah commit.
  >
  > 1. Biarkan maintenance aktif, API mati, dan **URL jangan diubah**.
  > 2. Perbaiki penyebabnya (misalnya koneksi ke Postgres lokal).
  > 3. Jalankan lagi `pnpm db:switch-to-cold`. Perintah ini mengosongkan cold sebelum menyalin ulang.
  >
  > Lanjut ke M5 hanya setelah `NEXT (manual)` tercetak. Bila batal pindah, ikuti "Rollback sebelum M6" di bawah, karena subscription lokal mungkin sudah terlepas.
- **M5:** tukar URL:
  - HP: `DATABASE_URL=<cold>`, `DATABASE_URL_COLD=<aktif lama>`
  - Vercel: `DATABASE_URL=<cold>` (redeploy atau promote)
- **M6:** start API, cari `ok kind=replication` di log, lalu verifikasi. Hasilnya harus `MATCH`:
  ```bash
  pnpm db:mirror-verify
  ```
- **M7:** matikan maintenance. Uji login, saldo, satu request API, dan satu checkout kecil. Cek PayPal/Duitku untuk webhook dan refund yang terkirim selama maintenance.

**Rollback sebelum M6:**
1. Kembalikan URL lama di HP dan Vercel.
2. Jalankan `pnpm db:mirror-bootstrap`. Saat itu mirror masih mengarah ke cold; bootstrap mengosongkan lokal dan membangun ulang mirror dari database aktif.
3. Start API.
4. Matikan maintenance.

Database cold hanya berisi salinan, jadi boleh dibiarkan.

`db:switch-to-cold` sudah memakai batas waktu koneksi 3 detik sendiri. Untuk `db:mirror-bootstrap` dan `db:mirror-verify`, bila koneksi ke Neon timeout, pakai `NODE_OPTIONS` seperti di H3.

### 4.8 Migrasi mulai sekarang

Perubahan skema **tidak** ikut direplikasi. Lokal harus selalu bisa menerima setiap kolom yang dikirim Neon, jadi urutannya tergantung jenis perubahan:

| Perubahan | Urutan migrasi |
|---|---|
| **Menambah** tabel atau kolom | **Lokal dulu**, lalu Neon aktif, lalu Neon cold |
| **Menghapus** kolom atau tabel | **Neon aktif dulu**, lalu lokal, lalu Neon cold. Bila lokal menghapus kolom lebih dulu, Neon tetap mengirimnya dan replikasi berhenti |

Bila lokal dimigrasi sebagai owner, default privileges dari H2 sudah memberi `morphic_app` akses ke tabel baru. Bila migrasi dijalankan role lain, ulangi `GRANT` dari H2.

**Tabel baru** wajib punya primary key dan wajib ditambahkan ke `SYNC_PLAN` (bila tidak, `unknown-table` memblokir perintah mirror). Untuk me-mirror tabel baru **tanpa** menyalin ulang semuanya (salin ulang memakan egress Neon dari batas 5 GB per bulan):

1. Migrasi lokal, lalu Neon aktif.
2. Di Neon aktif:
   ```sql
   ALTER PUBLICATION morphic_mirror ADD TABLE public.<tabel_baru>;
   ```
3. Di lokal, sebagai superuser (hanya tabel baru yang disalin):
   ```sql
   ALTER SUBSCRIPTION morphic_mirror REFRESH PUBLICATION;
   ```
4. Jalankan `pnpm db:mirror-verify` saat situs sepi.

Publication di Neon cold diperbarui otomatis oleh `pnpm db:switch-to-cold -- --prepare` berikutnya.

#### Bila `pnpm db:migrate` gagal

`db:migrate` meneruskan URL ke driver postgres-js apa adanya, termasuk `channel_binding=require` bila ada. Bila error-nya menyebut `channel_binding` atau parameter yang tidak dikenal, jalankan ulang **perintah itu saja** dengan URL yang:

- tanpa `&channel_binding=require`, dan
- memakai `sslmode=verify-full` sebagai ganti `sslmode=require` (rekomendasi Neon bila channel binding tidak dipakai).

```bash
DATABASE_URL='<URL Neon yang sudah diubah>' pnpm db:migrate
```

`.env` tidak perlu diubah, karena variabel dari shell tidak ditimpa isi `.env`. Jangan mengubah `cli-migrate.ts` untuk masalah ini.

### 4.9 Variabel environment

| Variabel | Lokasi | Default | Fungsi |
|---|---|---|---|
| `DB_SYNC_ENGINE` | HP | `legacy` | `replication` mematikan job sync lama dan menyalakan health check mirror |
| `DB_FAILOVER_ENABLED` | HP | aktif bila fallback diset | Wajib `false` bila `replication` (satu write ke lokal merusak replikasi) |
| `DATABASE_URL_FALLBACK_ADMIN` | hanya `.env` HP | tidak diset | URL superuser lokal, hanya dipakai CLI mirror |
| `DATABASE_URL_COLD` | hanya `.env` HP | tidak diset | Tujuan `db:switch-to-cold`. Jangan pernah di Vercel |
| `DB_SYNC_INTERVAL_MS` | HP | `600000` | Tidak berubah; sekarang mengatur interval health check mirror |

### 4.10 Alasan BLOCKED dan kegagalan

Health check API menulis `[db-sync] BLOCKED reason=...` atau `[db-sync] FAIL kind=replication` di log. CLI mirror menulis `[db-mirror] blocked reason=...`.

| Alasan / pesan | Arti | Solusi |
|---|---|---|
| `no-subscriber` | Neon aktif tidak punya slot `morphic_mirror` | `pnpm db:mirror-bootstrap` |
| `FAIL kind=replication` "subscriber disconnected" | Lokal tidak terhubung (HP offline, Postgres mati, error saat apply) | Cek log Postgres lokal. Bila offline lebih dari ±40 jam, bootstrap |
| `FAIL kind=replication` "replication stalled" | Ada WAL yang menunggu tetapi posisi terkonfirmasi tidak bergerak di antara dua pemeriksaan: apply worker di lokal terus gagal | Cek error apply di log Postgres lokal (sering duplicate key atau skema tidak cocok). Perbaiki, atau bootstrap |
| `FAIL kind=replication` "slot has no confirmed position" | Slot ada tetapi belum pernah menerima konfirmasi | Pastikan subscription lokal enabled. Bila tetap begini, bootstrap |
| `FAIL kind=replication` "replication lag … exceeds" | Lokal berhenti menerapkan perubahan (sering karena skema tidak cocok). Neon menyimpan WAL, yang tumbuh menuju batas storage | Cek error apply di log Postgres lokal, perbaiki urutan skema (4.8). Bila tidak bisa diperbaiki, bootstrap |
| `wal-level-not-logical` | Logical replication belum aktif di Neon tersebut | Aktifkan di console Neon (H0) |
| `slot-in-use` | Mencoba menghapus slot yang masih dipakai subscriber | Jalankan langkah detach dulu. Jangan pernah hapus slot secara manual |
| `initial-sync-timeout` | Copy awal bootstrap tidak selesai dalam 10 menit | Cek log Postgres lokal, lalu bootstrap lagi |
| `unknown-table` / `missing-table` | Skema berbeda dari `SYNC_PLAN` | Migrasi; tambahkan tabel baru ke `SYNC_PLAN` |
| `migration-mismatch` | Migrasi sumber dan tujuan berbeda | `pnpm db:migrate` di sisi yang tertinggal |
| `clone-verify-failed` | Hash tidak cocok setelah COPY; sudah di-rollback | Laporkan; jangan pindah |
| `postgres-too-old` | Postgres lokal lebih lama dari versi 13 | Upgrade Postgres lokal |
