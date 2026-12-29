import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProjection } from '../lib/production-expected.mjs';
import { fixture } from './production-fixture.mjs';

test('both preset schedules meet closing targets and flag line shortages', () => {
  const { project, source, lines, totals } = createProjection(fixture());
  for (const key of ['expected','upper']) {
    const result = project(source[key].cn);
    assert.equal(result.preset,key);
    assert.deepEqual(result.au,source[key].au);
    assert.deepEqual(result.output,totals(source[key].au));
    for (const k of lines) {
      assert.equal(result.stock[k].at(-1),source.target[k]);
      assert.equal(result.gap[k].at(-1),-1);
    }
  }
});

test('conditional receipts are removed once and editing the last period cannot undo that', () => {
  const snapshot = fixture();
  const { project, source } = createProjection(snapshot);
  const cn = source.upper.cn;
  const adjusted = project(cn,false);
  const sum = row => row.reduce((a,b) => a+b,0);
  assert.equal(sum(project(cn).output)-sum(adjusted.output),snapshot.transport.upperChassis);
  assert.deepEqual(project([...cn.slice(0,-1),0],false).au,adjusted.au);
  assert.deepEqual(project(cn).au,source.upper.au);
});

test('custom volumes preserve line inventory, capacity, whole units and preset restoration', () => {
  const snapshot = fixture();
  const { project, source, lines, totals } = createProjection(snapshot);
  const original = structuredClone(project());
  for (const cn of [source.months.map(() => 0),source.months.map(() => 999),
    ...Array.from({length:24}, (_,i) => source.months.map((_,m) => (m*7+i*11)%47))]) {
    const result = project(cn);
    assert.deepEqual(totals(result.shipments),cn);
    for (const k of lines) {
      let balance = source.opening[k];
      assert.ok(result.au[k][0] >= snapshot.januaryFloor[k]);
      result.au[k].forEach((n,i) => {
        assert.ok(Number.isInteger(n) && n>=0 && n<=source.plan.au[k][i]);
        balance += result.arrivals[k][i]-n;
        assert.ok(balance>=0);
        assert.equal(result.stock[k][i],balance);
      });
      assert.equal(result.residual[k],balance-source.target[k]);
    }
  }
  assert.deepEqual(project(),original);
});

test('invalid entries do not silently become zero or a partial projection', () => {
  const { project, source, quantity } = createProjection(fixture());
  assert.equal(quantity('0'),0);
  for (const value of ['', ' ', '-1','2.7','1e2']) assert.equal(quantity(value),null);
  for (const value of [[],null,...[-1,NaN,0.2,'1'].map(n => [n,...source.expected.cn.slice(1)])]) {
    assert.throws(() => project(value),RangeError);
  }
});
