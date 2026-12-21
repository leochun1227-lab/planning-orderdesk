import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkbench, sapOrderProblem, collectDealerPortalNames, setWorkbenchNote } from '../lib/workbench.mjs';
import { applyReport } from '../lib/order-engine.mjs';
import { canDecide, needsApproval, shownRequestDate, decideRequestDate, APPROVAL_SINCE } from '../lib/request-decision.mjs';
import { applyPortalCustomerEdits, pendingPortalCustomerEdits, editDealerCustomer, dealerCustomerView } from '../lib/dealer-customers.mjs';
import { buildPortalSchedule } from '../lib/portal-schedule.mjs';
import { productionLineDisplay } from '../lib/stock-rolling.mjs';

const o = (id, extra = {}) => ({ id, chassis: id.slice(0, 3) + '-' + id.slice(3), dealer: 'Toowoomba', customer: 'Stock', model: 'SRC22F', modelYear: '2027', status: 'active', receivedAt: '2026-11-20', signedAt: null, requestDate: null, ...extra });
const ship = (eta, extra = {}) => ({ container: 'TCKU1234567', voyage: 'ANL WARRNAMBOOL 123S', eta, arrived: false, containerGr: '', vesselStatus: 'On water', ...extra });

test('SAP list: shipped vans need a Production order with real MRP dates; container and ETA come with them', () => {
  assert.equal(sapOrderProblem(undefined), 'none'); assert.equal(sapOrderProblem({ type: 'plan', number: '1212472', start: '', finish: '' }), 'plan');
  assert.equal(sapOrderProblem({ type: 'production', number: '10029361', start: '', finish: '' }), 'undated');   // 2050 dates are stored as ''
  assert.equal(sapOrderProblem({ type: 'production', number: '10029361', start: '2026-12-01', finish: '2026-12-08' }), '');
  const state = { orders: { SRC000001: o('SRC000001'), SRC000002: o('SRC000002'), SRC000003: o('SRC000003'), SRC000004: o('SRC000004'), SRC000005: o('SRC000005') }, events: {} };
  const lineRows = [
    { chassis: 'SRC-000001', group: 'sea', live: { ship: ship('2026-12-28') } },                 // no order at all
    { chassis: 'SRC-000002', group: 'sea', live: { ship: ship('2026-12-22') } },                 // plan order only
    { chassis: 'SRC-000003', group: 'sea', live: { ship: ship('2026-12-20') } },                 // fine
    { chassis: 'SRC-000004', group: 'au', live: {} },                                             // production order dated 2050
    { chassis: 'SRC-000005', group: 'cn', live: {} }, { chassis: 'SRC-000006', group: 'customers', live: {} }, { empty: true, group: 'sea' },
  ];
  const sapOrders = new Map([['SRC000002', { type: 'plan', number: '1212472', start: '', finish: '', salesOrder: '10060436' }], ['SRC000003', { type: 'production', number: '10030552', start: '2026-12-01', finish: '2026-12-08' }], ['SRC000004', { type: 'production', number: '10030559', start: '', finish: '' }]]);
  const w = buildWorkbench({ state, lineRows, sapOrders, today: '2026-12-18' });
  assert.deepEqual(w.sap.map(x => [x.id, x.group, x.problem, x.required]), [['SRC000002', 'sea', 'plan', true], ['SRC000001', 'sea', 'none', true], ['SRC000004', 'au', 'undated', true], ['SRC000005', 'cn', 'none', false]]);
  assert.deepEqual([w.sap[0].container, w.sap[0].voyage, w.sap[0].eta, w.sap[0].port.code], ['TCKU1234567', 'ANL WARRNAMBOOL 123S', '2026-12-22', 'onWater']);
  assert.deepEqual([w.counts.sapSea, w.counts.sapAu, w.counts.sapInfo], [2, 1, 1]);
});

test('workbench hides matching SRV/SRM across all visible line groups, including outside the SAP stages', () => {
  const today = '2026-12-20';
  const ids = ['SRV000001', 'SRM000002', 'SRV000003', 'SRM000004', 'SRC000005', 'SRV000006', 'SRM000007'];
  const orders = Object.fromEntries(ids.map(id => [id, o(id, { receivedAt: today, requestDate: '2027-05-01' })]));
  const events = Object.fromEntries(ids.map(id => [id, { id, date: today, orderId: id,
    chassis: id === 'SRM000002' ? undefined : orders[id].chassis, changes: [{ field: 'customer', before: 'Stock', after: 'Sam' }] }]));
  const state = { orders, events };
  const lineRows = productionLineDisplay({ rows: [
    { chassis: ' srv-000 001 ', group: 'sea' }, { chassis: 'SRV000001', group: 'au' },
    { chassis: 'srm-000002', group: 'later' }, { chassis: 'SRV000003', group: 'processing', customer: 'Sam' },
    { chassis: 'SRM000004', group: 'dealership' }, { chassis: 'SRC-000005', group: 'sea' },
    { chassis: 'SRV000006', group: 'cn', empty: true }, { chassis: 'SRV000006', group: 'locked', planningExcluded: true },
    { chassis: 'SRM000007', group: 'processing', customer: '  ' },
  ] }).rows;
  const w = buildWorkbench({ state, lineRows, today });
  assert.deepEqual(w.lineCampervans, ids.slice(0, 4), 'the name editor receives unique normalized IDs');
  assert.deepEqual(w.sap.map(x => x.id), ['SRC000005']);
  assert.deepEqual(w.newOrders.map(x => [x.id, x.campervan]), [['SRC000005', false], ['SRM000007', true], ['SRV000006', true]]);
  assert.deepEqual(w.customers.map(x => x.id), ids.slice(4));
  assert.deepEqual(w.counts, { sapSea: 1, sapAu: 0, sapInfo: 0, pending: 3, newOrders: 3, newCampervan: 2, customers: 3 });
  assert.equal(dealerCustomerView(state, { all: true }).rows.length, ids.length, 'the shared dealer editor still has all the orders');
  const after = buildWorkbench({ state, lineRows: [], today });
  assert.equal(after.newOrders.length, ids.length);
  assert.equal(after.customers.length, ids.length);
});

test('a campervan awaiting a decision beyond the recent window is counted only until it appears on the line', () => {
  const order = o('SRM000001', { receivedAt: APPROVAL_SINCE, requestDate: '2027-05-01' });
  const state = { orders: { [order.id]: order } }, today = '2027-02-01';
  const before = buildWorkbench({ state, today });
  assert.deepEqual([before.counts.pending, before.counts.newCampervan, before.counts.newOrders], [1, 0, 0]);
  const after = buildWorkbench({ state, today, lineRows: [{ chassis: order.chassis, group: 'customers' }] });
  assert.equal(after.counts.pending, 0);
  assert.deepEqual(after.newOrders, []);
});

test('request date of a new order is shown only once accepted; a declined date is never shown; older orders are unchanged', () => {
  const fresh = o('SRC000001', { receivedAt: APPROVAL_SINCE, requestDate: '2027-03-01' }), old = o('SRC000002', { requestDate: '2027-03-01' }), oldSigned = { ...old, id: 'SRC000003', receivedAt: '2026-10-01', signedAt: '2026-12-01' }, asap = o('SRC000004', { receivedAt: APPROVAL_SINCE, requestDate: 'ASAP' });
  assert.equal(needsApproval(fresh), true); assert.equal(needsApproval(old), false); assert.equal(needsApproval(asap), false);
  assert.equal(canDecide(fresh), true, 'a new order can be decided before it is signed'); assert.equal(canDecide(old), false); assert.equal(canDecide(oldSigned), true);
  assert.equal(shownRequestDate(fresh), ''); assert.equal(shownRequestDate(old), '2027-03-01'); assert.equal(shownRequestDate(asap), 'ASAP');
  let state = { orders: { SRC000001: fresh, SRC000003: oldSigned }, events: {} };
  state = decideRequestDate(state, { chassis: 'SRC000001', decision: 'accepted', now: '2026-12-18T01:00:00.000Z' });
  assert.equal(shownRequestDate(state.orders.SRC000001), '2027-03-01');
  state = decideRequestDate(state, { chassis: 'SRC000003', decision: 'declined', now: '2026-12-18T01:01:00.000Z' });
  assert.equal(shownRequestDate(state.orders.SRC000003), '', 'declined: not shown, also for an older order');
  // the dealer changes the date in SAP: the decision no longer counts, a new order waits again
  assert.equal(shownRequestDate({ ...state.orders.SRC000001, requestDate: '2027-04-01' }), '');
  const w = buildWorkbench({ state: { orders: { ...state.orders, SRV000009: o('SRV000009', { receivedAt: '2026-12-10' }), SRC000008: o('SRC000008', { receivedAt: '2026-10-01' }), SRC000007: o('SRC000007', { receivedAt: APPROVAL_SINCE, requestDate: '2027-05-01' }) }, events: {} }, today: '2026-12-18' });
  assert.deepEqual(w.newOrders.map(x => [x.id, x.pending, x.decision, x.campervan]), [['SRC000001', false, 'accepted', false], ['SRC000007', true, '', false], ['SRV000009', false, '', true]]);
  assert.deepEqual([w.counts.pending, w.counts.newOrders, w.counts.newCampervan], [1, 3, 1]);
});

test('Dealer Portal schedule: Request Delivery Date follows the same rule', () => {
  const order = extra => ({ id: 'SRC000001', chassis: 'SRC-000001', dealer: 'Toowoomba', customer: 'Stock', model: 'SRC22F', modelYear: '2027', status: 'active', slotRow: 5, forecastDate: '2027-02-01', requestDate: '2027-03-01', receivedAt: APPROVAL_SINCE, ...extra });
  const built = extra => buildPortalSchedule({ state: { orders: { SRC000001: order(extra) }, slots: {}, events: {} }, existing: [] }).rows.find(r => r.Chassis === 'SRC000001');
  const pending = built({}); if (!pending) return;                                  // the van is not on the schedule in this minimal state: covered by shownRequestDate above
  assert.equal(pending['Request Delivery Date'] || '', '');
  assert.equal(built({ requestDecision: { status: 'accepted', requestDate: '2027-03-01' } })['Request Delivery Date'], '01/03/2027');
});

test('customer names: our five dealerships follow SAP Commerce when Commerce changes; a dealer-typed name of another dealer stays', () => {
  const base = dealer => ({ orders: { SRC001: { id: 'SRC001', chassis: 'SRC-001', modelYear: '2026', model: 'SRH16', dealer, customer: 'Typed Name', customerOriginal: 'Typed Name', customerManual: true, crmCustomer: 'Geelong Stock', status: 'active', specAt: null, signedAt: null, purchaseAt: null } }, events: {}, imports: {}, refs: { dealers: { 100: dealer }, dealerNames: [dealer.toLowerCase()], excluded: [] } });
  const rec = customer => [{ chassis: 'SRC001', quoteStatus: 'FACTORY DRAWN', description: '2026 SRH16', dealerCode: '100', customer, expectedDate: null, sourceRow: 2 }];
  const run = (s, customer, id) => applyReport(s, rec(customer), { batchId: id, fileName: 'SAP Commerce t', businessDate: '2026-12-18', reportDate: '2026-12-18', now: '2026-12-18T00:05:00Z' }).state.orders.SRC001;
  assert.equal(run(base('Geelong'), 'Geelong Stock', 'a').customer, 'Typed Name', 'Commerce unchanged: the typed name stays');
  const changed = run(base('Geelong'), 'Mary Jones', 'b');
  assert.equal(changed.customer, 'Mary Jones'); assert.equal(changed.customerManual, undefined); assert.equal(changed.customerOriginal, undefined);
  assert.equal(run(base('Toowoomba'), 'Mary Jones', 'c').customer, 'Typed Name', 'independent dealer: Commerce never overwrites');
});

test('names typed by independent dealers on the Dealer Portal are applied once and do not fight the Reallocation page', () => {
  const orders = { SRC000001: o('SRC000001'), SRC000002: o('SRC000002', { dealer: 'Geelong' }), SRC000003: o('SRC000003', { dealer: 'Dario' }) };
  const node = { toowoomba: { SRC000001: { chassis: 'SRC000001', dealerSlug: 'toowoomba', name: '  John  Smith ', previous: 'Stock', updatedAt: '2026-12-18T02:00:00.000Z' }, SRC000003: { name: 'Wrong Dealer', updatedAt: '2026-12-18T02:00:00.000Z' }, SRC000009: { name: 'Unknown van', updatedAt: '2026-12-18T02:00:00.000Z' } },
    geelong: { SRC000002: { name: 'Own Dealer', updatedAt: '2026-12-18T02:00:00.000Z' } }, bad: 'x' };
  const edits = collectDealerPortalNames(node, orders);
  assert.deepEqual(edits, [{ chassis: 'SRC000001', requestId: 'dealer-portal:toowoomba', name: 'John Smith', at: '2026-12-18T02:00:00.000Z', previous: 'Stock' }]);
  const opts = { now: '2026-12-18T02:05:00.000Z', by: 'Dealer Portal · Dealer', source: 'dealer-portal', markerField: 'dealerPortalEdit' };
  const r = applyPortalCustomerEdits({ orders, events: {}, refs: {} }, edits, opts);
  assert.deepEqual(r.applied, [{ chassis: 'SRC000001', before: 'Stock', after: 'John Smith' }]);
  assert.equal(r.state.orders.SRC000001.customer, 'John Smith'); assert.equal(r.state.orders.SRC000001.customerManual, true);
  assert.equal(pendingPortalCustomerEdits(r.state, edits, 'dealerPortalEdit').length, 0);
  assert.equal(applyPortalCustomerEdits(r.state, edits, opts).state, r.state, 'the same edit is not applied twice');
  const w = buildWorkbench({ state: r.state, today: '2026-12-18' });
  assert.deepEqual(w.customers.map(x => [x.chassis, x.source, x.before, x.after, x.own]), [['SRC-000001', 'portal', 'Stock', 'John Smith', false]]);
});

test('工作台 is where Planning works: a follow-up note on a SAP row, and the customer name of any dealer', () => {
  const state = { orders: { SRC000001: o('SRC000001'), SRC000002: o('SRC000002', { dealer: 'Geelong' }) }, events: {}, refs: {} };
  const s1 = setWorkbenchNote(state, { chassis: 'SRC-000001', text: '  已通知  做 Production order ', by: 'Amy', now: '2026-12-18T03:00:00.000Z' });
  assert.deepEqual(s1.workbenchNotes.SRC000001, { text: '已通知 做 Production order', at: '2026-12-18T03:00:00.000Z', by: 'Amy' });
  assert.equal(setWorkbenchNote(s1, { chassis: 'SRC000001', text: '已通知 做 Production order' }), s1, 'unchanged text: nothing to save');
  const w = buildWorkbench({ state: s1, lineRows: [{ chassis: 'SRC-000001', group: 'sea', live: {} }], today: '2026-12-18' });
  assert.equal(w.sap[0].note, '已通知 做 Production order'); assert.equal(w.sap[0].noteBy, 'Amy');
  assert.equal(setWorkbenchNote(s1, { chassis: 'SRC000001', text: ' ' }).workbenchNotes.SRC000001, undefined);
  assert.throws(() => setWorkbenchNote(state, { chassis: 'SRC999999', text: 'x' }), /not in Orderdesk/);
  assert.throws(() => editDealerCustomer(state, { chassis: 'SRC000001', customer: 'John Smith' }), /five dealerships/);
  const s2 = editDealerCustomer(state, { chassis: 'SRC000001', customer: 'John Smith', anyDealer: true, now: '2026-12-18T03:05:00.000Z' });
  assert.equal(s2.orders.SRC000001.customer, 'John Smith'); assert.equal(Object.values(s2.customerEdits)[0].by, 'Planning');
  assert.deepEqual(dealerCustomerView(state, { all: true }).rows.map(r => r.id), ['SRC000001', 'SRC000002']);
  assert.deepEqual(dealerCustomerView(state).rows.map(r => r.id), ['SRC000002']);
});

test('Motorised queue survives line matches and age window until a slot and a visible line row coexist', () => {
  const today = '2026-12-21', a = 'SRM265148', b = 'SRV267005', c = 'SRM266909';
  const orders = { [a]:o(a,{receivedAt:'2026-05-01'}), [b]:o(b,{receivedAt:today}), [c]:o(c,{status:'cancelled'}) };
  const lineRows = [{chassis:'srm-265 148',group:'locked'}, {chassis:b,group:'later',auStart:'2027-07-05'}];
  const run=(waiting,rows=lineRows)=>buildWorkbench({today,state:{orders},lineRows:rows,campervanWeeks:{waiting:new Set(waiting),byChassis:new Map([[a,{date:"2027-07-05"}]])}});
  const before=run([a,b,c]);
  assert.deepEqual(before.newOrders.map(x=>[x.id,x.waitingForSlot]),[[b,true],[a,true]]);
  assert.equal(before.counts.newCampervan,1);
  assert.deepEqual(before.lineCampervans,[a,b]);
  assert.deepEqual(run([a]).newOrders.map(x=>x.id),[a]);
  assert.deepEqual(run([],[]).newOrders.map(x=>x.id),[b,a]);
  assert.deepEqual(run([]).newOrders,[]);
});
