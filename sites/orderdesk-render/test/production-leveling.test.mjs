import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProjection } from '../lib/production-expected.mjs';
import { fixture } from './production-fixture.mjs';

// Synthetic backlog. Only two of the three movable May units are available early.
function example(opening = 16) {
  const snapshot = fixture();
  snapshot.opening.Towable = snapshot.target.Towable = opening;
  snapshot.leveling = {};
  for (const key of ['expected','upper']) {
    const model = snapshot[key];
    model.au.Towable = model.au.Towable.map((n,i) => n + [-3,-3,0,0,3,3,0][i]);
    model.demand.Towable = [...model.au.Towable.slice(1),opening+1];
    snapshot.leveling[key] = { movable:[0,0,0,0,3,3,0], earlyMay:2, spare:1 };
  }
  return snapshot;
}

test('leveling pulls stock forward without changing supply, fixed batches or original schedules', () => {
  const snapshot = example();
  const { project, schedule, totals } = createProjection(snapshot);
  for (const key of ['expected','upper']) {
    const base = project(snapshot[key].cn);
    const original = structuredClone(base);
    const limits = snapshot.leveling[key];
    for (const mode of ['balanced','target']) {
      const result = schedule(base,mode);
      assert.deepEqual(result.arrivals,base.arrivals);
      assert.deepEqual(result.output,totals(result.au));
      assert.deepEqual(result.stockTotal,totals(result.stock));
      for (const line of ['SRM','SRV']) {
        for (const field of ['au','stock','gap']) assert.deepEqual(result[field][line],base[field][line]);
      }
      let balance = snapshot.opening.Towable;
      result.au.Towable.forEach((n,i) => {
        assert.ok(Number.isInteger(n) && n <= snapshot.plan.au.Towable[i]);
        assert.ok(n >= base.au.Towable[i]-limits.movable[i]);
        balance += base.arrivals.Towable[i]-n;
        assert.ok(balance >= 0);
        assert.equal(result.stock.Towable[i],balance);
      });
      assert.equal(balance,base.stock.Towable.at(-1));
      const advance = base.stock.Towable[3]-result.stock.Towable[3];
      const mayMoved = base.au.Towable[4]-result.au.Towable[4];
      assert.ok(advance > 0 && mayMoved <= limits.earlyMay);
      assert.equal(result.shift.mayMoved,mayMoved);
      assert.equal(result.shift.earlyNeeded,Math.max(0,advance-mayMoved));
      if (mode === 'balanced') assert.ok(advance <= mayMoved);
      else assert.ok(result.shift.earlyNeeded > 0);
    }
    assert.deepEqual(base,original);
    assert.deepEqual(schedule(base,'original'),{...original,shift:null});
  }
});

test('balanced scheduling recalculates four-week demand and never deepens a shortage', () => {
  const snapshot = example(3);
  const { project, schedule } = createProjection(snapshot);
  const base = project();
  const result = schedule(base,'balanced');
  const demand = [...result.au.Towable.slice(1),snapshot.expected.demand.Towable.at(-1)];
  demand.forEach((n,i) => {
    const gap = result.stock.Towable[i]-n;
    assert.equal(result.gap.Towable[i],gap);
    assert.ok(gap >= Math.min(0,base.gap.Towable[i]));
  });
  assert.ok(base.gap.Towable.some(n => n < 0));
  assert.equal(result.shift.earlyNeeded,0);
});

test('absent movement limits or unmet commitments leave the base schedule intact', () => {
  for (const snapshot of [fixture(),example()]) {
    const { project, schedule } = createProjection(snapshot);
    const base = snapshot.leveling ? project(snapshot.months.map(() => 0)) : project();
    if (snapshot.leveling) assert.ok(base.atRisk.Towable > 0);
    for (const mode of ['balanced','target']) assert.deepEqual(schedule(base,mode),{...base,shift:null});
  }
});
