import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker } from './load-worker.mjs';
import { withWorld, runTick, clock, CRON_5MIN, CRON_GEOMETRY } from './mocks.mjs';

const w = await loadWorker();
const at = (iso) => Date.parse(iso);
const MIN = 60000;

// The platform has delivered the same scheduled tick twice, minutes apart.
// The second delivery must not run: it would cost another three or more KV
// writes and count one reading twice in the learned state.

test('the same tick delivered twice runs once', async () => {
  await withWorld({}, async ({ kv, env, con }) => {
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    const puts = kv.puts.length;
    const state = kv.store.get('state');
    const latest = kv.store.get('latest');

    await runTick(w, env, { scheduledTime: t });
    assert.equal(kv.puts.length, puts, 'the repeat wrote nothing');
    assert.equal(kv.store.get('state'), state);
    assert.equal(kv.store.get('latest'), latest);
    assert.ok(con.logs.some((l) => l.includes('already handled') && l.includes(`scheduledTime=${t}`)), `logs: ${con.logs}`);
  });
});

test('a tick delivered after a newer one is skipped, the next one still runs', async () => {
  await withWorld({}, async ({ kv, env }) => {
    await runTick(w, env, { scheduledTime: at('2026-10-13T09:05:29Z') });
    await runTick(w, env, { scheduledTime: at('2026-10-13T09:10:29Z') });
    const puts = kv.puts.length;

    await runTick(w, env, { scheduledTime: at('2026-10-13T09:05:29Z') }); // late delivery of the older one
    assert.equal(kv.puts.length, puts);

    await runTick(w, env, { scheduledTime: at('2026-10-13T09:15:29Z') });
    assert.equal(kv.puts.length, puts + 3);
  });
});

test('a skipped repeat does not move the recorded tick forward or back', async () => {
  await withWorld({}, async ({ kv, env }) => {
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    await runTick(w, env, { scheduledTime: t - 5 * MIN });
    assert.deepStrictEqual(kv.json('state').ticks, { [CRON_5MIN]: t });
  });
});

test('the geometry cron is tracked on its own: a late geometry run still refreshes geometry', async () => {
  await withWorld({}, async ({ kv, env }) => {
    const noon = at('2026-10-13T12:00:22Z');
    // 12:05 and 12:10 tick normally while the geometry run is delayed...
    await runTick(w, env, { scheduledTime: at('2026-10-13T12:05:29Z') });
    await runTick(w, env, { scheduledTime: at('2026-10-13T12:10:29Z') });
    assert.equal(kv.putCount('geometry'), 0);
    // ...then it arrives, older than both, and must not be treated as a repeat.
    await runTick(w, env, { cron: CRON_GEOMETRY, scheduledTime: noon });
    assert.equal(kv.putCount('geometry'), 1);
    assert.deepStrictEqual(Object.keys(kv.json('state').ticks).sort(), [CRON_GEOMETRY, CRON_5MIN].sort());
    // Delivered a second time, it is skipped.
    const puts = kv.puts.length;
    await runTick(w, env, { cron: CRON_GEOMETRY, scheduledTime: noon });
    assert.equal(kv.puts.length, puts);
  });
});

test('/refresh neither records a tick nor is held up by one', async () => {
  await withWorld({}, async ({ kv, env }) => {
    const call = () => {
      clock.ms = Date.now(); // /refresh runs at the real time, not the simulated one
      return w.default.fetch(new Request('https://example.test/refresh?key=k'), { ...env, REFRESH_KEY: 'k' });
    };
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    assert.equal((await call()).status, 200);
    assert.deepStrictEqual(kv.json('state').ticks, { [CRON_5MIN]: t }, '/refresh left the tick record alone');
    const puts = kv.puts.length;
    await runTick(w, env, { scheduledTime: t + 5 * MIN });
    // (/refresh ran at the real time, so this tick may also flush the slot it left.)
    const written = kv.puts.slice(puts);
    for (const key of ['latest', 'state', 'staleness']) assert.ok(written.includes(key), `${key} written: ${written}`);
  });
});

test('an unhealthy tick does not record itself, so its retry is not skipped', async () => {
  let speed = -1;
  await withWorld({ speedOf: () => speed }, async ({ kv, env }) => {
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    assert.equal(kv.store.has('state'), false);
    speed = 70;
    await runTick(w, env, { scheduledTime: t });
    assert.equal(kv.putCount('latest'), 1, 'the same slot ran again once the feed was healthy');
  });
});

test('a recorded time far in the future is ignored, not obeyed', async () => {
  await withWorld({}, async ({ kv, env }) => {
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    const state = kv.json('state');
    state.ticks[CRON_5MIN] = t + 3 * 3600000;
    kv.store.set('state', JSON.stringify(state));
    const puts = kv.puts.length;
    await runTick(w, env, { scheduledTime: t + 5 * MIN });
    assert.equal(kv.puts.length, puts + 3);
    assert.equal(kv.json('state').ticks[CRON_5MIN], t + 5 * MIN);
  });
});

test('state saved before this field existed still loads, and gains it on the next tick', async () => {
  await withWorld({}, async ({ kv, env }) => {
    kv.store.set('state', JSON.stringify({ v: 1, baselines: {}, slot: null }));
    const t = at('2026-10-13T09:05:29Z');
    await runTick(w, env, { scheduledTime: t });
    assert.deepStrictEqual(kv.json('state').ticks, { [CRON_5MIN]: t });
  });
});

test('a day with some repeat deliveries costs no more than the plain 916', async () => {
  await withWorld({}, async ({ kv, env }) => {
    const DAY = 86400000;
    const start = at('2026-10-13T00:00:00Z');
    const fireDay = async (from, repeats) => {
      for (let t = from; t < from + DAY; t += 5 * MIN) {
        await runTick(w, env, { scheduledTime: t });
        if (w.coincidesWithGeometryCron(t)) await runTick(w, env, { cron: CRON_GEOMETRY, scheduledTime: t });
        if (repeats && (t / (5 * MIN)) % 70 === 0) await runTick(w, env, { scheduledTime: t }); // delivered again
      }
    };
    await fireDay(start - DAY, false);
    kv.puts.length = 0;
    await fireDay(start, true);
    assert.equal(kv.puts.length, 288 * 3 + 48 + 4);
  });
});
