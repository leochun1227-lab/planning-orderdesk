import test from 'node:test';
import assert from 'node:assert/strict';
import { changeKinds, describeChange, describeSlot } from '../lib/schedule-changes.mjs';

const ev = (type, fields, extra = {}) => ({ type, date: '2026-12-02', changes: fields.map(f => (typeof f === 'string' ? { field: f, before: null, after: '2026-12-02' } : f)), ...extra });
const fmt = v => `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}`;

test('new / signed / unsigned / cancelled: an event lists its order by what happened to the order', () => {
  assert.deepEqual(changeKinds(ev('new', ['specAt']), {}), ['new']);
  assert.deepEqual(changeKinds(ev('new', ['specAt', 'signedAt', 'purchaseAt']), { signedAt: '2026-12-02' }), ['new', 'signed'], 'an order that arrives signed is also a sign-off');
  assert.deepEqual(changeKinds(ev('cancelled', [{ field: 'status', before: 'active', after: 'cancelled' }]), { signedAt: '2026-11-01' }), ['cancelled']);
  assert.deepEqual(changeKinds(ev('changed', ['specAt', 'signedAt', 'purchaseAt']), { signedAt: '2026-12-02' }), ['signed'], 'signed off today');
  assert.deepEqual(changeKinds(ev('changed', ['specAt']), { signedAt: null }), ['unsigned'], 'plans sent, still unsigned');
  assert.deepEqual(changeKinds(ev('changed', [{ field: 'requestDate', before: '2027-03-01', after: '2027-05-01' }]), { signedAt: '2026-10-01' }), ['signed'], 'request date moved after sign-off');
  assert.deepEqual(changeKinds(ev('changed', ['requestDate']), { signedAt: null }), ['unsigned']);
});

test('signed / unsigned go by what the order is now: one list per order, however long the period', () => {
  const signedLater = { signedAt: '2026-12-20' };
  assert.deepEqual(changeKinds(ev('changed', ['specAt'], { date: '2026-12-03' }), signedLater), ['signed'], 'plans sent on the 3rd, signed on the 20th: a signed-off order');
  assert.deepEqual(changeKinds(ev('changed', ['model'], { date: '2026-12-21' }), signedLater), ['signed']);
  assert.deepEqual(changeKinds(ev('changed', ['specAt'], { date: '2026-12-03' }), { signedAt: null }), ['unsigned']);
  assert.deepEqual(changeKinds(ev('new', ['specAt']), signedLater), ['new'], 'a new order is listed as signed only by its sign-off');
});

test('customer names and Orderdesk bookkeeping are not listed', () => {
  const order = { signedAt: '2026-10-01' };
  assert.deepEqual(changeKinds(ev('changed', [{ field: 'customer', before: 'Joleen', after: 'Jaco' }]), order), []);
  assert.deepEqual(changeKinds(ev('changed', ['forecastDate'], { scheduleAction: 'assigned' }), order), []);
  assert.deepEqual(changeKinds(ev('changed', ['slotRow', 'forecastDate'], { scheduleAction: 'lineSync' }), order), []);
  assert.deepEqual(changeKinds(ev('changed', ['dealer', 'slotDealer']), order), [], 'reallocation has its own page');
  assert.deepEqual(changeKinds(ev('changed', ['requestDecision']), order), []);
  assert.deepEqual(changeKinds(ev('changed', ['productionStatus', 'status']), order), []);
  assert.deepEqual(changeKinds(ev('changed', ['signedAt'], { migration: true }), order), [], 'initial reconciliation is not a change');
  assert.deepEqual(changeKinds(ev('changed', ['customer', 'requestDate']), order), ['signed'], 'listed for the request date');
});

test('change text says what happened, without the customer name', () => {
  assert.equal(describeChange(ev('changed', ['specAt', 'signedAt', 'purchaseAt']), { fmt }), '已签字');
  assert.equal(describeChange(ev('changed', ['specAt']), { fmt }), '图纸已发');
  assert.equal(describeChange(ev('changed', [{ field: 'customer', before: 'A', after: 'B' }, { field: 'requestDate', before: 'ASAP', after: '2027-03-01' }]), { fmt }), '需求交付 ASAP → 01/03/2027');
  assert.equal(describeChange(ev('changed', [{ field: 'model', before: 'SRC22', after: 'SRC22F' }]), { zh: false, fmt }), 'Model SRC22 → SRC22F');
  assert.equal(describeChange(ev('new', [{ field: 'requestDate', before: null, after: 'ASAP' }, 'specAt']), { fmt }), '新订单，图纸已发');
  assert.equal(describeChange(ev('new', [{ field: 'requestDate', before: null, after: '2027-04-01' }]), { fmt }), '新订单，需求交付 01/04/2027');
  assert.equal(describeChange(ev('cancelled', []), { zh: false }), 'Cancelled');
  assert.equal(describeChange(ev('changed', [{ field: 'customer', before: 'A', after: 'B' }]), { fmt }), '');
});

test('slot text only for a placed new order and a released row', () => {
  assert.equal(describeSlot(ev('changed', [{ field: 'forecastDate', before: null, after: '2027-09-07' }], { scheduleAction: 'assigned' }), { fmt }), 'Forecast → 07/09/2027');
  assert.equal(describeSlot(ev('changed', [{ field: 'slotRow', before: 5321, after: null }], { scheduleAction: 'released' }), { fmt }), '排产行 5321 释放');
  assert.equal(describeSlot(ev('changed', [{ field: 'slotRow', before: 5321, after: 5400 }, { field: 'forecastDate', before: '2027-01-04', after: '2027-01-11' }], { scheduleAction: 'lineSync' }), { fmt }), '');
  assert.equal(describeSlot(ev('changed', ['specAt']), { fmt }), '');
});
