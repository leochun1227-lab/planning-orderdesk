import { createSupply } from './production-supply.mjs';
import { levelTowables } from './production-leveling.mjs';

export const lines = /** @type {const} */ (['Towable', 'SRM', 'SRV']);
export const sum = values => values.reduce((a,b) => a + b, 0);
export const quantity = text => /^\d+$/.test(text) && +text <= 999999999 ? +text : null;
const same = (a,b) => a.every((n,i) => n === b[i]);

/** @param {import('./production-supply.mjs').PlanningSnapshot} snapshot */
export function createProjection(snapshot) {
  const { source, supply, chassisCount } = createSupply(snapshot);
  const { expected, upper, plan, opening, target, days, januaryFloor } = source;
  const totals = matrix => days.map((_,i) => sum(lines.map(k => matrix[k][i])));
  const mix = (a,b,t) => a + (b-a)*t;
  const byLine = fn => ({ Towable:fn('Towable'), SRM:fn('SRM'), SRV:fn('SRV') });
  const balance = (stock, arrivals, units) => units.map((n,i) => stock += arrivals[i] - n);

  // Keep customers, January WIP and unaffected months ahead of adjustable stock.
  // Use the same-month material only to the extent needed in the saved schedule.
  // Without individual delivery dates we cannot certify a new within-month sequence.
  function fitLine(k, arrivals, guide, first, weight) {
    const caps = plan.au[k];
    const required = opening[k] + sum(arrivals) - target[k];
    const goal = Math.min(required, sum(caps));
    let available = opening[k], referenceStock = opening[k], reserved = 0;
    const fixed = [], slack = [], units = [];
    for (let i=0; i<days.length; i++) {
      const refReceipts = mix(expected.arrivals[k][i], upper.arrivals[k][i], weight);
      const refUnits = mix(expected.au[k][i], upper.au[k][i], weight);
      const eligible = Math.min(arrivals[i], Math.max(0, Math.ceil(refUnits - referenceStock - 1e-8)));
      referenceStock += refReceipts - refUnits;
      const room = available + eligible - reserved;
      const signed = Math.round(mix(expected.signed[k][i], upper.signed[k][i], weight));
      const floor = i < first ? guide[i] : i === 0 ? januaryFloor[k] : signed;
      fixed.push(floor);
      units.push(Math.max(0, Math.min(floor, caps[i], room, goal - reserved)));
      slack.push(room - units[i]);
      reserved += units[i];
      available += arrivals[i];
    }
    // A unit in month i consumes one unit from every later cumulative supply limit.
    // Minimum marginal squared deviation from the reference rate, weighted by
    // production days. Whole units, with stable chronological tie breaking.
    // If the late change cannot fit while preserving earlier reservations, the
    // whole horizon needs replanning. Release uncommitted stock ahead of any signed units.
    if (first > 0 && fixed.some((n,i) => units[i] < n)) return fitLine(k, arrivals, guide, 0, weight);
    while (reserved < goal) {
      let best = -1, cost = Infinity;
      for (let i=first; i<days.length; i++) {
        if (units[i] >= caps[i] || slack.slice(i).some(n => n < 1)) continue;
        const change = (units[i] + 0.5 - guide[i]) / days[i];
        if (change < cost) { best = i; cost = change; }
      }
      if (best < 0) break;
      units[best]++;
      for (let j=best; j<days.length; j++) slack[j]--;
      reserved++;
    }
    return {units, unmet: sum(fixed.map((n,i) => Math.max(0,n-units[i])))};
  }

  /** @param {number[]} cn Jan to Jul monthly CN dispatches, December actual stays fixed. */
  function project(cn = expected.cn, chassisReady = true) {
    if (!Array.isArray(cn) || cn.length !== days.length ||
        cn.some(n => !Number.isSafeInteger(n) || n<0 || n>999999999)) throw new RangeError('Invalid monthly dispatches');
    // July shipments do not contribute to this horizon, even when the user edits them.
    const isUpper = same(cn.slice(0,6), upper.cn);
    const missingChassis = isUpper && !chassisReady;
    const preset = same(cn, expected.cn) ? 'expected' : same(cn, upper.cn) && chassisReady ? 'upper' : 'custom';
    const reference = isUpper ? upper : expected;
    const weight = Math.max(0, Math.min(1, (cn[0] + cn[1] - sum(expected.cn.slice(0,2))) /
      (sum(upper.cn.slice(0,2)) - sum(expected.cn.slice(0,2)))));
    const {shipments, arrivals} = supply(cn);
    if (missingChassis) arrivals.Towable[6] -= chassisCount;

    // Calibrate January–April smoothing to the two known paths. Later dispatch
    // revisions are processed chronologically; July shipments arrive after July.
    const early = [...cn.slice(0,2), ...expected.cn.slice(2)];
    const start = supply(early).arrivals;
    const status = byLine(k => {
      const guide = expected.au[k].map((n,i) => mix(n,upper.au[k][i],weight));
      if (same(early,expected.cn) || same(early,upper.cn)) return {units:guide, unmet:0};
      return fitLine(k, start[k], guide, 0, weight);
    });
    const batch = early.slice();
    let previous = start;
    for (let m=2; m<=5; m++) {
      if (cn[m] === batch[m] && !(missingChassis && m === 5)) continue;
      batch[m] = cn[m];
      const current = m === 5 ? arrivals : supply(batch).arrivals;
      for (const k of lines) {
        const firstArrival = current[k].findIndex((n,i) => n !== previous[k][i]);
        if (firstArrival === -1) continue;
        // Shift new supply to the next completion month. July may release existing
        // inventory against the July closing stock objective.
        const first = Math.min(firstArrival+1, days.length-1);
        const next = fitLine(k,current[k],status[k].units,first,weight);
        next.unmet = Math.max(next.unmet,status[k].unmet);
        status[k]=next;
      }
      previous = current;
    }
    const au = byLine(k => status[k].units);
    const stock = byLine(k => balance(opening[k],arrivals[k],au[k]));
    const residual = byLine(k => stock[k].at(-1) - target[k]);
    const atRisk = byLine(k => status[k].unmet);
    const output = totals(au), baseline = totals(plan.au);
    const difference = output.map((v,i) => v - baseline[i]);
    const stockTotal = totals(stock);
    const gap = byLine(k => stock[k].map((n,i) => n - reference.demand[k][i]));
    return {preset, isUpper, missingChassis, cn, shipments, arrivals, au, stock, stockTotal, residual,
      atRisk, gap, output, baseline, difference, inbound: totals(arrivals),
      dispatchGap: source.decemberPlan + plan.cn[0] + plan.cn[1] - source.december - cn[0] - cn[1]};
  }
  /** @param {ReturnType<typeof project>} base
   *  @param {'original'|'balanced'|'target'} mode */
  function schedule(base, mode) {
    const shift = mode==='original' ? null : levelTowables(snapshot,base,mode);
    if (!shift) return {...base, shift:null};
    const au = {...base.au,Towable:shift.row};
    const output = totals(au);
    const stock = {...base.stock,Towable:shift.stock};
    const gap = {...base.gap,Towable:shift.gap};
    return { ...base, shift, au, output, stock, stockTotal:totals(stock), gap,
      difference:output.map((n,i)=>n-base.baseline[i]) };
  }
  return { project, schedule, source, quantity, lines, totals };
}
