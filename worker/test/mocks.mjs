// Test doubles for the Worker: an in-memory KV namespace that records every
// write, and a fake upstream (geometry + live feeds) served through a stubbed
// global fetch. Only the shapes the Worker's own regexes look for are
// produced — see BLOCK_RE / NAME_RE / POSLIST_RE / COORDS_RE / SPEED_RE /
// TTIME_RE / TS_RE in worker.js.

export class MockKV {
  constructor(initial = {}) {
    this.store = new Map(Object.entries(initial));
    this.puts = []; // key of every successful put, in order
    this.gets = []; // key of every get, in order
    this.failPuts = new Set(); // keys whose put should throw
  }

  async get(key) {
    this.gets.push(key);
    return this.store.has(key) ? this.store.get(key) : null;
  }

  async put(key, value) {
    if (this.failPuts.has(key)) throw new Error(`mock KV: put(${key}) failed`);
    this.puts.push(key);
    this.store.set(key, String(value));
  }

  putCount(key) {
    return this.puts.filter((k) => k === key).length;
  }

  json(key) {
    const raw = this.store.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
}

const EMPTY_FEED = '<feed/>';

function geometryXml(ids) {
  return ids
    .map(
      (id, i) =>
        `<q1:predefinedLocationReference id="${id}" version="1">` +
        `<value lang="en-US">Path ${id}</value>` +
        // posList is XML-escaped inside the real feed; the Worker unescapes it.
        `<q1:posList>&lt;gml:coordinates&gt;35.${10 + i},33.30 35.${10 + i},33.40&lt;/gml:coordinates&gt;</q1:posList>` +
        `</q1:predefinedLocationReference>`
    )
    .join('\n');
}

function liveXml(ids, speedOf, measuredAt) {
  return ids
    .map((id) => {
      const speed = speedOf(id);
      if (speed === undefined) return ''; // path absent from the live feed entirely
      const speedEl = speed === null ? '' : `<obs_speed>${speed}</obs_speed><obs_t_time>300</obs_t_time>`;
      return (
        `<q1:predefinedLocationReference id="${id}" version="1">` +
        `${speedEl}<measurement_timestamp>${measuredAt}</measurement_timestamp>` +
        `</q1:predefinedLocationReference>`
      );
    })
    .join('\n');
}

// The simulated "now" the fake feed measures against: runTick sets it to each
// tick's scheduled time and withWorld resets it to the real clock (for
// /refresh, which runs at Date.now()). A feed that is merely live reports its
// newest measurement a minute before this; set `measuredAt` on the upstream
// to simulate one that has stopped moving.
export const clock = { ms: Date.now() };

// Serves the upstream feeds the Worker fetches. `speedOf(id)` decides each
// path's reading: a number, -1 (dead sensor), null (block without a speed), or
// undefined (path missing from the live feed). Waze and situations are empty.
export class FakeUpstream {
  constructor(ids, speedOf = () => 50) {
    this.ids = ids;
    this.speedOf = speedOf;
    this._measuredAt = null; // null: follow the clock
    this.live = { status: 200 }; // override status to simulate an upstream error
    this.situationsXml = EMPTY_FEED; // body served for SituationPublication
    this.wazeAlertsXml = EMPTY_FEED; // body served for waze_alerts
    this.vmsTableXml = EMPTY_FEED; // body served for VmsTablePublication
    this.vmsLiveXml = EMPTY_FEED; // body served for VmsPublication
    this.vmsTable = { status: 200 }; // override status to simulate an upstream error
    this.vmsLive = { status: 200 };
    this.requests = [];
    this.dispatches = []; // GitHub workflow_dispatch calls ({ url, init })
    this.dispatchStatus = 204; // what GitHub answers; 204 is success
    this._original = null;
  }

  get measuredAt() {
    return this._measuredAt ?? new Date(clock.ms - 60000).toISOString();
  }

  set measuredAt(value) {
    this._measuredAt = value;
  }

  install() {
    this._original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith('https://api.github.com/')) {
        this.dispatches.push({ url: u, init });
        if (this.dispatchStatus === 'throw') throw new Error('network down');
        return { ok: this.dispatchStatus < 300, status: this.dispatchStatus, text: async () => '' };
      }
      this.requests.push(u);
      let status = 200;
      let body = EMPTY_FEED;
      if (u.includes('PredefinedLocationDataPublication')) {
        status = this.live.status;
        body = liveXml(this.ids, this.speedOf, this.measuredAt);
      } else if (u.includes('PredefinedLocationPublication')) {
        body = geometryXml(this.ids);
      } else if (u.includes('VmsTablePublication')) {
        status = this.vmsTable.status;
        body = this.vmsTableXml;
      } else if (u.includes('VmsPublication')) {
        status = this.vmsLive.status;
        body = this.vmsLiveXml;
      } else if (u.includes('SituationPublication')) {
        body = this.situationsXml;
      } else if (u.includes('waze_alerts')) {
        body = this.wazeAlertsXml;
      }
      return { ok: status >= 200 && status < 300, status, text: async () => body };
    };
    return this;
  }

  restore() {
    if (this._original !== null) globalThis.fetch = this._original;
    this._original = null;
  }
}

export const CRON_5MIN = '*/5 * * * *';
export const CRON_GEOMETRY = '0 */6 * * *';

// Path ids "p00".."pNN". The Worker refuses snapshots under 50 paths
// (MIN_HEALTHY_PATH_COUNT), so tests that expect writes need at least 50.
export function pathIds(n) {
  return Array.from({ length: n }, (_, i) => `p${String(i).padStart(2, '0')}`);
}

// Pre-populate the geometry cache exactly as fetchAndCacheGeometry stores it,
// so a tick doesn't spend a KV write (or a geometry fetch) on first use.
export function seedGeometry(kv, ids) {
  const entries = ids.map((id, i) => [id, { name: `Path ${id}`, coords: [[35.1 + i / 1000, 33.3], [35.1 + i / 1000, 33.4]] }]);
  kv.store.set('geometry', JSON.stringify(entries));
}

// Run one scheduled invocation the way the runtime would.
// Without an explicit scheduledTime each call gets one later than the last, as
// real ticks do — two calls in the same millisecond would otherwise look like
// the same tick delivered twice, which the Worker skips.
let lastDefaultTime = 0;
export async function runTick(w, env, { cron = CRON_5MIN, scheduledTime } = {}) {
  if (scheduledTime === undefined) scheduledTime = lastDefaultTime = Math.max(Date.now(), lastDefaultTime + 1);
  clock.ms = scheduledTime < 1e11 ? scheduledTime * 1000 : scheduledTime; // seconds or milliseconds, as the Worker accepts
  await w.default.scheduled({ cron, scheduledTime }, env);
}

// Run `fn` against a fresh world: a KV (optionally pre-populated), the fake
// upstream installed on global fetch, and console output captured. Always
// restores the globals, even when `fn` throws.
export async function withWorld({ kv = new MockKV(), speedOf = () => 70, ids = pathIds(60) } = {}, fn) {
  seedGeometry(kv, ids);
  clock.ms = Date.now();
  const upstream = new FakeUpstream(ids, speedOf).install();
  const con = captureConsole();
  try {
    return await fn({ kv, upstream, con, env: { TRAFFIC_KV: kv } });
  } finally {
    con.restore();
    upstream.restore();
  }
}

// Run scheduled ticks from `fromMs` (inclusive) to `toMs` (exclusive), one
// every `stepMs`. `speedOf(id, t)` gives each path's reading at tick time t;
// `onTick(t)` runs after each tick (e.g. to inspect KV at a chosen moment).
export async function simulate(w, env, upstream, { fromMs, toMs, stepMs = 5 * 60000, speedOf, cron = CRON_5MIN, onTick }) {
  for (let t = fromMs; t < toMs; t += stepMs) {
    upstream.speedOf = (id) => speedOf(id, t);
    await runTick(w, env, { cron, scheduledTime: t });
    if (onTick) await onTick(t);
  }
}

// Collect console.error / console.log output instead of printing it.
export function captureConsole() {
  const errors = [];
  const logs = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...a) => errors.push(a.map(String).join(' '));
  console.log = (...a) => logs.push(a.map(String).join(' '));
  return {
    errors,
    logs,
    restore() {
      console.error = origError;
      console.log = origLog;
    },
  };
}

// Deterministic PRNG (mulberry32) so randomized tests are reproducible.
export function prng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
