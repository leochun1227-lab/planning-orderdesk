import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateTowables } from '../lib/towable-allocation.mjs';

const dealerIds = ['ash', 'bay', 'elm', 'oak', 'pine'];
const customer = (id, dealer = 'other') => ({id, type:'customer', group:'A', dealer});
const stock = (id, group = 'A', dealer = 'other') => ({id, type:'stock', group, dealer});
const units = value => ({mode:'units', value});
const remaining = value => ({mode:'remaining', value});
const run = (candidates, capacity, rules) => allocateTowables({candidates, capacity, rules, dealerIds});
const ids = plan => plan.picks.map(row => row.id);

test('customers precede stock, partial demand rounds half up, and only original unique vehicles are used', () => {
  const rows = [stock('a'), customer('b'), customer('b'), customer('c'), customer('d'), stock('e')];
  const original = structuredClone(rows);
  assert.deepEqual(ids(run(rows, 4)), ['b','c','d','a']);
  const plan = run(rows, 4, {customer:{mode:'percent', value:50}});
  assert.equal(plan.customerGoal, 2);
  assert.deepEqual(plan.picks, [
    {id:'b', reason:'customer'}, {id:'c', reason:'customer'},
    {id:'a', reason:'fill'}, {id:'e', reason:'fill'},
  ]);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(rows, original);
  assert.deepEqual(run(rows, 0).issues, [{code:'customer', key:'customer', wanted:3, actual:0}]);
});

test('customer dealer quotas change the mix within the customer target and flag conflicts', () => {
  const rows = [customer('a','ash'), customer('b'), customer('c','bay'), customer('d','bay'), stock('e')];
  const dealers = {ash:{customer:0}, bay:{customer:1}, other:{customer:0}};
  const plan = run(rows, 3, {customer:units(2), dealers});
  assert.deepEqual(ids(plan), ['b','c','e']);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(run(rows, 3, {dealers}).issues, [{code:'customer', key:'customer', wanted:4, actual:2}]);
  const conflict = run(rows, 3, {customer:units(1), dealers:{ash:{customer:1}, bay:{customer:1}}});
  assert.deepEqual(ids(conflict), ['a','e']);
  assert.deepEqual(conflict.issues, [
    {code:'dealer-customer', key:'bay', wanted:1, actual:0},
    {code:'capacity', key:'capacity', wanted:3, actual:2},
  ]);
});

test('remaining shares use actual customer picks and largest remainders with stable priority ties', () => {
  const rows = [customer('a'), stock('b'), stock('c'), stock('d','B'), stock('e','B'), stock('f','C')];
  const plan = run(rows, 4, {customer:units(2), stock:{B:remaining(50), A:remaining(50)}});
  assert.deepEqual(plan.stockGoals, {A:2, B:1});
  assert.deepEqual(ids(plan), ['a','b','c','d']);
  assert.deepEqual(plan.issues, [{code:'customer', key:'customer', wanted:2, actual:1}]);
  assert.deepEqual(run(rows, 4, {stock:{A:remaining(40), B:remaining(60)}}).stockGoals, {A:1, B:2});
  // 0.6 and 1.6 have equal decimal remainders, despite binary rounding.
  assert.deepEqual(run(rows, 6, {stock:{A:remaining(12), B:remaining(32)}}).stockGoals, {A:1, B:1});
});

test('explicit zero and partial limits are respected during refill', () => {
  const rows = [stock('a','X'), stock('b','Y','bay'), stock('c','Z'), stock('d'), stock('e'), stock('f')];
  const plan = run(rows, 5, {stock:{X:units(0), A:remaining(40)}, dealers:{bay:{stock:0}}});
  assert.deepEqual(plan.stockGoals, {X:0, A:2});
  assert.deepEqual(plan.picks, [{id:'d',reason:'stock'}, {id:'e',reason:'stock'}, {id:'c',reason:'fill'}]);
  assert.deepEqual(plan.issues, [{code:'capacity', key:'capacity', wanted:5, actual:3}]);
});

test('an early group/dealer intersection yields to a feasible joint assignment when needed', () => {
  const rows = [stock('a','A','ash'), stock('b','A','bay'), stock('c','B','ash'), stock('d','B','ash')];
  const rules = {stock:{A:units(1), B:units(1)}, dealers:{ash:{stock:1}, bay:{stock:1}}};
  const plan = run(rows, 2, rules);
  assert.deepEqual(plan.picks, [{id:'b', reason:'dealer'}, {id:'c', reason:'dealer'}]);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan, run(rows, 2, rules));
});

test('a shared slot can satisfy both constraints and unmet requests report actual counts', () => {
  const rows = [stock('a'), stock('b','B','ash'), stock('c','A','ash')];
  const rules = {stock:{A:units(2), missing:units(1)}, dealers:{ash:{stock:2}}};
  const plan = run(rows, 1, rules);
  assert.deepEqual(ids(plan), ['c']);
  assert.deepEqual(plan.issues, [
    {code:'stock', key:'A', wanted:2, actual:1},
    {code:'stock', key:'missing', wanted:1, actual:0},
    {code:'dealer-stock', key:'ash', wanted:2, actual:1},
  ]);
});

test('small stock allocations match exhaustive search for capacity, quota coverage and priority', () => {
  const rows = [stock('a','B','ash'), stock('b'), stock('c','A','bay'),
    stock('d','B','bay'), stock('e','A','ash'), stock('f','X')];
  for (let seed = 0; seed < 81; seed++) {
    const [a,b,x,y] = [1,3,9,27].map(n => Math.floor(seed / n) % 3);
    const rules = {stock:{A:units(a), B:units(b)}, dealers:{ash:{stock:x}, bay:{stock:y}}};
    for (const capacity of [1,2,3,4]) {
      function score(picks) {
        const counts = ['A','B','ash','bay'].map(key => picks.filter(r => r.group === key || r.dealer === key).length);
        if (picks.length > capacity || counts.some((n, i) => n > [a,b,x,y][i])) return -1;
        return picks.length * 1000 + counts.reduce((s, n) => s + n, 0) * 100 - picks.reduce((s, r) => s + rows.indexOf(r), 0);
      }
      let best = 0;
      for (let mask = 1; mask < 2 ** rows.length; mask++) {
        best = Math.max(best, score(rows.filter((_, i) => mask & (1 << i))));
      }
      const selected = ids(run(rows, capacity, rules));
      assert.equal(score(rows.filter(r => selected.includes(r.id))), best);
    }
  }
});
