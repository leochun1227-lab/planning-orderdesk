// Regent 生产 (order.productionStatus, the 排产表 column) kept from live data.
//
// Until 2026-12-03 this column was the Planning Schedule workbook's Orderlist column D as it stood when the database was
// initialised (4 Nov 2026): nothing refreshed it, so vans that had long left still read "Ready for Dispatch" and stayed
// in 在排. Planning, 2026-12-03: fill it from the live sources the 产线 page already reads, with the workbook's own rule.
//
//   Finished                      Dated goods issue (PGI) — Dealer Portal for SRM/SRV, SAP for Towable
//   Ready for Dispatch            AU production system location: transport
//   Production Commenced Regent   AU production system location: production, qc
//   Van Arrived                   AU production system location: received, pre-assembly, caravan-store
//                                 (or a SAP goods receipt while the AU system has no location yet)
//   Van on the sea                the 产线 has the van in 海运 (Longtree shipped / left port, or a Shipment)
//   Production Commenced Longtree the 产线 has the van in 国内生产 (a Longtree online date)
//
// The location table is Planning's (the workbook's Reference sheet). Precedence is the workbook's: PGI, then the AU
// location, then Longtree.
//
// Only evidence changes a status; a missing record never does:
//   - Finished stays Finished (the workbook also had a hand-kept "Dispatch Special" list that no source replaces);
//   - an AU location sets its status exactly (a van sent back from Transport to QC reads Production Commenced Regent again);
//   - a goods receipt / 海运 / 国内生产 only moves a status forward, never back, and nothing blanks one.
// Finished makes the order completed (statusFromProduction), which is what takes it out of 在排.
// SRV / SRM follow the current AU location until dispatch. Without a location
// or a valid dispatch receipt, only blanks can be filled from Longtree.
import { normalizeChassis, statusFromProduction, dayInSydney, toDay } from './order-engine.mjs';

export const LOCATION_STATUS = {
  'caravan-store': 'Van Arrived', 'pre-assembly': 'Van Arrived', received: 'Van Arrived',
  qc: 'Production Commenced Regent', production: 'Production Commenced Regent', transport: 'Ready for Dispatch',
};
export const FINISHED = 'Finished';
const PROGRESS = ['Production Commenced Longtree', 'Van on the sea', 'Van Arrived', 'Production Commenced Regent', 'Ready for Dispatch', FINISHED];
/** 0 = blank or text that is not one of the statuses. */
export const statusRank = v => PROGRESS.findIndex(s => s.toLowerCase() === String(v ?? '').trim().toLowerCase()) + 1;
export const SYNC_SOURCE = 'production-live', SYNC_LABEL = '产线实时状态';
const isCamper = id => /^SR[VM]/.test(id);
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// Read the Portal's PGI feed before board filtering removes dispatched vans.
// A booking, missing location, bare chassis key or historic row is insufficient
// to close a live order. Retain only normalized keys and confirmed dates.
export function motorhomeDispatchDates(pgi, today) {
  const dates = new Map();
  for (const [key, record] of Object.entries(pgi || {})) {
    if (!record || typeof record !== 'object' || record.history || record.cancelled || record.reversed) continue;
    const id = normalizeChassis(record.chassis || record.Chassis || key);
    if (!isCamper(id) || (isCamper(normalizeChassis(key)) && normalizeChassis(key) !== id)) continue;
    const raw = String(record.pgidate ?? '').trim();
    if (!/^(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})$/.test(raw)) continue;
    const day = toDay(raw);
    if (!isDay(day) || day > today || !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0,10) !== day) continue;
    if (day > (dates.get(id) || '')) dates.set(id, day);
  }
  return dates;
}

export function confirmedMotorhomeDispatch(id, order, dates, today) {
  if (!isCamper(id) || order?.status === 'cancelled') return '';
  const day = dates?.get(id);
  if (!isDay(day) || day > today || (isDay(order?.receivedAt) && day < order.receivedAt)) return '';
  return day;
}

/** What the live sources say about one van: { status, exact, from } or null when they say nothing. */
export function liveProductionStatus({ sap, au, group, today } = {}) {
  if (isDay(sap?.giAt) && (!today || sap.giAt <= today)) return { status: FINISHED, exact: true, from: 'sapGi' };
  const location = String(au?.location ?? '').trim().toLowerCase();
  if (Object.hasOwn(LOCATION_STATUS, location)) return { status: LOCATION_STATUS[location], exact: true, from: 'auLocation' };
  if (isDay(sap?.grAt) && (!today || sap.grAt <= today)) return { status: 'Van Arrived', exact: false, from: 'sapGr' };
  if (group === 'sea') return { status: 'Van on the sea', exact: false, from: 'line' };
  if (group === 'cn') return { status: 'Production Commenced Longtree', exact: false, from: 'line' };
  return null;
}

/** The sources that must have loaded for a run: with one missing, a van would be read one step behind. */
export function statusSourceProblems(status = {}) {
  return ['sap', 'prod', 'longtree', 'portal'].filter(k => { const s = status[k]; return !s || s.configured === false || s.error || !s.count; });
}

/**
 * The changes one run would make. rows = the 产线 rows (group per chassis); sap / prod = the Maps the line is built from.
 * Returns [{ id, chassis, before, after, from, completes }].
 */
export function planLiveProductionStatus(state, { rows = [], sap = new Map(), prod = new Map(), motorhomeDispatch, today = dayInSydney() } = {}) {
  const groups = new Map();
  for (const r of rows) { const id = r && !r.empty ? normalizeChassis(r.chassis) : ''; if (id && !groups.has(id)) groups.set(id, r.group); }
  const out = [];
  for (const [id, order] of Object.entries(state?.orders || {})) {
    if (!order || order.status !== 'active') continue;
    const before = String(order.productionStatus ?? '').trim();
    if (before.toLowerCase() === FINISHED.toLowerCase()) continue;
    const chassis = normalizeChassis(order.chassis || id);
    const camper = isCamper(chassis);
    const dispatchDate = confirmedMotorhomeDispatch(chassis, order, motorhomeDispatch, today);
    if (dispatchDate) {
      out.push({ id, chassis:order.chassis || id, before, after:FINISHED, from:'portalPgi', dispatchDate, completes:true });
      continue;
    }
    const live = liveProductionStatus({
      au: prod.get(chassis),
      sap: camper ? undefined : sap.get(chassis),
      group: camper && before ? undefined : groups.get(chassis),
      today,
    });
    if (!live || live.status === before) continue;
    if (!live.exact && statusRank(live.status) <= statusRank(before)) continue;
    out.push({ id, chassis: order.chassis || id, before, after: live.status, from: live.from, completes: live.status === FINISHED });
  }
  return out;
}

/** Write the planned changes into the orders, one event each. Pure; returns the same state when there is nothing to do. */
export function applyLiveProductionStatus(state, plan, { now = new Date().toISOString() } = {}) {
  if (!plan?.length) return { state, changed: 0, finished: 0 };
  const businessDate = dayInSydney(new Date(now)), batchId = `productionLive_${now.replace(/\D/g, '').slice(0, 17)}`;
  const orders = { ...state.orders }, events = { ...state.events };
  let changed = 0, finished = 0;
  for (const p of plan) {
    const old = orders[p.id];
    if (!old || old.status !== 'active') continue;
    const status = statusFromProduction(p.after, old.status), changes = [{ field: 'productionStatus', before: old.productionStatus ?? null, after: p.after }];
    if (status !== old.status) { changes.push({ field: 'status', before: old.status, after: status }); finished++; }
    orders[p.id] = { ...old, productionStatus: p.after, status, updatedAt: now };
    // migration: bookkeeping, not an order change — kept in the order's own history, left out of the daily change lists.
    events[`${batchId}_${p.id}`] = { id: `${batchId}_${p.id}`, orderId: p.id, chassis: old.chassis, dealer: old.dealer, type: 'changed', date: businessDate, at: now, batchId,
      changes, migration: true, sourceKind: SYNC_SOURCE, sourceFile: SYNC_LABEL, statusFrom: p.from,
      ...(p.dispatchDate ? {dispatchDate:p.dispatchDate} : {}) };
    changed++;
  }
  if (!changed) return { state, changed: 0, finished: 0 };
  return { state: { ...state, orders, events, meta: { ...state.meta, productionStatusSync: { at: now, changed, finished } } }, changed, finished };
}
