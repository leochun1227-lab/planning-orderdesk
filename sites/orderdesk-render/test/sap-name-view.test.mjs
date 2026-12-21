import test from 'node:test';
import assert from 'node:assert/strict';
import { commerceIndex } from '../lib/reallocation.mjs';
import { sapNameView } from '../lib/sap-name-maintenance.mjs';

const row = (chassis, code, store, customer) => [chassis, 'SO', null, 'CREATED', null, 1, store, code, '', customer];

test('SAP orders without a chassis contribute BP, store and Stock names but no vehicles', () => {
  const commerce = commerceIndex({
    G_1: row(null, 'BP10', 'Outlet 10', 'Hilltop Caravans'),
    G_2: row('', 'BP2', 'Outlet 2', 'Hilltop Caravans'),
    G_3: row('  ', 'BP2', 'Outlet 2', 'Retail Customer'),
  });
  assert.equal(commerce.has(''), false);
  const view = sapNameView({}, commerce);
  const bps = view.bp.filter(r => r.key.startsWith('BP'));
  assert.deepEqual(bps.map(r => [r.key, r.count]), [['BP2', 0], ['BP10', 0]]);
  assert.deepEqual(view.store.filter(r => r.name.startsWith('Outlet')).map(r => [r.name, r.count]), [['Outlet 2', 0], ['Outlet 10', 0]]);
  const customer = view.customer.find(r => r.name === 'Hilltop Caravans');
  assert.equal(customer.value, 'stock');
  assert.equal(customer.count, 0);
  assert.deepEqual(customer.related.map(r => r.code), ['BP2', 'BP10']);
  assert.equal(view.customer.some(r => r.name === 'Retail Customer'), false);
});

test('a known chassis is counted only once alongside orders awaiting chassis assignment', () => {
  const commerce = commerceIndex({
    G_4: row(null, 'BP2', 'Outlet 2', 'Hilltop Caravans'),
    SRC000001: row('SRC-000001', 'BP2', 'Outlet 2', 'Hilltop Caravans'),
  });
  const orders = { SRC000001: { crmDealerCode: 'BP2', crmCustomer: 'Hilltop Caravans' } };
  const view = sapNameView({ orders }, commerce);
  assert.equal(commerce.get('SRC000001').code, 'BP2');
  assert.equal(view.bp.find(r => r.key === 'BP2').count, 1);
  assert.equal(view.store.find(r => r.name === 'Outlet 2').count, 1);
  assert.equal(view.customer.find(r => r.name === 'Hilltop Caravans').count, 1);
});

test('a person with parenthesized company details stays separate from the similarly named business', () => {
  const orders = { A: { crmCustomer: 'Alex (Sample Pty Ltd)' }, B: { crmCustomer: 'Alex Sample Pty Ltd' } };
  const rows = sapNameView({ orders }).customer.filter(r => r.name.startsWith('Alex'));
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.name, r.value])), {
    'Alex (Sample Pty Ltd)': 'customer', 'Alex Sample Pty Ltd': 'stock',
  });
});
