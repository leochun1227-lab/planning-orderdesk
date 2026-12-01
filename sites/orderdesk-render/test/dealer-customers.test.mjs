import test from 'node:test';
import assert from 'node:assert/strict';
import { dealerCustomerView, editDealerCustomer, OWN_DEALERS } from '../lib/dealer-customers.mjs';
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
