// 需求交付日期 接受 / 不接受 (Planning, 2026-12-02).
//
// For a signed-off order that has a request date, Planning records whether the date is
//   accepted  — the van is to be scheduled for the requested date, or
//   declined  — the van is scheduled freely, with lower priority.
// For now the decision is only recorded: nothing in the Orderlist, the forecast dates or the production line moves
// ("你就暂时不用去改动任何时间，排产还是按现在这样"). An order nobody decided on stays exactly as it is scheduled today.
//
// A decision belongs to the request date it was made for (order.requestDecision.requestDate): when the dealer changes
// the date in SAP, the order is undecided again. Every decision is written to the order's change log.
import { normalizeChassis, dayInSydney } from './order-engine.mjs';

export const DECISIONS = ['accepted', 'declined'];
const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const fail = (text, status = 400) => Object.assign(new Error(text), { status });

/** The order's request date when it is an actual date ('' for none / ASAP / text). */
export const requestDateOf = order => (isDay(order?.requestDate) ? order.requestDate : '');
// Planning, 2026-12-18: an order received from APPROVAL_SINCE on shows its request date on the 排产表 (and in the Dealer
// Portal schedule) only after Planning accepted it on the 工作台 › 新订单 page; a declined date is not shown for any
// order. Older orders nobody decided on keep showing their date as before.
export const APPROVAL_SINCE = '2026-12-18';
export const needsApproval = order => Boolean(order && requestDateOf(order) && isDay(String(order.receivedAt || '').slice(0, 10)) && String(order.receivedAt).slice(0, 10) >= APPROVAL_SINCE);
/** A decision can be made on an active order with a request date: signed off, or a new order (which needs approval). */
export const canDecide = order => Boolean(order && order.status === 'active' && requestDateOf(order) && (order.signedAt || needsApproval(order)));
/** The request date to show: text such as ASAP as it is; a date unless it was declined or still waits for approval. */
export function shownRequestDate(order) {
  const date = requestDateOf(order);
  if (!date) return order?.requestDate ?? '';
  const d = currentDecision(order);
  return d === 'accepted' ? date : d === 'declined' ? '' : needsApproval(order) ? '' : date;
}
/** 'accepted' | 'declined' | '' (undecided, or decided for an earlier request date). */
export function currentDecision(order) {
  const d = order?.requestDecision, date = requestDateOf(order);
  return d && date && d.requestDate === date && DECISIONS.includes(d.status) ? d.status : '';
}

/**
 * Record (or clear) a decision. decision: 'accepted' | 'declined' | 'clear'. Pure.
 * Returns the same state object when the order already stands at that decision.
 */
export function decideRequestDate(state, { chassis, decision, by = 'Planning', now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis), order = state?.orders?.[key];
  if (!order) throw fail('Orderdesk 没有这台车 / Chassis not in Orderdesk');
  if (decision !== 'clear' && !DECISIONS.includes(decision)) throw fail('决定无效 / Invalid decision');
  const before = currentDecision(order), after = decision === 'clear' ? '' : decision;
  if (before === after) return state;
  if (after) {
    if (order.status !== 'active') throw fail(order.status === 'cancelled' ? '订单已取消 / Order is cancelled' : '订单已完成 / Order is completed');
    if (!order.signedAt && !needsApproval(order)) throw fail('订单还没有签字 / Order is not signed off');
    if (!requestDateOf(order)) throw fail('订单没有需求交付日期 / Order has no request date');
  }
  const date = requestDateOf(order), who = String(by || 'Planning').slice(0, 60);
  const next = { ...order, updatedAt: now };
  if (after) next.requestDecision = { status: after, requestDate: date, at: now, by: who }; else delete next.requestDecision;
  const id = `requestDecision_${key}_${now.replace(/\D/g, '').slice(0, 17)}`;
  const event = { id, orderId: key, chassis: order.chassis, dealer: order.dealer, type: 'changed', date: dayInSydney(new Date(now)), at: now,
    changes: [{ field: 'requestDecision', before: before || null, after: after || null }], requestDecision: { requestDate: date || order.requestDecision?.requestDate || null, by: who } };
  return { ...state, orders: { ...state.orders, [key]: next }, events: { ...state.events, [id]: event } };
}

/** Counts for the page: signed-off active orders with a request date, by decision. */
export function decisionCounts(orders) {
  const counts = { accepted: 0, declined: 0, undecided: 0 };
  for (const o of Array.isArray(orders) ? orders : Object.values(orders || {})) if (canDecide(o)) counts[currentDecision(o) || 'undecided']++;
  return counts;
}
