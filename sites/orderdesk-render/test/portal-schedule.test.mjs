import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { buildPortalSchedule, diffPortalSchedule, portalDate } from '../lib/portal-schedule.mjs';
import { foldSapVins } from '../lib/sap-orders.mjs';
import { createPortalScheduleSync } from '../server/portal-schedule-sync.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';

const order = (chassis, extra = {}) => ({ id: chassis, chassis, status: 'active', dealer: 'Frankston', customer: 'Stock', model: 'SRC20', modelYear: '2027',
  receivedAt: '2026-11-02', specAt: '2026-11-03', signedAt: '2026-11-05', purchaseAt: '2026-11-05', sentLongtreeAt: '2026-11-04', requestDate: '1900-01-01',
  productionStatus: 'Production Commenced Longtree', shipment: '', ...extra });
const state = () => ({
  calendar: { weeks: [] },
  schedule: { rows: [{ chassis: 'SRC-260001', dealer: 'Frankston' }, { chassis: null, dealer: 'Geelong' }, { chassis: 'SRT-260002', dealer: 'Geelong' }, { chassis: 'SRH-260003', dealer: 'Geelong' }] },
  orders: {
    'SRC-260001': order('SRC-260001', { customer: 'J Smith', requestDate: '2027-03-01' }),
    'SRT-260002': order('SRT-260002', { dealer: 'Geelong', productionStatus: 'Van on the sea', shipment: '2026/12/01 - Ship No. 790' }),
    'SRH-260003': order('SRH-260003', { status: 'completed', productionStatus: 'Finished', shipment: '0Received' }),
    'SRC-250009': order('SRC-250009', { status: 'cancelled' }),
  },
});
const existing = [
  { Chassis: 'SRC260001', Dealer: 'Frankston', Customer: 'Stock', 'Forecast Production Date': '02/02/2027', 'Purchase Order Sent': '06/11/2026', 'PO Number': '4500001', 'Vin Number': 'Production Commenced Longtree', dealerprice: '1.00', hotdip: 'yes', 'Sales Order Number': '0010000001' },
  { 'Forecast Production Date': '09/02/2027', Dealer: 'Geelong' }, // an empty slot
  { Chassis: 'SRH260003', 'Forecast Production Date': '20/10/2026', 'Vin Number': 'Finished', Shipment: '0Received' },
  { Chassis: 'SRC250009', Dealer: 'Frankston' }, // cancelled in Orderdesk
  { Chassis: 'SRT266960', Dealer: 'Townsville', 'Signed Plans Received': 'No', hotdip: 'yes' }, // not in Orderdesk yet
];
const lineRows = [
  { chassis: 'SRC-260001', group: 'locked', auEnd: '2027-02-15' },
  { chassis: 'SRT-260002', group: 'sea', auEnd: '2027-01-20', live: { ship: { eta: '2026-12-28', arrived: false, voyage: 'MSC ARIES 123' } } },
];
const sapOrders = new Map([['SRC260001', { type: 'production', number: '10005950', salesOrder: '10000002' }], ['SRT260002', { type: 'plan', number: '55', salesOrder: '10000003' }]]);

test('portal dates are dd/mm/yyyy text', () => {
  assert.equal(portalDate('2027-02-15'), '15/02/2027');
  assert.equal(portalDate(46000), '09/12/2025');
  assert.equal(portalDate('2024'), '2024');
  assert.equal(portalDate(''), '');
});

test('schedule rows: one per van in Orderlist order, Planning\'s fields updated, struck fields removed, unlisted Portal fields kept', () => {
  const { rows, summary } = buildPortalSchedule({ state: state(), lineRows, sapOrders, sapVins: new Map([['SRC260001', 'LRV123456789']]), existing });
  assert.deepEqual(rows.map(r => r.Chassis), ['SRH260003', 'SRT260002', 'SRC260001', 'SRT266960'], 'by AU finish date (20/10/2026, 20/01/2027, 15/02/2027), no date last; no empty slot; the cancelled one goes');
  const by = Object.fromEntries(rows.map(r => [r.Chassis, r])), [a, b, c, d] = ['SRC260001', 'SRT260002', 'SRH260003', 'SRT266960'].map(k => by[k]);
  assert.deepEqual(a, {
    'PO Number': '4500001', // not listed by Planning, read by the Portal: kept as it was
    Chassis: 'SRC260001', Dealer: 'Frankston', Customer: 'J Smith', Model: 'SRC20', 'Model Year': '2027', 'Order Received Date': '02/11/2026',
    'Plans Sent to Dealer': '03/11/2026', 'Signed Plans Received': '05/11/2026', 'Request Delivery Date': '01/03/2027',
    'Forecast Production Date': '15/02/2027', 'Regent Production': 'Production Commenced Longtree', 'Sales Order Number': '0010000002',
    'Production Order': '000010005950', 'Vin Number': 'LRV123456789',
  });
  assert.equal(a['Purchase Order Sent'], undefined, 'struck by Planning: removed');
  assert.equal(a.dealerprice, undefined); assert.equal(a.hotdip, undefined);
  // new to /schedule: no struck field; ASAP is empty; a ship not arrived gives the ETA
  for (const f of ['Purchase Order Sent', 'Order Sent to Longtree', 'Price Date', 'Index1', 'Rank1', 'Rank2', 'Vin Number']) assert.equal(b[f], undefined, f);
  assert.equal(b['Request Delivery Date'], undefined);
  assert.equal(b.Shipment, '2026/12/28 - MSC ARIES 123');
  assert.equal(b['Production Order'], undefined, 'a plan order is no production order');
  // completed, off the line: keeps its forecast date
  assert.deepEqual([c['Forecast Production Date'], c['Regent Production'], c.Shipment], ['20/10/2026', 'Finished', '0Received']);
  assert.deepEqual(d, { Chassis: 'SRT266960', Dealer: 'Townsville', 'Signed Plans Received': 'No' });
  assert.deepEqual([summary.slotsDropped, summary.auEnd, summary.keptForecast, summary.shipEta, summary.cancelledDropped, summary.keptNotInOrderdesk, summary.vin], [1, 2, 1, 1, 1, 1, 1]);
  assert.deepEqual(summary.droppedFields, { dealerprice: 1, hotdip: 2, 'Purchase Order Sent': 1 });
  for (const r of rows) for (const v of Object.values(r)) assert.equal(typeof v, 'string');
  const diff = diffPortalSchedule(existing, rows);
  assert.deepEqual([diff.added, diff.removed], [['SRT260002'], ['SRC250009']]);
  assert.equal(diff.changed['Forecast Production Date'], 1);
});

test('same AU finish day: the 产线 order decides; vans without a date keep the 排产表 order at the end', () => {
  const s = state();
  s.schedule.rows.push({ chassis: 'SRC-260004', dealer: 'Geelong' }, { chassis: 'SRC-260005', dealer: 'Geelong' });
  s.orders['SRC-260004'] = order('SRC-260004'); s.orders['SRC-260005'] = order('SRC-260005');
  const line = [{ chassis: 'SRC-260004', auEnd: '2027-02-15' }, { chassis: 'SRC-260001', auEnd: '2027-02-15' }, { chassis: 'SRT-260002', auEnd: '2027-01-20' }];
  const { rows } = buildPortalSchedule({ state: s, lineRows: line, existing: [] });
  assert.deepEqual(rows.map(r => r.Chassis), ['SRT260002', 'SRC260004', 'SRC260001', 'SRH260003', 'SRC260005']);
});

test('SAP VINs: chassis and VIN cleaned, rows without one left out', () => {
  assert.deepEqual([...foldSapVins([['src-260001', ' lrv123456789 '], ['SRT260002', ''], ['x', 'ABC123456'], 'bad'])], [['SRC260001', 'LRV123456789']]);
  assert.equal(foldSapVins(undefined).size, 0);
});

const sync = (env, portal, own, ready = true) => createPortalScheduleSync({
  env, firebase: own, portalFirebase: portal, now: () => new Date('2026-12-15T03:00:00Z'),
  currentLine: async () => ({ line: { rows: lineRows }, state: state(), sources: { status: ready ? { longtree: { at: 'x' } } : { longtree: { at: '', error: 'down' } } } }),
  sapOrders: { current: async () => ({ rows: sapOrders, vins: new Map(), at: 'x' }) },
});

test('writing: off unless switched on; backs the old /schedule up first; writes nothing when unchanged or sources are down', async () => {
  const portal = createMemoryFirebase(), own = createMemoryFirebase();
  await portal.put('schedule', existing);
  assert.deepEqual(await sync({}, portal, own).run(), { skipped: 'disabled' });
  const p = await sync({}, portal, own).preview();
  assert.equal(p.enabled, false); assert.equal(p.summary.vans, 3); assert.equal(p.before.vans, 4);
  assert.deepEqual(await sync({ PORTAL_SCHEDULE_SYNC: 'on' }, portal, own, false).run(), { skipped: 'sources not ready: longtree' });
  const r = await sync({ PORTAL_SCHEDULE_SYNC: 'on' }, portal, own).run({ trigger: 'manual', by: 'Leo' });
  assert.equal(r.written, true); assert.equal(r.vans, 4);
  const written = await portal.get('schedule');
  assert.deepEqual(Object.values(written).map(x => x.Chassis), ['SRH260003', 'SRT260002', 'SRC260001', 'SRT266960']);
  const backup = await own.get(`orderdesk/portal-schedule/backups/${r.backup}`);
  assert.equal(JSON.parse(gunzipSync(Buffer.from(backup.gz, 'base64'))).length, existing.length);
  assert.equal((await own.get('orderdesk/portal-schedule/last')).by, 'Leo');
  assert.deepEqual(await sync({ PORTAL_SCHEDULE_SYNC: 'on' }, portal, own).run(), { skipped: 'no change' });
  // only the order differs: written again
  await portal.put('schedule', [...Object.values(await portal.get('schedule'))].reverse());
  assert.equal((await sync({ PORTAL_SCHEDULE_SYNC: 'on' }, portal, own).run()).reordered, true);
  // far fewer vans than are there: stop
  await portal.put('schedule', [...existing, ...Array.from({ length: 40 }, (_, i) => ({ Chassis: `SRC9${String(i).padStart(5, '0')}` }))]);
  const short = createPortalScheduleSync({ env: { PORTAL_SCHEDULE_SYNC: 'on' }, firebase: own, portalFirebase: portal, currentLine: async () => ({ line: { rows: [] }, state: { ...state(), orders: { ...state().orders, 'SRC-250009': order('SRC-250009') } }, sources: { status: {} } }), sapOrders: { current: async () => ({ rows: new Map() }) } });
  const s = await short.run();
  assert.equal(s.written, true, '44 kept vans + 3: nothing is lost, so it writes');
  await portal.put('schedule', Array.from({ length: 100 }, (_, i) => ({ Chassis: `SRC8${String(i).padStart(5, '0')}` })));
  const tiny = createPortalScheduleSync({ env: { PORTAL_SCHEDULE_SYNC: 'on' }, firebase: own, portalFirebase: portal, currentLine: async () => ({ line: { rows: [] }, state: { schedule: { rows: [] }, calendar: {}, orders: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`SRC-8${String(i).padStart(5, '0')}`, order(`SRC-8${String(i).padStart(5, '0')}`, { status: 'cancelled' })])) }, sources: { status: {} } }), sapOrders: { current: async () => ({ rows: new Map() }) } });
  assert.match((await tiny.run()).skipped, /only 0 vans against 100/);
});
