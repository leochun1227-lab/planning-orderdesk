import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalSource, PORTAL_PLAN_SOURCES } from '../lib/portal-source.mjs';

test('the small Production & dispatch plan refreshes on its own short interval', async () => {
  const calls = [];
  let total = 324;
  const fetcher = async url => { calls.push(url); return { ok: true, json: async () => (url.includes('productionDispatchPlanning') ? { 2026: { totalProduction: [total] } } : {}) }; };
  const src = createPortalSource({ url: 'https://x', ttlMs: 60 * 60 * 1000, planTtlMs: -1, fetcher });
  const a = await src.current();
  assert.equal(a.plan.raw.dispatchPlan[2026].totalProduction[0], 324);
  const big = calls.length - PORTAL_PLAN_SOURCES.length;
  total = 288; calls.length = 0;
  await src.current(); await new Promise(r => setTimeout(r, 5));
  const b = await src.current();
  assert.equal(calls.filter(u => !PORTAL_PLAN_SOURCES.some(([, p]) => u.includes(p.split('/')[0]))).length, 0, 'the big board copy is not re-read');
  assert.equal(b.plan.raw.dispatchPlan[2026].totalProduction[0], 288);
  assert.ok(big > 0);
});

for (const failPlan of [false, true]) {
  test(`forced refresh keeps its plan promise while the larger board is pending (plan ${failPlan ? 'failure' : 'success'})`, async () => {
    let release;
    const boardGate = new Promise(r => { release = r; });
    const fetcher = async url => {
      if (PORTAL_PLAN_SOURCES.some(([, path]) => url.endsWith(`/${path}.json`))) {
        // motorhomeSchedule is read by the board copy too: fail only the plan's own node
        if (failPlan && url.endsWith('/productionDispatchPlanning.json')) throw new Error('plan unavailable');
        return { ok: true, json: async () => ({ total: 288 }) };
      }
      await boardGate;
      return { ok: true, json: async () => ({}) };
    };
    const src = createPortalSource({ url: 'https://x', fetcher });
    const pending = src.current({ force: true });
    await new Promise(r => setImmediate(r));
    release();
    const result = await pending;
    assert.ok(result.raw);
    if (failPlan) assert.match(result.planError, /plan unavailable/);
    else assert.equal(result.plan.raw.dispatchPlan.total, 288);
  });
}

const minute = 60000;
test('release readers share an in-flight plan refresh while ordinary board readers keep the cached plan', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const calls = [];
  let gate, release;
  const source = createPortalSource({ url: 'https://example.invalid', fetcher: async url => {
    const name = new URL(url).pathname;
    calls.push(name);
    if (name === '/motorhomeSchedule.json' && gate) await gate;
    return { ok: true, json: async () => ({ revision: gate ? 2 : 1 }) };
  } });
  const first = await source.current();
  calls.length = 0;
  t.mock.timers.tick(6 * minute);
  gate = new Promise(resolve => { release = resolve; });
  assert.equal((await source.current()).plan, first.plan);
  const waiting = source.current({ planRefresh: 'wait' });
  const forced = source.current({ planRefresh: 'force' });
  release();
  const [a, b] = await Promise.all([waiting, forced]);
  assert.equal(a.plan.raw.motorhome.revision, 2);
  assert.equal(a.plan, b.plan);
  assert.equal(a.raw, first.raw);
  assert.deepEqual(calls, PORTAL_PLAN_SOURCES.map(([, path]) => `/${path}.json`));
});

const check = { refreshPgi: true };
function portal(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const calls = [];
  let next = null, revision = 0;
  const fetcher = async url => {
    const name = new URL(url).pathname;
    calls.push(name);
    if (name !== '/pgirecord.json') return { ok: true, json: async () => ({}) };
    const value = { revision: ++revision };
    const pending = next;
    next = null;
    if (pending) await pending;
    return { ok: true, json: async () => value };
  };
  const source = createPortalSource({ url: 'https://example.invalid', ttlMs: 10 * minute, planTtlMs: 60 * minute, fetcher });
  return {
    source, calls,
    pause: () => {
      let release, fail;
      next = new Promise((resolve, reject) => { release = resolve; fail = reject; });
      return { release, fail };
    },
  };
}

test('status checks share a fresh PGI read without extending or mutating the board snapshot', async t => {
  const { source, calls } = portal(t);
  const original = await source.current(check);
  calls.length = 0;
  t.mock.timers.tick(4 * minute);
  assert.equal((await source.current(check)).raw, original.raw);
  t.mock.timers.tick(2 * minute);
  assert.equal((await source.current()).raw, original.raw);
  assert.deepEqual(calls, []);
  const [a, b] = await Promise.all([source.current(check), source.current(check)]);
  assert.deepEqual(calls, ['/pgirecord.json']);
  assert.equal(a.raw, b.raw);
  assert.notEqual(a.raw, original.raw);
  assert.equal(a.raw.schedule, original.raw.schedule);
  assert.equal(a.at, original.at);
  assert.equal(original.raw.pgi.revision, 1);
  assert.equal(a.raw.pgi.revision, 2);
  assert.equal((await source.current(check)).raw, a.raw);
  t.mock.timers.tick(4 * minute + 1);
  const fresh = await source.current(check);
  assert.notEqual(fresh.at, original.at);
  assert.equal(fresh.raw.pgi.revision, 3);
  assert.ok(calls.includes('/schedule.json'));
});

test('a status check waits for an in-flight board refresh instead of using stale PGI', async t => {
  const { source, calls, pause } = portal(t);
  await source.current();
  calls.length = 0;
  t.mock.timers.tick(11 * minute);
  const gate = pause();
  const stale = await source.current();
  assert.equal(stale.refreshing, true);
  const pending = source.current(check);
  gate.release();
  const fresh = await pending;
  assert.equal(stale.raw.pgi.revision, 1);
  assert.equal(fresh.raw.pgi.revision, 2);
  assert.equal(calls.filter(path => path === '/pgirecord.json').length, 1);
});

test('a late narrow response cannot overwrite a newer forced board refresh', async t => {
  const { source, pause } = portal(t);
  await source.current();
  t.mock.timers.tick(6 * minute);
  const gate = pause();
  const pending = source.current(check);
  const newer = await source.current({ force: true });
  assert.equal(newer.raw.pgi.revision, 3);
  gate.release();
  assert.equal((await pending).raw, newer.raw);
  assert.equal((await source.current()).raw, newer.raw);
});

test('status checks reject failed PGI and board reads while normal readers retain the cache', async t => {
  const { source, pause } = portal(t);
  const original = await source.current();
  t.mock.timers.tick(6 * minute);
  const gate = pause();
  const narrow = source.current(check);
  gate.fail(new Error('PGI unavailable'));
  await assert.rejects(narrow, /PGI unavailable/);
  const cached = await source.current();
  assert.equal(cached.raw, original.raw);
  assert.equal(cached.error, '');
  const retry = await source.current(check);
  assert.equal(retry.raw.pgi.revision, 3);
  const boardGate = pause();
  const board = source.current({ force: true });
  const pending = source.current(check);
  boardGate.fail(new Error('board unavailable'));
  await assert.rejects(pending, /board unavailable/);
  assert.equal((await board).raw, retry.raw);
});
