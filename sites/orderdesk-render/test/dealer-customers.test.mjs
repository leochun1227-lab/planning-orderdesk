import test from 'node:test';
import assert from 'node:assert/strict';
import { dealerCustomerView, editDealerCustomer, OWN_DEALERS, applyPortalCustomerEdits, pendingPortalCustomerEdits, PORTAL_CUSTOMER_BY } from '../lib/dealer-customers.mjs';
import { applyReport } from '../lib/order-engine.mjs';

const o = (id, dealer, extra = {}) => ({ id, chassis: id.slice(0, 3) + '-' + id.slice(3), dealer, customer: 'Stock', crmCustomer: 'REGENT RV - PERTH', status: 'active', modelYear: '2026', model: 'SRC22', slotRow: 10, ...extra });
const base = () => ({ orders: { SRC000001: o('SRC000001', 'ST James'), SRC000002: o('SRC000002', 'Toowoomba'), SRC000003: o('SRC000003', 'Geelong', { status: 'completed' }), SRC000004: o('SRC000004', 'Frankston', { status: 'cancelled' }) }, events: {}, imports: {}, meta: {} });

test('only the five dealerships, active orders unless completed are asked for', () => {
  assert.deepEqual(OWN_DEALERS, ['ST James', 'Geelong', 'Frankston', 'Launceston', 'Traralgon']);
  assert.deepEqual(dealerCustomerView(base()).rows.map(r => r.id), ['SRC000001']);
  assert.deepEqual(dealerCustomerView(base(), { completed: true }).rows.map(r => r.id).sort(), ['SRC000001', 'SRC000003']);
});

test('a dealership changes its customer name; history is recorded and the SAP import keeps it', () => {
  const s1 = editDealerCustomer(base(), { chassis: 'src-000001', customer: '  Sam  Smith ', by: 'Perth – Sam', now: '2026-12-01T03:00:00.000Z' });
  assert.equal(dealerCustomerView(base()).rows[0].customer, 'REGENT RV - PERTH', 'the original name, not "Stock"');
  assert.equal(s1.orders.SRC000001.customer, 'Sam Smith'); assert.equal(s1.orders.SRC000001.customerManual, true);
  const v = dealerCustomerView(s1);
  assert.equal(v.rows[0].customer, 'Sam Smith');
  assert.deepEqual(v.history.map(h => [h.chassis, h.before, h.after, h.by]), [['SRC000001', 'REGENT RV - PERTH', 'Sam Smith', 'Perth – Sam']]);
  assert.equal(v.rows[0].lastEdit.by, 'Perth – Sam');
  assert.deepEqual(Object.values(s1.events)[0].changes, [{ field: 'customer', before: 'Stock', after: 'Sam Smith' }]);
  const s3 = editDealerCustomer(s1, { chassis: 'SRC000001', customer: 'Snowy River Geelong', now: '2026-12-01T04:00:00.000Z' });
  assert.equal(s3.orders.SRC000001.customer, 'Stock', 'a dealership name is classified as Stock for 产线 / 排产表'); assert.equal(dealerCustomerView(s3).rows[0].customer, 'Snowy River Geelong');
  const { state: s2 } = applyReport(s1, [{ chassis: 'SRC000001', quoteStatus: 'BUYER ORDERED', description: '2026-SRC22', dealerCode: '', customer: 'REGENT RV - PERTH', expectedDate: null, sourceRow: 2 }], { batchId: 'b', fileName: 'r', businessDate: '2026-12-02', reportDate: '2026-12-02', now: '2026-12-02T00:00:00Z' });
  assert.equal(s2.orders.SRC000001.customer, 'Sam Smith');
});

test('other dealers, cancelled orders and empty names are refused; no editor name needed', () => {
  assert.throws(() => editDealerCustomer(base(), { chassis: 'SRC000002', customer: 'A', by: 'x' }), /five dealerships/);
  assert.throws(() => editDealerCustomer(base(), { chassis: 'SRC000004', customer: 'A', by: 'x' }), /cancelled/);
  assert.throws(() => editDealerCustomer(base(), { chassis: 'SRC000001', customer: ' ', by: 'x' }), /required/);
  assert.equal(editDealerCustomer(base(), { chassis: 'SRC000001', customer: 'A' }).customerEdits[Object.keys(editDealerCustomer(base(), { chassis: 'SRC000001', customer: 'A' }).customerEdits)[0]].by, 'ST James', 'no name: recorded under the dealership');
  assert.throws(() => editDealerCustomer(base(), { chassis: 'SRC000001', customer: 'REGENT RV - PERTH', by: 'x' }), /No change/);
});

// ---- Customer names typed on the Dealer Portal's Reallocation page ----
const edit = (chassis, name, at = '2026-12-02T01:00:00.000Z', requestId = 'r1') => ({ chassis, requestId, name, at, previous: '' });

test('a Portal customer edit becomes the order\'s customer once, for any dealer, with history', () => {
  const s0 = base(), edits = [edit('SRC000002', 'Kenneth Hall'), edit('SRC000001', 'Snowy River Geelong'), edit('SRC000004', 'Nobody'), edit('SRC999999', 'Ghost')];
  assert.deepEqual(pendingPortalCustomerEdits(s0, edits).map(e => e.chassis), ['SRC000002', 'SRC000001'], 'cancelled and unknown orders are left alone');
  const { state: s1, applied } = applyPortalCustomerEdits(s0, edits, { now: '2026-12-02T02:00:00.000Z' });
  assert.deepEqual(applied.map(a => [a.chassis, a.before, a.after]), [['SRC000002', 'REGENT RV - PERTH', 'Kenneth Hall'], ['SRC000001', 'REGENT RV - PERTH', 'Snowy River Geelong']]);
  assert.equal(s1.orders.SRC000002.customer, 'Kenneth Hall'); assert.equal(s1.orders.SRC000002.customerManual, true); assert.equal(s1.orders.SRC000002.dealer, 'Toowoomba', 'not only the five dealerships');
  assert.equal(s1.orders.SRC000001.customer, 'Stock', 'a dealership name is still classified as Stock'); assert.equal(s1.orders.SRC000001.customerOriginal, 'Snowy River Geelong');
  assert.equal(s1.orders.SRC000004.customer, 'Stock'); assert.equal(Object.keys(s1.events).length, 2);
  const history = dealerCustomerView(s1).history;
  assert.deepEqual(history.map(h => [h.chassis, h.after, h.by]).sort(), [['SRC000001', 'Snowy River Geelong', PORTAL_CUSTOMER_BY], ['SRC000002', 'Kenneth Hall', PORTAL_CUSTOMER_BY]]);
  assert.equal(Object.values(s1.events)[0].date, '2026-12-02');
  assert.deepEqual(pendingPortalCustomerEdits(s1, edits), [], 'applied once');
  assert.equal(applyPortalCustomerEdits(s1, edits).state, s1);
});

test('a later change in Orderdesk is kept; only a newer Portal edit replaces it; the SAP import does not', () => {
  const edits = [edit('SRC000001', 'Sam Smith')];
  const { state: s1 } = applyPortalCustomerEdits(base(), edits, { now: '2026-12-02T02:00:00.000Z' });
  const s2 = editDealerCustomer(s1, { chassis: 'SRC000001', customer: 'Samuel Smith', by: 'Perth', now: '2026-12-02T03:00:00.000Z' });
  assert.equal(applyPortalCustomerEdits(s2, edits).state, s2, 'the same Portal edit is not applied again');
  const { state: s3 } = applyReport(s2, [{ chassis: 'SRC000001', quoteStatus: 'BUYER ORDERED', description: '2026-SRC22', dealerCode: '', customer: 'REGENT RV - PERTH', expectedDate: null, sourceRow: 2 }], { batchId: 'b', fileName: 'r', businessDate: '2026-12-03', reportDate: '2026-12-03', now: '2026-12-03T00:00:00Z' });
  assert.equal(s3.orders.SRC000001.customer, 'Samuel Smith');
  const { state: s4, applied } = applyPortalCustomerEdits(s3, [edit('SRC000001', 'Sam Smith Jr', '2026-12-04T01:00:00.000Z', 'r2')], { now: '2026-12-04T02:00:00.000Z' });
  assert.deepEqual(applied, [{ chassis: 'SRC000001', before: 'Samuel Smith', after: 'Sam Smith Jr' }]); assert.equal(s4.orders.SRC000001.customer, 'Sam Smith Jr');
});

test('an edit to the name Orderdesk already shows is only remembered', () => {
  const { state: s1, applied } = applyPortalCustomerEdits(base(), [edit('SRC000001', 'REGENT RV - PERTH')], { now: '2026-12-02T02:00:00.000Z' });
  assert.deepEqual(applied, []); assert.equal(Object.keys(s1.events).length, 0); assert.equal(s1.orders.SRC000001.customerManual, undefined);
  assert.deepEqual(pendingPortalCustomerEdits(s1, [edit('SRC000001', 'REGENT RV - PERTH')]), []);
});
