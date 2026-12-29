// Keep the signed/WIP slots, restricted models and motorised batches where they
// are. Only the ordinary stock allocation on the Towable line can move.
// A target with earlier supply is for comparison only. It never adds receipts.
const sum = row => row.reduce((a,b)=>a+b,0);

/**
 * @param {import('./production-supply.mjs').PlanningSnapshot} snapshot
 * @param {ReturnType<ReturnType<typeof import('./production-expected.mjs').createProjection>['project']>} data
 * @param {'balanced'|'target'} mode
 */
export function levelTowables(snapshot, data, mode) {
  const { expected, upper, plan, days, leveling } = snapshot;
  if (!leveling || data.atRisk.Towable) return null;
  const ref = data.isUpper ? upper : expected;
  const original = data.au.Towable;
  const weight = Math.max(0,Math.min(1,(data.cn[0]+data.cn[1]-expected.cn[0]-expected.cn[1]) /
    (upper.cn[0]+upper.cn[1]-expected.cn[0]-expected.cn[1])));
  const mix = (a,b) => Math.round(a+(b-a)*weight);
  const fixed = days.map((_,i)=>data.au.SRM[i]+data.au.SRV[i]);
  // Don't lower the January start, even if the original has flexible slots.
  const floor = original.map((n,i)=>i===0 ? n : Math.min(n,
    mix(expected.au.Towable[i]-leveling.expected.movable[i], upper.au.Towable[i]-leveling.upper.movable[i])));
  const earlyMay = Math.min(original[4],mix(leveling.expected.earlyMay,leveling.upper.earlyMay));
  const spare = mix(leveling.expected.spare,leveling.upper.spare);
  // Preserve the saved end-of-month tail after day 28. Place any May
  // reductions in its first fortnight so their pull-forward doesn't double
  // count material in the April 26 through May 14 check.
  const demand = (row,i) => i===6 ? ref.demand.Towable[i] : Math.max(0,
    row[i+1] - (ref.au.Towable[i+1]-ref.demand.Towable[i]));
  const beforeGap = original.map((_,i)=>data.stock.Towable[i]-demand(original,i));
  const throughApril = row => sum(row.slice(0,4))-sum(original.slice(0,4));
  const checkpoint = row => throughApril(row) + Math.min(0,row[4]-original[4]);
  const feasible = row => {
    if (original[4]-row[4]>earlyMay) return false;
    // Without a supply change, do not count extra May back-half capacity.
    if (mode==='balanced' && (checkpoint(row)>0 || row[4]>original[4])) return false;
    let ahead=0;
    for (let i=0;i<row.length;i++) {
      if (row[i]<floor[i] || row[i]>plan.au.Towable[i]) return false;
      ahead+=row[i]-original[i];
      const onHand=data.stock.Towable[i]-ahead;
      if (onHand<0) return false;
      // A conditional target may use earlier supply from April onward.
      // Even then protect the March-end cover for April's planned slots.
      if ((mode==='balanced' || i<3) && onHand-demand(row,i)<Math.min(0,beforeGap[i])) return false;
    }
    return true;
  };

  // Minimise workday-weighted rate variation. Treat the initial reduction
  // from plan as three days' cost and each month-to-month jump as two.
  const mean = sum(data.output)/sum(days);
  const start = data.baseline[0]/days[0];
  const score = row => {
    let previous = start, cost = 0;
    for (let i=0;i<row.length;i++) {
      const rate=(row[i]+fixed[i])/days[i];
      cost += days[i]*(rate-mean)**2 + (i===0?3:2)*(rate-previous)**2;
      previous=rate;
    }
    return cost;
  };
  // Each step moves one whole vehicle and strictly reduces the cost.
  let row=original.slice(), cost=score(row);
  for (;;) {
    let best;
    for (let i=0;i<row.length;i++) for (let j=0;j<row.length;j++) {
      if (i===j || row[i]<=floor[i]) continue;
      const next=row.slice();
      next[i]--; next[j]++;
      const nextCost=score(next);
      if (nextCost<cost-1e-8 && feasible(next)) { best=next; cost=nextCost; }
    }
    if (!best) break;
    row=best;
  }
  let ahead=0;
  const offset=row.map((n,i)=>ahead+=n-original[i]);
  const stock=offset.map((n,i)=>data.stock.Towable[i]-n);
  const gap=stock.map((n,i)=>n-demand(row,i));
  return {
    row, stock, gap,
    mayMoved: Math.max(0,original[4]-row[4]),
    earlyNeeded: Math.max(0,checkpoint(row)),
    spare,
  };
}
