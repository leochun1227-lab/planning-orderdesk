import { createProjection, lines } from '../lib/production-expected.mjs';

// Accept only numeric, monthly aggregates for the planning page. Project onto
// an explicit allowlist so unrelated fields can never reach the browser.
export function readProductionScenario(value) {
  const data = JSON.parse(value);
  const fail = () => { throw new Error('Invalid production scenario'); };
  const number = n => Number.isSafeInteger(n) && n >= 0 && n <= 999999999 ? n : fail();
  const row = (a,size=7) => Array.isArray(a) && a.length===size ? a.map(number) : fail();
  const byLine = (obj, read) => Object.fromEntries(lines.map(k => [k,read(obj[k])]));
  const matrix = (obj,size=7) => byLine(obj,a => row(a,size));
  const base = s => ({ cn:row(s.cn), au:matrix(s.au) });
  const schedule = s => ({ ...base(s), arrivals:matrix(s.arrivals), demand:matrix(s.demand), signed:matrix(s.signed) });
  const batches = b => ({ shipments:matrix(b.shipments), first:matrix(b.first,6) });
  const t = data.transport;
  const months = Array.from({length:7},(_,i) => '2027-0'+(i+1));
  if (JSON.stringify(data.months)!==JSON.stringify(months) || t.version!==9) fail();
  const snapshot = {
    months, days:row(data.days), opening:byLine(data.opening,number),
    target:byLine(data.target,number), januaryFloor:byLine(data.januaryFloor,number),
    december:number(data.december), decemberPlan:number(data.decemberPlan),
    plan:base(data.plan), expected:schedule(data.expected), upper:schedule(data.upper),
    transport:{
      version:t.version, fixed:matrix(t.fixed,2), advanceMay:number(t.advanceMay),
      upperChassis:number(t.upperChassis), expected:batches(t.expected), upper:batches(t.upper),
    },
  };
  if (data.leveling) {
    const limits = key => {
      const {movable,earlyMay,spare} = data.leveling[key];
      const s = snapshot[key];
      if (row(movable).some((n,i)=>n>s.au.Towable[i]-s.signed.Towable[i]) ||
          number(earlyMay)>s.au.Towable[4]) fail();
      return { movable:row(movable), earlyMay, spare:number(spare) };
    };
    snapshot.leveling = { expected:limits('expected'), upper:limits('upper') };
  }
  if (snapshot.days.includes(0) || [0,1].some(i=>snapshot.upper.cn[i]<=snapshot.expected.cn[i])) fail();
  const { project } = createProjection(snapshot);
  for (const preset of ['expected','upper']) {
    const input = snapshot[preset];
    const result = project(input.cn);
    if (result.preset!==preset) fail();
    for (const k of lines) {
      if (result.residual[k]!==0 || result.stock[k].some(n=>n<0)) fail();
      if (months.some((_,i)=>result.arrivals[k][i]!==input.arrivals[k][i] ||
          result.au[k][i]!==input.au[k][i] || input.au[k][i]>snapshot.plan.au[k][i])) fail();
    }
  }
  return snapshot;
}
