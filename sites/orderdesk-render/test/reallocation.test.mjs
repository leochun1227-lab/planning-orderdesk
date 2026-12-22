import test from 'node:test';
import assert from 'node:assert/strict';
import { changeOrderDealer, dismissReallocation, noteDispatched, portalTime, melbourneTime, collectRequests, collectDeleted, collectCustomerEdits, createReallocationSource, buildReallocations, crmDealer, confirmReallocation, revertReallocation, addManualReallocation, deleteManualReallocation, portalScheduleIndex, commerceIndex } from '../lib/reallocation.mjs';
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
  assert.deepEqual(v.counts, { checking: 1, awaiting: 2, confirmed: 1, done: 1, deleted: 0, deletedApplied: 0, dismissed: 0 });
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
  assert.equal(r2.bucket, 'awaiting'); assert.equal(r2.sapMatches, true); assert.equal(r2.apiMatches, false); assert.equal(r2.ready, true, 'SAP shows the new dealer: applied automatically, the Portal schedule (API) is not waited for');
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

// ---- Requests deleted on the Portal's Reallocation page (Delete button / Dispatched Status Issue), 2026-12-02 ----
const without = (node, chassis, id) => { const copy = structuredClone(node); delete copy[chassis][id]; if (!Object.keys(copy[chassis]).length) delete copy[chassis]; return copy; };
const tombstone = (chassis, id, extra = {}) => ({ [chassis]: { [id]: { ...portal[chassis][id], deletedAt: '02/12/2026, 10:15:00 am', deletedAtIso: '2026-12-01T23:15:00.000Z', deleteReason: 'manual', ...extra } } });

test('a request deleted on the Portal leaves the lists and is shown as deleted', () => {
  const state = baseState();
  const live = without(portal, 'SRC000001', 'a'), gone = collectDeleted(tombstone('SRC000001', 'a'));
  assert.deepEqual(gone.map(d => [d.chassis, d.id, d.to, d.deletedAt, d.reason]), [['SRC000001', 'a', 'Marsden Point', '2026-12-02T10:15:00', 'manual']]);
  const v = buildReallocations({ requests: collectRequests(live), deleted: gone, state });
  assert.equal(row(v, 'SRC000001'), undefined, 'no longer a request to check');
  assert.equal(v.counts.checking, 0); assert.equal(v.counts.deleted, 1); assert.equal(v.counts.deletedApplied, 0);
  const d = v.deleted[0];
  assert.equal(d.bucket, 'deleted'); assert.equal(d.chassis, 'SRC000001'); assert.equal(d.to, 'Marsden Point'); assert.equal(d.orderdeskDealer, 'Geelong'); assert.equal(d.applied, false);
});

test('when the latest request is deleted the chassis falls back to its earlier request', () => {
  const live = without(portal, 'SRC000002', 'b'), gone = collectDeleted(tombstone('SRC000002', 'b', { deleteReason: 'Dispatched Status Issue', issue: { type: 'Dispatched Status Issue' } }));
  const v = buildReallocations({ requests: collectRequests(live), deleted: gone, state: baseState() });
  const r = row(v, 'SRC000002');
  assert.equal(r.requestId, 'a'); assert.equal(r.to, 'Heatherbrae'); assert.equal(r.bucket, 'confirmed', 'the order already is at Heatherbrae');
  assert.equal(v.deleted[0].reason, 'Dispatched Status Issue'); assert.equal(v.deleted[0].issue, 'Dispatched Status Issue');
});

test('deleted after Orderdesk had applied it: flagged, and the undo still works', () => {
  const s1 = confirmReallocation(baseState(), { chassis: 'SRC000002', requestId: 'b', to: 'ST James', by: 'auto', auto: true, now: '2026-12-01T03:00:00.000Z' });
  const live = without(portal, 'SRC000002', 'b'), gone = collectDeleted(tombstone('SRC000002', 'b'));
  const v = buildReallocations({ requests: collectRequests(live), deleted: gone, state: s1 });
  assert.equal(v.counts.deletedApplied, 1);
  assert.equal(v.deleted[0].applied, true); assert.equal(v.deleted[0].confirmation.previousDealer, 'Heatherbrae'); assert.equal(v.deleted[0].orderdeskDealer, 'ST James');
  const s2 = revertReallocation(s1, { chassis: 'SRC000002', now: '2026-12-02T00:00:00.000Z' });
  assert.equal(s2.orders.SRC000002.dealer, 'Heatherbrae'); assert.equal(s2.schedule.rows[0].dealer, 'Heatherbrae');
  assert.equal(buildReallocations({ requests: collectRequests(live), deleted: gone, state: s2 }).counts.deletedApplied, 0);
});

test('the source reads /reallocationDeleted next to /reallocation and survives its absence', async () => {
  const calls = [];
  const fetcher = async url => { calls.push(url); if (url.endsWith('/reallocation.json')) return { ok: true, json: async () => portal }; if (url.endsWith('/reallocationDeleted.json')) return { ok: true, json: async () => null }; return { ok: false, status: 404, json: async () => null }; };
  const src = createReallocationSource({ portalUrl: 'https://portal.example/reallocation', commerceUrl: 'off', fetcher });
  const got = await src.current();
  assert.deepEqual(calls.sort(), ['https://portal.example/reallocation.json', 'https://portal.example/reallocationDeleted.json']);
  assert.deepEqual(got.deleted, {}); assert.equal(Object.keys(got.requests).length, 5); assert.equal(got.status.deleted.error, '');
  const failing = createReallocationSource({ portalUrl: 'https://portal.example/reallocation', commerceUrl: 'off', fetcher: async url => url.endsWith('Deleted.json') ? { ok: false, status: 401, json: async () => null } : { ok: true, json: async () => portal } });
  const second = await failing.current();
  assert.deepEqual(second.deleted, {}); assert.equal(second.status.deleted.error, 'HTTP 401'); assert.equal(Object.keys(second.requests).length, 5, 'requests still served');
});

test('customer names typed on the Portal page: the newest edit per chassis, snapshots are not edits', () => {
  const node = {
    'src-000001': { a: { reallocatedTo: 'Marsden Point', customer: 'Stock' },                                                             // snapshot at submit time only
                    b: { reallocatedTo: 'Geelong', customer: 'Old Name', customerEdit: { name: 'Old Name', atIso: '2026-12-01T01:00:00.000Z', previous: 'Stock' } } },
    SRC000001: { c: { reallocatedTo: 'Geelong', customer: 'Sam  Smith ', customerEdit: { name: 'Sam  Smith ', atIso: '2026-12-02T01:00:00.000Z', previous: 'Old Name' } } },
    SRC000002: { a: { reallocatedTo: 'ST James', customer: 'X', customerEdit: { name: '', atIso: '2026-12-02T01:00:00.000Z' } }, b: { customer: 'Y', customerEdit: { name: 'Y', at: '02/12/2026, 10:00:00 am' } } },
  };
  assert.deepEqual(collectCustomerEdits(node), [{ chassis: 'SRC000001', requestId: 'c', name: 'Sam Smith', at: '2026-12-02T01:00:00.000Z', previous: 'Old Name' }]);
  assert.deepEqual(collectCustomerEdits(portal), []);
});

test('工作台: Planning moves an order to another dealer by hand; it is a confirmed manual reallocation and can be undone', () => {
  const s0 = baseState(), moved = changeOrderDealer(s0, { chassis: 'SRC-000001', to: 'st james', by: 'Amy', now: '2026-12-22T01:00:00.000Z' });
  assert.equal(moved.orders.SRC000001.dealer, 'ST James');
  const conf = moved.reallocations.confirmed.SRC000001;
  assert.equal(conf.to, 'ST James'); assert.equal(conf.by, 'Amy'); assert.equal(moved.reallocations.manual[conf.requestId].to, 'ST James');
  assert.equal(revertReallocation(moved, { chassis: 'SRC000001' }).orders.SRC000001.dealer, s0.orders.SRC000001.dealer);
  assert.throws(() => changeOrderDealer(s0, { chassis: 'SRC000001', to: 'Nowhere Caravans' }), /Unknown dealer/);
  assert.throws(() => changeOrderDealer(s0, { chassis: 'SRC000001', to: s0.orders.SRC000001.dealer }), /Already/);
});

test('待确认 › 删除 takes a request off the list until a newer request arrives; the work log notes newly dispatched vans', () => {
  const s0 = baseState(), v0 = view(s0), r1 = row(v0, 'SRC000001');
  const s1 = dismissReallocation(s0, { chassis: 'SRC-000001', requestId: r1.requestId, by: 'Amy', now: '2026-12-22T02:00:00.000Z' });
  const v1 = view(s1);
  assert.equal(v1.rows.some(r => r.chassis === 'SRC000001'), false); assert.equal(v1.counts.dismissed, 1); assert.equal(v1.counts.checking, v0.counts.checking - 1);
  assert.throws(() => dismissReallocation(s0, { chassis: 'SRC000001' }), /Invalid/);
  // work log: the first run only takes stock, later ones stamp the time
  const done0 = v0.rows.filter(r => r.bucket === 'done'); assert.ok(done0.length > 0);
  const s2 = noteDispatched(s0, v0.rows, '2026-12-22T03:00:00.000Z');
  assert.equal(s2.reallocations.doneSeen[done0[0].chassis].at, '', 'already dispatched when the log started');
  assert.equal(noteDispatched(s2, v0.rows), s2, 'nothing new: same state');
  const s3 = noteDispatched(s2, [...v0.rows, { chassis: 'SRC000099', requestId: 'x9', bucket: 'done' }], '2026-12-22T04:00:00.000Z');
  assert.equal(s3.reallocations.doneSeen.SRC000099.at, '2026-12-22T04:00:00.000Z');
  assert.equal(row(view(s2), done0[0].chassis).doneAt, '');
});
