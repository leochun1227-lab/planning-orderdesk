// Read-only projection of the same snapshot as the production line. Only aggregates leave the server.
import { BUILD_PLAN_MONTHS, capacityKind } from './build-plan.mjs';
import { normalizeChassis } from './order-engine.mjs';

const empty = month => ({ month, total: 0, srv: 0, srm: 0, towable: 0 });
const kinds = ['srv', 'srm', 'towable'];
const dayMs = 86400000;
const monthOf = time => new Date(time).toISOString().slice(0, 7);
const firstDay = month => Date.parse(month + '-01T00:00:00Z');

function capacityByMonth(months, daily) {
  if (!daily?.size) return [];
  const result = new Map(months.map(m => [m.month, { ...empty(m.month), days: m.workingDays }]));
  for (const [date, quantities] of daily) {
    const row = result.get(date.slice(0, 7));
    if (!row) continue;
    for (const kind of kinds) {
      row[kind] += quantities[kind] || 0;
      row.total += quantities[kind] || 0;
    }
  }
  return [...result.values()];
}

// Match the date displayed in the line's CN finish cell. A real finish follows the
// chassis even after it moves to sea or AU. A later stage must not count it again.
function chinaByMonth(keys, rows, calendar) {
  const months = new Map(keys.map(month => {
    const covered = calendar && month >= calendar.from.slice(0, 7) && month <= calendar.to.slice(0, 7);
    const days = covered ? calendar.list.filter(day => day.startsWith(month)).length : null;
    return [month, { ...empty(month), actual: 0, days }];
  }));
  const vehicles = new Map(), waiting = new Set(['cn', 'locked', 'rolling']);
  for (const row of rows) {
    if (row.empty || row.planningExcluded || row.planningRequest || row.group === 'dealership' || /^cancelled$/i.test(row.status)) continue;
    const id = normalizeChassis(row.chassis);
    if (!id) continue;
    const dates = [row.cnEndActual && row.cnEnd, row.cnForecast?.date, row.cnPlanEnd, row.cnPlanCalc?.date, row.cnPlanMonth];
    const rank = dates.findIndex(value => /^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/.test(value));
    const prior = vehicles.get(id);
    if (prior && prior.rank >= 0 && (rank < 0 || prior.rank <= rank)) continue;
    const pending = waiting.has(row.group) || prior?.pending;
    vehicles.set(id, { rank, pending, month: rank < 0 ? '' : dates[rank].slice(0, 7), kind: capacityKind(row.model || row.range || row.line || id) });
  }
  let cnPending = 0;
  for (const { month, pending, rank, kind } of vehicles.values()) {
    if (!month && pending) cnPending++;
    const result = months.get(month);
    if (!result) continue;
    result[kind]++;
    result.total++;
    if (rank === 0) result.actual++;
  }
  return { cn: [...months.values()], cnPending };
}

// Dispatch is not a CN finish. The Portal distributes Towables across the first
// N weekdays, giving the remainder to earlier days. Motorhomes use slot Mondays.
// UTC arithmetic here subtracts calendar days without a daylight-saving offset.
function dispatchByMonth(au, slots, seaDays) {
  const shift = seaDays * dayMs, byMonth = new Map(au.map(m => [m.month, m]));
  const rows = new Map(), cursor = new Date(firstDay(au[0].month) - shift);
  cursor.setUTCDate(1);
  while (monthOf(cursor) <= au.at(-1).month) {
    const month = monthOf(cursor);
    rows.set(month, empty(month));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  function add(time, kind, count) {
    const month = monthOf(time - shift);
    if (!rows.has(month)) rows.set(month, empty(month));
    const row = rows.get(month);
    row[kind] += count;
    row.total += count;
  }
  for (const slot of slots) {
    if (!byMonth.has(slot.month) || !slot.date) continue;
    add(Date.parse(slot.date), slot.kind, 1);
  }
  for (const { month, days, towable } of au) {
    const working = [];
    for (let t = firstDay(month); working.length < days && monthOf(t) === month; t += dayMs) {
      const weekday = new Date(t).getUTCDay();
      if (weekday !== 0 && weekday !== 6) working.push(t);
    }
    working.forEach((t, i) => add(t, 'towable', Math.floor(towable / working.length) + Number(i < towable % working.length)));
  }
  return [...rows.values()].sort((a, b) => a.month.localeCompare(b.month));
}

export function productionPlanning({ line, sources, cnCalendar }) {
  const { status = {}, campervanWeeks, missingMonths = [] } = sources;
  const rawDays = Number(sources.seaDays ?? 50);
  const seaDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(365, Math.round(rawDays))) : 50;
  const months = line.buildPlan?.months || [];
  const keys = [...new Set([...BUILD_PLAN_MONTHS, ...months.map(m => m.month)])].sort();
  const au = months.map(({ month, total, srm, srv, towable, portalWorkingDays }) => ({
    month, total, srm, srv, towable, days: portalWorkingDays,
    unavailable: missingMonths.includes(month) || total < srm + srv,
  }));
  const capacity = capacityByMonth(months, sources.auCapacity);
  const { cn, cnPending } = chinaByMonth(keys, line.rows, cnCalendar);
  const canDispatch = au.length && !au.some(m => m.unavailable) && campervanWeeks?.slots;
  const dispatch = canDispatch ? dispatchByMonth(au, campervanWeeks.slots, seaDays) : [];
  const sum = items => items.reduce((n, m) => n + m.total, 0);
  return {
    today: line.today, au, capacity, cn, cnPending, seaDays, dispatch,
    undated: dispatch.length ? Math.max(0, sum(au) - sum(dispatch)) : null,
    refreshing: !!sources.refreshing,
    planAt: status.plan?.at || '', cnAt: status.longtree?.at || '',
    stale: ['plan', 'longtree', 'portal'].some(key => !!status[key]?.error),
    cnAvailable: status.longtree?.count !== 0 || !!line.plan?.fallback,
  };
}
