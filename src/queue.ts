/* =========================================================
   ANTREAN `menfess` — klaim atomik, pengembalian job, dan sapuan row
   yang ditinggalkan run mati. Semua SQL antrean ada di file ini;
   `render-worker.ts` dan `publish.ts` hanya mengatur urutan pemanggilannya.

   Status perpindahan yang dilayani di sini (lihat ORCHESTRATION.md §2.1):
     render : queued     → rendering
     publish: rendered   → publishing   (WP3; sekarang masih queued → processing)
   Satu fungsi dipakai kedua jalur supaya aturan klaim, attempt, dan sapuan
   tidak pernah bercabang dua salinan.
========================================================= */
import type { Client } from 'pg';
import { log, summaryLine } from './log';
import { ANTI_STARVATION_MS, SINGLE_POST_GRACE_MS } from './quota';
import { staleClaimStatus } from './stale-claim';
import { slideCountOf } from './slide-plan';

/** Batas percobaan sebelum row dianggap gagal permanen. */
export const MAX_ATTEMPTS = 3;

/** Pesan internal saat single post dialihkan ke waiting_manual di Zona Kuning. */
export const YELLOW_ZONE_MANUAL_REASON =
  'Sisa kuota API resmi dicadangkan untuk carousel; dialihkan ke antrean manual admin.';

/** Ekspresi SQL defensif untuk mendeteksi carousel: dahulukan panjang array
 *  aktual `image_urls` lalu fallback ke `slide_count` dengan guard regex agar
 *  nilai kosong/corrupt tidak pernah memicu error cast integer PostgreSQL. */
export const IS_CAROUSEL_SQL = `COALESCE(
  CASE WHEN jsonb_typeof(custom_config->'image_urls') = 'array'
       THEN jsonb_array_length(custom_config->'image_urls') END,
  CASE WHEN (custom_config->>'slide_count') ~ '^\\d+$'
       THEN (custom_config->>'slide_count')::int END,
  1
) > 1`;

/** Mode pemilihan row saat klaim atomik:
 *  - `fifo`: urutan murni `coalesce(queued_at, created_at)` (dipakai render).
 *  - `carousel_priority`: Zona Hijau — carousel dulu + anti-starvation single post.
 *  - `carousel_only`: Zona Kuning — hanya klaim carousel agar slot cadangan terjaga. */
export type ClaimMode = 'fifo' | 'carousel_priority' | 'carousel_only';

export interface ClaimOptions {
  mode?: ClaimMode;
  antiStarvationMs?: number;
}

/** Status tempat job menunggu, yaitu tujuan saat job dikembalikan. */
export type RequeueTarget = 'queued' | 'rendered';

/** Status "sedang dipegang satu run"; row di sini tidak pernah diklaim run
 *  lain sampai run pemiliknya selesai atau disapu. */
export type InProgressStatus = 'processing' | 'rendering' | 'publishing';

/** Status akhir untuk row yang kehabisan attempt. */
export type ExhaustedStatus = 'failed' | 'waiting_manual';

/** Satu row antrean yang sudah diklaim run ini. */
export interface Job {
  id: string;
  submission_code: string;
  content: string;
  category: string;
  template: string;
  image_url: string | null;
  bg_preset: string | null;
  custom_config:
    | { decors?: string[]; from?: string; to?: string; slides?: string[]; slide_count?: number; image_urls?: string[]; slide_items?: unknown[] }
    | null;
  publish_attempts: number;
  queued_at?: Date | null;
  created_at?: Date;
  /** jumlah slide nyata, dihitung dari custom_config.slides (bukan slide_count) */
  slideCount?: number;
}

export interface RequeueOptions {
  /** Error sementara: job ditunda TANPA membakar attempt. */
  transient?: boolean;
  /** Status antrean yang dituju: `queued` untuk render, `rendered` untuk publish. */
  target: RequeueTarget;
}

/** Ambil satu row dari `from` secara atomik dan pindahkan ke `to`: dua worker
 *  tidak akan pernah mengambil row yang sama. Row yang sudah dicoba di run ini
 *  dikecualikan — requeue tidak mengubah `queued_at`, jadi tanpa itu row
 *  terdepan diklaim ulang terus sampai jatah run habis.
 *
 *  Urutan memakai `coalesce(queued_at, created_at)` supaya requeue admin
 *  (yang mengisi `queued_at = now()`) tidak menyerobot fess yang lebih baru,
 *  sementara row lama yang belum punya `queued_at` tetap urut `created_at`. */
export async function claimJob(
  db: Client,
  from: InProgressStatus | RequeueTarget,
  to: InProgressStatus,
  excludeIds: string[] = [],
  options: ClaimOptions = {},
): Promise<Job | null> {
  const { mode = 'fifo', antiStarvationMs = ANTI_STARVATION_MS } = options;
  const params: unknown[] = [from, to, excludeIds];
  let whereExtra = '';
  let orderBy = 'coalesce(queued_at, created_at) ASC';

  if (mode === 'carousel_only') {
    whereExtra = `AND (${IS_CAROUSEL_SQL})`;
  } else if (mode === 'carousel_priority') {
    params.push(antiStarvationMs);
    orderBy = `CASE
         WHEN (${IS_CAROUSEL_SQL}) THEN 0
         WHEN coalesce(queued_at, created_at) < now() - ($4::int * interval '1 millisecond') THEN 0
         ELSE 1
       END ASC,
       coalesce(queued_at, created_at) ASC`;
  }

  const { rows } = await db.query<Job>(
    `WITH next_job AS (
       SELECT id FROM menfess
       WHERE status = $1 AND NOT (id = ANY($3::uuid[]))
         ${whereExtra}
       ORDER BY ${orderBy}
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     UPDATE menfess SET status = $2, updated_at = now()
     FROM next_job WHERE menfess.id = next_job.id
     RETURNING menfess.id, menfess.submission_code, menfess.content,
               menfess.category, menfess.template, menfess.image_url,
               menfess.bg_preset, menfess.custom_config,
               menfess.publish_attempts, menfess.queued_at, menfess.created_at`,
    params,
  );
  const row = rows[0];
  // slideCount selalu dihitung ulang: slide_count tersimpan bisa basi, sedangkan
  // panjang array `slides` adalah kenyataan yang dirender.
  return row ? { ...row, slideCount: slideCountOf(row) } : null;
}

/** Kembalikan job ke status antrean `target`, atau tandai gagal bila
 *  attempt-nya habis. Error transient (throttle IG, CDN lambat) ditunda TANPA
 *  menaikkan attempt, supaya tidak jadi `failed` hanya karena gangguan
 *  sementara. `queued_at` sengaja tidak disentuh: TTL menunggu harus dihitung
 *  dari kapan item masuk antrean, bukan dari kapan ia gagal dirender. */
export async function requeueOrFail(
  db: Client,
  job: Job,
  errorMessage: string,
  { transient = false, target }: RequeueOptions,
): Promise<void> {
  const attempts = transient ? job.publish_attempts : job.publish_attempts + 1;
  const exhausted = !transient && attempts >= MAX_ATTEMPTS;
  const status = exhausted ? 'failed' : target;
  await db.query(
    `UPDATE menfess SET status = $1, publish_attempts = $2, last_error = $3, updated_at = now() WHERE id = $4`,
    [status, attempts, errorMessage.slice(0, 500), job.id],
  );
  log(
    `job ${job.submission_code} ${transient ? 'ditunda (error transien)' : `gagal (${attempts}/${MAX_ATTEMPTS})`} → ${status}:`,
    errorMessage,
  );
  summaryLine(`⚠️ ${job.submission_code} → ${status}\n  ${errorMessage.slice(0, 200)}`);
}

/** Sapu row `status` yang ditinggalkan run mati.
 *
 *  `claimJob` hanya mengambil status antrean, jadi row yang sudah diklaim
 *  tetapi run-nya berhenti di tengah (timeout workflow atau dibatalkan
 *  concurrency) akan tetap in-progress selamanya — tidak pernah diklaim lagi
 *  dan tidak pernah jadi gagal, sehingga tidak ada yang menyadarinya.
 *
 *  Ambangnya lebih panjang dari umur maksimum satu run, jadi sapuan tidak
 *  mungkin mencuri row dari run yang masih hidup. Row yang sudah kehabisan
 *  attempt ditandai `onExhausted` supaya antrean tidak livelock; sisanya
 *  dikembalikan ke `requeueTo`. Sapuan tidak memanggil API luar sama sekali.
 */
export async function sweepStaleClaims(
  db: Client,
  status: InProgressStatus,
  staleMs: number,
  onExhausted: ExhaustedStatus = 'failed',
  requeueTo: RequeueTarget = 'queued',
): Promise<void> {
  const { rows } = await db.query<{ id: string; submission_code: string; publish_attempts: number }>(
    `SELECT id, submission_code, publish_attempts FROM menfess
      WHERE status = $1 AND updated_at < now() - ($2::int * interval '1 millisecond')`,
    [status, staleMs],
  );
  if (rows.length === 0) return;

  log(`${rows.length} row nyangkut di '${status}' (run mati) — disapu.`);
  for (const row of rows) {
    const exhausted = staleClaimStatus(row.publish_attempts, MAX_ATTEMPTS) === 'failed';
    const next = exhausted ? onExhausted : requeueTo;
    await db.query(
      `UPDATE menfess SET status = $1, publish_attempts = publish_attempts + 1,
              last_error = $2, updated_at = now()
        WHERE id = $3`,
      [next, 'run sebelumnya mati saat job ini diproses', row.id],
    );
    log(`job ${row.submission_code} nyangkut → ${next}`);
    summaryLine(`♻️ ${row.submission_code} nyangkut di ${status} → ${next}`);
  }
}

/** Pindahkan satu job ke `waiting_manual` (CMS) tanpa membakar attempt.
 *  Dipakai saat kuota habis, overflow, atau gagal permanen 3x di publish. */
export async function markWaitingManual(
  db: Client,
  job: Job,
  reason: string,
): Promise<void> {
  await db.query(
    `UPDATE menfess SET status = 'waiting_manual', last_error = $1, updated_at = now() WHERE id = $2`,
    [reason.slice(0, 500), job.id],
  );
  log(`job ${job.submission_code} → waiting_manual:`, reason);
  summaryLine(`📬 ${job.submission_code} → waiting_manual\n  ${reason.slice(0, 200)}`);
}

/** Di Zona Kuning, alihkan single post `rendered` yang sudah melewati grace
 *  period ke `waiting_manual` tanpa membakar attempt agar 20 slot cadangan
 *  tetap eksklusif untuk carousel. */
export async function routeYellowZoneSinglesToManual(
  db: Client,
  graceMs = SINGLE_POST_GRACE_MS,
): Promise<Array<{ id: string; submission_code: string }>> {
  const { rows } = await db.query<{ id: string; submission_code: string }>(
    `UPDATE menfess
        SET status = 'waiting_manual',
            last_error = $1,
            updated_at = now()
      WHERE status = 'rendered'
        AND NOT (${IS_CAROUSEL_SQL})
        AND coalesce(queued_at, created_at) < now() - ($2::int * interval '1 millisecond')
     RETURNING id, submission_code`,
    [YELLOW_ZONE_MANUAL_REASON, graceMs],
  );
  if (rows.length > 0) {
    log(`${rows.length} single post di Zona Kuning melewati grace period → waiting_manual`);
    for (const row of rows) {
      summaryLine(`📬 ${row.submission_code} → waiting_manual (kuota dicadangkan untuk carousel)`);
    }
  }
  return rows;
}

/** Alihkan seluruh sisa `rendered` ke `waiting_manual` secara atomik (dipakai
 *  saat Zona Merah / error 2207042 agar tidak bergantung pada snapshot array). */
export async function routeAllRenderedToManual(
  db: Client,
  reason: string,
): Promise<Array<{ id: string; submission_code: string }>> {
  const { rows } = await db.query<{ id: string; submission_code: string }>(
    `UPDATE menfess
        SET status = 'waiting_manual',
            last_error = $1,
            updated_at = now()
      WHERE status = 'rendered'
     RETURNING id, submission_code`,
    [reason.slice(0, 500)],
  );
  if (rows.length > 0) {
    log(`${rows.length} sisa item rendered → waiting_manual (${reason})`);
    for (const row of rows) {
      summaryLine(`📬 ${row.submission_code} → waiting_manual\n  ${reason.slice(0, 200)}`);
    }
  }
  return rows;
}

/** Kembalikan job ke `rendered` tanpa membakar attempt maupun mengubah
 *  `queued_at` (dipakai saat single post mendadak masuk grace period Zona
 *  Kuning pada cek ulang kuota sebelum createContainer). */
export async function releaseToRendered(db: Client, job: Job): Promise<void> {
  await db.query(
    `UPDATE menfess SET status = 'rendered', updated_at = now() WHERE id = $1`,
    [job.id],
  );
  log(`job ${job.submission_code} ditahan di rendered (grace period Zona Kuning)`);
}
