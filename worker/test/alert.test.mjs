import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker } from './load-worker.mjs';
import { withWorld, runTick, CRON_5MIN } from './mocks.mjs';

const w = await loadWorker();
const at = (iso) => Date.parse(iso);
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();
const T = at('2026-10-13T09:05:29Z');
const TOKEN = 'test-token-123';

// One email when the feed has been frozen 30+ minutes, one when it has been
// moving again for 30 minutes. The "email" is a GitHub workflow_dispatch; the
// only state is the KV value "alert", written when something changes.

const kinds = (upstream) => upstream.dispatches.map((d) => JSON.parse(d.init.body).inputs.kind);

// Runs ticks every 5 minutes starting at `from`, returning the dispatch count
// after each. The feed is frozen from `frozenFrom` (its newest measurement
// stays at that time) until `liveFrom`, live before and after.
async function run({ env, upstream, from, count, frozenFrom, liveFrom }) {
  const seen = [];
  for (let i = 0; i < count; i++) {
    const t = from + i * 5 * MIN;
    upstream.measuredAt = t >= frozenFrom && t < liveFrom ? iso(frozenFrom) : null;
    await runTick(w, env, { scheduledTime: t });
    seen.push(upstream.dispatches.length);
  }
  return seen;
}

test('off without the token: nothing is read, written or sent', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    upstream.measuredAt = iso(T - 120 * MIN);
    await runTick(w, env, { scheduledTime: T });
    assert.equal(upstream.dispatches.length, 0);
    assert.equal(kv.store.has('alert'), false);
    assert.ok(!kv.gets.includes('alert'));
  });
});

test('an ordinary live day touches nothing: no email, no alert write', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    for (let i = 0; i < 12; i++) await runTick(w, e, { scheduledTime: T + i * 5 * MIN });
    assert.equal(upstream.dispatches.length, 0);
    assert.equal(kv.putCount('alert'), 0);
  });
});

test('frozen for 30+ minutes sends one email, however long it lasts', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    // newest measurement stays at T; the tick at T+35 min is the first more than 30 minutes behind
    const seen = await run({ env: e, upstream, from: T, count: 30, frozenFrom: T, liveFrom: Infinity });
    assert.deepStrictEqual(seen.slice(0, 7), [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(seen[7], 1, 'the 35-minute tick sent it');
    assert.equal(seen.at(-1), 1, 'and nothing after');
    assert.deepStrictEqual(kinds(upstream), ['frozen']);
    assert.deepStrictEqual(kv.json('alert'), { frozenNotified: true, freshSinceMs: null });
    assert.equal(kv.putCount('alert'), 1);
  });
});

test('the request is a workflow_dispatch with the token, and the token is never logged', async () => {
  await withWorld({}, async ({ env, upstream, con }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    await run({ env: e, upstream, from: T, count: 9, frozenFrom: T, liveFrom: Infinity });
    const [d] = upstream.dispatches;
    assert.equal(d.url, 'https://api.github.com/repos/atsiakkaris/traffic-control-room/actions/workflows/feed_alert.yml/dispatches');
    assert.equal(d.init.method, 'POST');
    assert.equal(d.init.headers.Authorization, `Bearer ${TOKEN}`);
    const body = JSON.parse(d.init.body);
    assert.equal(body.ref, 'main');
    assert.equal(body.inputs.kind, 'frozen');
    // T is 09:05 UTC, 12:05 in Cyprus in October; the mail goes out at the 35-minute tick
    assert.equal(body.inputs.detail, 'Frozen since 2026-10-13 12:05 (Cyprus time), for 00:00:35 (dd:hh:mm)');
    assert.ok(![...con.logs, ...con.errors].some((l) => l.includes(TOKEN)));
  });
});

test('a recovery email follows 30 minutes after the feed moves again, then the cycle can repeat', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    const liveFrom = T + 40 * MIN; // frozen from T; the feed moves again at tick 8
    const seen = await run({ env: e, upstream, from: T, count: 24, frozenFrom: T, liveFrom });
    assert.deepStrictEqual(kinds(upstream), ['frozen', 'recovered']);
    // frozen email at tick 7; first live tick is 8 (starts the clock); 30 minutes later is tick 14
    assert.equal(seen[13], 1, 'not yet at 25 minutes of fresh');
    assert.equal(seen[14], 2, 'sent once 30 minutes of fresh have passed');
    assert.equal(seen.at(-1), 2);
    assert.deepStrictEqual(kv.json('alert'), { frozenNotified: false, freshSinceMs: null });
    const recovered = JSON.parse(upstream.dispatches[1].init.body).inputs;
    assert.equal(recovered.detail, 'Moving again since 2026-10-13 12:45 (Cyprus time), for 00:00:30 (dd:hh:mm)');

    // a later freeze starts a fresh cycle
    const next = T + 24 * 5 * MIN;
    await run({ env: e, upstream, from: next, count: 9, frozenFrom: next, liveFrom: Infinity });
    assert.deepStrictEqual(kinds(upstream), ['frozen', 'recovered', 'frozen']);
  });
});

test('writes per incident stay small: freeze, fresh-since, recovered', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    await run({ env: e, upstream, from: T, count: 30, frozenFrom: T, liveFrom: T + 40 * MIN });
    assert.equal(kv.putCount('alert'), 3);
  });
});

test('freezing again before the 30 fresh minutes are up sends nothing and restarts the count', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    const tick = async (i, measuredAt) => {
      upstream.measuredAt = measuredAt;
      await runTick(w, e, { scheduledTime: T + i * 5 * MIN });
    };
    for (let i = 0; i <= 8; i++) await tick(i, iso(T)); // frozen, mail sent at tick 7
    // The feed moves once (to a measurement 25 minutes old at tick 9) and stalls there:
    // live at ticks 9 and 10 (25 and 30 minutes old), frozen again from tick 11 (35).
    const stalled = iso(T + 9 * 5 * MIN - 25 * MIN);
    await tick(9, stalled);
    assert.ok(kv.json('alert').freshSinceMs !== null, 'counting started');
    for (let i = 10; i <= 20; i++) await tick(i, stalled);
    assert.deepStrictEqual(kinds(upstream), ['frozen'], 'no second frozen mail, no recovery mail');
    assert.deepStrictEqual(kv.json('alert'), { frozenNotified: true, freshSinceMs: null }, 'count restarted');
    // live for a full 30 minutes this time: counting starts at tick 21, mail at tick 27
    for (let i = 21; i <= 26; i++) await tick(i, null);
    assert.deepStrictEqual(kinds(upstream), ['frozen']);
    await tick(27, null);
    assert.deepStrictEqual(kinds(upstream), ['frozen', 'recovered']);
  });
});

test('a failed dispatch is retried on the next tick and does not fail the tick', async () => {
  await withWorld({}, async ({ kv, env, upstream, con }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    upstream.dispatchStatus = 500;
    await run({ env: e, upstream, from: T, count: 9, frozenFrom: T, liveFrom: Infinity }); // ticks 7 and 8 try
    assert.equal(upstream.dispatches.length, 2, 'tried again on the next tick');
    assert.equal(kv.store.has('alert'), false, 'nothing recorded as sent');
    assert.ok(con.errors.some((l) => l.includes('Feed alert failed') && l.includes('500')), `errors: ${con.errors}`);
    assert.equal(JSON.parse(kv.store.get('latest')).common_measurement_timestamp, iso(T), 'the snapshot was still stored');

    upstream.dispatchStatus = 204;
    upstream.measuredAt = iso(T);
    await runTick(w, e, { scheduledTime: T + 9 * 5 * MIN });
    assert.deepStrictEqual(kv.json('alert'), { frozenNotified: true, freshSinceMs: null });
    upstream.measuredAt = iso(T);
    await runTick(w, e, { scheduledTime: T + 10 * 5 * MIN });
    assert.equal(upstream.dispatches.length, 3, 'one success, then quiet');
  });
});

test('a network error is survived the same way', async () => {
  await withWorld({}, async ({ kv, env, upstream, con }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    upstream.dispatchStatus = 'throw';
    await run({ env: e, upstream, from: T, count: 8, frozenFrom: T, liveFrom: Infinity });
    assert.ok(con.errors.some((l) => l.includes('Feed alert failed')));
    assert.equal(kv.store.has('alert'), false);
    assert.ok(kv.store.has('latest'));
  });
});

test('a refused (broken) snapshot says nothing about the feed and sends nothing', async () => {
  await withWorld({ speedOf: () => -1 }, async ({ env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    upstream.measuredAt = iso(T - 120 * MIN);
    await runTick(w, e, { scheduledTime: T });
    assert.equal(upstream.dispatches.length, 0);
  });
});

test('/refresh never sends alerts', async () => {
  await withWorld({}, async ({ env, upstream }) => {
    upstream.measuredAt = iso(Date.now() - 120 * MIN);
    const res = await w.default.fetch(new Request('https://example.test/refresh?key=k'), { ...env, REFRESH_KEY: 'k', ALERT_GITHUB_TOKEN: TOKEN });
    assert.equal(res.status, 200);
    assert.equal(upstream.dispatches.length, 0);
  });
});

test('a corrupt alert value means no alert outstanding, not a crash', async () => {
  await withWorld({}, async ({ kv, env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    kv.store.set('alert', '{not json');
    await run({ env: e, upstream, from: T, count: 9, frozenFrom: T, liveFrom: Infinity });
    assert.deepStrictEqual(kinds(upstream), ['frozen']);
  });
});

test('the times are in Cyprus time all year and the span is days:hours:minutes', async () => {
  await withWorld({}, async ({ env, upstream }) => {
    const e = { ...env, ALERT_GITHUB_TOKEN: TOKEN };
    // 2026-12-05 07:03 UTC is 09:03 in winter (UTC+2); the feed stopped 1 day 2 h 7 min before the tick
    const tick = at('2026-12-05T07:03:00Z');
    upstream.measuredAt = iso(tick - ((24 + 2) * 60 + 7) * MIN);
    await runTick(w, e, { scheduledTime: tick });
    const { detail } = JSON.parse(upstream.dispatches[0].init.body).inputs;
    assert.equal(detail, 'Frozen since 2026-12-04 06:56 (Cyprus time), for 01:02:07 (dd:hh:mm)');
  });
});
