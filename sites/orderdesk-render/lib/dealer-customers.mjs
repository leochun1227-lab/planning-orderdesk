// 更改客户名字: our five dealerships (Perth = ST James, Geelong, Frankston, Launceston, Traralgon) may change the
// customer name of their own orders themselves (Planning, 2026-12-01). The page shows and edits the ORIGINAL name
// (the dealership's last edit, else the SAP customer name, else Orderdesk's) — never the "Stock" classification.
// Saving keeps the original in order.customerOriginal and classifies it like an import does (customerName: a dealer /
// stock name → "Stock", a person → the name) into order.customer, which the 产线 and 排产表 use. customerManual stops
// the SAP Commerce import from overwriting it. Each change also goes to the order's events and to state.customerEdits.
import { normalizeChassis, customerName } from './order-engine.mjs';

export const OWN_DEALERS = ['ST James', 'Geelong', 'Frankston', 'Launceston', 'Traralgon'];
const NAME_MAX = 120, BY_MAX = 60;
const fail = (text, status = 400) => Object.assign(new Error(text), { status });
const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
/** The name as written: dealership edit, else the SAP (Commerce) customer, else the Orderdesk customer. */
export const originalCustomer = o => clean(o?.customerOriginal) || (o?.crmCustomer && o.crmCustomer !== '%%null' ? clean(o.crmCustomer) : '') || clean(o?.customer);

/** Orders of the five dealerships (not cancelled) and the change history. completed=false: active orders only. */
export function dealerCustomerView(state, { completed = false } = {}) {
  const orders = Object.values(state?.orders || {}).filter(o => OWN_DEALERS.includes(o.dealer) && o.status !== 'cancelled' && (completed || o.status === 'active'));
  const edits = Object.entries(state?.customerEdits || {}).map(([id, e]) => ({ id, ...e })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const lastEdit = new Map(); for (const e of edits) if (!lastEdit.has(e.chassis)) lastEdit.set(e.chassis, e);
  const rows = orders.map(o => ({
    id: o.id, chassis: o.chassis || o.id, dealer: o.dealer, model: `${o.modelYear || ''} ${o.model || ''}`.trim(), customer: originalCustomer(o), status: o.status,
    productionStatus: o.productionStatus || '', slotRow: o.slotRow ?? null, forecastDate: o.forecastDate || '', signedAt: o.signedAt || '', manual: Boolean(o.customerManual),
    lastEdit: lastEdit.has(o.id) ? { at: lastEdit.get(o.id).at, by: lastEdit.get(o.id).by } : null,
  })).sort((a, b) => (a.slotRow ?? 1e9) - (b.slotRow ?? 1e9) || a.chassis.localeCompare(b.chassis));
  const counts = Object.fromEntries(OWN_DEALERS.map(d => [d, rows.filter(r => r.dealer === d).length]));
  return { dealers: OWN_DEALERS, counts, rows, history: edits.slice(0, 2000) };
}

/** Change one order's customer name. Pure. */
export function editDealerCustomer(state, { chassis, customer, by, now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis), order = state?.orders?.[key];
  if (!order) throw fail('Orderdesk 没有这台车 / Chassis not in Orderdesk');
  if (!OWN_DEALERS.includes(order.dealer)) throw fail(`只有五家直营店可以改客户名（这台车是 ${order.dealer}）/ Only our five dealerships`, 403);
  if (order.status === 'cancelled') throw fail('订单已取消 / Order is cancelled');
  // No sign-in per dealership: the change is recorded under the order's dealership unless a name is given.
  const name = clean(customer), who = clean(by).slice(0, BY_MAX) || order.dealer;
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
