import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductionOrderRelease } from '../lib/production-order-release.mjs';

const today = '2027-01-28';
const row = (chassis, group, extra) => ({ chassis, group, ...extra });
const order = (chassis, extra) => ({ chassis, status: 'active', ...extra });
const weeks = (ids, waiting = []) => ({
  byChassis: new Map(ids.map(id => [id, { date: '2027-01-04' }])), waiting: new Set(waiting),
});

test('only SAP plans in AU or shipping qualify, including motorhomes and missing shipment details', () => {
  const rows = [row('SRV-1', 'sea', { live: { ship: { etaText: 'TBC' } } }), row('srv 1', 'sea'), row('SRC-2', 'au'),
    row('SRC3', 'cn'), row('SRC4', 'locked'), row('SRC5', 'transport'), row('SRC6', 'sea', { planningExcluded: true }),
    row('SRC7', 'au', { empty: true }), row('SRC8', 'sea')];
  const sapOrders = new Map(rows.map(r => [r.chassis.replace('-', ''), { type: 'plan', number: '100', salesOrder: '000020' }]));
  sapOrders.set('SRC8', { type: 'plan', number: '' });
  const result = buildProductionOrderRelease({ line: { today, rows }, sources: { campervanWeeks: weeks(['SRV1']) }, sapOrders });
  assert.deepEqual(result.planned.map(r => [r.id, r.salesOrder, r.eta]), [['SRC2', '000020', ''], ['SRV1', '000020', 'TBC']]);
  assert.deepEqual(result.motorhomes.map(r => r.id), ['SRV1']);
  assert.equal(result.motorhomes[0].salesOrder, '000020');
});

test('motorhomes use Portal weeks across all groups, including past weeks, unscheduled orders and Portal-only chassis', () => {
  const rows = [
    row('SRV-1', 'au', { live: { location: 'Received' }, auStart: '2027-01-11', auEnd: '2027-01-29' }),
    row('SRM-2', 'later'), row('srm 2', 'customers'), row('', 'cn'), row('SRC99', 'au'),
    row('SRV7', 'au', { live: { grAt: today } }), row('SRM8', 'sea', { auActual: today }), row('srv9', 'transport'),
    row('SRM10', 'dealership'), row('SRV11', 'au', { live: { location: 'pre-assembly' } }),
    row('SRV12', 'sea', { production: { location: 'QC' } }), row('SRV13', 'later'), row('SRV13', 'au', { auActual: today }),
  ];
  const orders = {
    SRV1: order('SRV-1'), SRM2: order('SRM-2', { forecastDate: '2027-10-01' }), SRM4: order('SRM-4'),
    SRV14: order('SRV14', { status: 'cancelled' }), SRV15: order('SRV15', { status: 'completed' }),
    SRM16: order('SRM16', { productionStatus: 'Production Commenced Regent' }),
    SRM17: order('SRM17', { productionStatus: 'Ready for Dispatch' }), SRV18: order('SRV18'),
    SRM19: order('SRM19'), SRV20: order(''), SRV21: order('SRV21', { productionStatus: 'Finished' }),
  };
  const sources = {
    campervanWeeks: weeks(['SRV1', 'SRV3', 'SRV7', 'SRV14', 'SRV15', 'SRV13', 'SRV18', 'SRC99'], ['SRM5']),
    motorhomeDispatch: new Map([['SRV18', '2027-01-27']]), prod: new Map([['SRM19', { location: 'production' }]]),
  };
  const view = buildProductionOrderRelease({ line: { rows, today }, state: { orders }, sources, sapOrders: new Map() });
  assert.equal(view.weeksAvailable, true);
  assert.deepEqual(view.motorhomes.map(r => [r.id, r.scheduleStatus]), [
    ['SRV1', 'scheduled'], ['SRV3', 'scheduled'], ['SRV7', 'scheduled'], ['SRM2', 'missing'], ['SRM4', 'missing'], ['SRM5', 'pool'],
  ]);
  assert.deepEqual(view.motorhomes.map(r => [r.id, r.week]), [
    ['SRV1', '2027-01-04'], ['SRV3', '2027-01-04'], ['SRV7', '2027-01-04'], ['SRM2', ''], ['SRM4', ''], ['SRM5', ''],
  ]);
});

test('a missing Portal schedule is distinct from an unallocated week and never borrows forecast dates', () => {
  const rows = [row('SRM1', 'cn', { auStart: today, auEnd: '2027-02-22' })];
  const view = buildProductionOrderRelease({ line: { rows, today }, sources: {}, sapOrders: new Map() });
  assert.equal(view.weeksAvailable, false);
  assert.equal(view.motorhomes[0].week, '');
  assert.equal(view.motorhomes[0].scheduleStatus, 'unavailable');
});

test('a fresh Portal read updates missing, pooled and scheduled labels without changing Orderdesk orders', () => {
  const state = { orders: { SRV21: order('SRV-21', { forecastDate: '2027-09-27' }) } };
  const original = structuredClone(state);
  for (const [copy, status, week] of [
    [weeks([]), 'missing', ''], [weeks([], ['SRV21']), 'pool', ''],
    [weeks(['SRV21']), 'scheduled', '2027-01-04'], [null, 'unavailable', ''],
  ]) {
    const result = buildProductionOrderRelease({ state, line: { today, rows: [] }, sources: { campervanWeeks: copy }, sapOrders: new Map() });
    assert.deepEqual(result.motorhomes, [{ id: 'SRV21', chassis: 'SRV-21', salesOrder: '', scheduleStatus: status, week }]);
  }
  assert.deepEqual(state, original);
});

test('motorhomes show SAP sales orders for both types and never substitute a plan or production number', () => {
  const sapOrders = new Map([
    ['SRM1', { type: 'production', number: '901', salesOrder: '0010003' }],
    ['SRV2', { type: 'plan', number: '902', salesOrder: '0010004' }],
    ['SRM3', { type: 'production', number: '903' }],
  ]);
  const view = buildProductionOrderRelease({
    line: { rows: [row('srm 3', 'cn')], today }, sapOrders,
    sources: { campervanWeeks: weeks(['SRM1'], ['SRV2']) },
  });
  assert.deepEqual(view.motorhomes.map(r => [r.id, r.salesOrder, r.scheduleStatus]), [
    ['SRM1', '0010003', 'scheduled'], ['SRM3', '', 'missing'], ['SRV2', '0010004', 'pool'],
  ]);
});
