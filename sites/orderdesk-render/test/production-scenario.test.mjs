import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { fixture } from './production-fixture.mjs';

const path = '/api/production-planning/scenario';
const call = (value, signedIn=true) => createApp({
  auth:{ user:() => signedIn ? { name:'Planner' } : null },
  env:{ ORDERDESK_PRODUCTION_SCENARIO:value },store:{},
}).request(path);

test('scenario endpoint shares Orderdesk session policy and only returns aggregates', async () => {
  const fake = fixture();
  fake.months = fake.months.map((_,i)=>'2027-0'+(i+1));
  fake.transport.version = 9;
  const limits = { movable:[0,1,1,1,2,2,3], earlyMay:2, spare:1 };
  fake.leveling = { expected:limits, upper:limits };
  const raw = JSON.stringify({...fake, notes:'ignore', plan:{...fake.plan, notes:'ignore'}});
  assert.equal((await call(raw,false)).status,401);
  const r = await call(raw);
  assert.equal(r.status,200);
  assert.match(r.headers.get('cache-control'),/no-store/);
  assert.deepEqual(await r.json(),{available:true,snapshot:fake});
  const bad = structuredClone(fake);
  bad.leveling.upper.movable[1]=bad.upper.au.Towable[1];
  assert.equal((await call(JSON.stringify(bad))).status,503);
  fake.upper.arrivals.Towable[0]++;
  assert.equal((await call(JSON.stringify(fake))).status,503);
});

test('unconfigured or malformed scenario does not expose config or affect annual data', async () => {
  assert.deepEqual(await (await call(undefined)).json(),{ available:false });
  const r = await call('not a valid configuration');
  assert.equal(r.status,503);
  assert.doesNotMatch(await r.text(),/not a valid configuration/);
});
