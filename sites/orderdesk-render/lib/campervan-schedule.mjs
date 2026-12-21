// SRV / SRM AU start (上线) = the Dealer Portal motorhome Master Production Schedule, column "Month / week commencing"
// (dealerportal.onrender.com/motorhome-schedule/schedule/srv | srm). Planning, 2026-12-11: those starts are fixed; Towable
// is fitted around them.
//
// The column is not stored: the Portal page works it out from motorhomeSchedule (plans, savedSchedule, orders, models)
// with its own code. That code is bundled unchanged (vendor/portal/portal-motorhome-schedule.cjs), so the dates here are
// exactly the ones on the Portal page. Every slot counts, also one without a van yet: it is campervan capacity.
import { normalizeChassis } from './order-engine.mjs';

const pad = n => String(n).padStart(2, '0');
// The Portal builds local-midnight dates (new Date(y, m, d)): read them back with local getters.
const ymd = d => (d instanceof Date && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : '');

export async function loadMotorhomeScheduleCode() {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)('../vendor/portal/portal-motorhome-schedule.cjs');
}

/**
 * motorhomeSchedule (raw Portal node) → { slots: [{ month, date, kind: 'srm' | 'srv', model, chassis }], byChassis: Map chassis →
 * { date, kind, model } }. `code` = the bundled Portal module.
 */
export function campervanWeeks(motorhome, code) {
  if (!motorhome || !code) return null;
  const state = code.readMotorhomeState(motorhome);
  const rows = code.YEARS.flatMap(year => code.buildSchedule(year, state.plans, state.models, state.modelDetails, state.orders));
  const slots = [], byChassis = new Map();
  for (const r of rows) {
    const date = ymd(r.date); if (!date) continue;
    const kind = String(r.model || '').trim().toUpperCase().startsWith('SRV') ? 'srv' : 'srm';
    const chassis = normalizeChassis(r.order?.chassis || '');
    // The plan month can differ from the Monday's calendar month.
    slots.push({ month: `${r.year}-${pad(r.monthIndex + 1)}`, date, kind, model: r.model, chassis });
    if (chassis && !byChassis.has(chassis)) byChassis.set(chassis, { date, kind, model: r.model });
  }
  // A legacy Campervan forecast or a line group is not a Motorised allocation.
  const waiting = new Set((state.orders || []).map(o => normalizeChassis(o.chassis))
    .filter(chassis => /^SR[VM]/.test(chassis) && !byChassis.has(chassis)));
  return { slots, byChassis, waiting };
}

const DAY = 86400000;
export const mondayOf = day => { const t = Date.parse(`${day}T00:00:00Z`), w = (new Date(t).getUTCDay() + 6) % 7; return new Date(t - w * DAY).toISOString().slice(0, 10); };
function spread(total, n) {
  let made = 0;
  return Array.from({ length: n }, (_, i) => { const upto = Math.round((total * (i + 1)) / n), k = upto - made; made = upto; return k; });
}

/**
 * Daily AU capacity (Map day → { towable, srm, srv }, from the monthly plan) → the same with the campervans fixed on the
 * Portal's weeks: SRM / SRV = the Portal slots dated that day (a Monday, also when it is not a working day); Towable =
 * the week's total capacity minus the week's Portal slots, spread over the week's working days. A week with more Portal
 * slots than capacity gets no Towable (counted in `short`).
 */
export function fitCampervanWeeks(capacity, weeks) {
  if (!capacity || !weeks) return capacity;
  const total = new Map(), days = new Map(), cv = new Map();
  for (const [day, c] of capacity) {
    const w = mondayOf(day);
    total.set(w, (total.get(w) || 0) + (c.towable || 0) + (c.srm || 0) + (c.srv || 0));
    days.set(w, [...(days.get(w) || []), day]);
  }
  for (const s of weeks.slots) { const w = mondayOf(s.date); cv.set(w, (cv.get(w) || 0) + 1); }
  const out = new Map(), short = [];
  for (const [w, list] of days) {
    const capacityOfWeek = total.get(w) || 0, taken = cv.get(w) || 0;
    if (taken > capacityOfWeek && capacityOfWeek > 0) short.push({ week: w, capacity: capacityOfWeek, campervans: taken });
    const t = spread(Math.max(0, capacityOfWeek - taken), list.length);
    list.sort().forEach((day, i) => out.set(day, { towable: t[i], srm: 0, srv: 0 }));
  }
  for (const s of weeks.slots) {
    const c = out.get(s.date) || { towable: 0, srm: 0, srv: 0 };
    c[s.kind] += 1; out.set(s.date, c);
  }
  const sorted = new Map([...out].sort(([a], [z]) => a.localeCompare(z)));
  Object.defineProperty(sorted, 'campervanShort', { value: short, enumerable: false });
  return sorted;
}
