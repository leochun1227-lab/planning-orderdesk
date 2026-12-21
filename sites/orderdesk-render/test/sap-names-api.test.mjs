import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { applyReport, customerName } from '../lib/order-engine.mjs';
import { buildReallocations, commerceIndex, crmDealer } from '../lib/reallocation.mjs';

const endpoint = '/api/sap-names';
const bp = { kind: 'bp', name: '3128', value: 'Frankston' };
const customer = { kind: 'customer', name: 'Snowy River Geelong', value: 'customer' };
const storeName = { kind: 'store', name: 'Snowy River Geelong', value: 'Frankston' };

async function fixture(t) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline test'); });
  const env = { REQUIRE_PASSWORD: '1', APP_PASSWORD: 'test-password', COMMERCE_DATABASE_URL: 'off' };
  const auth = createAuth(env), cookie = auth.sessionCookie('Planning', false).split(';')[0];
  const firebase = createMemoryFirebase(), store = createStore(firebase);
  await store.writeState({
    refs: { dealers: { 3128: 'Geelong', 3129: 'Frankston' }, dealerNames: ['snowy river geelong'], excluded: ['SRC999999'] },
    orders: { SRC000001: { id: 'SRC000001', chassis: 'SRC-000001', status: 'active', dealer: 'Geelong', slotRow: 2,
      crmDealerCode: '3128', crmCustomer: customer.name, customer: 'Stock' } },
    schedule: { rows: [{ chassis: 'SRC000001', dealer: 'Geelong' }, { chassis: null, dealer: 'Frankston' }], pending: [] },
    events: {}, imports: {}, meta: {},
  }, '0');
  const open = store => createApp({ store, auth, env });
  const app = open(store);
  async function read(server = app) {
    const response = await server.request(endpoint, { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const post = (body, headers) => app.request(endpoint, {
    method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  async function save(revision, change) {
    const response = await post({ revision, ...change });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.revision, revision + 1);
    return result.revision;
  }
  return { app, read, post, save, store, reload: () => createStore(firebase), open };
}

test('SAP names require a session and same-origin changes', async t => {
  const { app, post, store } = await fixture(t);
  assert.equal((await app.request(endpoint)).status, 401);
  const edit = { ...bp, revision: 1 };
  assert.equal((await post(edit, { cookie: '' })).status, 401);
  assert.equal((await post(edit, { origin: 'https://example.invalid' })).status, 403);
  assert.equal(await store.revision(), 1);
});

test('bad input and a stale editor cannot overwrite SAP names', async t => {
  const { post, read, save } = await fixture(t);
  const { revision } = await read();
  for (const change of [{ ...bp, name: ' ' }, { ...storeName, value: ' ' }, { ...customer, value: 'invalid' }, { ...bp, kind: 'other' }]) {
    assert.equal((await post({ revision, ...change })).status, 400);
  }
  const saved = await save(revision, bp);
  assert.equal((await post({ revision, ...bp, value: null })).status, 409);
  const current = await read();
  assert.equal(current.revision, saved);
  assert.equal(current.bp.find(row => row.key === bp.name)?.value, 'Frankston');
});

test('BP, customer and store rules survive reload and apply on import without rewriting the schedule', async t => {
  const { read, save, store, reload, open } = await fixture(t);
  const { state: before } = await store.readState();
  const initial = await read();
  assert.ok(initial.dealers.includes('Frankston'));
  let revision = initial.revision;
  for (const change of [bp, customer, storeName]) revision = await save(revision, change);
  const fresh = reload(), current = await read(open(fresh));
  assert.equal(current.revision, revision);
  for (const { kind, name, value } of [bp, customer, storeName]) {
    assert.equal(current[kind].find(row => row.key === name.toLowerCase())?.value, value, kind);
  }
  const { state } = await fresh.readState();
  for (const key of ['orders', 'events', 'schedule', 'imports']) assert.deepEqual(state[key], before[key], key);
  assert.deepEqual(state.refs.excluded, before.refs.excluded);
  assert.equal(crmDealer({ crmCustomer: customer.name }, state.refs)?.dealer, 'Frankston');
  const record = { dealerCode: '3128', customer: customer.name, quoteStatus: 'SUBMITTED', description: '2027 SRC22', sourceRow: 1 };
  const { state: imported } = applyReport(state, ['SRC000001', 'SRC000002'].map(chassis => ({ ...record, chassis })),
    { batchId: 'sap', businessDate: '2026-12-01', now: '2026-12-01T01:00:00Z' });
  assert.equal(imported.orders.SRC000001.dealer, 'Geelong');
  assert.equal(imported.orders.SRC000002.dealer, 'Frankston');
  assert.equal(imported.orders.SRC000002.customer, customer.name);
});

test('null resets each rule to its original value after reload', async t => {
  const { read, save, reload, open } = await fixture(t);
  let revision = (await read()).revision;
  for (const change of [bp, customer, storeName]) {
    revision = await save(revision, change);
    revision = await save(revision, { ...change, value: null });
  }
  const restored = await read(open(reload()));
  assert.equal(restored.bp.find(row => row.key === bp.name)?.value, 'Geelong');
  assert.equal(restored.customer.find(row => row.key === customer.name.toLowerCase())?.value, 'stock');
  assert.equal(restored.store.find(row => row.key === storeName.name.toLowerCase())?.value, 'Geelong');
});

test('a new stock name matches normalized SAP text until the rule is removed', async t => {
  const { read, save, reload } = await fixture(t);
  const rule = { kind: 'customer', name: 'Riverside Campers', value: 'stock' };
  const raw = 'RIVERSIDE - CAMPERS Stock';
  const revision = await save((await read()).revision, rule);
  assert.equal(customerName(raw, (await reload().readState()).state.refs), 'Stock');
  await save(revision, { ...rule, value: null });
  assert.equal(customerName(raw, (await reload().readState()).state.refs), raw);
});

test('reallocation resolves cached Commerce rows using the latest BP and store mappings', async t => {
  const { read, save, store } = await fixture(t);
  const commerce = commerceIndex({
    coded: ['SRC000001', 'so', 'po', 'CREATED', 'CREATED', 1, storeName.name, bp.name],
    named: ['SRC000002', 'so', 'po', 'CREATED', 'CREATED', 1, storeName.name, ''],
  });
  const requests = [...commerce.keys()].map(chassis => ({ id: chassis, chassis, from: 'Geelong', to: 'Frankston' }));
  async function dealers() {
    const { state } = await store.readState();
    const { rows } = buildReallocations({ requests, commerce, state });
    return Object.fromEntries(rows.map(row => [row.chassis, row.commerceDealer]));
  }
  const { revision } = await read();
  assert.deepEqual(await dealers(), { SRC000001: 'Geelong', SRC000002: 'Geelong' });
  const v2 = await save(revision, storeName);
  assert.deepEqual(await dealers(), { SRC000001: 'Geelong', SRC000002: 'Frankston' }, 'the BP still takes precedence');
  const v3 = await save(v2, bp);
  assert.deepEqual(await dealers(), { SRC000001: 'Frankston', SRC000002: 'Frankston' });
  await save(v3, { ...bp, value: null });
  assert.deepEqual(await dealers(), { SRC000001: 'Geelong', SRC000002: 'Frankston' });
});
