// Orderdesk → Dealer Portal Firebase `schedule` (scheduling-dd672 /schedule), Planning 2026-12-15.
//
// The Portal's pages (dealer portal, Planning Integration …) read /schedule: an array, one row per van, every value a
// string, dates as dd/mm/yyyy. Until now it was a copy of the Planning Schedule workbook's Orderlist. From now on
// Orderdesk writes it from its own results, with Planning's field list (schedule.xlsx, 2026-12-15):
//
//   updated from Orderdesk   Chassis · Dealer · Customer · Model · Model Year · Order Received Date · Plans Sent to Dealer
//                            · Signed Plans Received · Request Delivery Date (ASAP = empty: the Portal shows empty as ASAP)
//                            · Forecast Production Date = 产线 AU finish (auEnd)
//                            · Regent Production = Regent 生产 (kept live from the AU production system, SAP, Longtree)
//                            · Shipment = "yyyy/mm/dd - vessel voyage" (Melbourne ETA) while the van's ship has not
//                              arrived, otherwise the 排产表 Shipment value
//   updated from SAP         Sales Order Number (10 digits) · Production Order (12 digits; new field) · Vin Number = the
//                            real VIN (ZTSD002.SERNR2; the old column held production text, Planning struck it)
//   kept, not updated        fields Planning did not list but Portal pages still read ("留着吧"): BOM Number, 3110_price,
//                            LT Salesorder number, PO Number, Vendor, PO Date — the value already in /schedule stays
//   removed                  the fields Planning struck (old Vin Number text, Order Sent to Longtree, Purchase Order Sent,
//                            Price Date, Index1, Rank1, Rank2; Planning 2026-12-15) and every other field (dealerprice, hotdip)
//
// Rows: the vans of the 排产表 (Orderlist), without the empty dealer slots ("不留了"), plus the vans /schedule has that
// Orderdesk does not (kept as they are), minus the ones Orderdesk has cancelled. Order (Planning, 2026-12-15): by
// Forecast Production Date (AU finish), earliest first, so the Portal pages list them in that order; on the same day
// the 产线 order; vans without a date last, in 排产表 order.
// A van without an AU finish on the 产线 (completed, or still in an order pool) keeps the Forecast Production Date it
// had when it is completed, and gets none otherwise.
import { shownRequestDate } from './request-decision.mjs';
import { createHash } from 'node:crypto';
import { normalizeChassis } from './order-engine.mjs';
import { scheduleView } from './schedule.mjs';
import { orderlistValues, ORDERLIST_HEADERS } from './orderlist-export.mjs';

export const PORTAL_SCHEDULE_PATH = 'schedule';
// Struck or not listed by Planning, read by Portal pages: carried over, never updated.
export const KEPT_FIELDS = ['BOM Number', '3110_price', 'LT Salesorder number', 'PO Number', 'Vendor', 'PO Date'];
// Struck in Planning's schedule.xlsx: never written (removed from every row).
export const STRUCK_FIELDS = ['Order Sent to Longtree', 'Purchase Order Sent', 'Price Date', 'Index1', 'Rank1', 'Rank2'];
export const UPDATED_FIELDS = ['Chassis', 'Dealer', 'Customer', 'Model', 'Model Year', 'Order Received Date', 'Plans Sent to Dealer',
  'Signed Plans Received', 'Request Delivery Date', 'Forecast Production Date', 'Regent Production', 'Shipment', 'Sales Order Number', 'Production Order', 'Vin Number'];

const pad2 = n => String(n).padStart(2, '0');
/** 'yyyy-mm-dd' (or an Excel serial) → 'dd/mm/yyyy'; anything else as text. */
export function portalDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number' && v > 20000 && v < 80000) v = new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v).trim();
}
const text = v => (v === null || v === undefined ? '' : String(v).trim());
const zeros = (v, n) => { const s = text(v); return /^\d+$/.test(s) ? s.padStart(n, '0') : s; };
// The Portal's own copies write chassis without the dash (LRV240549), the 排产表 with it (LRV-240549).
const portalChassis = c => normalizeChassis(c);

/**
 * state: Orderdesk state · lineRows: 产线 rows (any order) · sapOrders: Map chassis → sap-orders row ·
 * existing: current /schedule (array or object) → { rows, summary }.
 */
export function buildPortalSchedule({ state, lineRows = [], sapOrders = new Map(), sapVins = new Map(), existing = [] }) {
  const old = new Map();
  for (const r of Array.isArray(existing) ? existing : Object.values(existing || {})) {
    const c = r && typeof r === 'object' ? normalizeChassis(r.Chassis) : '';
    if (c && !old.has(c)) old.set(c, r);
  }
  const line = new Map(lineRows.filter(r => r?.chassis && !r.empty).map(r => [normalizeChassis(r.chassis), r]));
  const presentation = state?.orderlistExport || {};
  const summary = { vans: 0, slotsDropped: 0, newVans: 0, auEnd: 0, keptForecast: 0, noForecast: 0, shipEta: 0, salesOrder: 0, productionOrder: 0, vin: 0, droppedFields: {}, notInOrderdesk: 0 };
  const rows = [], seen = new Set();
  for (const v of scheduleView(state)) {
    if (!v.order) { summary.slotsDropped++; continue; }
    const o = v.order, c = normalizeChassis(o.chassis);
    if (!c || seen.has(c)) continue;
    seen.add(c);
    const values = Object.fromEntries(ORDERLIST_HEADERS.map((h, i) => [h, orderlistValues(o, presentation[o.chassis] || {})[i]]));
    const before = old.get(c), l = line.get(c), sap = sapOrders.get(c);
    if (!before) summary.newVans++;
    const row = {};
    for (const f of KEPT_FIELDS) {
      const keep = before ? text(before[f]) : '';
      if (keep) row[f] = keep;
    }
    // Forecast Production Date: the 产线 AU finish; a completed van keeps its date; otherwise none.
    let forecast = '';
    if (l?.auEnd) { forecast = portalDate(l.auEnd); summary.auEnd++; }
    else if (o.status === 'completed' && before?.['Forecast Production Date']) { forecast = text(before['Forecast Production Date']); summary.keptForecast++; }
    else summary.noForecast++;
    const ship = l?.live?.ship;
    let shipment = text(values.Shipment);
    if (ship?.eta && !ship.arrived) { shipment = `${ship.eta.replace(/-/g, '/')} - ${text(ship.voyage)}`.replace(/ - $/, ''); summary.shipEta++; }
    const request = text(shownRequestDate(o));                      // a declined date, or a new order's date not accepted yet, is not shown
    Object.assign(row, {
      Chassis: portalChassis(o.chassis), Dealer: text(o.dealer), Customer: text(o.customer), Model: text(o.model), 'Model Year': text(o.modelYear),
      'Order Received Date': portalDate(o.receivedAt), 'Plans Sent to Dealer': portalDate(o.specAt), 'Signed Plans Received': portalDate(o.signedAt),
      'Request Delivery Date': /^\d{4}-\d{2}-\d{2}/.test(request) && !request.startsWith('1900') ? portalDate(request) : '',
      'Forecast Production Date': forecast, 'Regent Production': text(o.productionStatus), Shipment: shipment,
      'Sales Order Number': sap?.salesOrder ? zeros(sap.salesOrder, 10) : text(before?.['Sales Order Number']),
      'Production Order': sap?.type === 'production' && sap.number ? zeros(sap.number, 12) : '',
      'Vin Number': text(sapVins.get(c)),
    });
    if (row['Vin Number']) summary.vin++;
    if (sap?.salesOrder) summary.salesOrder++;
    if (row['Production Order']) summary.productionOrder++;
    for (const k of Object.keys(row)) if (row[k] === '') delete row[k];
    rows.push(row);
  }
  summary.vans = rows.length;
  // Vans /schedule has and the 排产表 does not: a cancelled order goes; anything else (e.g. a new order Orderdesk has not
  // taken in yet) stays at the end as it is, without the removed fields, so nothing disappears from the Portal.
  const orders = new Map(Object.values(state?.orders || {}).map(o => [normalizeChassis(o.chassis), o]));
  summary.cancelledDropped = 0; summary.keptNotInOrderdesk = 0;
  for (const [c, r] of old) {
    for (const k of Object.keys(r)) if (!KEPT_FIELDS.includes(k) && !UPDATED_FIELDS.includes(k)) summary.droppedFields[k] = (summary.droppedFields[k] || 0) + 1;
    if (seen.has(c)) continue;
    summary.notInOrderdesk++;
    if (orders.get(c)?.status === 'cancelled') { summary.cancelledDropped++; continue; }
    // kept as it is, minus the removed fields; its old Vin Number held production text, not a VIN
    rows.push(Object.fromEntries(Object.entries(r).filter(([k, v]) => (KEPT_FIELDS.includes(k) || UPDATED_FIELDS.includes(k)) && k !== 'Vin Number' && text(v) !== '').map(([k, v]) => [k, text(v)])));
    summary.keptNotInOrderdesk++;
  }
  // AU finish order: date, then the 产线's own order (lineRows come sorted), then the order they were added in.
  const dayKey = v => { const m = String(v || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? `${m[3]}-${m[2]}-${m[1]}` : '9999-99-99'; };
  const linePos = new Map(lineRows.filter(r => r?.chassis && !r.empty).map((r, i) => [normalizeChassis(r.chassis), i]));
  const keyed = rows.map((r, i) => ({ r, i, d: dayKey(r['Forecast Production Date']), l: linePos.get(normalizeChassis(r.Chassis)) ?? Infinity }));
  keyed.sort((a, z) => (a.d < z.d ? -1 : a.d > z.d ? 1 : 0) || (a.l - z.l) || (a.i - z.i));
  rows.splice(0, rows.length, ...keyed.map(x => x.r));
  return { rows, summary, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16) };
}

/** Field-by-field differences between the current /schedule and the rows that would be written (for the preview). */
export function diffPortalSchedule(existing, rows) {
  const old = new Map();
  for (const r of Array.isArray(existing) ? existing : Object.values(existing || {})) if (r?.Chassis) old.set(normalizeChassis(r.Chassis), r);
  const changed = {}, added = [], examples = {};
  for (const r of rows) {
    const c = normalizeChassis(r.Chassis), b = old.get(c);
    if (!b) { added.push(r.Chassis); continue; }
    for (const f of new Set([...Object.keys(r), ...Object.keys(b)])) {
      if (text(r[f]) === text(b[f])) continue;
      changed[f] = (changed[f] || 0) + 1;
      (examples[f] ||= []).length < 5 && examples[f].push({ chassis: r.Chassis, before: text(b[f]), after: text(r[f]) });
    }
  }
  const kept = new Set(rows.map(r => normalizeChassis(r.Chassis)));
  // the order matters too (the Portal pages list /schedule as it is stored)
  const before = (Array.isArray(existing) ? existing : Object.values(existing || {})).map(r => normalizeChassis(r?.Chassis)).join('|');
  const reordered = before !== rows.map(r => normalizeChassis(r.Chassis)).join('|');
  return { added, removed: [...old.keys()].filter(c => !kept.has(c)), changed, examples, reordered };
}
