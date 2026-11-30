import test from 'node:test';
import assert from 'node:assert/strict';
import { commerceRecords, commerceVehicles, quoteStatus, descriptionsByProduct } from '../lib/commerce-import.mjs';
import { applyReport } from '../lib/order-engine.mjs';
import { reconcileSchedule } from '../lib/schedule.mjs';

const fields = ['chassis', 'so', 'po', 'soStatus', 'poStatus', 'active', 'dealer', 'dealerCode', 'state', 'customer', 'acct', 'erp', 'docType', 'model', 'productCode', 'firstPlaced', 'firstDealer', 'placed', 'updated', 'soTotal', 'poTotal', 'realloc', 'hasConfig', 'nOrders', 'hasFloorPlan', 'hasSpecSheet', 'drawn', 'expected'];
const row = o => fields.map(f => o[f] ?? null);
const veh = (chassis, extra = {}) => row({ chassis, so: 'S1', soStatus: 'CREATED', dealerCode: '3128', customer: 'SNOWY RIVER GEELONG', productCode: 'Z1', firstPlaced: '2026-11-20T01:00:00+0000', model: '2026-SRC22F', ...extra });
const order = (id, extra = {}) => ({ id, chassis: id.slice(0, 3) + '-' + id.slice(3), dealer: 'Geelong', customer: 'Stock', status: 'active', productionStatus: '', modelYear: '2026', model: 'SRC22F 2 Bunks', crmModelYear: '2026', crmModel: 'SRC22F 2 Bunks', crmCustomer: 'SNOWY RIVER GEELONG', receivedAt: '2026-11-10', sentLongtreeAt: '2026-11-10', specAt: null, signedAt: null, purchaseAt: null, requestDate: null, ...extra });
const refs = { dealers: { '3128': 'Geelong', '3121': 'ST James' }, dealerNames: ['snowy river geelong'], excludedPrefixes: ['SRV', 'SRM'] };
const state = orders => ({ orders, events: {}, imports: {}, meta: {}, refs, schedule: { rows: [{ chassis: null, dealer: 'Geelong' }, { chassis: null, dealer: 'Geelong' }], pending: [] }, calendar: { weeks: [] } });
const run = (s, index, opts = {}) => { const { records, stats } = commerceRecords({ index, fields, orders: s.orders, newSince: '2026-11-01', ...opts }); const r = applyReport(s, records, { batchId: opts.batch || 'b1', fileName: 'SAP Commerce', businessDate: '2026-11-30', reportDate: '2026-11-30', now: '2026-11-30T00:00:00Z' }); return { ...r, next: reconcileSchedule(s, r.state), records, stats }; };

test('an old commerce_sync index (no draw date) is refused instead of guessing', () => {
  assert.throws(() => commerceVehicles({ a: veh('SRC000001') }, fields.slice(0, 26)), /drawn, expected/);
});

test('quote status is rebuilt from the orders: submitted → factory drawn → buyer ordered → cancelled', () => {
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CREATED' }), 'SUBMITTED');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CREATED', drawn: '2026-11-01T00:00:00+0000' }), 'FACTORY DRAWN');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CREATED', po: 'P', poStatus: 'CREATED' }), 'BUYER ORDERED');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CREATED', po: 'P', poStatus: 'COMPLETED' }), 'BUYER ORDERED');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CANCELLED', po: 'P', poStatus: 'CANCELLED' }), 'CANCELLED');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CANCELLED', po: 'P', poStatus: 'CREATED' }), 'BUYER ORDERED', 'old dealer order cancelled mid-reallocation, factory PO alive');
  assert.equal(quoteStatus({ so: 'S', soStatus: 'CREATED', po: 'P', poStatus: 'CANCELLED', drawn: 'x' }), 'FACTORY DRAWN');
});

test('milestones follow the same applyReport rules as the CRM report', () => {
  const s = state({ SRC000001: order('SRC000001'), SRC000002: order('SRC000002', { specAt: '2026-11-12' }) });
  const r = run(s, { a: veh('SRC000001', { drawn: '2026-11-28T00:00:00+0000' }), b: veh('SRC000002', { drawn: '2026-11-11T00:00:00+0000', po: 'P1', poStatus: 'CREATED' }) });
  assert.equal(r.next.orders.SRC000001.specAt, '2026-11-30'); assert.equal(r.next.orders.SRC000001.signedAt, null);
  assert.deepEqual([r.next.orders.SRC000002.specAt, r.next.orders.SRC000002.signedAt, r.next.orders.SRC000002.purchaseAt], ['2026-11-12', '2026-11-30', '2026-11-30']);
  assert.equal(r.next.orders.SRC000001.crmDealerCode, '3128');
  assert.equal(r.summary.changedCount, 2);
  // a second run with the same data changes nothing
  assert.equal(run(r.next, { a: veh('SRC000001', { drawn: '2026-11-28T00:00:00+0000' }), b: veh('SRC000002', { drawn: '2026-11-11T00:00:00+0000', po: 'P1', poStatus: 'CREATED' }) }, { batch: 'b2' }).summary.changedCount, 0);
});

test('the CRM description (with bunks) is kept by product code; a real product change updates the model', () => {
  const s = state({ SRC000001: order('SRC000001'), SRC000002: order('SRC000002'), SRC000003: order('SRC000003', { crmModel: 'SRC20', model: 'SRC20' }) });
  const vehicles = commerceVehicles({ a: veh('SRC000001'), b: veh('SRC000002'), c: veh('SRC000003', { productCode: 'Z2' }) }, fields);
  assert.equal(descriptionsByProduct(vehicles, s.orders).get('Z1'), '2026-SRC22F 2 Bunks');
  // SRC000003 is re-specified in SAP to product Z1
  const r = run(s, { a: veh('SRC000001'), b: veh('SRC000002'), c: veh('SRC000003', { productCode: 'Z1' }) });
  assert.equal(r.next.orders.SRC000001.model, 'SRC22F 2 Bunks');
  assert.equal(r.next.orders.SRC000003.model, 'SRC22F 2 Bunks');
});

test('a new order takes its dealer\'s earliest empty slot; old, cancelled, test-store and odd chassis never create orders', () => {
  const s = state({ SRC000001: order('SRC000001') });
  const r = run(s, { a: veh('SRC000001'), n: veh('SRC000009', { po: 'P', poStatus: 'CREATED' }), old: veh('SRC000010', { firstPlaced: '2024-07-01T00:00:00+0000' }),
    dead: veh('SRC000011', { soStatus: 'CANCELLED' }), t: veh('SRC000012', { dealerCode: 'TEST' }), odd: veh('1TNX599'), camper: veh('SRV000013') });
  assert.equal(r.summary.newCount, 1);
  const n = r.next.orders.SRC000009;
  assert.equal(n.dealer, 'Geelong'); assert.equal(n.model, 'SRC22F 2 Bunks'); assert.equal(n.signedAt, '2026-11-30'); assert.equal(n.slotRow, 2);
  assert.deepEqual(r.next.schedule.rows[0], { chassis: 'SRC000009', dealer: 'Geelong' });
  assert.deepEqual([r.stats.skippedOld, r.stats.skippedCancelledNew, r.stats.skippedTest, r.stats.skippedChassis], [1, 1, 1, 1]);
  assert.equal(r.next.orders.SRV000013, undefined, 'campervans stay excluded by refs.excludedPrefixes, as with the CRM report');
});

test('cancellation frees the slot, except while a reallocation is open; finished vans are never touched', () => {
  const s = state({ SRC000001: order('SRC000001', { slotRow: 2 }), SRC000002: order('SRC000002'), SRC000003: order('SRC000003', { status: 'completed', productionStatus: 'Finished', requestDate: 'ASAP' }) });
  s.schedule.rows[0] = { chassis: 'SRC000001', dealer: 'Geelong' };
  const index = { a: veh('SRC000001', { soStatus: 'CANCELLED' }), b: veh('SRC000002', { soStatus: 'CANCELLED' }), c: veh('SRC000003', { soStatus: 'CANCELLED', expected: '2026-12-20T00:00:00+0000' }) };
  const r = run(s, index, { hold: new Set(['SRC000002']) });
  assert.equal(r.next.orders.SRC000001.status, 'cancelled'); assert.deepEqual(r.next.schedule.rows[0], { chassis: null, dealer: 'Geelong' });
  assert.equal(r.next.orders.SRC000002.status, 'active'); assert.deepEqual(r.stats.heldCancellations, ['SRC000002']);
  assert.deepEqual(r.next.orders.SRC000003, s.orders.SRC000003); assert.equal(r.stats.skippedCompleted, 1);
  assert.equal(run(s, index, { holdAll: true }).summary.cancelledCount, 0, 'no cancellations at all when the reallocation list is unreadable');
});

test('request date: SAP date wins over ASAP, a missing SAP date never erases Planning\'s date; prototypes get no invented milestones', () => {
  const s = state({ SRC000001: order('SRC000001', { requestDate: 'ASAP' }), SRC000002: order('SRC000002', { requestDate: '2026-08-01' }), SRV250002: order('SRV250002', { crmCustomer: null, crmModel: null, crmModelYear: null }) });
  const r = run(s, { a: veh('SRC000001', { expected: '2027-03-14T13:00:00+0000' }), b: veh('SRC000002'), p: veh('SRV250002', { po: 'P', poStatus: 'CREATED' }) });
  assert.equal(r.next.orders.SRC000001.requestDate, '2027-02-01', '15 March Sydney → first of the previous month, as the CRM rule');
  assert.equal(r.next.orders.SRC000002.requestDate, '2026-08-01');
  assert.equal(r.next.orders.SRV250002.signedAt, null); assert.deepEqual(r.stats.skippedNeverInCrm, ['SRV250002']);
});
