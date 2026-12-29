import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyProduction } from '../lib/monthly-schedule.mjs';
import { planTowableSlots } from '../lib/towable-plan.mjs';
import { row } from './helpers/rolling-fixture.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { fixture } from './production-fixture.mjs';
import { loadWorkCalendar, dailyCapacity, buildPlanSlots } from '../lib/build-plan.mjs';

const jan = '2027-01', feb = '2027-02';
const rules = (edits={}) => ({cutoff:20,customer:{mode:'percent',value:100},stock:{},dealers:{},...edits});
const unit = value => ({mode:'units',value});
const car = (id,extra={}) => row('CAR'+String(id).padStart(3,'0'),{group:'au',range:'A',live:{location:'received'},...extra});
const ship = eta => ({group:'sea',live:{ship:{eta}}});
const target = (month,n) => ({month,cn:5,au:n,Towable:n,SRM:0,SRV:0});
const run = (rows,n,edits={},today='2026-12-30') => monthlyProduction({
  state:{}, sources:{}, line:{today,rows}, targets:[target(jan,n),target(feb,5)], version:1,
  towable:{version:2,plans:{[jan]:{rules:rules(edits),savedAt:'2026-12-20T00:00:00Z'}}},
});

test('eligibility uses Shipment ETA strictly before cutoff or actual arrival, with no release before ETA', () => {
  const customers = [
    {}, ship('2027-01-19'), ship('2027-01-20'), ship('2027-01-21'),
    {group:'sea',live:{eta:'2027-01-08'}}, {group:'sea',live:{ship:{arrived:true}}},
    ship('2027-01-00'), {regent:'Finished'}, {model:'NANO'},
  ].map((data,i) => car(i,{customer:'Example',...data}));
  const rows = [car(20),car(21),...customers,customers[1],car(25,{customer:' '})];
  const untouched = structuredClone(rows);
  const {schedule,line} = run(rows,5);
  const month = schedule.months[1], plan = month.towable;
  assert.deepEqual(rows,untouched);
  assert.equal(plan.customerAvailable,3);
  assert.equal(plan.customerSelected,3);
  assert.equal(plan.remaining,2);
  assert.equal(plan.open,2);
  assert.equal(plan.fill,2);
  assert.equal(plan.vacant,0);
  assert.equal(month.vehicles.length,5);
  const late = line.rows.find(r => r.chassis === 'CAR001' && r.auEnd);
  assert.ok(late.auStart >= '2027-01-19' && late.auStart <= late.auEnd);
  assert.ok(late.auEnd >= '2027-01-19' && late.auEnd < '2027-02-01');
  assert.equal(run(rows,6,{cutoff:21}).schedule.months[1].towable.customerAvailable,4);
  assert.doesNotMatch(JSON.stringify(schedule),/Example/);
});

test('one car can meet two quotas without counting twice, original dealer retained across a proposed transfer', () => {
  const rows = [
    car(1,{customer:'Example'}),car(2,{dealer:'Geelong',originalDealer:'Frankston',plannedReallocation:true}),
    car(3,{dealer:'Geelong'}),car(4,{range:'B',dealer:'Other'}),car(5,{range:'C',dealer:'Other'}),
    car(6,{dealer:'Other',customer:'Example'}),car(7,{dealer:'Other',range:'B'}),
  ];
  const edits = {customer:unit(1), stock:{'2027 A':unit(1),'2027 C':unit(0)}, dealers:{frankston:{stock:1,customer:0}}};
  const {line,schedule} = run(rows,4,edits,'2027-01-05');
  const [m,next] = schedule.months;
  assert.deepEqual(m.vehicles.map(r=>r.chassis).sort(),['CAR002','CAR004','CAR006','CAR007']);
  assert.equal(m.vehicles.find(v=>v.chassis==='CAR002').dealer,'Frankston');
  assert.equal(line.rows.find(v=>v.chassis==='CAR002').dealer,'Frankston');
  assert.equal(rows[1].dealer,'Geelong');
  assert.equal(m.towable.groups.find(g=>g.key==='2027 A').selected,1);
  assert.equal(m.towable.explicit,2);
  assert.equal(m.towable.open,2);
  assert.equal(m.towable.fill,2);
  assert.equal(m.towable.dealers.length,6);
  assert.equal(m.towable.dealers.reduce((n,d)=>n+d.customer+d.stock,0),4);
  assert.equal(next.towable.customerSelected,1);
  assert.equal(next.vehicles.length,3);
  assert.equal(new Set([...m.vehicles,...next.vehicles].map(v=>v.chassis)).size,7);
});

test('10 percent uses the same post-customer denominator for all stock groups', () => {
  const cars = Array.from({length:180},(_,i)=>car(i,{range:i<80?'A':'B',customer:i>=168?'Example':'Stock'}));
  const {schedule} = run(cars,112,{stock:{'2027 A':{mode:'remaining',value:10}}});
  const plan = schedule.months[1].towable;
  assert.equal(plan.remaining,100);
  assert.deepEqual(plan.groups[0],{key:'2027 A',available:80,goal:10,selected:10,fill:0});
  assert.equal(plan.fill,88);
  assert.equal(plan.vacant,2);
  assert.deepEqual(plan.issues,[{code:'capacity',key:'capacity',wanted:112,actual:110}]);
});

test('an earlier overlap can unlock the only feasible finish dates without losing a requested group', () => {
  const rows=['B','D','B','A','C'].map((range,i)=>car(i,{range,dealer:i<2?'Frankston':'Other',...ship(i?'2027-01-10':'2027-01-01')}));
  const reports = new Map();
  const saved = {version:1,plans:{[jan]:{rules:rules({stock:{'2027 A':unit(1),'2027 B':unit(1)},dealers:{frankston:{stock:1}}})}}};
  const assigned = planTowableSlots(rows,[['2027-01-01',1],['2027-01-15',2],['2027-01-15',2]],
    {today:'2027-01-01',months:new Map([[jan,3]]),saved,productionVersion:1,reports});
  assert.deepEqual(reports.get(jan).issues,[]);
  assert.deepEqual([...assigned.keys()].map(r=>r.chassis),['CAR000','CAR003','CAR004']);
  assert.equal(assigned.get(rows[0]),0);
});

test('preview is private, save works without prior volume edits, reopening and the production line use identical picks',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-29T01:00:00Z')});
  const snapshot = fixture();
  snapshot.months = snapshot.months.map((_,i)=>'2027-0'+(i+1));
  snapshot.transport.version = 9;
  const env = {ORDERDESK_PRODUCTION_SCENARIO:JSON.stringify(snapshot),ORDERDESK_DECEMBER_CHASSIS:'["CAR003"]'};
  const firebase=createMemoryFirebase(), store=createStore(firebase);
  await store.writeState({orders:{},events:{},imports:{},meta:{},refs:{}},'0');
  const cal=loadWorkCalendar();
  const quantities = new Map(snapshot.months.map(m=>[m,{total:10,towable:10,srm:0,srv:0,portalWorkingDays:10}]));
  const rows=Array.from({length:25},(_,i)=>car(i,{range:i%2?'A':'B',customer:i===24?'Example':'Stock'}));
  const sources={auCapacity:dailyCapacity(quantities,cal),buildPlan:buildPlanSlots(quantities,cal),
    prod:new Map(),portal:new Map(rows.map(r=>[r.chassis,{grAt:'2026-12-18'}])),
    board:{rows,completed:0,averages:{}},settings:{cnDays:20,seaDays:50,auDays:40},longtree:new Map(),status:{}};
  const open = () => createApp({env,firebase,store,auth:createAuth(env),productionSource:{current:async()=>sources}});
  const base='/api/monthly-schedule';
  const get=async (path=base)=>(await open().request(path)).json();
  const plan=async ()=>(await get()).months[1].towable;
  const input={version:0,productionVersion:0,month:jan,rules:rules({stock:{'2027 A':unit(0)}})};
  const post=(action,extra={},origin='http://localhost')=>open().request(base+'/towable',{method:'POST',
    headers:{origin,'Content-Type':'application/json'},body:JSON.stringify({...input,action,...extra})});
  assert.equal((await plan()).version,0);
  assert.equal((await post('save',{},'https://example.org')).status,403);
  assert.equal((await post('save',{month:'2026-12'})).status,400);
  assert.equal((await post('save',{month:feb})).status,400);
  assert.equal((await post('save',{productionVersion:1})).status,409);
  const preview=(await (await post('preview')).json()).months[1];
  assert.equal(preview.towable.preview,true);
  assert.ok(preview.vehicles.every(v=>v.pick.modelGroup==='2027 B'));
  assert.equal((await plan()).version,0);
  assert.deepEqual((await plan()).rules.stock,{});
  const response=await post('save');
  assert.equal(response.status,200);
  const saved=(await response.json()).months[1];
  assert.equal(saved.towable.preview,false);
  assert.equal(saved.towable.version,1);
  assert.deepEqual(saved.vehicles,preview.vehicles);
  assert.deepEqual((await get()).months[1],saved);
  assert.equal((await post('save')).status,409);
  const line=await get('/api/production-line');
  assert.equal(line.sharedPlan.towableVersion,1);
  assert.equal(line.sharedPlan.version,0);
  assert.deepEqual(line.rows.filter(r=>r.auEnd?.startsWith(jan)).map(r=>r.chassis).sort(),saved.vehicles.map(v=>v.chassis).sort());
  assert.equal(await store.revision(),1);
});
