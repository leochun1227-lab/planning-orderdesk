import test from 'node:test';
import assert from 'node:assert/strict';
import { portalTime, melbourneTime, collectRequests, buildReallocations, crmDealer, confirmReallocation, revertReallocation, addManualReallocation, deleteManualReallocation, portalScheduleIndex, commerceIndex } from '../lib/reallocation.mjs';
import { applyReport } from '../lib/order-engine.mjs';
import { reconcileSchedule } from '../lib/schedule.mjs';

const refs = { dealers: { '3128': 'Geelong', '3121': 'ST James', '204679': 'Marsden Point', '3133': 'Heatherbrae' } };
const order = (id, dealer, extra = {}) => ({ id, chassis: id.slice(0, 3) + '-' + id.slice(3), dealer, customer: 'Stock', status: 'active', productionStatus: 'Van on the sea', modelYear: '2026', model: 'SRC24', ...extra });
const baseState = () => ({
  refs,
  orders: {
    SRC000001: order('SRC000001', 'Geelong', { crmCustomer: 'SNOWY RIVER GEELONG' }),            // CRM not updated yet
    SRC000002: order('SRC000002', 'Heatherbrae', { crmCustomer: 'REGENT RV - PERTH' }),          // CRM updated → awaiting
    SRC000003: order('SRC000003', 'Geelong', { productionStatus: 'Finished', status: 'completed' }), // dispatched
    SRC000004: order('SRC000004', 'ST James', { crmCustomer: 'REGENT RV - PERTH' }),             // already moved in Orderdesk
    SRC000005: order('SRC000005', 'Geelong', { customer: 'Jo Bloggs', crmCustomer: 'Jo Bloggs', crmDealerCode: '204679' }), // customer order: by store code
  },
  schedule: { rows: [{ chassis: 'SRC000002', dealer: 'Heatherbrae' }, { chassis: null, dealer: 'Geelong' }, { chassis: 'SRC000005', dealer: 'Geelong' }], pending: [] },
  events: {}, imports: {}, meta: {},
});
const portal = {
  SRC000001: { a: { originalDealer: 'Geelong', reallocatedTo: 'Marsden Point', submitTime: '27/11/2026, 03:53:50 pm', status: 'Ready for Dispatch' } },
  SRC000002: { a: { originalDealer: 'Leisure Lion', reallocatedTo: 'Heatherbrae', submitTime: '01/10/2026, 09:00:00 am', status: 'completed' },
               b: { originalDealer: 'Heatherbrae', reallocatedTo: 'ST James', submitTime: '26/11/2026, 03:48:10 pm', status: 'completed' } },
  SRC000003: { a: { originalDealer: 'Geelong', reallocatedTo: 'ST James', submitTime: '25/11/2026, 10:58:53 am', status: 'completed' } },
  SRC000004: { a: { originalDealer: 'Geelong', reallocatedTo: 'ST James', submitTime: '20/11/2026, 12:05:00 pm', status: 'completed' } },
  SRC000005: { a: { originalDealer: 'Geelong', reallocatedTo: 'Vanari', submitTime: '28/11/2026, 12:00:00 am', status: 'Van on the sea' } },
};
const view = (state, extra = {}) => buildReallocations({ requests: collectRequests(portal, state.reallocations?.manual), state, ...extra });
const row = (v, c) => v.rows.find(r => r.chassis === c);

test('Portal submit time is parsed as local 24h time', () => {
  assert.equal(portalTime('27/11/2026, 03:53:50 pm'), '2026-11-27T15:53:50');
  assert.equal(portalTime('01/12/2026, 12:05:00 am'), '2026-12-01T00:05:00');
  assert.equal(portalTime('nonsense'), '');
});

test('CRM dealer comes from the store code first, then the Stock store name', () => {
  assert.equal(crmDealer({ crmDealerCode: '3121', crmCustomer: 'SNOWY RIVER GEELONG' }, refs).dealer, 'ST James');
  assert.equal(crmDealer({ crmCustomer: 'LEISURE LION - Newcastle' }, refs).dealer, 'Heatherbrae');
  assert.equal(crmDealer({ crmCustomer: 'Jo Bloggs' }, refs), null);
  assert.equal(crmDealer({ crmCustomer: 'VANARI CARAVANS' }, refs), null, 'ambiguous company names are not guessed');
});

test('buckets: checking / awaiting / confirmed / done, latest request per chassis', () => {
  const v = view(baseState());
  assert.equal(row(v, 'SRC000001').bucket, 'checking');
  assert.ok(row(v, 'SRC000001').flags.some(f => f.code === 'crmDiffers' && f.level === 'danger'));
  const r2 = row(v, 'SRC000002');
  assert.equal(r2.bucket, 'awaiting'); assert.equal(r2.to, 'ST James'); assert.equal(r2.history.length, 1); assert.equal(r2.slotRow, 2);
  assert.equal(row(v, 'SRC000003').bucket, 'done');
  assert.equal(row(v, 'SRC000004').bucket, 'confirmed'); assert.equal(row(v, 'SRC000004').autoConfirmed, true);
  const r5 = row(v, 'SRC000005');
  assert.equal(r5.to, 'Marsden Point', 'Portal "Vanari" is Orderdesk "Marsden Point"'); assert.equal(r5.bucket, 'awaiting'); assert.equal(r5.crmVia, 'code');
  assert.deepEqual(v.counts, { checking: 1, awaiting: 2, confirmed: 1, done: 1 });
  assert.equal(v.rows[0].bucket, 'checking', 'checking rows come first');
});

test('Portal Finished status counts as dispatched even when Orderdesk lags', () => {
  const v = view(baseState(), { portalSchedule: portalScheduleIndex([{ Chassis: 'SRC000002', 'Regent Production': 'Finished', Dealer: 'ST James' }]) });
  assert.equal(row(v, 'SRC000002').bucket, 'done');
});

test('confirming moves the order and its Orderlist row (same slot) to the new dealer; undo restores both', () => {
  const s0 = baseState();
  const s1 = confirmReallocation(s0, { chassis: 'SRC000002', requestId: 'b', to: 'ST James', by: 'Leo', now: '2026-11-30T01:00:00.000Z' });
  assert.equal(s1.orders.SRC000002.dealer, 'ST James');
  assert.deepEqual(s1.schedule.rows[0], { chassis: 'SRC000002', dealer: 'ST James' });
  assert.equal(s0.orders.SRC000002.dealer, 'Heatherbrae', 'pure');
  const ev = Object.values(s1.events)[0];
  assert.deepEqual(ev.changes.map(c => c.field), ['dealer', 'slotDealer']); assert.equal(ev.reallocation.by, 'Leo');
  const v = view(s1); assert.equal(row(v, 'SRC000002').bucket, 'confirmed'); assert.equal(row(v, 'SRC000002').confirmation.current, true);
  // The save path's slot rules leave a dealer change alone (no new slot, nothing released).
  assert.deepEqual(reconcileSchedule(s0, s1).schedule.rows, s1.schedule.rows);
  const s2 = revertReallocation(s1, { chassis: 'SRC000002', now: '2026-11-30T02:00:00.000Z' });
  assert.equal(s2.orders.SRC000002.dealer, 'Heatherbrae'); assert.equal(s2.schedule.rows[0].dealer, 'Heatherbrae');
  assert.equal(s2.reallocations.confirmed.SRC000002, undefined);
  assert.equal(row(view(s2), 'SRC000002').bucket, 'awaiting');
});

test('undo is refused when the dealer was changed again afterwards', () => {
  const s1 = confirmReallocation(baseState(), { chassis: 'SRC000002', requestId: 'b', to: 'ST James' });
  s1.orders.SRC000002 = { ...s1.orders.SRC000002, dealer: 'Geelong' };
  assert.throws(() => revertReallocation(s1, { chassis: 'SRC000002' }), /cannot undo/);
});

test('manual reallocations follow the same flow and can be deleted until confirmed', () => {
  const s0 = baseState();
  assert.throws(() => addManualReallocation(s0, { chassis: 'SRC999999', to: 'Geelong' }), /not in Orderdesk/);
  assert.throws(() => addManualReallocation(s0, { chassis: 'SRC000004', to: 'ST James' }), /Already/);
  const s1 = addManualReallocation(s0, { chassis: 'src-000004', to: 'Heatherbrae', note: 'swap', by: 'Leo', now: '2026-11-30T03:00:00.000Z' });
  const id = Object.keys(s1.reallocations.manual)[0];
  const r = row(view(s1), 'SRC000004');
  assert.equal(r.source, 'manual'); assert.equal(r.to, 'Heatherbrae'); assert.equal(r.from, 'ST James'); assert.equal(r.bucket, 'checking', 'CRM still says Perth');
  const s2 = deleteManualReallocation(s1, { id });
  assert.equal(row(view(s2), 'SRC000004').source, 'portal');
});

test('a manual entry made after a Portal request the same day is the latest one; unknown dealers are refused', () => {
  const s0 = baseState();
  // Portal request for SRC000005 is 28/11 00:00 Melbourne; this manual entry is 28/11 09:00 Melbourne (= 27/11 22:00 UTC).
  const s1 = addManualReallocation(s0, { chassis: 'SRC000005', to: 'st james', now: '2026-11-27T22:00:00.000Z' });
  assert.equal(melbourneTime('2026-11-27T22:00:00.000Z'), '2026-11-28T09:00:00');
  const r = row(view(s1), 'SRC000005');
  assert.equal(r.source, 'manual'); assert.equal(r.to, 'ST James', 'typed spelling is stored as the Orderdesk dealer name'); assert.equal(r.history.length, 1);
  assert.throws(() => addManualReallocation(s0, { chassis: 'SRC000005', to: 'Gelong' }), /Unknown dealer/);
});

test('commerce index is mapped to Orderdesk dealers as a second opinion only', () => {
  const com = commerceIndex({ k: ['SRC000001', 'so', 'po', 'CREATED', 'CREATED', 1, 'VANARI CARAVANS - MARSDEN POINT', '204679'] }, refs);
  const r = row(view(baseState(), { commerce: com }), 'SRC000001');
  assert.equal(r.commerceDealer, 'Marsden Point'); assert.equal(r.bucket, 'checking', 'Commerce does not decide the bucket');
});

test('CRM import keeps the dealer store code without changing the Orderdesk dealer', () => {
  const state = { orders: { SRC000001: order('SRC000001', 'Geelong', { crmCustomer: 'SNOWY RIVER GEELONG', crmModelYear: '2026', crmModel: 'SRC24' }) }, events: {}, imports: {}, meta: {}, refs };
  const { state: next } = applyReport(state, [{ chassis: 'SRC000001', quoteStatus: 'BUYER ORDERED', description: '2026-SRC24', dealerCode: '<204679>', customer: 'VANARI CARAVANS - MARSDEN POINT', expectedDate: null, sourceRow: 2 }], { batchId: 'b1', fileName: 'r.xlsx', businessDate: '2026-11-30', reportDate: '2026-11-30', now: '2026-11-30T00:00:00Z' });
  assert.equal(next.orders.SRC000001.crmDealerCode, '204679');
  assert.equal(next.orders.SRC000001.dealer, 'Geelong');
});

test('SAP + Portal schedule (API): 待确认 / 等待确认 / ready, and an automatic confirmation goes to History', () => {
  const sched = portalScheduleIndex([{ Chassis: 'SRC000002', Dealer: 'Heatherbrae', 'Regent Production': 'Van on the sea' }, { Chassis: 'SRC000001', Dealer: 'Marsden Point' }]);
  let v = view(baseState(), { portalSchedule: sched });
  const r2 = row(v, 'SRC000002');
  assert.equal(r2.bucket, 'awaiting'); assert.equal(r2.sapMatches, true); assert.equal(r2.apiMatches, false); assert.equal(r2.ready, false, 'API still shows the old dealer');
  assert.equal(row(v, 'SRC000001').bucket, 'checking', 'API agrees but SAP does not: stays 待确认'); assert.equal(row(v, 'SRC000001').ready, false);
  v = view(baseState(), { portalSchedule: portalScheduleIndex([{ Chassis: 'SRC000002', Dealer: 'Perth', 'Regent Production': 'Van on the sea' }]) });
  const ready = row(v, 'SRC000002');
  assert.equal(ready.ready, true, 'Portal "Perth" is ST James = SAP = request');
  const s1 = confirmReallocation(baseState(), { chassis: 'SRC000002', requestId: ready.requestId, to: ready.to, by: 'auto', auto: true, now: '2026-12-01T03:00:00.000Z' });
  assert.equal(s1.schedule.rows[0].dealer, 'ST James'); assert.equal(s1.reallocations.confirmed.SRC000002.auto, true);
  const after = row(view(s1, { portalSchedule: portalScheduleIndex([{ Chassis: 'SRC000002', Dealer: 'Perth' }]) }), 'SRC000002');
  assert.equal(after.bucket, 'confirmed'); assert.equal(after.confirmation.auto, true); assert.equal(after.ready, false);
});

test('without a store code the SAP Commerce index stands in for SAP', () => {
  const s = baseState(); s.orders.SRC000005 = { ...s.orders.SRC000005, crmDealerCode: '', crmCustomer: 'Jo Bloggs' };
  const com = commerceIndex({ k: ['SRC000005', 'so', 'po', 'CREATED', 'CREATED', 1, 'VANARI CARAVANS - MARSDEN POINT', '204679'] }, refs);
  const r = row(view(s, { commerce: com }), 'SRC000005');
  assert.equal(r.sapDealer, 'Marsden Point'); assert.equal(r.bucket, 'awaiting');
  assert.equal(row(view(s), 'SRC000005').bucket, 'checking', 'no SAP information at all: 待确认');
});
