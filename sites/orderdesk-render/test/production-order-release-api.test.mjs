import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { createSapOrdersSource } from '../lib/sap-orders.mjs';
import { createPortalSource, PORTAL_PLAN_SOURCES, PORTAL_PLAN_TTL_MS } from '../lib/portal-source.mjs';
import { createProductionLineSource } from '../lib/production-line.mjs';

const path = '/api/production-order-release';

test('production order release requires a planning session', async () => {
  const app = createApp({ store: {}, auth: { user: () => null }, env: {} });
  assert.equal((await app.request(path)).status, 401);
});

test('release waits for changed weeks, refreshes only the plan on demand and retains the last good week on failure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-15T00:00:00Z') });
  const firebase = createMemoryFirebase(), store = createStore(firebase);
  const order = { id: 'SRM000006', chassis: 'SRM-000006', status: 'active' };
  await store.writeState({ orders: { [order.id]: order } }, '0');
  const calls = [], planPaths = PORTAL_PLAN_SOURCES.map(([, path]) => `/${path}.json`);
  let day = 1, fail = false;
  const portal = createPortalSource({ url: 'https://example.invalid', fetcher: async url => {
    const name = new URL(url).pathname;
    calls.push(name);
    if (name === '/motorhomeSchedule.json') {
      if (fail) throw new Error('schedule unavailable');
      return { ok: true, json: async () => ({ plans: { day }, orders: [order] }) };
    }
    return { ok: true, json: async () => ({}) };
  } });
  const motorhomeCode = {
    YEARS: [2027], readMotorhomeState: raw => raw,
    buildSchedule: (year, plans) => [{ year, monthIndex: 2, date: new Date(year, 2, plans.day), model: 'SRM', order }],
  };
  const productionSource = createProductionLineSource({}, { portal, motorhomeCode });
  const app = createApp({ store, firebase, auth: { user: () => ({ name: 'Planner' }) }, env: {}, productionSource });
  async function read(query, week, warning = false) {
    calls.length = 0;
    const response = await app.request(path + query);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.motorhomes.find(r => r.id === order.id)?.week, week);
    assert.equal(body.warnings.includes('plan'), warning);
    return body.scheduleAt;
  }
  await read('', '2027-03-01');
  day = 8;
  t.mock.timers.tick(1000);
  await read('', '2027-03-01');
  assert.deepEqual(calls, []);
  await read('?refresh=plan', '2027-03-08');
  assert.deepEqual(calls, planPaths);
  day = 15;
  t.mock.timers.tick(PORTAL_PLAN_TTL_MS + 1);
  const lastGood = await read('', '2027-03-15');
  assert.deepEqual(calls, planPaths);
  fail = true;
  t.mock.timers.tick(1000);
  assert.equal(await read('?refresh=plan', '2027-03-15', true), lastGood);
  assert.deepEqual(calls, planPaths);
  fail = false;
  day = 22;
  await read('?refresh=1', '2027-03-22');
  assert.ok(calls.includes('/schedule.json'));
});

test('release joins SAP planned orders to shipments and reports the original Portal week before AU production', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-15T00:00:00Z') });
  const firebase = createMemoryFirebase(), store = createStore(firebase);
  const rows = ['SRC-000001', 'SRC-000002', 'SRC-000003', 'SRC-000004', 'SRV-000005', 'SRM-000006', 'SRM-000007']
    .map(chassis => ({ id: chassis.replace('-', ''), chassis, group: 'sea', model: chassis.slice(0, 3) }));
  rows.push({ id: 'SRC000008', chassis: 'SRC-000008', group: 'processing', model: 'SRC', customer: 'Stock' });
  const orders = Object.fromEntries(rows.map(({ id, chassis }) => [id, { id, chassis, status: 'active' }]));
  await store.writeState({ orders }, '0');
  await createSapOrdersSource(firebase).save({
    planned: [['src000001', '501', '', '', '', '', '10001'], ['SRC000002', '502', '', '', '', '', '10002'],
      ['SRC000003', '503'], ['SRC000008', '508', '', '', '', '', '10008']],
    production: [['SRC000003', '603', '', '20501231', '20501231'],
      ['SRV000005', '605', '', '', '', '', '10005'], ['SRM000006', '606', '', '', '', '', '10006']],
  });
  const sources = {
    board: { rows }, settings: {}, status: {}, portal: new Map(),
    longtree: new Map([['SRC000001', { eta: '2027-02-01' }]]),
    tms: new Map([['SRC000001', { container: 'TCKU1234567', voyage: 'ANL 123S', eta: '2027-02-06' }]]),
    prod: new Map([['SRC000002', { location: 'production' }], ['SRM000007', { location: 'production' }]]),
    campervanWeeks: {
      byChassis: new Map([['SRV000005', { date: '2027-03-08' }], ['SRM000007', { date: '2027-03-15' }]]),
      waiting: new Set(['SRM000006']),
    },
  };
  const app = createApp({ store, firebase, auth: { user: () => ({ name: 'Planner' }) }, env: {}, productionSource: { current: async () => sources } });
  const res = await app.request(path);
  assert.equal(res.status, 200, await res.clone().text());
  const { planned, motorhomes } = await res.json();
  assert.deepEqual(planned.map(x => [x.id, x.group, x.salesOrder]).sort(), [
    ['SRC000001', 'sea', '10001'], ['SRC000002', 'au', '10002'],
  ]);
  const sea = planned.find(x => x.group === 'sea');
  assert.deepEqual([sea.container, sea.voyage, sea.eta], ['TCKU1234567', 'ANL 123S', '2027-02-06']);
  assert.deepEqual(motorhomes.map(x => [x.id, x.salesOrder, x.week]).sort(), [
    ['SRM000006', '10006', ''], ['SRV000005', '10005', '2027-03-08'],
  ]);
});
