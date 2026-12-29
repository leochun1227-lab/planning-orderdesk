import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { createSapOrdersSource } from '../lib/sap-orders.mjs';

const path = '/api/production-order-release';

test('production order release requires a planning session', async () => {
  const app = createApp({ store: {}, auth: { user: () => null }, env: {} });
  assert.equal((await app.request(path)).status, 401);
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
    production: [['SRC000003', '603', '', '20501231', '20501231']],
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
  assert.deepEqual(motorhomes.map(x => [x.id, x.week]).sort(), [['SRM000006', ''], ['SRV000005', '2027-03-08']]);
});
