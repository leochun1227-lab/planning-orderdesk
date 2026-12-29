import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCATION_STATUS, liveProductionStatus, planLiveProductionStatus as planProductionStatus, applyLiveProductionStatus as applyProductionStatus, statusSourceProblems, statusRank, SYNC_SOURCE } from '../lib/live-production-status.mjs';
import { changeKinds } from '../lib/schedule-changes.mjs';

const today = '2026-12-03';
const order = (id, productionStatus = '', extra = {}) => ({ id, chassis: id, dealer: 'Geelong', customer: 'Stock', status: 'active', productionStatus, ...extra });
const stateOf = (...orders) => ({ orders: Object.fromEntries(orders.map(o => [o.id, o])), events: {}, meta: { lastReportDate: '2026-12-03' } });
const row = (chassis, group) => ({ chassis, group, empty: false });

test('the AU production location table is Planning\'s (the workbook\'s Reference sheet)', () => {
  assert.deepEqual(LOCATION_STATUS, { 'caravan-store': 'Van Arrived', 'pre-assembly': 'Van Arrived', received: 'Van Arrived',
    qc: 'Production Commenced Regent', production: 'Production Commenced Regent', transport: 'Ready for Dispatch' });
});

test('one van: SAP goods issue, then the AU location, then goods receipt / the line', () => {
  const st = x => liveProductionStatus({ today, ...x })?.status ?? null;
  assert.equal(st({ sap: { grAt: '2026-11-01', giAt: '2026-11-20' }, au: { location: 'transport' }, group: 'transport' }), 'Finished');
  for (const [location, status] of Object.entries(LOCATION_STATUS)) assert.equal(st({ sap: { grAt: '2026-11-01', giAt: '' }, au: { location } }), status);
  assert.equal(st({ au: { location: 'QC ' } }), 'Production Commenced Regent', 'case and spaces do not matter');
  assert.equal(st({ au: { location: 'production' }, group: 'sea' }), 'Production Commenced Regent', 'the AU system has it although the line still shows it at sea');
  assert.equal(st({ sap: { grAt: '2026-11-01', giAt: '' }, au: null, group: 'au' }), 'Van Arrived', 'received in SAP, not in the AU system yet');
  assert.equal(st({ group: 'sea' }), 'Van on the sea');
  assert.equal(st({ group: 'cn' }), 'Production Commenced Longtree');
  for (const group of ['locked', 'customers', 'processing', 'rolling', 'later', 'dealership', undefined]) assert.equal(st({ group }), null);
  assert.equal(st({ sap: { giAt: '2026-12-04' }, group: 'cn' }), 'Production Commenced Longtree', 'a goods issue dated after today is not one yet');
  assert.equal(st({ au: { location: 'somewhere-new' } }), null, 'a location Planning has not mapped says nothing');
  assert.deepEqual(liveProductionStatus({ sap: { giAt: '2026-12-01' }, today }), { status: 'Finished', exact: true, from: 'sapGi' });
  assert.equal(liveProductionStatus({ sap: { grAt: '2026-12-01' }, today }).exact, false);
});

test('a run: only evidence changes a status, and only forwards unless the AU system gives a location', () => {
  const state = stateOf(
    order('SRC1', 'Ready for Dispatch'),              // goods issue → Finished
    order('SRC2', 'Van on the sea'),                  // AU system: transport
    order('SRC3', 'Ready for Dispatch'),              // AU system: back in QC → the status follows it back
    order('SRC4', 'Ready for Dispatch'),              // left the AU system, goods receipt only, no goods issue → kept
    order('SRC5', ''),                                // goods receipt only → Van Arrived
    order('SRC6', 'Van Arrived'),                     // the line shows 海运: never back
    order('SRC7', ''),                                // 海运
    order('SRC8', ''),                                // 国内生产
    order('SRC9', 'Production Commenced Longtree'),   // 国内生产 already → nothing
    order('SRC10', 'Van on the sea'),                 // nothing known → kept
    order('SRC11', ''),                               // locked line → stays blank
    order('SRC12', 'Finished', { status: 'completed' }),
    order('SRC13', 'Van Arrived', { status: 'cancelled' }),
    order('SRV14', ''), order('SRM15', 'Van Arrived'),    // no AU location, SAP alone does not change SRV / SRM
    order('SRV18', ''), order('SRM19', ''), order('SRM20', 'Van Arrived'),   // Longtree only fills blanks
    order('SRC16', 'Production Commenced Regent'),    // same as live → nothing
    order('SRC17', 'finished'),                       // Finished, however it is written, stays
  );
  const sap = new Map([['SRC1', { grAt: '2026-10-01', giAt: '2026-11-20' }], ['SRC2', { grAt: '2026-11-25', giAt: '' }], ['SRC3', { grAt: '2026-10-01', giAt: '' }],
    ['SRC4', { grAt: '2026-10-01', giAt: '' }], ['SRC5', { grAt: '2026-12-02', giAt: '' }], ['SRV14', { grAt: '2026-10-01', giAt: '2026-11-01' }], ['SRM15', { grAt: '2026-10-01', giAt: '2026-11-01' }],
    ['SRC12', { giAt: '2026-10-01' }], ['SRC13', { giAt: '2026-10-01' }], ['SRC16', { grAt: '2026-11-01', giAt: '' }], ['SRC17', { grAt: '2026-11-01', giAt: '' }]]);
  const prod = new Map([['SRC2', { location: 'transport' }], ['SRC3', { location: 'qc' }], ['SRC16', { location: 'production' }], ['SRC17', { location: 'qc' }]]);
  const rows = [row('SRC-2', 'transport'), row('SRC-3', 'au'), row('SRC-5', 'au'), row('SRC-6', 'sea'), row('SRC-7', 'sea'), row('SRC-8', 'cn'), row('SRC-9', 'cn'), row('SRC-11', 'locked'),
    row('SRV-14', 'au'), row('SRC-16', 'au'), row('SRV-18', 'cn'), row('SRM-19', 'sea'), row('SRM-20', 'cn'), { chassis: '', group: 'cn', empty: true }];
  const plan = planProductionStatus(state, { rows, sap, prod, today });
  assert.deepEqual(plan.map(p => [p.id, p.before, p.after, p.from, p.completes]), [
    ['SRC1', 'Ready for Dispatch', 'Finished', 'sapGi', true],
    ['SRC2', 'Van on the sea', 'Ready for Dispatch', 'auLocation', false],
    ['SRC3', 'Ready for Dispatch', 'Production Commenced Regent', 'auLocation', false],
    ['SRC5', '', 'Van Arrived', 'sapGr', false],
    ['SRC7', '', 'Van on the sea', 'line', false],
    ['SRC8', '', 'Production Commenced Longtree', 'line', false],
    ['SRV18', '', 'Production Commenced Longtree', 'line', false],
    ['SRM19', '', 'Van on the sea', 'line', false],
  ]);
  assert.deepEqual(planProductionStatus(state, { rows: [], sap: new Map(), prod: new Map(), today }), [], 'no source data: nothing changes, nothing is blanked');
  assert.ok(statusRank('Finished') > statusRank('ready for dispatch') && statusRank('') === 0 && statusRank('PO sent to LT') === 0);
});

test('SRM and SRV follow AU locations even with older values, without completing orders or changing locked statuses', () => {
  const state = stateOf(
    order('SRM1', 'Van on the sea', {chassis:'SRM-1'}),
    order('SRM2', 'Van Arrived'), order('SRV3', 'Production Commenced Regent'),
    order('SRV4', 'Ready for Dispatch'), order('SRV5', 'Van on the sea'),
    order('SRM6', 'Finished'), order('SRV7', 'Van Arrived', {status:'cancelled'}),
    order('SRM8', 'Van on the sea', {status:'completed'}), order('SRM9','Van Arrived'),
    order('SRV10', ''), order('SRM11','Van on the sea'),
  );
  const prod = new Map(Object.entries({SRM1:'production',SRM2:' QC ',SRV3:'Transport',SRV4:'qc',SRV5:'received',
    SRM6:'received',SRV7:'production',SRM8:'qc',SRM9:'unknown',SRV10:'pre-assembly',SRM11:'caravan-store'})
    .map(([id,location])=>[id,{location}]));
  const options = {prod,today,rows:[row('SRM1','sea'),row('SRM9','cn'),row('SRV10','sea')]};
  const plan = planProductionStatus(state,options);
  assert.deepEqual(plan.map(p=>[p.id,p.after]),[
    ['SRM1','Production Commenced Regent'],['SRM2','Production Commenced Regent'],
    ['SRV3','Ready for Dispatch'],['SRV4','Production Commenced Regent'],
    ['SRV5','Van Arrived'],['SRV10','Van Arrived'],['SRM11','Van Arrived'],
  ]);
  const result = applyProductionStatus(state,plan);
  assert.equal(result.finished,0);
  assert.equal(result.state.orders.SRV3.status,'active');
  assert.ok(Object.values(result.state.events).every(e=>e.statusFrom==='auLocation'));
  assert.deepEqual(planProductionStatus(result.state,options),[]);
});

test('applying: status and completion are written with a bookkeeping event; pure and repeatable', () => {
  const state = stateOf(order('SRC1', 'Ready for Dispatch'), order('SRC2', 'Van on the sea'), order('SRC3', 'Van Arrived'));
  const frozen = structuredClone(state);
  const sap = new Map([['SRC1', { giAt: '2026-11-20' }]]), prod = new Map([['SRC2', { location: 'received' }]]);
  const plan = planProductionStatus(state, { rows: [], sap, prod, today });
  const now = '2026-12-03T04:00:00.000Z', r = applyProductionStatus(state, plan, { now });
  assert.deepEqual(state, frozen, 'the input is not changed');
  assert.deepEqual([r.changed, r.finished], [2, 1]);
  assert.deepEqual([r.state.orders.SRC1.productionStatus, r.state.orders.SRC1.status, r.state.orders.SRC1.updatedAt], ['Finished', 'completed', now]);
  assert.deepEqual([r.state.orders.SRC2.productionStatus, r.state.orders.SRC2.status], ['Van Arrived', 'active']);
  assert.equal(r.state.orders.SRC3, state.orders.SRC3, 'an order with no change is the same object');
  const events = Object.values(r.state.events);
  assert.equal(events.length, 2);
  const e1 = events.find(e => e.orderId === 'SRC1'), e2 = events.find(e => e.orderId === 'SRC2');
  assert.deepEqual(e1.changes, [{ field: 'productionStatus', before: 'Ready for Dispatch', after: 'Finished' }, { field: 'status', before: 'active', after: 'completed' }]);
  assert.deepEqual(e2.changes, [{ field: 'productionStatus', before: 'Van on the sea', after: 'Van Arrived' }]);
  assert.deepEqual([e1.type, e1.date, e1.at, e1.migration, e1.sourceKind, e1.statusFrom, e1.dealer], ['changed', '2026-12-03', now, true, SYNC_SOURCE, 'sapGi', 'Geelong']);
  assert.equal(e1.id, 'productionLive_20261203040000000_SRC1');
  assert.deepEqual(changeKinds(e1, r.state.orders.SRC1), [], 'not listed in the 排产表 change filters');
  assert.deepEqual(r.state.meta, { lastReportDate: '2026-12-03', productionStatusSync: { at: now, changed: 2, finished: 1 } });
  // the next run finds nothing left to do
  assert.deepEqual(planProductionStatus(r.state, { rows: [], sap, prod, today }), []);
  const again = applyProductionStatus(r.state, [], { now });
  assert.equal(again.state, r.state); assert.equal(again.changed, 0);
  // a plan that is out of date (the order was cancelled in between) is skipped
  const cancelled = { ...state, orders: { ...state.orders, SRC1: { ...state.orders.SRC1, status: 'cancelled' } } };
  assert.equal(applyProductionStatus(cancelled, plan.filter(p => p.id === 'SRC1'), { now }).state, cancelled);
});

test('a run needs every source: SAP, the AU production system, Longtree and the Portal board', () => {
  const ok = { at: '2026-12-03T03:00:00Z', error: '', count: 100, configured: true };
  assert.deepEqual(statusSourceProblems({ sap: ok, prod: ok, longtree: ok, portal: ok, tms: { error: 'x' } }), []);
  assert.deepEqual(statusSourceProblems({ sap: ok, prod: { ...ok, error: 'timeout' }, longtree: { ...ok, count: 0 }, portal: ok }), ['prod', 'longtree']);
  assert.deepEqual(statusSourceProblems({ sap: { ...ok, configured: false }, prod: ok, longtree: ok }), ['sap', 'portal']);
  assert.deepEqual(statusSourceProblems(), ['sap', 'prod', 'longtree', 'portal']);
});
