import test from 'node:test';
import assert from 'node:assert/strict';
import { campervanWeeks, fitCampervanWeeks, loadMotorhomeScheduleCode, mondayOf } from '../lib/campervan-schedule.mjs';
import { stockInputFingerprint } from '../lib/stock-rolling.mjs';
import { forecastAuFinish } from '../lib/production-line.mjs';
import { replayInventoryBasis } from '../lib/inventory-basis-replay.mjs';

// A small motorhomeSchedule node as the Portal stores it: models, monthly plans (quantities in model order, weekly slots),
// orders. No saved schedule, so the Portal's code fills the slots in queue order.
const twelve = month => Array.from({ length: 12 }, (_, i) => (i === 0 ? month : { workingDays: 20, weeks: [0, 0, 0, 0], workWeeks: [5, 5, 5, 5], models: [0, 0] }));
const node = {
  models: ['SRM 22.1 - LDV', 'SRV19.1 - LDV'],
  modelDetails: [{ shortName: 'SRM 22.1' }, { shortName: 'SRV19.1' }],
  plans: { 2026: twelve({ workingDays: 20, weeks: [0, 0, 0, 0], workWeeks: [5, 5, 5, 5], models: [0, 0] }), 2027: twelve({ workingDays: 20, weeks: [1, 1, 1, 0], workWeeks: [5, 5, 5, 5], models: [2, 1] }) },
  orders: [
    { id: 'o1', productLine: 'SRM', model: 'SRM 22.1', chassis: 'srm-270001', dealer: 'Frankston', customerName: 'Stock', signedOffDate: '2026-10-01' },
    { id: 'o2', productLine: 'SRV', model: 'SRV19.1', chassis: 'SRV270002', dealer: 'Geelong', customerName: 'Stock', signedOffDate: '2026-10-02' },
  ],
};

test('Portal weeks: the bundled Portal code gives every slot a Monday, and each van its week', async () => {
  const weeks = campervanWeeks(node, await loadMotorhomeScheduleCode());
  assert.equal(weeks.slots.length, 3, 'every slot counts, also the one without a van');
  for (const s of weeks.slots) assert.equal(mondayOf(s.date), s.date);
  assert.ok(weeks.slots.every(s => s.date.startsWith('2027-01')));
  assert.deepEqual([...weeks.byChassis.keys()].sort(), ['SRM270001', 'SRV270002']);
  assert.equal(weeks.byChassis.get('SRV270002').kind, 'srv');
  assert.equal(weeks.slots.filter(s => !s.chassis).length, 1);
  assert.equal(campervanWeeks(null, {}), null);
});

test('Towable gets each week\'s capacity minus that week\'s Portal slots; SRV / SRM sit on their Mondays', () => {
  // two weeks of 10 a day (monthly split 8 towable + 1 srm + 1 srv), Mon 2027-01-04 … Fri 01-15
  const days = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15'];
  const capacity = new Map(days.map(d => [d, { towable: 8, srm: 1, srv: 1 }]));
  const weeks = { slots: [{ date: '2027-01-04', kind: 'srm' }, { date: '2027-01-04', kind: 'srm' }, { date: '2027-01-04', kind: 'srv' }, { date: '2027-01-11', kind: 'srm' }, { date: '2027-01-18', kind: 'srv' }], byChassis: new Map() };
  const fit = fitCampervanWeeks(capacity, weeks);
  const week = monday => [...fit].filter(([d]) => mondayOf(d) === monday).reduce((s, [, c]) => s + c.towable, 0);
  assert.equal(week('2027-01-04'), 50 - 3);
  assert.equal(week('2027-01-11'), 50 - 1);
  assert.deepEqual(fit.get('2027-01-04'), { towable: 9, srm: 2, srv: 1 });
  assert.deepEqual(fit.get('2027-01-18'), { towable: 0, srm: 0, srv: 1 }, 'a slot in a week without capacity days still has its day');
  assert.deepEqual(fit.campervanShort, []);
  // more Portal slots than the week's capacity: no Towable that week, reported
  const tight = fitCampervanWeeks(new Map([['2027-01-04', { towable: 1, srm: 0, srv: 0 }]]), { slots: [{ date: '2027-01-04', kind: 'srm' }, { date: '2027-01-04', kind: 'srm' }] });
  assert.deepEqual(tight.get('2027-01-04'), { towable: 0, srm: 2, srv: 0 });
  assert.deepEqual(tight.campervanShort, [{ week: '2027-01-04', capacity: 1, campervans: 2 }]);
  assert.equal(fitCampervanWeeks(capacity, null), capacity);
});

const van = (chassis, model, group, extra = {}) => ({ chassis, model, group, ...extra });
test('SRV / SRM start in their Portal week and finish 25 calendar days later; Towable keeps its daily slots', () => {
  const capacity = new Map([['2027-01-04', { towable: 1, srm: 1, srv: 0 }], ['2027-01-05', { towable: 1, srm: 0, srv: 0 }], ['2027-01-11', { towable: 1, srm: 1, srv: 1 }]]);
  const rows = [
    van('SRC1', 'SRC22', 'au'), van('SRM1', 'SRM 22.1', 'au', { portalWeek: '2027-01-11' }), van('SRC2', 'SRC20', 'sea'),
    van('SRV1', 'SRV19.1', 'cn', { portalWeek: '2027-01-11' }), van('SRM2', 'SRM 24.1', 'locked', { portalWeek: '2027-01-04', planOrder: 1 }),
    van('SRM3', 'SRM 25.1', 'locked', { portalWeek: '', auStart: '2027-02-01', planOrder: 2 }), van('SRC3', 'SRT16', 'locked', { planOrder: 3 }),
  ];
  const f = forecastAuFinish(rows, capacity, '2027-01-04');
  const by = Object.fromEntries(rows.map(r => [r.chassis, r]));
  assert.deepEqual(['SRC1', 'SRC2', 'SRC3'].map(c => by[c].auEnd), ['2027-01-04', '2027-01-05', '2027-01-11'], 'Towable in queue order on the Towable capacity');
  assert.deepEqual(['SRM1', 'SRV1', 'SRM2'].map(c => by[c].auStart), ['2027-01-11', '2027-01-11', '2027-01-04']);
  assert.deepEqual(['SRM1', 'SRV1', 'SRM2'].map(c => by[c].auEnd), ['2027-02-05', '2027-02-05', '2027-01-29']);
  assert.deepEqual(f.today, { date: '2027-01-04', towable: 1, srm: 0, srv: 0 });
  assert.equal(f.last, '2027-02-05');
  assert.equal(by.SRM2.auForecast.fixed, 'portal');
  assert.deepEqual([by.SRM3.auStart, by.SRM3.auEnd, by.SRM3.auForecast.note], ['', '', 'notInPortal']);
  assert.deepEqual([f.srm, f.srv, f.towable, f.notInPortal, f.campervanWeeks], [2, 1, 3, 1, true]);
  // without Portal weeks (schedule not read) the old monthly SRM / SRV split stays
  const old = [van('SRM9', 'SRM 22.1', 'locked', { planOrder: 1 })];
  forecastAuFinish(old, capacity, '2027-01-04');
  assert.deepEqual([old[0].auStart, old[0].auEnd], ['2027-01-04', '2027-01-29']); assert.equal(old[0].auForecast.fixed, undefined);
});

test('stock adjustments never move an SRV / SRM off its Portal week', () => {
  const capacity = new Map([['2027-01-04', { towable: 2, srm: 1, srv: 0 }], ['2027-01-05', { towable: 2, srm: 0, srv: 0 }], ['2027-01-11', { towable: 2, srm: 1, srv: 0 }]]);
  const rows = [van('SRM1', 'SRM 22.1', 'locked', { portalWeek: '2027-01-11', planOrder: 1 }), van('SRM2', 'SRM 22.1', 'cn', { portalWeek: '' }), van('SRC1', 'SRC22', 'locked', { planOrder: 2, dealer: 'Frankston', customer: 'Stock' })];
  forecastAuFinish(rows, capacity, '2027-01-04');
  const report = { own: { actions: [] }, jv: { actions: [] }, independent: { actions: [] }, auProduction: {} };
  const { line, used } = replayInventoryBasis({ line: { rows, today: '2027-01-04' }, report, capacity, dealers: [] });
  assert.equal(used.get('2027-01-11:srm'), 1);
  assert.equal(used.has('2027-02-05:srm'), false);
  assert.equal(line.rows.find(r => r.chassis === 'SRM1').auStart, '2027-01-11');
  assert.equal(line.rows.find(r => r.chassis === 'SRM1').auEnd, '2027-02-05');
  assert.equal(line.rows.find(r => r.chassis === 'SRM2').auEnd, '');
  assert.equal(line.rows.find(r => r.chassis === 'SRC1').auEnd, '2027-01-04');
});

test('motorhome dates survive both scheduling passes and inventory replay across the year boundary', () => {
  const today = '2026-12-21', capacity = new Map([[today, { towable: 1, srm: 0, srv: 1 }]]);
  for (const portal of [true, false]) {
    const rows = [van('SRV1', 'SRV19.1', 'sea', {
      ...(portal ? { portalWeek: today } : {}), live: { ship: { eta: '2026-12-23', arrived: false } },
    })];
    const fingerprint = rows => stockInputFingerprint({ line: { rows, today }, capacity });
    const prior = fingerprint([{ ...rows[0], auEnd: today }]);
    forecastAuFinish(rows, capacity, today);
    const summary = forecastAuFinish(rows, capacity, today);
    assert.deepEqual([rows[0].auStart, rows[0].auEnd], [today, '2027-01-15']);
    assert.equal(rows[0].auForecast.beforeArrival, '2026-12-23');
    assert.deepEqual(summary.today, { date: '2027-01-15', towable: 0, srm: 0, srv: 1 });
    assert.equal(fingerprint(rows), prior, 'unchanged slots keep the saved Towable plan valid');
    for (const report of [{}, { auProduction: {} }]) {
      const { line, used } = replayInventoryBasis({ line: { rows, today }, report, capacity });
      assert.equal(used.get(today + ':srv'), 1);
      assert.equal(line.rows[0].auEnd, '2027-01-15');
    }
  }
});

test('overflow orders are found by normalized chassis without consuming another model slot', async () => {
  const overflow = {...node.orders[1],id:'o3',chassis:' srv-270 003 '};
  const weeks = campervanWeeks({...node,orders:[...node.orders,overflow]},await loadMotorhomeScheduleCode());
  assert.deepEqual([...weeks.waiting],['SRV270003']);
  assert.equal(weeks.byChassis.size,2);
});
