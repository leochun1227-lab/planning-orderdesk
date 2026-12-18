// 更改客户名字: our five dealerships (Perth = ST James, Geelong, Frankston, Launceston, Traralgon) may change the
// customer name of their own orders themselves (Planning, 2026-12-01). The page shows and edits the ORIGINAL name
// (the dealership's last edit, else the SAP customer name, else Orderdesk's) — never the "Stock" classification.
// Saving keeps the original in order.customerOriginal and classifies it like an import does (customerName: a dealer /
// stock name → "Stock", a person → the name) into order.customer, which the 产线 and 排产表 use. customerManual stops
// the SAP Commerce import from overwriting it. Each change also goes to the order's events and to state.customerEdits.
import { normalizeChassis, customerName, dayInSydney } from './order-engine.mjs';

export const OWN_DEALERS = ['ST James', 'Geelong', 'Frankston', 'Launceston', 'Traralgon'];
const NAME_MAX = 120, BY_MAX = 60;
const fail = (text, status = 400) => Object.assign(new Error(text), { status });
const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
/** The name as written: dealership edit, else the SAP (Commerce) customer, else the Orderdesk customer. */
export const originalCustomer = o => clean(o?.customerOriginal) || (o?.crmCustomer && o.crmCustomer !== '%%null' ? clean(o.crmCustomer) : '') || clean(o?.customer);

/** Orders of the five dealerships (not cancelled) and the change history. completed=false: active orders only. */
export function dealerCustomerView(state, { completed = false, all = false } = {}) {
  // all: every dealer's orders, for Planning's own 工作台 (the five dealerships' page lists only their own).
  const orders = Object.values(state?.orders || {}).filter(o => (all || OWN_DEALERS.includes(o.dealer)) && o.status !== 'cancelled' && (completed || o.status === 'active'));
  const edits = Object.entries(state?.customerEdits || {}).map(([id, e]) => ({ id, ...e })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const lastEdit = new Map(); for (const e of edits) if (!lastEdit.has(e.chassis)) lastEdit.set(e.chassis, e);
  const rows = orders.map(o => ({
    id: o.id, chassis: o.chassis || o.id, dealer: o.dealer, model: `${o.modelYear || ''} ${o.model || ''}`.trim(), customer: originalCustomer(o), status: o.status,
    productionStatus: o.productionStatus || '', slotRow: o.slotRow ?? null, forecastDate: o.forecastDate || '', signedAt: o.signedAt || '', manual: Boolean(o.customerManual),
    lastEdit: lastEdit.has(o.id) ? { at: lastEdit.get(o.id).at, by: lastEdit.get(o.id).by } : null,
  })).sort((a, b) => (a.slotRow ?? 1e9) - (b.slotRow ?? 1e9) || a.chassis.localeCompare(b.chassis));
  const counts = Object.fromEntries(OWN_DEALERS.map(d => [d, rows.filter(r => r.dealer === d).length]));
  return { dealers: OWN_DEALERS, counts, rows, history: all ? [] : edits.slice(0, 2000) };
}

/** Change one order's customer name. Pure. */
export function editDealerCustomer(state, { chassis, customer, by, now = new Date().toISOString(), anyDealer = false }) {
  const key = normalizeChassis(chassis), order = state?.orders?.[key];
  if (!order) throw fail('Orderdesk 没有这台车 / Chassis not in Orderdesk');
  if (!anyDealer && !OWN_DEALERS.includes(order.dealer)) throw fail(`只有五家直营店可以改客户名（这台车是 ${order.dealer}）/ Only our five dealerships`, 403);
  if (order.status === 'cancelled') throw fail('订单已取消 / Order is cancelled');
  // No sign-in per dealership: the change is recorded under the order's dealership unless a name is given.
  const name = clean(customer), who = clean(by).slice(0, BY_MAX) || (anyDealer ? 'Planning' : order.dealer);
  if (!name || name.length > NAME_MAX) throw fail('请填写客户名（最多 120 字）/ Customer name is required');
  const before = originalCustomer(order);
  if (before === name) throw fail('客户名没有变化 / No change');
  const classified = customerName(name, state.refs || {}) || name;
  const stamp = now.replace(/\D/g, '').slice(0, 17), id = `customer_${key}_${stamp}`;
  const orders = { ...state.orders, [key]: { ...order, customer: classified, customerOriginal: name, customerManual: true, updatedAt: now } };
  const events = { ...state.events, [id]: { id, orderId: key, chassis: order.chassis, dealer: order.dealer, type: 'changed', date: now.slice(0, 10), at: now, changes: [{ field: 'customer', before: order.customer ?? null, after: classified }], customerEdit: { by: who, before, after: name } } };
  const customerEdits = { ...(state.customerEdits || {}), [id]: { chassis: key, display: order.chassis || key, dealer: order.dealer, model: `${order.modelYear || ''} ${order.model || ''}`.trim(), before, after: name, by: who, at: now } };
  return { ...state, orders, events, customerEdits };
}

// ---- Customer names typed on the Dealer Portal's Reallocation page (Planning, 2026-12-02) ----
// That page (zyansaber/Donnieschedule › Reallocation) shows a customer column that can be edited; the edit is kept on
// the request (request.customerEdit = {name, atIso, previous}) and Orderdesk reads it (read-only) with the requests.
// It becomes the order's customer exactly like an edit on the 更改客户名字 page, for any dealer's order.
// An edit is applied once: order.portalCustomerEdit remembers which one, so a later change made in Orderdesk is not
// overwritten by the same Portal edit again; a newer Portal edit is applied again.
export const PORTAL_CUSTOMER_BY = 'Dealer Portal · Reallocation';
export const DEALER_PORTAL_BY = 'Dealer Portal · Dealer';
const portalMarker = e => `${e.requestId}@${e.at}`;
const usable = (order, e) => Boolean(order && order.status !== 'cancelled' && clean(e?.name) && clean(e.name).length <= NAME_MAX && e.requestId && e.at);

/** The edits (from reallocation.collectCustomerEdits) that the Orderdesk state has not taken yet. */
// markerField: each source of edits remembers its own last edit on the order (the Reallocation page in
// order.portalCustomerEdit, the dealers' own Portal page in order.dealerPortalEdit), so two sources never undo each other in turn.
export const pendingPortalCustomerEdits = (state, edits, markerField = 'portalCustomerEdit') => (edits || []).filter(e => { const o = state?.orders?.[e.chassis]; return usable(o, e) && o[markerField] !== portalMarker(e); });

/** Apply them. Pure. Returns {state, applied: [{chassis, before, after}]}; the same state object when nothing is pending. */
export function applyPortalCustomerEdits(state, edits, { now = new Date().toISOString(), by = PORTAL_CUSTOMER_BY, source = 'portal-reallocation', markerField = 'portalCustomerEdit' } = {}) {
  const pending = pendingPortalCustomerEdits(state, edits, markerField);
  if (!pending.length) return { state, applied: [] };
  const orders = { ...state.orders }, events = { ...state.events }, customerEdits = { ...(state.customerEdits || {}) }, applied = [];
  const stamp = now.replace(/\D/g, '').slice(0, 17);
  for (const e of pending) {
    const order = orders[e.chassis], name = clean(e.name), before = originalCustomer(order), marker = portalMarker(e);
    if (before === name) { orders[e.chassis] = { ...order, [markerField]: marker, ...(source === 'dealer-portal' ? { customerManual: true } : {}) }; continue; }        // Orderdesk already has this name: only remember the edit
    const classified = customerName(name, state.refs || {}) || name, id = `customer_${e.chassis}_${stamp}`;
    orders[e.chassis] = { ...order, customer: classified, customerOriginal: name, customerManual: true, [markerField]: marker, updatedAt: now };
    events[id] = { id, orderId: e.chassis, chassis: order.chassis, dealer: order.dealer, type: 'changed', date: dayInSydney(new Date(now)), at: now,
      changes: [{ field: 'customer', before: order.customer ?? null, after: classified }], customerEdit: { by, before, after: name, source, requestId: e.requestId, editedAt: e.at } };
    customerEdits[id] = { chassis: e.chassis, display: order.chassis || e.chassis, dealer: order.dealer, model: `${order.modelYear || ''} ${order.model || ''}`.trim(), before, after: name, by, at: now, source };
    applied.push({ chassis: e.chassis, before, after: name });
  }
  return { state: { ...state, orders, events, customerEdits }, applied };
}
