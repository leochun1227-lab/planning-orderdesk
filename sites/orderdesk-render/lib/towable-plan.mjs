import { normalizeChassis } from './order-engine.mjs';
import { DEALERSHIPS, dealerSlug, isStockCustomer } from './dealership.mjs';
import { allocateTowables } from './towable-allocation.mjs';

const dealerIds = DEALERSHIPS.map(d => d.slug);
const defaultRules = () => ({ cutoff:20, customer:{mode:'percent',value:100}, stock:{}, dealers:{} });
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString().slice(0,10) === value ? value : '';

function candidate(row, today) {
  const live = row.live || {};
  // Use the same port ETA as the production line (Shipment). Actual arrival
  // or AU receipt still counts when the vessel drops off the shipment page.
  const eta = day(live.ship?.eta);
  const arrived = row.group === 'au' || !!live.ship?.arrived || !!(day(live.grAt) && live.grAt <= today);
  const ready = [arrived ? '' : eta, day(row.rollingNotBefore)].sort().at(-1);
  const year = String(row.modelYear || '').match(/\d{4}/)?.[0] || 'MY?';
  const range = String(row.range || row.model?.match(/^[A-Za-z]+/)?.[0] || '').trim().toUpperCase();
  return { row, id:normalizeChassis(row.chassis), eta, arrived, ready, dealer:dealerSlug(DEALERSHIPS,row.originalDealer || row.dealer),
    group:year+' '+(/^[A-Z0-9-]{1,24}$/.test(range) ? range : 'UNKNOWN'),
    type:isStockCustomer(row.customer) ? 'stock' : 'customer' };
}

// Use actual working days, including reduced capacity in the current month.
// Reserve the earliest compatible day for each pick, customers first. When a
// vessel's remaining days are full, re-solve with that vehicle held for later.
function fitMonth(candidates, slots, capacity, rules) {
  const byId = new Map(candidates.map(c => [c.id,c]));
  const blocked = new Set(candidates.filter(c => !slots.length || c.ready > slots.at(-1).date).map(c => c.id));
  let wanted, prefer = new Set();
  const attempted = new Set();
  for (;;) {
    const allocation = allocateTowables({ candidates,capacity,rules,dealerIds,blocked,prefer });
    const free = slots.slice(), selected = [], failed = [];
    wanted ??= slots.length ? allocation.picks.length : Math.min(capacity,candidates.length);
    for (const pick of allocation.picks) {
      const c = byId.get(pick.id);
      const pos = free.findIndex(s => s.date >= c.ready);
      if (pos < 0) failed.push(c.id);
      else {
        free.splice(pos,1);
        selected.push({...c,reason:pick.reason});
      }
    }
    if (failed.length) {
      // Before dropping any pick, try satisfying the SAME quotas with more
      // early arrivals. A range and a dealer can share one of these slots.
      const early = free.at(-1)?.date;
      if (early && !attempted.has(early)) {
        attempted.add(early);
        prefer = new Set(candidates.filter(c => c.ready <= early).map(c => c.id));
      } else {
        for (const id of failed) blocked.add(id);
        prefer.clear();
      }
      continue;
    }
    if (selected.length < wanted) allocation.issues.push({code:'date',key:'date',wanted,actual:selected.length});
    // Pick priority determines membership. Preserve the line order for work
    // already on the floor, only pulling a later row forward if ETA requires it.
    const rank = new Map(candidates.map((c,i) => [c.id,i]));
    selected.sort((a,b) => rank.get(a.id)-rank.get(b.id));
    const days = slots.slice();
    for (const c of selected) {
      const pos = days.findIndex(s => s.date >= c.ready);
      c.slot = days.splice(pos,1)[0];
    }
    return { ...allocation,selected };
  }
}

function summarize(candidates, capacity, rules, { selected, customerGoal, stockGoals, issues }) {
  const pool = candidates.filter(c => c.type === 'stock');
  const groups = [...new Set([...pool.map(c => c.group), ...Object.keys(stockGoals)])].sort().map(key => {
    const rows = selected.filter(c => c.type === 'stock' && c.group === key);
    return { key, available:pool.filter(c => c.group === key).length, goal:stockGoals[key] ?? null,
      selected:rows.length, fill:rows.filter(c => c.reason === 'fill').length };
  });
  const dealers = [...DEALERSHIPS,{slug:'other',name:'Other'}].map(({slug:id,name}) => {
    const other = id === 'other';
    const count = (rows,type) => rows.filter(c => c.type === type &&
      (other ? !dealerIds.includes(c.dealer) : c.dealer === id)).length;
    return { id,name,other, customer:count(selected,'customer'),stock:count(selected,'stock'),
      customerAvailable:count(candidates,'customer'),stockAvailable:count(candidates,'stock') };
  });
  const customerSelected = selected.filter(c => c.type === 'customer').length;
  const fill = selected.filter(c => c.reason === 'fill').length;
  const explicit = selected.length - fill;
  return { rules,capacity,customerAvailable:candidates.length-pool.length,customerGoal,customerSelected,
    remaining:capacity-customerSelected,groups,dealers,explicit,open:capacity-explicit,fill,
    vacant:capacity-selected.length,issues };
}

// Assign each original row at most once across the forecast horizon. Leave
// empty slots in their own month when a cap or a cutoff prevents a refill.
export function planTowableSlots(rows, slots, {today, months, saved, productionVersion, reports}) {
  const byMonth = new Map();
  slots.forEach(([date],index) => {
    const month = date.slice(0,7);
    if (!byMonth.has(month)) byMonth.set(month,[]);
    byMonth.get(month).push({date,index});
  });
  const assigned = new Map();
  let pool = rows.map(r => candidate(r,today));
  for (const month of [...new Set([...byMonth.keys(),...months.keys()])].sort()) {
    const days = byMonth.get(month) || [];
    if (!months.has(month)) {
      // Preserve the ordinary queue outside the planning window.
      let i = 0;
      for (const {date,index} of days) {
        const c = pool[i];
        if (!c) break;
        if (c.row.group === 'rolling' && c.row.rollingNotBefore > date) continue;
        assigned.set(c.row,index);
        i++;
      }
      pool = pool.slice(i);
      continue;
    }
    const entry = saved.plans[month];
    const rules = entry?.rules || defaultRules();
    const cutoff = month+'-'+String(rules.cutoff).padStart(2,'0');
    const candidates = pool.filter(c => String(c.row.customer || '').trim() && (c.arrived || (c.eta && c.eta < cutoff)));
    const capacity = months.get(month);
    const result = fitMonth(candidates,days,capacity,rules);
    for (const c of result.selected) {
      assigned.set(c.row,c.slot.index);
      // A separate inventory simulation may show a proposed transfer. The
      // Towable plan uses the vehicle's original dealership on the line too.
      if (c.row.originalDealer) {
        c.row.dealer = c.row.originalDealer;
        c.row.plannedReallocation = false;
      }
      c.row.towablePick = { reason:c.reason, orderType:c.type, modelGroup:c.group,
        eta:c.eta, arrived:c.arrived, earliest:c.ready };
    }
    reports.set(month,{ ...summarize(candidates,capacity,rules,result), version:saved.version,
      productionVersion, savedAt:entry?.savedAt || null, preview:!!entry?.preview });
    pool = pool.filter(c => !assigned.has(c.row));
  }
  return assigned;
}
