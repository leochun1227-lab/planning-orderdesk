import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductionLine } from '../lib/production-line.mjs';

const today = '2026-11-18';
const row = (chassis, extra = {}) => ({ id: chassis, chassis, group: 'au', customer: 'Jane', dealer: 'Frankston', model: 'SRC21', signedAt: '2026-10-01',
  cnPlanStart: '', cnPlanEnd: '', auPlanStart: '', auPlanEnd: '', warnings: [], ...extra });

test('Request Delivery Date: always the Orderdesk order\'s date (database / SAP Commerce), never the Dealer Portal schedule', () => {
  const orders = { SRC1: { chassis: 'SRC-1', customer: 'Jane', status: 'active', requestDate: '2027-02-01' }, SRC2: { chassis: 'SRC-2', customer: 'Jane', status: 'active', requestDate: '2027-01-01' },
    SRM3: { chassis: 'SRM-3', customer: 'Jane', status: 'active', requestDate: '2027-03-01' }, SRM5: { chassis: 'SRM-5', customer: 'Jane', status: 'active', requestDate: 'ASAP' }, SRC6: { chassis: 'SRC-6', customer: 'Jane', status: 'active', requestDate: null } };
  // Whatever a Portal row carries (a different date, a blank, typed text) is ignored; SRC4 has no Orderdesk order.
  const rows = [row('SRC1', { inSchedule: true, requestDate: '2026-12-01' }), row('SRC2', { inSchedule: true, requestDate: '' }), row('SRM3'), row('SRC4', { inSchedule: true, requestDate: '(fixed in August)' }), row('SRM5'),
    row('SRC6', { inSchedule: true, requestDate: '2027-06-01' })];
  const line = buildProductionLine({ board: { rows, completed: 0, averages: {} }, orders, longtree: new Map(), prod: new Map(), portal: new Map(), today, settings: {} });
  const by = Object.fromEntries(line.rows.map(r => [r.chassis, r.requestDate]));
  assert.deepEqual(by, { SRC1: '2027-02-01', SRC2: '2027-01-01', SRM3: '2027-03-01', SRC4: '', SRM5: '', SRC6: '' });
});
