// 排产表「变化」筛选 (Planning, 2026-12-02): only what Planning follows up — new orders, signed-off orders, unsigned
// orders and cancellations.
//
// An order change is listed when it comes from the dealer's order in SAP: sign-off, plans sent, request date,
// model / model year. Not listed: customer-name changes ("根本不用和我们说") and Orderdesk's own bookkeeping — the slot
// and forecast date an order is given, the production-line overwrite, reallocations (they have their own page) and
// request-date decisions.
//
//   new        the order first appeared in the period
//   signed     a signed-off order that was signed off or changed in the period
//   unsigned   an order that is still not signed off and changed in the period (plans sent, request date, model)
//   cancelled  the order was cancelled in the period
// Signed / unsigned go by what the order is now, so an order with changes is in exactly one of the two lists however
// long the period is (an order that had plans sent on Monday and was signed on Thursday is a signed-off order).
export const CHANGE_KINDS = ['new', 'signed', 'unsigned', 'cancelled'];
export const ORDER_FIELDS = new Set(['signedAt', 'purchaseAt', 'specAt', 'requestDate', 'model', 'modelYear']);

/**
 * The lists one change-log event puts its order in ([] = not listed).
 * order: the order as it is now (signed off or not).
 */
export function changeKinds(event, order) {
  if (!event || event.migration) return [];
  if (event.type === 'cancelled') return ['cancelled'];
  const fields = (event.changes || []).map(c => c.field), signs = fields.includes('signedAt');
  if (event.type === 'new') return signs ? ['new', 'signed'] : ['new'];
  if (event.type !== 'changed' || !fields.some(f => ORDER_FIELDS.has(f))) return [];
  return [signs || order?.signedAt ? 'signed' : 'unsigned'];
}

const requestText = (v, fmt) => (v == null || v === '' ? '—' : v === 'ASAP' ? 'ASAP' : fmt(v));

/** One event as a short text for the 变化 column ('' when it holds nothing Planning follows). fmt: date formatter. */
export function describeChange(event, { zh = true, fmt = v => v } = {}) {
  const L = (a, b) => (zh ? a : b), changes = event?.changes || [], get = f => changes.find(c => c.field === f);
  if (event?.type === 'cancelled') return L('取消', 'Cancelled');
  const parts = [], isNew = event?.type === 'new';
  if (isNew) parts.push(L('新订单', 'New order'));
  if (get('signedAt')) parts.push(L('已签字', 'Signed off'));
  else if (get('specAt')) parts.push(L('图纸已发', 'Plans sent'));
  else if (get('purchaseAt')) parts.push(L('PO 已发', 'PO sent'));
  const request = get('requestDate');
  // A new order's "no date / ASAP" is not news; a date on a new order, or any later change of the date, is.
  if (request && !(isNew && (request.after == null || request.after === 'ASAP')))
    parts.push(`${L('需求交付', 'Request')} ${isNew ? '' : requestText(request.before, fmt) + ' → '}${requestText(request.after, fmt)}`);
  if (!isNew) for (const [field, a, b] of [['model', '车型', 'Model'], ['modelYear', '年款', 'MY']]) {
    const c = get(field); if (c) parts.push(`${L(a, b)} ${c.before ?? '—'} → ${c.after ?? '—'}`);
  }
  return parts.join(L('，', ', '));
}

/**
 * Where Orderdesk put an order that is listed anyway: a new order's slot, a cancelled order's released row.
 * Context only — a slot / forecast change alone never lists an order, and a production-line overwrite is not shown.
 */
export function describeSlot(event, { zh = true, fmt = v => v } = {}) {
  if (!event || event.type !== 'changed' || !event.scheduleAction) return '';
  const changes = event.changes || [], forecast = changes.find(c => c.field === 'forecastDate'), slot = changes.find(c => c.field === 'slotRow');
  if (event.scheduleAction === 'assigned' && forecast) return `Forecast → ${forecast.after ? fmt(forecast.after) : '—'}`;
  if (event.scheduleAction === 'released' && slot) return zh ? `排产行 ${slot.before ?? ''} 释放` : `row ${slot.before ?? ''} released`;
  return '';
}
