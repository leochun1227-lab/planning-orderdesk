import test from 'node:test';
import assert from 'node:assert/strict';
import { motorhomeDispatchDates,planLiveProductionStatus,applyLiveProductionStatus } from '../lib/live-production-status.mjs';
import { createProductionLineSource } from '../lib/production-line.mjs';
import { monthlyProduction } from '../lib/monthly-schedule.mjs';
import { createApp } from '../server/app.mjs';
import { createStore } from '../server/store.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';

const today = '2027-01-28';
function order(id, productionStatus='Van Arrived', status='active') {
  return { id, chassis:id, productionStatus, status, receivedAt:'2026-08-01' };
}
const stateOf = (...items) => ({
  orders:Object.fromEntries(items.map(o=>[o.id,o])),events:{},meta:{},imports:{},refs:{},
});

test('only dated, non-reversed Portal PGI receipts can close active motorhomes', () => {
  const valid = {pgidate:'15/1/2027'};
  const motorhomeDispatch = motorhomeDispatchDates({
    'srm-1':valid,other:{Chassis:'srv 2',pgidate:'2027-01-28'},SRC3:valid,SRM4:true,
    SRM5:{...valid,history:true},SRV6:{...valid,reversed:true},SRV7:{...valid,cancelled:true},
    SRM8:{pgidate:'29/01/2027'},SRM9:{pgidate:'31/11/2026'},SRM10:{...valid,chassis:'SRM11'},
    SRM12:{pgidate:'10/07/2026'},SRM13:valid,SRV14:valid,SRM15:valid,
  },today);
  assert.deepEqual([...motorhomeDispatch.keys()],['SRM1','SRV2','SRM12','SRM13','SRV14','SRM15']);
  const state=stateOf(order('SRM1'),order('SRV2',''),order('SRC3'),order('SRM4'),order('SRM12'),
    order('SRM13','Van Arrived','cancelled'),order('SRV14','Finished','completed'),order('SRM15','Finished'));
  const src={today,motorhomeDispatch,prod:new Map([['SRM1',{location:'qc'}],['SRV2',{location:'transport'}]])};
  const plan=planLiveProductionStatus(state,src);
  assert.deepEqual(plan.map(p=>[p.id,p.after,p.from,p.dispatchDate]),[
    ['SRM1','Finished','portalPgi','2027-01-15'],['SRV2','Finished','portalPgi',today],
  ]);
  const next=applyLiveProductionStatus(state,plan);
  assert.equal(next.finished,2);
  assert.equal(next.state.orders.SRM1.status,'completed');
  assert.equal(next.state.orders.SRM12.status,'active','a PGI before this order cannot close it');
  assert.equal(Object.values(next.state.events)[0].dispatchDate,'2027-01-15');
  assert.deepEqual(planLiveProductionStatus(next.state,src),[]);
});

test('PGI-only refresh updates the index even if the board excludes the dispatched chassis and retains its timestamp', async () => {
  const raw={campers:{},schedule:[],motorhome:{},pgi:{}};
  const portal={current:async({refreshPgi})=>({at:'unchanged',raw:refreshPgi?{...raw,pgi:{SRM1:{pgidate:'1/1/2027'}}}:raw})};
  const src=createProductionLineSource({}, {portal});
  const first=await src.current({today});
  assert.equal(first.motorhomeDispatch.size,0);
  const second=await src.current({today,refreshPgi:true});
  assert.equal(second.motorhomeDispatch.get('SRM1'),'2027-01-01');
  assert.equal(second.board.rows.length,0);
  assert.equal(first.motorhomeDispatch.size,0);
});

test('a dispatched van keeps its booked month without a made-up actual finish or consuming a future slot', () => {
  const state=stateOf(order('SRV1'),order('SRV2'),order('SRM3','Ready for Dispatch'));
  const sources={motorhomeDispatch:new Map([['SRV1','2027-01-26'],['SRV2','2026-12-21']]),
    campervanWeeks:{byChassis:new Map([['SRV1',{date:'2026-12-28'}],['SRV2',{date:'2026-12-28'}]])},
    prod:new Map([['SRM3',{location:'transport',stationSince:'2026-12-16T00:00:00Z'}]])};
  const line={today,rows:[{chassis:'VAN1',group:'au',model:'Towable'}]};
  const {schedule}=monthlyProduction({line,sources,state,dispatch:['SRV2','SRM3'],version:0,
    targets:[{month:'2027-01',cn:1,au:1,Towable:0,SRM:0,SRV:1}]});
  const [dec,jan]=schedule.months;
  assert.equal(dec.vehicles[0].finished,true);
  assert.equal(dec.vehicles[0].dispatchDate,'2026-12-21');
  assert.equal(dec.vehicles[1].finished,false);
  assert.equal(dec.vehicles[1].dispatchDate,'');
  assert.equal(jan.vehicles.length,1);
  assert.equal(jan.vehicles[0].chassis,'SRV1');
  assert.equal(jan.vehicles[0].status,'Finished');
  assert.equal(jan.vehicles[0].actualDate,'');
  assert.equal(jan.vehicles[0].dispatchDate,'2027-01-26');
});

test('scheduled sync persists the dispatch and monthly schedule exposes the date for a van absent from the board',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-29T00:00:00Z')});
  const store=createStore(createMemoryFirebase());
  await store.writeState(stateOf(order('SRM1'),order('SRV2','Ready for Dispatch')),'0');
  const env={ORDERDESK_DECEMBER_CHASSIS:'["SRM1","SRV2"]'};
  const status=Object.fromEntries(['sap','prod','longtree','portal'].map(k=>[k,{count:1}]));
  const sources={board:{rows:[],completed:1,averages:{}},status,settings:{cnDays:20,seaDays:50,auDays:40},
    prod:new Map(),longtree:new Map(),portal:new Map(),motorhomeDispatch:new Map([['SRM1','2026-12-17']])};
  const calls=[];
  const app=createApp({store,env,auth:{user:()=>({name:'Test'})},productionSource:{
    current:async options=>{ calls.push(options);return sources; },
  }});
  const result=await app.runProductionStatusSync();
  assert.deepEqual(result,{changed:1,finished:1});
  assert.equal(calls[0].refreshPgi,true);
  const {state}=await store.readState();
  assert.equal(state.orders.SRM1.status,'completed');
  assert.equal(state.orders.SRV2.status,'active');
  const response=await app.request('/api/monthly-schedule');
  const [dec]=(await response.json()).months;
  assert.equal(dec.vehicles[0].dispatchDate,'2026-12-17');
  assert.equal(dec.vehicles[0].status,'Finished');
  assert.equal(dec.vehicles[1].finished,false);
  assert.equal((await app.runProductionStatusSync({force:true})).changed,0);
});
