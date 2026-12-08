import test from 'node:test';
import assert from 'node:assert/strict';
import { foldSapOrders, encodeSapOrders, decodeSapOrders, sapOrderView } from '../lib/sap-orders.mjs';
import { portStatus } from '../lib/port-status.mjs';

test('SAP orders: one per chassis, a production order wins over a plan order, numbers lose leading zeros', () => {
  const { rows, planned, production } = foldSapOrders({
    planned: [['SRC-264001', '0000123456', '000000000000SRC21S', '2026-12-01', '2027-01-10', '2027-02-01', '0010046003'], ['SRC264002', '123457', 'SRC19', '20261201', '20270110', '', ''],
      ['SRC264002', '123458', 'SRC19', '2026-12-05', '2027-01-15', '', ''], ['bad', '', 'x'], 'junk'],
    production: [['SRC264001', '1000001', 'SRC21S', '2026-12-03', '2027-01-12', '2027-02-01', '10046003', 'ZP01']],
  });
  assert.deepEqual([planned, production], [3, 1]);
  assert.deepEqual(rows.get('SRC264001'), { type: 'production', number: '1000001', material: 'SRC21S', start: '2026-12-03', finish: '2027-01-12', delivery: '2027-02-01', salesOrder: '10046003', status: 'ZP01' });
  assert.equal(rows.get('SRC264002').number, '123458', 'the latest planned order');
  assert.deepEqual(decodeSapOrders(encodeSapOrders(rows)), rows);
  assert.deepEqual(sapOrderView(rows.get('SRC264002')), { type: 'plan', typeText: 'Plan order', number: '123458', material: 'SRC19', mrpStart: '2026-12-05', mrpFinish: '2027-01-15', delivery: '', salesOrder: '', status: '' });
  assert.equal(sapOrderView(undefined), null);
  const placeholder = foldSapOrders({ planned: [['SRC265194', '0001207180', 'Z12112401', '2050-12-22', '2050-12-31', '2050-12-31', '0010060436']], production: [] }).rows.get('SRC265194');
  assert.deepEqual([placeholder.number, placeholder.material, placeholder.start, placeholder.finish, placeholder.delivery], ['1207180', 'Z12112401', '', '', ''], 'SAP 2050 placeholder dates = no date yet');
  assert.throws(() => foldSapOrders({ planned: [] }), /required/);
});

test('海运: Melbourne port only from the Shipment data', () => {
  const today = '2026-12-08';
  assert.equal(portStatus(null, today).code, 'none');
  assert.equal(portStatus({ arrived: true, eta: '', containerGr: '' }, today).code, 'melbourne');
  assert.equal(portStatus({ arrived: true, containerGr: '2026-12-05' }, today).code, 'received');
  assert.equal(portStatus({ arrived: false, eta: '2026-12-01' }, today).code, 'overdue');
  assert.equal(portStatus({ arrived: false, eta: '2026-12-20' }, today).zh, '海上 · 未到墨尔本');
  assert.equal(portStatus({ arrived: false, eta: '', vesselStatus: 'Needs review' }, today).code, 'unknown');
});
