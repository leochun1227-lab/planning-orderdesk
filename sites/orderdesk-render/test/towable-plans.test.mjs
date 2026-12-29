import test from 'node:test';
import assert from 'node:assert/strict';
import { DEALERSHIPS } from '../lib/dealership.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { cleanTowableRules, createTowablePlans } from '../server/towable-plans.mjs';

const dealer = DEALERSHIPS[0].slug;
const store = {info:() => ({root:'example/branch'})};
const path = 'example/branch-towable-plans/v1/versions';
const empty = {version:0, plans:{}};
const month = '2040-02';
const rules = {
  cutoff:29, customer:{mode:'percent', value:78.5},
  stock:{'2040 A-2':{mode:'remaining', value:12.5}, 'MY? UNKNOWN':{mode:'units', value:0}},
  dealers:{[dealer]:{customer:0, stock:7}},
};
const input = {version:0, month, rules};

test('only whitelisted quotas persist, other months survive edits and the order store stays untouched', async () => {
  const firebase = createMemoryFirebase();
  const open = () => createTowablePlans({firebase, store});
  await firebase.put('example/branch', {revision:6, orders:{sample:true}});
  assert.deepEqual(await open().read(), empty);
  const dirty = structuredClone(input);
  for (const obj of [dirty, dirty.rules, dirty.rules.customer, dirty.rules.stock['2040 A-2'], dirty.rules.dealers[dealer]]) {
    obj.vehicles = ['untrusted'];
  }
  const first = await open().save(dirty);
  assert.equal(first.version, 1);
  assert.deepEqual(first.plans[month].rules, rules);
  assert.equal(new Date(first.plans[month].savedAt).toISOString(), first.plans[month].savedAt);
  const other = '2040-03';
  const nextRules = {cutoff:31, customer:{mode:'units', value:5000}, stock:{}, dealers:{}};
  const second = await open().save({month:other, version:1, rules:nextRules});
  assert.deepEqual(second.plans[month], first.plans[month]);
  const third = await open().save({...input, version:2, rules:{...rules, cutoff:1}});
  assert.equal(third.plans[month].rules.cutoff, 1);
  assert.deepEqual(third.plans[other], second.plans[other]);
  assert.deepEqual(await open().read(), third);
  assert.deepEqual(await firebase.get('example/branch'), {revision:6, orders:{sample:true}});
  const versions = Object.values(await firebase.get(path));
  assert.equal(versions.length, 3);
  assert.ok(versions.every(v => typeof v === 'string' && !v.includes('untrusted')));
});

test('concurrent edits to different months share an atomic revision and stale saves fail', async () => {
  const firebase = createMemoryFirebase();
  const open = () => createTowablePlans({firebase, store});
  const results = await Promise.allSettled([month, '2040-03'].map(m => open().save({...input, month:m})));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  for (const version of [0, 2]) await assert.rejects(open().save({...input, version}), {status:409});
  for (let version = 1; version < 12; version++) await open().save({...input, version});
  assert.equal((await open().read()).version, 12);
});

test('calendar bounds, quota modes, numeric limits and dealer IDs are validated before writing', async () => {
  const firebase = createMemoryFirebase();
  const api = createTowablePlans({firebase, store});
  for (const bad of ['2041-02', '2040-00', '2040-13', '2040-2', null]) {
    assert.throws(() => cleanTowableRules(rules, bad), {status:400});
  }
  for (const version of [null, '0', -1, 0.1, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(api.save({...input, version}), {status:400});
  }
  for (const patch of [
    {cutoff:30}, {cutoff:0}, {cutoff:1.5}, {stock:null}, {dealers:[]}, {customer:{}},
    {customer:{mode:'percent', value:100.1}}, {customer:{mode:'units', value:1.5}},
    {stock:{'2040 AB':{mode:'remaining', value:-1}}}, {stock:{'2040 AB':{mode:'other', value:1}}},
    {stock:{'2040 ab':rules.customer}}, {stock:{'MY? A/B':{mode:'units', value:1}}},
    {dealers:{unknown:{stock:1}}}, {dealers:{[dealer]:{stock:5001}}}, {dealers:{[dealer]:{customer:'1'}}},
  ]) await assert.rejects(api.save({...input, rules:{...rules, ...patch}}), {status:400});
  assert.deepEqual(firebase.dump(), {});
});

test('missing adapters have no saved plans, configured failures never silently reset the plan', async () => {
  const firebase = createMemoryFirebase();
  for (const config of [{firebase}, {store}]) {
    const api = createTowablePlans(config);
    assert.deepEqual(await api.read(), empty);
    await assert.rejects(api.save(input), {status:503});
  }
  const offline = async () => { throw new Error('offline'); };
  await assert.rejects(createTowablePlans({firebase:{...firebase, claim:offline}, store}).save(input), {status:503});
  await firebase.put(path + '/v0000000000000001', 'corrupt');
  for (const adapter of [firebase, {...firebase, get:offline}]) {
    const api = createTowablePlans({firebase:adapter, store});
    await assert.rejects(api.read(), {status:503});
    await assert.rejects(api.save(input), {status:503});
  }
});
