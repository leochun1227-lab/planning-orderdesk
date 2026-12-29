import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { monthlyProduction,readDispatch } from '../lib/monthly-schedule.mjs';
import { dailyCapacity,loadWorkCalendar,buildPlanSlots } from '../lib/build-plan.mjs';
import { fixture } from './production-fixture.mjs';
import { row } from './helpers/rolling-fixture.mjs';

const jan = '2027-01';
const target = (n,month=jan) => ({month,cn:7,au:n,Towable:n,SRM:0,SRV:0});
const rows = n => Array.from({length:n},(_,i)=>row('VAN'+(100+i),{group:'au',live:{location:'received'}}));
function setup() {
  const quantities = new Map([jan,'2027-02'].map(m=>[m,{total:8,srm:0,srv:0,towable:8,portalWorkingDays:10}]));
  const cal = loadWorkCalendar();
  const sources = { auCapacity:dailyCapacity(quantities,cal),prod:new Map(),portal:new Map() };
  const line = { today:'2026-12-29',rows:rows(20),buildPlan:buildPlanSlots(quantities,cal) };
  return { line, sources, version:1,savedAt:'2026-12-29T01:00:00Z', targets:[target(3),target(5,'2027-02')],
    state:{orders:{}}, dispatch:['VAN100'] };
}

test('dispatch status follows the Orderdesk roster, including cars no longer on the line', () => {
  const ctx = setup();
  ctx.dispatch = readDispatch('["VAN-100","van 100","VAN300","SRV101","VAN404"]');
  ctx.state.orders = {
    VAN300:{chassis:'VAN-300',productionStatus:'Finished',customer:'do-not-share',vinNumber:'private'},
    SRV101:{chassis:'SRV-101',productionStatus:'Ready for Dispatch'},
  };
  ctx.sources.prod.set('SRV101',{location:'transport',stationSince:'2026-12-21T15:00:00Z'});
  ctx.sources.portal.set('VAN300',{giAt:'2026-12-22'});
  const {schedule} = monthlyProduction(ctx);
  const [dec,january] = schedule.months;
  assert.deepEqual(dec.lines,{Towable:3,SRM:0,SRV:1});
  assert.equal(dec.vehicles.length,4);
  assert.equal(dec.vehicles.filter(x=>x.finished).length,1);
  assert.equal(dec.vehicles[1].actualDate,'','GI is not the production date');
  assert.equal(dec.vehicles[2].actualDate,'2026-12-22');
  assert.equal(dec.vehicles[3].matched,false);
  assert.equal(january.vehicles.filter(r=>r.carryover).length,1);
  assert.equal(january.vehicles[0].finishDate,dec.vehicles[0].finishDate);
  assert.doesNotMatch(JSON.stringify(schedule),/do-not-share|private/);
  assert.throws(()=>readDispatch('["a.b"]'));
});

test('shared totals move the actual line dates, respect booked motorhomes and never mutate cached sources', () => {
  const ctx = setup();
  ctx.line.rows.push(row('SRM101',{group:'au',model:'SRM 22',portalWeek:'2026-12-21',auEnd:'2027-01-15'}));
  const before = structuredClone(ctx);
  const {line,schedule} = monthlyProduction(ctx);
  assert.deepEqual(ctx,before);
  assert.equal(line.buildPlan.months[0].total,3);
  assert.equal(line.rows.filter(r=>r.auEnd?.startsWith(jan)).length,3);
  assert.equal(line.rows.filter(r=>r.auEnd?.startsWith('2027-02')).length,5);
  assert.equal(line.rows.find(r=>r.chassis==='SRM101').auEnd,'2027-01-15');
  assert.deepEqual(line.sharedPlan.targets[0].assigned,{Towable:2,SRM:1,SRV:0});
  assert.equal(schedule.months[1].vehicles.length,3);
  ctx.targets[0]=target(0);
  const zero = monthlyProduction(ctx).schedule.months[1];
  assert.equal(zero.target,0);
  assert.deepEqual(zero.vehicles.map(r=>r.chassis),['SRM101'],'fixed bookings shown as excess');
});

test('skip placeholders, completed, cancelled, duplicate, NANO and pooled cars, retain empty capacity', () => {
  const ctx = setup();
  ctx.targets[0]=target(11);
  ctx.line.rows = rows(8);
  const a = ctx.line.rows;
  a[0].planningRequest = {};
  a[1].planningExcluded = true;
  a[2].model = 'NANO';
  a[3].group = 'customers';
  a[4].status = 'cancelled';
  a[5].regent = 'Finished';
  a[6].chassis = a[7].chassis;
  const janPlan = monthlyProduction(ctx).schedule.months[1];
  assert.equal(janPlan.target,11);
  assert.deepEqual(janPlan.vehicles.map(v=>v.chassis),['VAN107']);
});

test('dated completions are deducted before assigning remaining working days without backdating', () => {
  const ctx = setup();
  ctx.line.today = '2027-01-21';
  ctx.state.orders.VAN200 = {chassis:'VAN200',productionStatus:'Finished'};
  ctx.sources.prod.set('VAN200',{location:'transport',stationSince:'2027-01-15T03:00:00Z'});
  ctx.sources.prod.set('VAN100',{location:'qc',history:[{location:'transport',at:'2027-01-11T03:00:00Z'}]});
  const {schedule}=monthlyProduction(ctx);
  assert.deepEqual(schedule.months.map(m=>m.month),['2026-12',jan,'2027-02']);
  const v = schedule.months[1].vehicles;
  assert.equal(v.length,3);
  assert.equal(v.filter(r=>r.finished).length,1);
  assert.ok(v.filter(r=>!r.finished).every(r=>r.finishDate>=ctx.line.today));
  assert.ok(v.some(r=>r.chassis==='VAN100' && !r.actualDate));
});

test('same-origin public save is shared after reopening and updates line, annual capacity and roster together', async t => {
  t.mock.timers.enable({ apis:['Date'], now:Date.parse('2026-12-29T01:00:00Z') });
  const snapshot = fixture();
  snapshot.months = snapshot.months.map((_,i)=>'2027-0'+(i+1));
  snapshot.transport.version=9;
  const env = { ORDERDESK_PRODUCTION_SCENARIO:JSON.stringify(snapshot),ORDERDESK_DECEMBER_CHASSIS:'["VAN100","VAN101"]' };
  const firebase=createMemoryFirebase(), store=createStore(firebase);
  await store.writeState({orders:{},events:{},imports:{},meta:{},refs:{}},'0');
  const ctx = setup();
  // An AU label alone on the input board does not confirm arrival.
  for (const r of ctx.line.rows) ctx.sources.portal.set(r.chassis,{grAt:'2026-12-20'});
  const sources = { ...ctx.sources,buildPlan:ctx.line.buildPlan,board:{rows:ctx.line.rows,completed:0,averages:{}},
    settings:{cnDays:20,seaDays:50,auDays:40},longtree:new Map(),status:{} };
  const open = () => createApp({store,firebase,auth:createAuth(env),env,productionSource:{current:async()=>sources}});
  const app = open();
  const path='/api/production-planning/shared';
  const draft={cn:[9,...snapshot.expected.cn.slice(1)],basis:'expected',mode:'balanced',ready:true,edits:[{all:4},...Array(6).fill({})]};
  const body=JSON.stringify({version:0,draft});
  const post=(origin,raw=body) => app.request(path,{method:'POST',headers:{origin,'Content-Type':'application/json'},body:raw});
  const read = async path => {
    const response=await open().request(path);
    assert.equal(response.status,200,response.ok ? '' : await response.text());
    return response.json();
  };
  assert.equal((await read('/api/monthly-schedule')).months[1].source,'suggestion');
  assert.equal((await read(path)).version,0);
  assert.equal((await post('https://example.org')).status,403);
  assert.equal((await post('http://localhost','oops')).status,400);
  assert.equal((await post('http://localhost')).status,200);
  assert.equal((await post('http://localhost')).status,409);
  assert.deepEqual((await read(path)).draft,draft);
  const plan=await read('/api/production-planning');
  assert.equal(plan.au[0].total,8);
  assert.equal(plan.capacity[0].total,4);
  const line=await read('/api/production-line');
  assert.equal(line.sharedPlan.version,1);
  assert.equal(line.rows.filter(r=>r.auEnd?.startsWith(jan)).length,4);
  const schedule=await read('/api/monthly-schedule');
  assert.equal(schedule.months[1].vehicles.length,4);
  assert.equal(schedule.months[1].cn,9);
  assert.equal(schedule.months[1].source,'saved');
  assert.equal(await store.revision(),1);
});
