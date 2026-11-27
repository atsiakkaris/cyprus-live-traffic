import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker } from './load-worker.mjs';
import { withWorld, runTick, clock, CRON_5MIN } from './mocks.mjs';

const w = await loadWorker();
const at = (iso) => Date.parse(iso);
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();

// A feed can keep answering 200 with every path present while its bulk
// measurement timestamp stops moving. Past 30 minutes the Worker still
// publishes the snapshot (so the app can say the feed is stuck) but stops
// learning and writes nothing else.

const T = at('2026-10-13T09:05:29Z');

test('a freeze is learned from until the measurement is 30 minutes old, then only the snapshot is written', async () => {
  await withWorld({}, async ({ kv, env, upstream, con }) => {
    await runTick(w, env, { scheduledTime: T });
    upstream.measuredAt = iso(T); // the feed stops moving here
    const perTick = [];
    for (let i = 1; i <= 8; i++) {
      const before = kv.puts.length;
      await runTick(w, env, { scheduledTime: T + i * 5 * MIN }); // measurement is 5i minutes old
      perTick.push(kv.puts.slice(before).filter((k) => !k.startsWith('profile:')).length); // a slot flush is a separate write
    }
    assert.deepStrictEqual(perTick, [3, 3, 3, 3, 3, 3, 1, 1], 'ticks up to 30 minutes old learn (6 of them); older ones write one');
    assert.ok(con.logs.some((l) => l.includes('Feed frozen')), `logs: ${con.logs}`);
  });
});

test('once frozen, each tick costs one write and the learned state does not move', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    await runTick(w, env, { scheduledTime: T });
    upstream.measuredAt = iso(T - 60 * MIN); // already an hour stale
    const state = kv.store.get('state');
    const staleness = kv.store.get('staleness');
    const before = kv.puts.length;

    for (let i = 1; i <= 5; i++) await runTick(w, env, { scheduledTime: T + i * 5 * MIN });

    assert.deepStrictEqual(kv.puts.slice(before), Array(5).fill('latest'));
    assert.equal(kv.store.get('state'), state);
    assert.equal(kv.store.get('staleness'), staleness);
    const snap = kv.json('latest');
    assert.equal(snap.common_measurement_timestamp, iso(T - 60 * MIN), 'the stuck timestamp is still published for the app');
    assert.ok(snap.paths.length >= 50 && snap.matched_live_count > 0, 'readings are still served');
  });
});

test('the 30-minute line: exactly 30 minutes old is live, a minute more is frozen', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    upstream.measuredAt = iso(T - 30 * MIN);
    await runTick(w, env, { scheduledTime: T });
    assert.deepStrictEqual([...kv.puts].sort(), ['latest', 'staleness', 'state']);

    kv.puts.length = 0;
    upstream.measuredAt = iso(T + 5 * MIN - 31 * MIN);
    await runTick(w, env, { scheduledTime: T + 5 * MIN });
    assert.deepStrictEqual(kv.puts, ['latest']);
  });
});

test('learning resumes when the feed moves again, one sample per tick', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    await runTick(w, env, { scheduledTime: T });
    const samples = () => kv.json('state').baselines.p00[1];
    const learned = samples();

    upstream.measuredAt = iso(T - 60 * MIN);
    for (let i = 1; i <= 6; i++) await runTick(w, env, { scheduledTime: T + i * 5 * MIN });
    assert.equal(samples(), learned, 'six frozen ticks taught nothing');

    upstream.measuredAt = null; // live again
    await runTick(w, env, { scheduledTime: T + 7 * 5 * MIN });
    assert.equal(samples(), learned + 1);
    assert.deepStrictEqual(kv.puts.slice(-3).sort(), ['latest', 'staleness', 'state']);
  });
});

test('a slot that ends during a freeze is handed over by the first live tick, once, nothing lost', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    // 08:50 UTC is 11:50 in Nicosia in summer: slot wd:1130, ending at 12:00 local (09:00 UTC).
    const start = at('2026-10-13T08:50:29Z');
    await runTick(w, env, { scheduledTime: start });
    assert.equal(kv.json('state').slot.key, 'wd:1130');
    const learned = kv.json('state').slot.paths.p00;

    upstream.measuredAt = iso(start - 60 * MIN);
    for (let i = 1; i <= 6; i++) await runTick(w, env, { scheduledTime: start + i * 5 * MIN }); // crosses 09:00 UTC
    assert.equal(kv.putCount('profile:wd:1130'), 0, 'no hand-over while frozen');
    assert.equal(kv.json('state').slot.key, 'wd:1130');

    upstream.measuredAt = null;
    await runTick(w, env, { scheduledTime: start + 7 * 5 * MIN });
    assert.equal(kv.putCount('profile:wd:1130'), 1);
    assert.deepStrictEqual(kv.json('profile:wd:1130').p00, learned, 'the finished slot was kept exactly as it was learned');
    assert.equal(kv.json('state').slot.key, 'wd:1200');
  });
});

test('a feed with no timestamp at all is treated as live', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    upstream.measuredAt = '';
    await runTick(w, env, { scheduledTime: T });
    assert.deepStrictEqual([...kv.puts].sort(), ['latest', 'staleness', 'state']);
  });
});

test('a broken feed is still refused, frozen or not', async () => {
  await withWorld({ speedOf: () => -1 }, async ({ kv, env, upstream }) => {
    upstream.measuredAt = iso(T - 120 * MIN);
    await runTick(w, env, { scheduledTime: T });
    assert.deepStrictEqual(kv.puts, []);
  });
});

test('/refresh on a frozen feed writes only the snapshot (and the geometry it always refreshes)', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    clock.ms = Date.now();
    upstream.measuredAt = iso(Date.now() - 120 * MIN);
    const res = await w.default.fetch(new Request('https://example.test/refresh?key=k'), { ...env, REFRESH_KEY: 'k' });
    assert.equal(res.status, 200);
    assert.deepStrictEqual([...kv.puts].sort(), ['geometry', 'latest']);
  });
});

test('a day with the feed frozen throughout costs one write a tick (plus geometry), well under the budget', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const start = at('2026-10-13T00:00:00Z');
    await runTick(w, env, { scheduledTime: start - 5 * MIN });
    upstream.measuredAt = iso(start - 3 * 3600000);
    kv.puts.length = 0;
    for (let t = start; t < start + 86400000; t += 5 * MIN) {
      await runTick(w, env, { scheduledTime: t });
      if (w.coincidesWithGeometryCron(t)) await runTick(w, env, { cron: '0 */6 * * *', scheduledTime: t });
    }
    assert.equal(kv.putCount('latest'), 288);
    assert.equal(kv.putCount('state'), 0);
    assert.equal(kv.putCount('staleness'), 0);
    assert.equal(kv.puts.length, 288 + 4);
  });
});
