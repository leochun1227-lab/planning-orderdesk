import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adopt, editMonth, parseAdopted } from '../lib/production-adopted.mjs';
import { createProjection } from '../lib/production-expected.mjs';
import { fixture } from './production-fixture.mjs';

function example(key = 'expected') {
  const snapshot = fixture();
  // In this fictional factory all slots fall within the first four weeks.
  for (const scenario of [snapshot.expected,snapshot.upper]) {
    for (const [line,row] of Object.entries(scenario.au)) {
      scenario.demand[line] = [...row.slice(1),row.at(-1)];
    }
  }
  const { project, schedule, lines, totals } = createProjection(snapshot);
  const suggested = schedule(project(snapshot[key].cn),'original');
  return { snapshot, suggested, lines, totals, edits:snapshot.months.map(() => ({})) };
}

test('daily rates round once to whole units and blank monthly edits differ from zero', () => {
  assert.equal(parseAdopted('1.24',6),7);
  assert.equal(parseAdopted('1.25',6),8);
  assert.equal(parseAdopted('１．２５',6),8);
  assert.equal(parseAdopted('1.25',0),null);
  assert.equal(parseAdopted('42',null),42);
  assert.equal(parseAdopted('1.25',null),null);
  for (const days of [null,6]) {
    assert.equal(parseAdopted('0',days),0);
    for (const text of ['', ' ', '-1', '1..2', 'NaN']) assert.equal(parseAdopted(text,days),null);
  }
});

test('plant overrides keep motorised batches where possible and honour small totals and zero', () => {
  const { snapshot, suggested, lines, totals, edits } = example();
  edits[0] = { all:suggested.output[0]+2 };
  edits[1] = { all:1 };
  edits[2] = { all:0 };
  const result = adopt(snapshot,suggested,edits);
  assert.equal(result.au.Towable[0],suggested.au.Towable[0]+2);
  for (const k of ['SRM','SRV']) assert.equal(result.au[k][0],suggested.au[k][0]);
  assert.deepEqual(result.output.slice(0,3),edits.slice(0,3).map(e => e.all));
  assert.deepEqual(result.output,totals(result.au));
  assert.deepEqual(result.warnings.motor,[1,2]);
  for (const k of lines) {
    assert.ok(Number.isInteger(result.au[k][1]) && result.au[k][1]>=0);
    assert.equal(result.au[k][2],0);
  }
});

test('changing one line after a total keeps other overrides until explicitly cleared', () => {
  const { snapshot, suggested, edits } = example();
  edits[0] = { all:suggested.output[0]+2 };
  const update = (key,value) => {
    edits[0] = editMonth(edits[0],key,value,0,suggested,adopt(snapshot,suggested,edits));
  };
  update('SRM',0);
  assert.deepEqual(edits[0],{ Towable:suggested.au.Towable[0]+2, SRM:0 });
  update('SRM',null);
  assert.deepEqual(edits[0],{ Towable:suggested.au.Towable[0]+2 });
  update('all',null);
  assert.equal(adopt(snapshot,suggested,edits).manual,false);
});

test('invalid mixed edits are rejected and infeasible whole units are visible with warnings', () => {
  const { snapshot, suggested, edits } = example();
  for (const invalid of [{all:0,SRM:0},{SRV:0.5},{Towable:-1}]) {
    edits[0] = invalid;
    assert.throws(() => adopt(snapshot,suggested,edits),RangeError);
  }
  const n = snapshot.opening.Towable+suggested.arrivals.Towable[0]+1;
  edits[0] = {Towable:n};
  const result = adopt(snapshot,suggested,edits);
  assert.equal(result.au.Towable[0],n);
  assert.equal(result.stock.Towable[0],-1);
  assert.deepEqual(result.warnings.capacity[0],[0,'Towable']);
  assert.deepEqual(result.warnings.stock[0],[0,'Towable']);
});

test('line edits propagate stock and cover from the selected scenario without modifying it', () => {
  for (const key of ['expected','upper']) {
    const { snapshot, suggested, lines, totals, edits } = example(key);
    const original = structuredClone(suggested);
    edits[2] = { Towable:suggested.au.Towable[2]+2, SRM:0 };
    edits[4] = { SRV:suggested.au.SRV[4]-1 };
    const result = adopt(snapshot,suggested,edits);
    assert.deepEqual(suggested,original);
    assert.deepEqual(result.inbound,original.inbound);
    assert.deepEqual(result.output,totals(result.au));
    assert.deepEqual(result.stockTotal,totals(result.stock));
    assert.deepEqual(result.difference,result.output.map((n,i) => n-original.baseline[i]));
    assert.equal(result.gap.Towable[1],original.gap.Towable[1]-2);
    for (const k of lines) {
      let stock = snapshot.opening[k];
      edits.forEach((edit,i) => {
        const n = edit[k] ?? original.au[k][i];
        assert.equal(result.au[k][i],n);
        stock += original.arrivals[k][i]-n;
        assert.equal(result.stock[k][i],stock);
      });
      assert.equal(result.residual[k],stock-snapshot.target[k]);
    }
    const reset = adopt(snapshot,suggested,edits.map(() => ({})));
    for (const k of ['au','output','stock','gap','residual']) assert.deepEqual(reset[k],original[k]);
  }
});
