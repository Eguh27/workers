import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundCapacity, projectedCapacity, selectOverflowJobs } from './capacity';

interface DummyRow {
  id: string;
  carousel: boolean;
}

test('selectOverflowJobs: tidak ada overflow saat antrean <= kapasitas', () => {
  const rows: DummyRow[] = [
    { id: 's1', carousel: false },
    { id: 'c1', carousel: true },
  ];
  assert.deepEqual(selectOverflowJobs(rows, 2, (r) => r.carousel), []);
  assert.deepEqual(selectOverflowJobs(rows, 5, (r) => r.carousel), []);
});

test('selectOverflowJobs: kapasitas <= 0 (Zona Merah) mengalihkan semua row termasuk carousel', () => {
  const rows: DummyRow[] = [
    { id: 'c1', carousel: true },
    { id: 's1', carousel: false },
    { id: 'c2', carousel: true },
  ];
  assert.deepEqual(
    selectOverflowJobs(rows, 0, (r) => r.carousel).map((r) => r.id),
    ['c1', 's1', 'c2'],
  );
  assert.deepEqual(
    selectOverflowJobs(rows, -1, (r) => r.carousel).map((r) => r.id),
    ['c1', 's1', 'c2'],
  );
});

test('selectOverflowJobs: menggeser single post lebih dulu untuk melindungi carousel', () => {
  const rows: DummyRow[] = [
    { id: 'c1', carousel: true },
    { id: 's1', carousel: false },
    { id: 'c2', carousel: true },
    { id: 's2', carousel: false },
    { id: 's3', carousel: false },
  ];
  // Kapasitas 3 dari 5 row → 2 row overflow harus diambil dari single post terlama (s1, s2)
  assert.deepEqual(
    selectOverflowJobs(rows, 3, (r) => r.carousel).map((r) => r.id),
    ['s1', 's2'],
  );
  // Kapasitas 2 dari 5 row → 3 single post digeser, kedua carousel tetap aman
  assert.deepEqual(
    selectOverflowJobs(rows, 2, (r) => r.carousel).map((r) => r.id),
    ['s1', 's2', 's3'],
  );
});

test('selectOverflowJobs: carousel baru ikut tergeser jika jumlah carousel melebihi kapasitas', () => {
  const rows: DummyRow[] = [
    { id: 'c1', carousel: true },
    { id: 's1', carousel: false },
    { id: 'c2', carousel: true },
    { id: 'c3', carousel: true },
  ];
  // Kapasitas 2 dari 4 row (3 carousel, 1 single) → s1 + carousel terlama c1 digeser
  assert.deepEqual(
    selectOverflowJobs(rows, 2, (r) => r.carousel).map((r) => r.id),
    ['s1', 'c1'],
  );
});

test('boundCapacity menghormati fail-open null dan mengambil minimum saat non-null', () => {
  assert.equal(boundCapacity(15, null), 15);
  assert.equal(boundCapacity(15, 20), 15);
  assert.equal(boundCapacity(15, 10), 10);
});

test('projectedCapacity menghitung headroom softCap + freedWithin lookahead', () => {
  const now = new Date('2026-11-16T12:00:00Z');
  // 45 publish dalam 24 jam terakhir, 2 di antaranya akan bebas dalam 1 jam ke depan
  const times = [
    new Date(now.getTime() - 23.5 * 3_600_000),
    new Date(now.getTime() - 23.2 * 3_600_000),
    ...Array.from({ length: 43 }, (_, i) => new Date(now.getTime() - (i + 1) * 60_000)),
  ];
  assert.equal(
    projectedCapacity({ times, now, softCap: 45, ceiling: 50, lookaheadHours: 2 }),
    2,
  );
});
