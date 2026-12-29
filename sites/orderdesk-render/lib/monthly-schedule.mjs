import { dayInSydney, displayChassis, normalizeChassis } from './order-engine.mjs';
import { capacityKind, dailyCapacity, loadWorkCalendar } from './build-plan.mjs';
import { forecastAuFinish, motorhomeFinishDay, sortLineRows } from './production-line.mjs';
import { confirmedMotorhomeDispatch, FINISHED } from './live-production-status.mjs';
import { planTowableSlots } from './towable-plan.mjs';

const calendar = loadWorkCalendar();
const dispatchMonth = '2026-12';
const groups = new Set(['au','sea','cn','locked','rolling']);
const kindName = { towable:'Towable', srm:'SRM', srv:'SRV' };
const monthOf = day => (day || '').slice(0,7);
const key = row => normalizeChassis(row.chassis);
const isFinished = status => /^finished\b/i.test(String(status || '').trim());
const isNano = row => /\bNANO/i.test([row?.model,row?.range,row?.line].join(' '));
const kind = (id,row) => kindName[capacityKind(/^SR[MV]/.test(id) ? id : row?.model || row?.range || row?.line)];
const totals = rows => {
  const out = { Towable:0, SRM:0, SRV:0 };
  for (const row of rows) out[row.kind]++;
  return out;
};

// Keep only the original chassis keys. The dispatch sheet is a cohort, not a
// source for current status, customer information or predicted completion days.
export function readDispatch(raw) {
  if (!raw) return [];
  const ids = JSON.parse(raw);
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[A-Z0-9]{3,32}$/.test(normalizeChassis(id)))) {
    throw new Error('Invalid dispatch roster');
  }
  return [...new Set(ids.map(normalizeChassis))];
}

function transportDate(prod,today) {
  // The last transition matters if a vehicle returned to QC. A PGI date
  // confirms dispatch, not the day the vehicle left the production line.
  if (!prod || (prod.location && !/^transport$/i.test(prod.location))) return '';
  const last = prod.history?.at(-1);
  const at = /^transport$/i.test(last?.location) ? last.at :
    /^transport$/i.test(prod.location) ? prod.stationSince || prod.movedAt : '';
  if (!at || !Number.isFinite(Date.parse(at))) return '';
  const day = dayInSydney(new Date(at));
  return day <= today ? day : '';
}

function indexVehicles(line,state,sources) {
  const orders = new Map();
  for (const o of Object.values(state?.orders || {})) {
    if (o?.chassis && (o.status !== 'cancelled' || !orders.has(key(o)))) orders.set(key(o),o);
  }
  const lookup = new Map(), queue = new Map();
  const dispatchDates = new Map();
  for (const [id,order] of orders) {
    const day = /^SR[MV]/.test(id)
      ? confirmedMotorhomeDispatch(id,order,sources.motorhomeDispatch,line.today)
      : sources.portal?.get(id)?.giAt;
    if (order.status !== 'cancelled' && /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= line.today) dispatchDates.set(id,day);
  }
  for (const row of line.rows) {
    const id = key(row);
    if (!id || row.empty || row.planningExcluded || row.planningRequest) continue;
    if (!lookup.has(id)) lookup.set(id,row);
    const o = orders.get(id);
    if (!groups.has(row.group) || queue.has(id) || row.returnedToPool ||
        /^cancelled$/i.test(row.status) || o?.status === 'cancelled' ||
        dispatchDates.has(id) || isFinished(o?.productionStatus || row.regent) || isNano(row) || isNano(o)) continue;
    queue.set(id,row);
    lookup.set(id,row);
  }
  const produced = new Map();
  for (const [id,prod] of sources.prod || []) {
    const row = lookup.get(id), order = orders.get(id);
    if (isNano(row) || isNano(order) || order?.status === 'cancelled') continue;
    const date = transportDate(prod,line.today);
    if (date && (order || row || sources.portal?.has(id))) produced.set(id,date);
  }
  // Once a dispatched car leaves the AU feed, the last observed transition to
  // Ready for Dispatch can still reserve its place. Never use a later QC return.
  const observed = new Map();
  for (const e of Object.values(state?.events || {})) {
    if (e?.statusFrom !== 'auLocation' || !e.date || e.date > line.today) continue;
    const id = key(e);
    if (produced.has(id) || !orders.has(id) || observed.get(id)?.at >= e.at) continue;
    const change = e.changes?.find(c => c.field === 'productionStatus');
    if (change) observed.set(id,{ at:e.at, date:e.date, ready:change.after === 'Ready for Dispatch' });
  }
  for (const [id,event] of observed) {
    const order = orders.get(id);
    if (!event.ready || isNano(order) || order.status === 'cancelled' ||
        !/^(Finished|Ready for Dispatch)$/i.test(order.productionStatus)) continue;
    const location = sources.prod?.get(id)?.location;
    if (!location || /^transport$/i.test(location)) produced.set(id,event.date);
  }
  // A dispatched motorhome can disappear from the board before a Transport
  // movement was captured. Keep its booked month only if it predates dispatch.
  // This reserves one slot without publishing a scheduled date as an actual.
  for (const [id,day] of dispatchDates) {
    if (produced.has(id) || !/^SR[MV]/.test(id)) continue;
    const start = sources.campervanWeeks?.byChassis?.get(id)?.date;
    const booked = start && motorhomeFinishDay(start);
    if (booked && booked <= day) produced.set(id,booked);
  }
  for (const id of produced.keys()) queue.delete(id);
  return { orders,lookup,queue,produced,dispatchDates };
}

// The Portal books motorhome starts by chassis. Their existing +25 day finish
// is fixed. Fit the remaining factory completions to VIC working days, leaving
// all other months and the cached Portal maps untouched.
function applyTargets(line,sources,index,targets,planning) {
  const reserved = new Map();
  function reserve(day) {
    const month = monthOf(day);
    reserved.set(month,(reserved.get(month) || 0)+1);
  }
  for (const date of index.produced.values()) reserve(date);
  for (const [id,r] of index.queue) if (kind(id,r) !== 'Towable' && r.auEnd) reserve(r.auEnd);
  const quantities = new Map(targets.map(t => [t.month,{
    towable:Math.max(0,t.au-(reserved.get(t.month)||0)), srm:0, srv:0,
  }]));
  const future = new Set([...calendar.days].filter(day => day >= line.today));
  const daily = dailyCapacity(quantities,{days:future});
  const capacity = new Map(sources.auCapacity || []);
  for (const [date,c] of capacity) {
    if (quantities.has(monthOf(date))) capacity.set(date,{...c,towable:0});
  }
  for (const [date,c] of daily) capacity.set(date,{...c,...capacity.get(date),towable:c.towable});
  const eligible = [...index.queue.values()];
  const orderTypes = new Map();
  for (const row of sources.board?.rows || []) {
    if (String(row.customer || '').trim()) orderTypes.set(key(row),row.customer);
  }
  for (const r of eligible) if (!String(r.customer || '').trim() && orderTypes.has(key(r))) {
    r.customer = orderTypes.get(key(r));
  }
  const months = new Map([...quantities].filter(([month]) => month >= monthOf(line.today)
    && month !== dispatchMonth && planning.keys.has(month)).map(([month,q]) => [month,q.towable]));
  const assign = months.size ? (rows,slots) => planTowableSlots(rows,slots,{...planning,months,today:line.today}) : null;
  const forecast = forecastAuFinish(eligible,capacity,line.today,null,[],null,assign);
  for (const row of line.rows) {
    if (!groups.has(row.group) || index.queue.get(key(row)) === row || isNano(row)) continue;
    row.auEnd = '';
    if (!row.auActual) row.auStart = '';
    delete row.auForecast;
  }
  line.auForecast = forecast;
  line.rows = sortLineRows(line.rows);
  if (line.buildPlan) line.buildPlan = { ...line.buildPlan, months:line.buildPlan.months.map(m => {
    const t = targets.find(t => t.month === m.month);
    return t ? { ...m,total:t.au,towable:t.Towable,srm:t.SRM,srv:t.SRV,srvSrm:t.SRM+t.SRV,
      perDay:m.workingDays ? t.Towable/m.workingDays : null } : m;
  }) };
}

export function scheduleMonths(today,dispatch) {
  const now = monthOf(today);
  const next = new Date(now+'-01T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth()+1);
  const keys = new Set([now,monthOf(next.toISOString())]);
  if (dispatch.length) { keys.add(dispatchMonth); keys.add('2027-01'); }
  return [...keys].sort();
}

export function monthlyProduction({ line:original, sources, state, targets, version, savedAt, dispatch=[], towable={version:0,plans:{}} }) {
  const line = { ...original, rows:original.rows.map(row => ({...row})) };
  const index = indexVehicles(line,state,sources);
  const { lookup,orders,queue,produced } = index;
  const monthsShown = scheduleMonths(line.today,dispatch);
  const reports = new Map();
  if (targets?.length) applyTargets(line,sources,index,targets,{
    keys:new Set([...monthsShown,...Object.keys(towable.plans)]), productionVersion:version, saved:towable,reports,
  });
  const roster = new Set(dispatch);
  const vehicle = (id,month) => {
    const r = lookup.get(id), o = orders.get(id), p = sources.prod?.get(id);
    const dispatchDate = index.dispatchDates.get(id) || '';
    const status = dispatchDate ? FINISHED : o?.productionStatus || r?.regent || '';
    const finished = isFinished(status);
    return {
      chassis:o?.chassis || r?.chassis || displayChassis(id),
      model:o?.model || r?.model || '', dealer:r?.towablePick ? r.dealer : o?.dealer || r?.dealer || '',
      ...(reports.has(month) && r?.towablePick ? { pick:r.towablePick } : {}),
      kind:kind(id,r || o), finished, status, location:p?.location || r?.live?.location || '',
      dispatchDate, actualDate:transportDate(p,line.today), finishDate:finished ? '' : queue.get(id)?.auEnd || '',
      matched:!!(o || r || p), carryover:month > dispatchMonth && roster.has(id),
    };
  };
  const selected = new Map();
  for (const [id,day] of produced) selected.set(id,monthOf(day));
  for (const [id,r] of queue) if (r.auEnd) selected.set(id,monthOf(r.auEnd));
  const scheduled = month => [...selected].filter(([,m]) => m === month).map(([id]) => vehicle(id,month))
    .sort((a,b) => (a.finishDate || '9999').localeCompare(b.finishDate || '9999') || a.chassis.localeCompare(b.chassis));
  const months = monthsShown.map(month => {
    if (month === dispatchMonth && dispatch.length) {
      const vehicles = dispatch.map(id => vehicle(id,month));
      return { month,source:'dispatch',target:vehicles.length,cn:null,lines:totals(vehicles),vehicles };
    }
    const t = targets?.find(t => t.month === month);
    const vehicles = scheduled(month);
    const base = line.buildPlan?.months.find(m => m.month === month);
    return {
      month, source:t ? (version ? 'saved' : 'suggestion') : 'line',
      towable:reports.get(month),
      target:t?.au ?? base?.total ?? vehicles.length, cn:t?.cn ?? null,
      lines:t ? { Towable:t.Towable, SRM:t.SRM, SRV:t.SRV } : totals(vehicles), vehicles,
    };
  });
  if (targets && (version || towable.version)) line.sharedPlan = { version, savedAt, towableVersion:towable.version, targets:targets.map(t => {
    const assigned = totals([...selected].filter(([,m])=>m===t.month)
      .map(([id])=>({kind:kind(id,lookup.get(id)||orders.get(id))})));
    return { ...t, assigned, count:assigned.Towable+assigned.SRM+assigned.SRV };
  }) };
  return { line, schedule:{ today:line.today,version,savedAt,months } };
}
