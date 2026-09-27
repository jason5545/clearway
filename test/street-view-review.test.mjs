import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReviewRows, renderCsv, renderMarkdown, signalCounts } from '../scripts/street-view-review.mjs';
import { attachStreetViewMetadata } from '../src/route/street-view.mjs';

const ROUTE_FILE = new URL('../data/taipei-route.json', import.meta.url);
const RAW_FILE = new URL('../data/raw/tpe_sidewalk_range.json', import.meta.url);

test('street-view review counts use aligned raw rows and survey-only Leon judgments', { skip: !existsSync(RAW_FILE) }, () => {
  const routeData = JSON.parse(readFileSync(ROUTE_FILE, 'utf8'));
  const raw = JSON.parse(readFileSync(RAW_FILE, 'utf8'));
  const rows = buildReviewRows(routeData, raw.features);
  // 2026-09-27 起行道樹算固定障礙物（原本 4,551 列：NG 3,971、CAUTION 580）。
  assert.equal(rows.length, 4853);
  assert.equal(rows.filter((r) => r.leonVerdict === 'NG').length, 4205);
  assert.equal(rows.filter((r) => r.leonVerdict === 'CAUTION').length, 648);
  assert.equal(rows.filter((r) => r.trees > 0).length, 1088);
  assert.deepEqual(signalCounts(rows), { NET_EQ_TOTAL: 243, NET_GT_TOTAL: 8 });
  assert.ok(rows.every((r) => !r.signals.some((s) => s.startsWith('FIELD_'))));
  assert.ok(rows.slice(0, 8).every((r) => r.signals.includes('NET_GT_TOTAL')));
  assert.ok(rows.slice(8, 251).every((r) => r.signals.includes('NET_EQ_TOTAL')));
  assert.ok(renderCsv(rows).startsWith('\uFEFF'));
  assert.match(renderMarkdown(rows), /找到的先留在清單上，實地複查等系統做好後由 Jason 做。/);
});

test('Street View metadata skips requests without a key and leaves both fields empty', async () => {
  let calls = 0;
  const logs = [];
  const rows = await attachStreetViewMetadata([{ panoLocation: '25.100000,121.500000' }], {
    apiKey: '',
    fetchImpl: async () => { calls++; throw new Error('must not fetch'); },
    log: (line) => logs.push(line),
  });
  assert.equal(calls, 0);
  assert.deepEqual(logs, ['skipped: no GOOGLE_MAPS_API_KEY']);
  assert.equal(rows[0].panoDate, '');
  assert.equal(rows[0].panoStatus, '');
});

test('Street View metadata uses a four-request limit and caches coordinates without the key', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'street-view-review-'));
  const cacheFile = join(folder, 'streetview-meta.json');
  let active = 0, maximum = 0, calls = 0;
  const apiKey = 'stub-key-never-store';
  const rows = Array.from({ length: 9 }, (_, i) => ({ panoLocation: `25.10${i},121.50${i}` }));
  const fetchImpl = async (input) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get('key'), apiKey);
    assert.ok(url.searchParams.has('location'));
    calls++;
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return { ok: true, json: async () => ({ status: 'OK', date: '2025-02' }) };
  };
  try {
    const first = await attachStreetViewMetadata(rows, { apiKey, fetchImpl, cacheFile });
    assert.equal(first.length, 9);
    assert.ok(first.every((r) => r.panoStatus === 'OK' && r.panoDate === '2025-02'));
    assert.ok(maximum <= 4);
    assert.equal(calls, 9);
    const cacheText = readFileSync(cacheFile, 'utf8');
    assert.doesNotMatch(cacheText, new RegExp(apiKey));
    const cache = JSON.parse(cacheText);
    assert.equal(Object.keys(cache).length, 9);
    assert.ok(Object.keys(cache).every((key) => key.includes(',')));
    await attachStreetViewMetadata(rows, { apiKey, fetchImpl, cacheFile });
    assert.equal(calls, 9, 'second pass uses cached metadata');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('Street View metadata retries transient failures instead of caching them', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'street-view-review-'));
  const cacheFile = join(folder, 'streetview-meta.json');
  const rows = [{ panoLocation: '25.100000,121.500000' }, { panoLocation: '25.200000,121.600000' }, { panoLocation: '25.300000,121.700000' }];
  const replies = [
    { '25.100000,121.500000': 'throw', '25.200000,121.600000': 'OVER_QUERY_LIMIT', '25.300000,121.700000': 'ZERO_RESULTS' },
    { '25.100000,121.500000': 'OK', '25.200000,121.600000': 'OK' },
  ];
  let pass = 0;
  const asked = [];
  const fetchImpl = async (input) => {
    const location = new URL(input).searchParams.get('location');
    asked.push(`${pass}:${location}`);
    const status = replies[pass][location];
    if (status === 'throw') throw new Error('network down');
    return { ok: true, json: async () => ({ status, date: status === 'OK' ? '2024-11' : undefined }) };
  };
  try {
    const first = await attachStreetViewMetadata(rows, { apiKey: 'stub', fetchImpl, cacheFile });
    assert.deepEqual(first.map((r) => r.panoStatus), ['REQUEST_ERROR', 'OVER_QUERY_LIMIT', 'ZERO_RESULTS']);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(cacheFile, 'utf8'))), ['25.300000,121.700000']);
    pass = 1;
    const second = await attachStreetViewMetadata(rows, { apiKey: 'stub', fetchImpl, cacheFile });
    assert.deepEqual(second.map((r) => r.panoStatus), ['OK', 'OK', 'ZERO_RESULTS']);
    assert.deepEqual(asked.filter((a) => a.startsWith('1:')).sort(), ['1:25.100000,121.500000', '1:25.200000,121.600000']);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
