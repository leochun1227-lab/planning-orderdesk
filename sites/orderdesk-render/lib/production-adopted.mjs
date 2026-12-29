import { lines, sum } from './production-expected.mjs';

/** @typedef {Partial<Record<'all'|'Towable'|'SRM'|'SRV',number>>} Edit */
/** @typedef {ReturnType<ReturnType<typeof import('./production-expected.mjs').createProjection>['schedule']>} Schedule */

/** Convert only actual edits to whole vehicles, never a rounded display value.
 * @param {string} text
 * @param {number|null} dayCount null selects monthly units
 */
export function parseAdopted(text,dayCount=null) {
  const s = text.normalize('NFKC').trim();
  if (dayCount===null) return /^\d{1,6}$/.test(s) ? Number(s) : null;
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(s) || !Number.isInteger(dayCount) || dayCount<1) return null;
  const [whole,fraction=''] = s.split('.');
  const hundredths = Number(whole)*100 + Number(fraction.padEnd(2,'0'));
  const units = Math.floor((hundredths*dayCount+50)/100);
  return units<=999999 ? units : null;
}

/** @param {unknown} rows @param {number} count */
export function validEdits(rows,count) {
  return Array.isArray(rows) && rows.length===count && rows.every(row=>
    row && typeof row==='object' && !Array.isArray(row) &&
    (row.all==null || Object.keys(row).length===1) &&
    Object.entries(row).every(([k,n])=>['all',...lines].includes(k) && Number.isSafeInteger(n) && n>=0 && n<=999999));
}

/** One edit per month, either an explicit total or independent line values.
 * @param {Edit} current
 * @param {'all'|'Towable'|'SRM'|'SRV'} key
 * @param {number|null} units
 * @param {number} i
 * @param {Schedule} suggested
 * @param {Schedule} applied
 * @returns {Edit}
 */
export function editMonth(current,key,units,i,suggested,applied) {
  if (key==='all') return units===null ? {} : {all:units};
  const next={...current};
  if (next.all!=null) {
    delete next.all;
    for (const k of lines) if (applied.au[k][i]!==suggested.au[k][i]) next[k]=applied.au[k][i];
  }
  if (units===null) delete next[key];
  else next[key]=units;
  return next;
}

/**
 * Apply independent AU overrides without rerunning supply or moving other months.
 * Changes to factory totals use the suggested motorised batches first. A factory
 * total below those batches is divided proportionally and flagged for review.
 * @param {import('./production-supply.mjs').PlanningSnapshot} snapshot
 * @param {Schedule} suggested
 * @param {Edit[]} edits
 */
export function adopt(snapshot,suggested,edits) {
  const {months,opening,target,plan,expected,upper,leveling,januaryFloor}=snapshot;
  if (!validEdits(edits,months.length)) throw new RangeError('Invalid AU monthly edits');
  const manual=edits.some(row=>Object.keys(row).length>0);
  const warnings = {capacity:[], protected:[], stock:[], motor:[]};
  if (!manual) return {...suggested,manual,warnings};
  const au={Towable:[],SRM:[],SRV:[]};
  const ref=suggested.isUpper?upper:expected;
  const weight=Math.max(0,Math.min(1,(suggested.cn[0]+suggested.cn[1]-expected.cn[0]-expected.cn[1]) /
    (upper.cn[0]+upper.cn[1]-expected.cn[0]-expected.cn[1])));
  const mix=(a,b)=>Math.round(a+(b-a)*weight);
  const byLine=fn=>({Towable:fn('Towable'),SRM:fn('SRM'),SRV:fn('SRV')});
  const atRisk=byLine(()=>0);
  edits.forEach((row,i)=>{
    const {SRM,SRV}=suggested.au;
    if (row.all!=null) {
      const motor=SRM[i]+SRV[i];
      const reserved=Math.min(row.all,motor);
      const srm=motor ? Math.round(reserved*SRM[i]/motor) : 0;
      au.SRM.push(srm);
      au.SRV.push(reserved-srm);
      au.Towable.push(row.all-reserved);
      if (reserved<motor) warnings.motor.push(i);
    } else {
      for (const k of lines) au[k].push(row[k]??suggested.au[k][i]);
    }
    for (const k of lines) {
      const min=k==='Towable' && leveling
        ? mix(expected.au[k][i]-leveling.expected.movable[i],upper.au[k][i]-leveling.upper.movable[i])
        : mix(expected.signed[k][i],upper.signed[k][i]);
      const floor=i===0?Math.max(januaryFloor[k],min):min;
      atRisk[k]+=Math.max(0,floor-au[k][i]);
      if (au[k][i]<floor) warnings.protected.push([i,k]);
      if (au[k][i]>plan.au[k][i]) warnings.capacity.push([i,k]);
    }
  });
  const stock=byLine(k=>{
    let count=opening[k];
    return au[k].map((n,i)=>{
      count+=suggested.arrivals[k][i]-n;
      if (count<0) warnings.stock.push([i,k]);
      return count;
    });
  });
  // Preserve the reference slots after day 28. The August requirement is fixed.
  const gap=byLine(k=>stock[k].map((n,i)=>{
    const demand=i===months.length-1 ? ref.demand[k][i] :
      Math.max(0,au[k][i+1]-Math.max(0,ref.au[k][i+1]-ref.demand[k][i]));
    return n-demand;
  }));
  const residual=byLine(k=>stock[k].at(-1)-target[k]);
  const totals=matrix=>months.map((_,i)=>sum(lines.map(k=>matrix[k][i])));
  const output=totals(au);
  return {...suggested,manual,warnings,au,stock,stockTotal:totals(stock),output,gap,residual,atRisk,
    difference:output.map((n,i)=>n-suggested.baseline[i]),shift:null};
}
