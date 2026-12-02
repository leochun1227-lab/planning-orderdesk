import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRequestDate, currentDecision, canDecide, decisionCounts, requestDateOf } from '../lib/request-decision.mjs';
import { applyReport } from '../lib/order-engine.mjs';
import { changeKinds } from '../lib/schedule-changes.mjs';

const o = (id, extra = {}) => ({ id, chassis: id.slice(0, 3) + '-' + id.slice(3), dealer: 'Geelong', customer: 'Jane Doe', status: 'active', signedAt: '2026-11-20', requestDate: '2027-03-01', forecastDate: '2027-02-08', slotRow: 6000, ...extra });
const base = () => ({ orders: { SRC000001: o('SRC000001'), SRC000002: o('SRC000002', { requestDate: 'ASAP' }), SRC000003: o('SRC000003', { signedAt: null }), SRC000004: o('SRC000004', { status: 'completed' }), SRC000005: o('SRC000005', { status: 'cancelled' }) },
  events: {}, imports: {}, meta: {}, schedule: { rows: [{ chassis: 'SRC000001', dealer: 'Geelong' }], pending: [] } });

test('accept / not accept is recorded on the order and in its change log; nothing is rescheduled', () => {
  const s0 = base(), s1 = decideRequestDate(s0, { chassis: 'src-000001', decision: 'accepted', by: 'Planning', now: '2026-12-01T22:30:00.000Z' });
  assert.deepEqual(s1.orders.SRC000001.requestDecision, { status: 'accepted', requestDate: '2027-03-01', at: '2026-12-01T22:30:00.000Z', by: 'Planning' });
  assert.equal(currentDecision(s1.orders.SRC000001), 'accepted');
  assert.equal(s1.orders.SRC000001.forecastDate, s0.orders.SRC000001.forecastDate); assert.equal(s1.orders.SRC000001.slotRow, 6000); assert.equal(s1.schedule, s0.schedule, 'the Orderlist is not touched');
  const [event] = Object.values(s1.events);
  assert.deepEqual(event.changes, [{ field: 'requestDecision', before: null, after: 'accepted' }]);
  assert.equal(event.date, '2026-12-02', 'Sydney day'); assert.deepEqual(changeKinds(event, s1.orders.SRC000001), [], 'Planning\'s own decision is not an order change');
  const s2 = decideRequestDate(s1, { chassis: 'SRC000001', decision: 'declined', now: '2026-12-01T22:31:00.000Z' });
  assert.equal(currentDecision(s2.orders.SRC000001), 'declined'); assert.equal(Object.keys(s2.events).length, 2);
  assert.equal(decideRequestDate(s2, { chassis: 'SRC000001', decision: 'declined' }), s2, 'same decision again: nothing to save');
  const s3 = decideRequestDate(s2, { chassis: 'SRC000001', decision: 'clear', now: '2026-12-01T22:32:00.000Z' });
  assert.equal(s3.orders.SRC000001.requestDecision, undefined); assert.equal(currentDecision(s3.orders.SRC000001), '');
  assert.deepEqual(Object.values(s3.events).at(-1).changes, [{ field: 'requestDecision', before: 'declined', after: null }]);
});

test('only an active, signed-off order with a request date can be decided', () => {
  assert.equal(canDecide(base().orders.SRC000001), true); assert.equal(requestDateOf(base().orders.SRC000002), '');
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC000002', decision: 'accepted' }), /no request date/);
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC000003', decision: 'accepted' }), /not signed off/);
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC000004', decision: 'declined' }), /completed/);
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC000005', decision: 'declined' }), /cancelled/);
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC999999', decision: 'accepted' }), /not in Orderdesk/);
  assert.throws(() => decideRequestDate(base(), { chassis: 'SRC000001', decision: 'maybe' }), /Invalid decision/);
  assert.deepEqual(decisionCounts(base().orders), { accepted: 0, declined: 0, undecided: 1 });
});

test('when SAP changes the request date the order is undecided again', () => {
  const refs = { dealers: {}, dealerNames: [] };
  const s1 = decideRequestDate({ ...base(), refs }, { chassis: 'SRC000001', decision: 'accepted', now: '2026-12-01T22:30:00.000Z' });
  const record = { chassis: 'SRC000001', quoteStatus: 'BUYER ORDERED', description: '', dealerCode: '', customer: 'Jane Doe', expectedDate: '2027-06-15', sourceRow: 2 };
  const { state: s2 } = applyReport(s1, [record], { batchId: 'b1', fileName: 'SAP Commerce', businessDate: '2026-12-03', reportDate: '2026-12-03', now: '2026-12-02T18:30:00.000Z' });
  assert.equal(s2.orders.SRC000001.requestDate, '2027-05-01');
  assert.equal(currentDecision(s2.orders.SRC000001), '', 'the decision was for 01/03/2027');
  assert.deepEqual(decisionCounts(s2.orders), { accepted: 0, declined: 0, undecided: 1 });
  assert.deepEqual(changeKinds(Object.values(s2.events).find(e => e.batchId === 'b1'), s2.orders.SRC000001), ['signed'], 'listed under 已签字 for a new decision');
  const s3 = decideRequestDate(s2, { chassis: 'SRC000001', decision: 'accepted', now: '2026-12-03T00:00:00.000Z' });
  assert.equal(s3.orders.SRC000001.requestDecision.requestDate, '2027-05-01');
});
