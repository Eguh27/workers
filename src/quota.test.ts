import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePublishingLimit,
  nextFreeSlot,
  parseReserveQuota,
  quotaZone,
  decidePublishRoute,
  EFFECTIVE_PUBLISH_CEILING,
  DEFAULT_CAROUSEL_RESERVE,
  SINGLE_POST_GRACE_MS,
} from './quota';
import { IS_CAROUSEL_SQL } from './queue';

/* Balasan ASLI dari akun umpomenfess (16 Nov 2026). quota_total melaporkan 100,
   tetapi media_publish ditolak pada post ke-51. Plafon efektif harus 50. */
const REAL_RESPONSE = {
  data: [{ quota_usage: 50, config: { quota_total: 100, quota_duration: 86400 } }],
};

test('quota_total 100 dipangkas ke plafon efektif 50', () => {
  const q = parsePublishingLimit(REAL_RESPONSE);
  assert.ok(q);
  assert.equal(q.usage, 50);
  assert.equal(q.total, EFFECTIVE_PUBLISH_CEILING);
  assert.equal(q.remaining, 0, 'usage 50 dari plafon efektif 50 → sisa 0');
});

test('sisa kuota dihitung dari plafon efektif, bukan quota_total', () => {
  const q = parsePublishingLimit({ data: [{ quota_usage: 10, config: { quota_total: 100 } }] });
  assert.ok(q);
  assert.equal(q.remaining, 40);
});

test('plafon yang lebih rendah dari 50 dihormati', () => {
  const q = parsePublishingLimit({ data: [{ quota_usage: 20, config: { quota_total: 25 } }] });
  assert.ok(q);
  assert.equal(q.total, 25);
  assert.equal(q.remaining, 5);
});

test('sisa tidak pernah negatif', () => {
  const q = parsePublishingLimit({ data: [{ quota_usage: 60, config: { quota_total: 100 } }] });
  assert.ok(q);
  assert.equal(q.remaining, 0);
});

test('bentuk balasan yang tidak dikenal → null (fail-open)', () => {
  assert.equal(parsePublishingLimit({ data: [] }), null);
  assert.equal(parsePublishingLimit({}), null);
  assert.equal(parsePublishingLimit(null), null);
  assert.equal(parsePublishingLimit({ data: [{ config: {} }] }), null);
  assert.equal(parsePublishingLimit({ data: 'bukan array' }), null);
});

test('kuota pulih mengikuti jendela rolling 24 jam', () => {
  const base = Date.UTC(2026, 10, 16, 6, 0, 0);
  const times = Array.from({ length: 50 }, (_, i) => new Date(base + i * 6 * 60_000));
  // slot pertama bebas saat publish tertua keluar dari jendela 24 jam
  assert.equal(nextFreeSlot(times, 50)?.toISOString(), new Date(base + 86_400_000).toISOString());
});

test('publish ke-51 menggeser slot bebas ke publish ke-2', () => {
  const base = Date.UTC(2026, 10, 16, 6, 0, 0);
  const times = Array.from({ length: 51 }, (_, i) => new Date(base + i * 6 * 60_000));
  assert.equal(nextFreeSlot(times, 50)?.toISOString(), new Date(base + 6 * 60_000 + 86_400_000).toISOString());
});

test('belum mencapai plafon → tidak ada waktu tunggu', () => {
  const times = Array.from({ length: 10 }, (_, i) => new Date(Date.UTC(2026, 10, 16, 6, i)));
  assert.equal(nextFreeSlot(times, 50), null);
  assert.equal(nextFreeSlot([], 50), null);
});

test('parseReserveQuota: default untuk kosong/invalid, clamp untuk di luar [0,50]', () => {
  assert.equal(parseReserveQuota(undefined), DEFAULT_CAROUSEL_RESERVE);
  assert.equal(parseReserveQuota(''), DEFAULT_CAROUSEL_RESERVE);
  assert.equal(parseReserveQuota('   '), DEFAULT_CAROUSEL_RESERVE);
  assert.equal(parseReserveQuota('abc'), DEFAULT_CAROUSEL_RESERVE);
  assert.equal(parseReserveQuota('12.5'), DEFAULT_CAROUSEL_RESERVE);
  assert.equal(parseReserveQuota('20px'), DEFAULT_CAROUSEL_RESERVE);

  assert.equal(parseReserveQuota('0'), 0);
  assert.equal(parseReserveQuota('15'), 15);
  assert.equal(parseReserveQuota(' 25 '), 25);
  assert.equal(parseReserveQuota('50'), EFFECTIVE_PUBLISH_CEILING);
  assert.equal(parseReserveQuota('-5'), 0);
  assert.equal(parseReserveQuota('99'), EFFECTIVE_PUBLISH_CEILING);
});

test('quotaZone: memetakan remaining ke Zona Hijau, Kuning, Merah', () => {
  assert.equal(quotaZone(null, 20), 'green');
  assert.equal(quotaZone(50, 20), 'green');
  assert.equal(quotaZone(21, 20), 'green');
  assert.equal(quotaZone(20, 20), 'yellow');
  assert.equal(quotaZone(1, 20), 'yellow');
  assert.equal(quotaZone(0, 20), 'red');
  assert.equal(quotaZone(-2, 20), 'red');

  // reserve = 0 menonaktifkan Zona Kuning
  assert.equal(quotaZone(1, 0), 'green');
  assert.equal(quotaZone(0, 0), 'red');
});

test('decidePublishRoute: fail-open (null) dan Zona Merah (<= 0)', () => {
  assert.equal(decidePublishRoute(null, 1, 0), 'publish_api');
  assert.equal(decidePublishRoute(null, 3, 0), 'publish_api');
  assert.equal(decidePublishRoute(0, 1, 0), 'stop_quota_exhausted');
  assert.equal(decidePublishRoute(0, 4, 0), 'stop_quota_exhausted');
  assert.equal(decidePublishRoute(-1, 2, 0), 'stop_quota_exhausted');
});

test('decidePublishRoute: batas Zona Hijau (reserve+1) vs Zona Kuning (reserve)', () => {
  // Zona Hijau (21 > 20): single dan carousel terbit otomatis
  assert.equal(decidePublishRoute(21, 1, 0, 20), 'publish_api');
  assert.equal(decidePublishRoute(21, 2, 0, 20), 'publish_api');

  // Zona Kuning (20 <= 20): carousel tetap publish_api, single cek grace period 15m
  assert.equal(decidePublishRoute(20, 2, 0, 20), 'publish_api');
  assert.equal(decidePublishRoute(1, 5, 0, 20), 'publish_api');

  assert.equal(decidePublishRoute(20, 1, 0, 20), 'wait_grace_period');
  assert.equal(decidePublishRoute(20, 1, SINGLE_POST_GRACE_MS - 1, 20), 'wait_grace_period');
  assert.equal(decidePublishRoute(20, 1, SINGLE_POST_GRACE_MS, 20), 'route_waiting_manual');
  assert.equal(decidePublishRoute(10, 1, 20 * 60_000, 20), 'route_waiting_manual');
});

test('simulasi transisi tengah run: remaining 22 → 21 → 20 menghentikan single post', () => {
  let remaining = 22;
  const reserve = 20;

  // Iterasi #1 (remaining 22): single post boleh terbit
  assert.equal(decidePublishRoute(remaining, 1, 0, reserve), 'publish_api');
  remaining--;

  // Iterasi #2 (remaining 21): single post masih boleh terbit
  assert.equal(decidePublishRoute(remaining, 1, 0, reserve), 'publish_api');
  remaining--;

  // Iterasi #3 (remaining 20): masuk Zona Kuning — single post tidak boleh mencuri slot cadangan
  assert.equal(quotaZone(remaining, reserve), 'yellow');
  assert.equal(decidePublishRoute(remaining, 1, 5 * 60_000, reserve), 'wait_grace_period');
  assert.equal(decidePublishRoute(remaining, 1, 15 * 60_000, reserve), 'route_waiting_manual');
  // Carousel tetap berhak memakai slot cadangan
  assert.equal(decidePublishRoute(remaining, 2, 0, reserve), 'publish_api');
});

test('IS_CAROUSEL_SQL menjaga regex digit PostgreSQL (^\\d+$) dengan benar', () => {
  assert.ok(IS_CAROUSEL_SQL.includes("~ '^\\d+$'"), 'backslash regex harus tersimpan utuh di SQL');
  assert.ok(IS_CAROUSEL_SQL.includes("jsonb_typeof(custom_config->'image_urls') = 'array'"));
});
