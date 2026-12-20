/* =========================================================
   KUOTA PUBLISH INSTAGRAM.

   Meta tidak konsisten soal angkanya, di satu halaman yang sama:
     • panduan Content Publishing, bagian "Rate Limit"      → 100 post / 24 jam
     • panduan yang sama, bagian carousel, ~50 baris di bawahnya → 50
     • referensi content_publishing_limit (quota_total)     → "currently 50"

   Yang dipakai enforcement adalah 50. Bukti dari akun ini sendiri (16 Nov 2026):
   quota_usage 50 dan quota_total 100, lalu media_publish ditolak 9/2207042 pada
   post ke-51 — pola yang sama dilaporkan developer lain sepanjang 2026.

   Karena itu plafon efektif = min(quota_total, 50). Kalau Meta benar-benar
   menaikkan plafon akun ini, angka 50 tetap dipakai: gagal ke arah aman
   (berhenti lebih awal) alih-alih menabrak limit dan membakar panggilan API.
========================================================= */
export const EFFECTIVE_PUBLISH_CEILING = 50;

/** Jumlah slot kuota API resmi terakhir yang dikunci khusus untuk carousel. */
export const DEFAULT_CAROUSEL_RESERVE = 20;

/** Grace period di Zona Kuning sebelum single post dialihkan ke waiting_manual
 *  (mencegah osilasi akibat kuota bergulir 24 jam). */
export const SINGLE_POST_GRACE_MS = 15 * 60 * 1000;

/** Batas umur antrean single post di Zona Hijau agar naik prioritas setara
 *  carousel (anti-starvation). */
export const ANTI_STARVATION_MS = 30 * 60 * 1000;

/** Jendela kuota bergulir 24 jam, bukan reset tengah malam. */
const QUOTA_WINDOW_MS = 86_400_000;

export type PublishZone = 'green' | 'yellow' | 'red';

export type PublishRoute =
  | 'publish_api'
  | 'wait_grace_period'
  | 'route_waiting_manual'
  | 'stop_quota_exhausted';

export interface QuotaInfo {
  /** post yang sudah terbit dalam jendela berjalan (dari API) */
  usage: number;
  /** plafon yang benar-benar dipakai worker */
  total: number;
  /** sisa post yang boleh diterbitkan sekarang */
  remaining: number;
}

/** Baca balasan GET /<IG_ID>/content_publishing_limit?fields=quota_usage,config.
 *  Bentuk yang tidak dikenal → null, dan pemanggil lanjut saja (fail-open):
 *  lebih baik mencoba publish daripada berhenti karena parsing gagal. */
export function parsePublishingLimit(payload: unknown): QuotaInfo | null {
  const data = (payload as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(data) || data.length === 0) return null;

  const first = data[0] as { quota_usage?: unknown; config?: { quota_total?: unknown } };
  const usage = first?.quota_usage;
  const reported = first?.config?.quota_total;
  if (typeof usage !== 'number' || typeof reported !== 'number') return null;

  const total = Math.min(reported, EFFECTIVE_PUBLISH_CEILING);
  return { usage, total, remaining: Math.max(0, total - usage) };
}

/** Kapan satu slot kuota bebas lagi, dihitung dari data kita sendiri.
 *
 *  Kuota bergulir: slot yang dipakai `ceiling` publish terakhir kembali 24 jam
 *  setelah publish tertua di antara mereka. `null` berarti belum mencapai
 *  plafon (tidak ada yang perlu ditunggu). */
export function nextFreeSlot(publishTimes: Date[], ceiling: number): Date | null {
  if (ceiling <= 0 || publishTimes.length < ceiling) return null;

  const asc = [...publishTimes].sort((a, b) => a.getTime() - b.getTime());
  const oldestInWindow = asc[asc.length - ceiling];
  return new Date(oldestInWindow.getTime() + QUOTA_WINDOW_MS);
}

/** Parse nilai env `CAROUSEL_RESERVE_QUOTA` secara murni.
 *  - Kosong / undefined / bukan integer bulat → `DEFAULT_CAROUSEL_RESERVE` (20).
 *  - Di luar `[0, EFFECTIVE_PUBLISH_CEILING]` → di-clamp ke rentang tersebut
 *    (`0` menonaktifkan cadangan, `50` mengunci seluruh plafon untuk carousel). */
export function parseReserveQuota(raw?: string): number {
  if (raw === undefined) return DEFAULT_CAROUSEL_RESERVE;
  const trimmed = raw.trim();
  if (trimmed === '' || !/^-?\d+$/.test(trimmed)) return DEFAULT_CAROUSEL_RESERVE;
  const parsed = Number.parseInt(trimmed, 10);
  return Math.min(Math.max(parsed, 0), EFFECTIVE_PUBLISH_CEILING);
}

/** Klasifikasikan sisa kuota ke 3 zona Smart Quota Reservation:
 *  - `null` (fail-open) atau `> reserve` → `'green'` (normal).
 *  - `1..reserve`                        → `'yellow'` (cadangan khusus carousel).
 *  - `<= 0`                              → `'red'` (kuota habis). */
export function quotaZone(
  remaining: number | null,
  reserve = DEFAULT_CAROUSEL_RESERVE,
): PublishZone {
  if (remaining === null) return 'green';
  if (remaining <= 0) return 'red';
  if (remaining <= reserve) return 'yellow';
  return 'green';
}

/** Tentukan jalur publish berdasarkan sisa kuota API resmi, jumlah slide, dan umur antrean:
 *  - remaining === null                → fail-open ke API resmi (konsisten dengan perilaku lama).
 *  - remaining <= 0                    → hentikan panggilan API agar tidak memicu flag anti-spam.
 *  - slideCount > 1                    → carousel selalu berhak memakai kuota, termasuk slot cadangan.
 *  - slideCount <= 1 & remaining <= reserve:
 *      - umur antrean < graceMs        → tahan sebentar di `rendered` (antisipasi slot 24 jam pulih).
 *      - umur antrean >= graceMs       → alihkan ke `waiting_manual`.
 *  - selain itu (Zona Hijau)           → publish otomatis via API resmi. */
export function decidePublishRoute(
  remaining: number | null,
  slideCount: number,
  queueAgeMs = 0,
  reserve = DEFAULT_CAROUSEL_RESERVE,
  graceMs = SINGLE_POST_GRACE_MS,
): PublishRoute {
  if (remaining === null) return 'publish_api';
  if (remaining <= 0) return 'stop_quota_exhausted';
  if (slideCount > 1) return 'publish_api';
  if (remaining <= reserve) {
    return queueAgeMs >= graceMs ? 'route_waiting_manual' : 'wait_grace_period';
  }
  return 'publish_api';
}
