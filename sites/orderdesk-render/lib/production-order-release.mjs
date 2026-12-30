import { displayChassis, normalizeChassis } from './order-engine.mjs';
import { CAMPERVAN } from './campervan-plan.mjs';
import { confirmedMotorhomeDispatch, statusRank } from './live-production-status.mjs';
import { SAP_REQUIRED_GROUPS } from './workbench.mjs';
import { isAuLineLocation } from './production-line.mjs';

const AU_STARTED = statusRank('Production Commenced Regent');
const started = status => statusRank(status) >= AU_STARTED;

// Both lists use the same production snapshot. A motorhome at sea can legitimately
// appear on both lists. Neither a goods receipt nor a scheduled week proves a start.
export function buildProductionOrderRelease({ line, state, sources, sapOrders }) {
  const { today } = line, orders = state?.orders || {}, weeks = sources.campervanWeeks;
  const planned = [], seen = new Set(), motorhomes = [];
  const candidates = new Set([...(weeks?.byChassis?.keys() || []), ...(weeks?.waiting || [])]);
  const excluded = new Set(line.crmDone || []);
  for (const order of Object.values(orders)) {
    const id = normalizeChassis(order?.chassis);
    if (order?.status === 'active' && CAMPERVAN.test(id)) candidates.add(id);
  }
  for (const row of line.rows) {
    if (row.empty || row.planningExcluded) continue;
    const id = normalizeChassis(row.chassis);
    if (!id) continue;
    const order = orders[id];
    if (CAMPERVAN.test(id)) {
      candidates.add(id);
      if (row.auActual || row.auEndActual || ['transport', 'dealership'].includes(row.group)
          || isAuLineLocation(row.live?.location || row.production?.location) || started(row.regent)) excluded.add(id);
    }
    if (!SAP_REQUIRED_GROUPS.includes(row.group) || seen.has(id)) continue;
    const sap = sapOrders.get(id);
    if (sap?.type !== 'plan' || !sap.number) continue;
    seen.add(id);
    const ship = row.live?.ship;
    planned.push({
      id, chassis: order?.chassis || row.chassis, group: row.group, salesOrder: sap.salesOrder || '',
      container: ship?.container || '', voyage: ship?.voyage || '', eta: ship?.eta || ship?.etaText || '',
    });
  }

  // Orders can be queued before they reach the line, or booked only in the Portal.
  // Use Month / week commencing directly. The line's auEnd adds 25 calendar days.
  for (const id of candidates) {
    const order = orders[id];
    if (!CAMPERVAN.test(id) || id.length <= 3 || excluded.has(id) || (order && order.status !== 'active')
        || started(order?.productionStatus) || isAuLineLocation(sources.prod?.get(id)?.location)
        || confirmedMotorhomeDispatch(id, order, sources.motorhomeDispatch, today)) continue;
    const week = weeks?.byChassis?.get(id)?.date || '';
    // Waiting is built from the Portal's order list, not from Orderdesk candidates.
    // A failed read is never evidence that an order is missing.
    const scheduleStatus = week ? 'scheduled' : !weeks?.byChassis || !weeks.waiting ? 'unavailable'
      : weeks.waiting.has(id) ? 'pool' : 'missing';
    const salesOrder = sapOrders.get(id)?.salesOrder || '';
    motorhomes.push({ id, chassis: order?.chassis || displayChassis(id), salesOrder, week, scheduleStatus });
  }
  planned.sort((a, b) => a.group.localeCompare(b.group) || (a.eta || '9999').localeCompare(b.eta || '9999') || a.id.localeCompare(b.id));
  motorhomes.sort((a, b) => (a.week || '9999').localeCompare(b.week || '9999') || a.id.localeCompare(b.id));
  return { today, planned, motorhomes, weeksAvailable: Boolean(weeks?.byChassis) };
}
