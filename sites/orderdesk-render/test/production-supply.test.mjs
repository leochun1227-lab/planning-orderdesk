import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupply } from '../lib/production-supply.mjs';
import { fixture } from './production-fixture.mjs';

test('both routes reproduce the fixture including advanced and conditional receipts', () => {
  const snapshot = fixture();
  const { supply, source, chassisCount } = createSupply(snapshot);
  assert.equal(chassisCount,snapshot.transport.upperChassis);
  for (const key of ['expected','upper']) {
    const batch = supply(source[key].cn);
    assert.deepEqual(batch.shipments,snapshot.transport[key].shipments);
    assert.deepEqual(batch.arrivals,source[key].arrivals);
  }
});

test('zero dispatch keeps only transit stock and final-period dispatch arrives later', () => {
  const snapshot = fixture();
  const { supply, source } = createSupply(snapshot);
  const zero = source.months.map(() => 0);
  const { arrivals } = supply(zero);
  for (const [k,row] of Object.entries(arrivals)) {
    assert.deepEqual(row.slice(0,2),snapshot.transport.fixed[k]);
    assert.ok(row.slice(2).every(n => n === 0));
  }
  zero[zero.length-1] = 42;
  assert.deepEqual(supply(zero).arrivals,arrivals);
});

test('rounding conserves partial batches and rejects invalid quantities', () => {
  const { supply, source } = createSupply(fixture());
  const sum = row => row.reduce((a,b) => a+b,0);
  for (let i=0; i<32; i++) {
    const cn = source.months.map((_,m) => m < 5 ? (i*m+i)%41 : 0);
    const { shipments, arrivals } = supply(cn);
    const fixed = supply(cn.map(() => 0)).arrivals;
    assert.deepEqual(cn.map((_,m) => sum(Object.values(shipments).map(row => row[m]))),cn);
    for (const k of Object.keys(shipments)) {
      assert.ok([...shipments[k],...arrivals[k]].every(x => Number.isInteger(x) && x >= 0));
      assert.equal(sum(arrivals[k]),sum(fixed[k])+sum(shipments[k]));
    }
  }
  for (const invalid of [[],null,source.months.map(() => -1),source.months.map(() => 0.5)]) {
    assert.throws(() => supply(invalid),RangeError);
  }
});
