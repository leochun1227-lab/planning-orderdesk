import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { createSharedProduction } from '../server/shared-production.mjs';
import { createProjection } from '../lib/production-expected.mjs';
import { fixture } from './production-fixture.mjs';

function setup() {
  const snapshot = fixture();
  // The server validates the supported calendar and schema version.
  snapshot.months = snapshot.months.map((_,i) => '2027-0'+(i+1));
  snapshot.transport.version = 9;
  const limits = { movable:[0,0,0,0,2,2,2], earlyMay:1, spare:1 };
  snapshot.leveling = { expected:limits,upper:limits };
  const env = { ORDERDESK_PRODUCTION_SCENARIO:JSON.stringify(snapshot) };
  const firebase = createMemoryFirebase();
  const store = createStore(firebase,{ root:'synthetic/branch' });
  const open = () => createSharedProduction({ firebase,store,env });
  const draft = { cn:snapshot.expected.cn.slice(),ready:true,basis:'expected',mode:'original',
    edits:snapshot.months.map(() => ({})) };
  return { snapshot,firebase,store,env,open,draft };
}

const empty = { version:0,savedAt:null,draft:null,targets:null };

test('a shared revision survives a fresh reader without modifying orders or trusting client totals', async () => {
  const { open,draft,firebase,store,snapshot } = setup();
  await firebase.put('synthetic/branch/revision',42);
  await firebase.put('synthetic/branch/orders',{ a:{id:'a'} });
  const api = open();
  assert.deepEqual(await api.read(),empty);
  draft.edits[0] = { all:0 };
  draft.edits[2] = { Towable:1,SRM:0 };
  const saved = await api.save({ version:0,draft:{ ...draft,notes:'private' },targets:'untrusted' });
  assert.equal(saved.version,1);
  assert.equal(new Date(saved.savedAt).toISOString(),saved.savedAt);
  assert.deepEqual(saved.draft,draft);
  assert.deepEqual(saved.targets[0],{ month:snapshot.months[0],cn:draft.cn[0],au:0,Towable:0,SRM:0,SRV:0 });
  assert.equal(saved.targets[2].au,1+snapshot.expected.au.SRV[2]);
  assert.deepEqual(await open().read(),saved);
  assert.equal(await store.revision(),42);
  assert.deepEqual(await firebase.get('synthetic/branch/orders'),{ a:{id:'a'} });
  assert.doesNotMatch(JSON.stringify(firebase.dump()),/private|untrusted/);
  assert.equal(typeof Object.values(firebase.dump().synthetic['branch-shared-production']
    [snapshot.months[0]+'_'+snapshot.months.at(-1)].versions)[0],'string');
});

test('saves use the selected projection, chassis condition and scheduling mode on the server', async () => {
  const { open,draft,snapshot } = setup();
  const { project,schedule } = createProjection(snapshot);
  const api = open();
  let version = 0;
  for (const mode of ['original','balanced','target']) for (const ready of [true,false]) {
    const cn = snapshot.upper.cn;
    const actual = await api.save({ version,draft:{...draft,cn,ready,basis:'upper',mode} });
    const plan = schedule(project(cn,ready),mode);
    assert.deepEqual(actual.targets,snapshot.months.map((month,i) => ({
      month,cn:cn[i],au:plan.output[i],Towable:plan.au.Towable[i],SRM:plan.au.SRM[i],SRV:plan.au.SRV[i],
    })));
    assert.equal(actual.version,++version);
    assert.deepEqual(await open().read(),actual);
  }
});

test('two writers racing on the same revision cannot overwrite each other or skip a revision', async () => {
  const { open,draft } = setup();
  const results = await Promise.allSettled(['original','target'].map(mode =>
    open().save({ version:0,draft:{...draft,mode} })));
  assert.equal(results.filter(r => r.status==='fulfilled').length,1);
  assert.equal(results.find(r => r.status==='rejected').reason.status,409);
  const winner = results.find(r => r.status==='fulfilled').value;
  for (const version of [0,2]) await assert.rejects(open().save({version,draft}),{status:409});
  assert.deepEqual(await open().read(),winner);
  for (let version=1;version<12;version++) await open().save({version,draft});
  assert.equal((await open().read()).version,12);
});

test('reject invalid edits, versions, monthly totals and malformed drafts without writing', async () => {
  const { draft,open,firebase } = setup();
  const api = open();
  for (const version of [undefined,-1,'0',0.5]) await assert.rejects(api.save({version,draft}),{status:400});
  const edit = row => ({ edits:[row,...draft.edits.slice(1)] });
  for (const fields of [
    {cn:[]}, {cn:draft.cn.map(() => 5001)}, {cn:draft.cn.map(() => 1.2)},
    {basis:'bad'}, {mode:'bad'}, {ready:'yes'}, {edits:[]}, {edits:Array(7)},
    edit({all:3,SRM:1}), edit({x:4}), edit({SRV:-1}), edit({all:5001}),
    edit({Towable:4000,SRV:1001}), edit({Towable:5000}),
  ]) await assert.rejects(api.save({version:0,draft:{...draft,...fields}}),{status:400});
  assert.deepEqual(firebase.dump(),{});
  draft.edits[0] = {all:5000};
  assert.equal((await api.save({version:0,draft})).targets[0].au,5000);
});

test('unconfigured, corrupt and unavailable storage never turn into a successful save', async () => {
  const { draft,env,firebase,store } = setup();
  for (const config of [{},{firebase,store},{env,store}]) {
    const api = createSharedProduction(config);
    assert.deepEqual(await api.read(),empty);
    await assert.rejects(api.save({version:0,draft}),{status:503});
  }
  for (const bad of [
    {env:{ORDERDESK_PRODUCTION_SCENARIO:'bad'}},
    {firebase:{...firebase,get:async () => ({invalid:'bad'})}},
    {firebase:{...firebase,get:async () => { throw new Error('offline'); }}},
  ]) {
    const api = createSharedProduction({firebase,store,env,...bad});
    await assert.rejects(api.read(),{status:503});
    await assert.rejects(api.save({version:0,draft}),{status:503});
  }
});
