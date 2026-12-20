import test from 'node:test';
import assert from 'node:assert/strict';
import { productionPlanning } from '../lib/production-planning.mjs';

// The first SRV week belongs to the January plan, but starts in December.
function fixture(rows = []) {
  return {
    line: {
      today: '2027-01-06',
      rows,
      buildPlan: { months: [
        { month: '2026-12', total: 0, srm: 0, srv: 0, towable: 0, workingDays: 1, portalWorkingDays: 1 },
        { month: '2027-01', total: 7, srm: 1, srv: 1, towable: 5, workingDays: 2, portalWorkingDays: 3 },
        { month: '2027-02', total: 0, srm: 0, srv: 0, towable: 0, workingDays: 1, portalWorkingDays: 1 },
      ] },
    },
    sources: {
      auCapacity: new Map([
        ['2026-12-28', { towable: 0, srm: 0, srv: 1 }],
        ['2027-01-04', { towable: 3, srm: 0, srv: 0 }],
        ['2027-01-25', { towable: 2, srm: 1, srv: 0 }],
      ]),
      campervanWeeks: { slots: [
        { month: '2027-01', date: '2026-12-28', kind: 'srv', chassis: '' },
        { month: '2027-01', date: '2027-01-25', kind: 'srm', chassis: 'SRM999999' },
      ] },
      seaDays: 50, status: {},
    },
    cnCalendar: { from: '2026-12-01', to: '2027-12-31', list: ['2026-12-30', '2027-01-05', '2027-02-04'] },
  };
}

function at(months, month) {
  const matches = months.filter(m => m.month === month);
  assert.equal(matches.length, 1, `expected one row for ${month}`);
  return matches[0];
}
const counts = ({ total, srm, srv, towable }) => ({ total, srm, srv, towable });

test('Portal plan months include empty SRV slots and keep Portal working days separate from daily AU capacity', () => {
  const { au, capacity } = productionPlanning(fixture());
  assert.deepEqual(counts(at(au, '2027-01')), { total: 7, srm: 1, srv: 1, towable: 5 });
  assert.equal(at(au, '2027-01').days, 3);
  assert.equal(at(au, '2026-12').total, 0);
  assert.deepEqual(counts(at(capacity, '2026-12')), { total: 1, srm: 0, srv: 1, towable: 0 });
  assert.deepEqual(counts(at(capacity, '2027-01')), { total: 6, srm: 1, srv: 0, towable: 5 });
});

test('CN uses actual completion, then forecast, plan day, calculated day and finally the month label', () => {
  const { cn } = productionPlanning(fixture([
    { chassis: 'SRC-1', model: 'SRC17', group: 'locked', cnPlanEnd: '2027-01-01' },
    { chassis: 'SRC1', model: 'SRC17', group: 'sea', cnEndActual: true, cnEnd: '2026-12-30', cnForecast: { date: '2027-01-01' } },
    { chassis: 'SRM2', model: 'SRM 22.1', group: 'cn', cnEndActual: false, cnEnd: '2026-12-31', cnForecast: { date: '2027-01-08' }, cnPlanEnd: '2027-02-01' },
    { chassis: 'SRV3', model: 'SRV19.1', group: 'locked', cnPlanEnd: '2027-01-20', cnPlanCalc: { date: '2027-02-01' } },
    { chassis: 'SRC4', model: 'SRC19', group: 'locked', cnPlanCalc: { date: '2027-01-29' }, cnPlanMonth: '2027-02' },
    { chassis: 'SRH5', model: 'SRH16', group: 'rolling', cnPlanMonth: '2027-02' },
  ]));
  const dec = at(cn, '2026-12'), jan = at(cn, '2027-01'), feb = at(cn, '2027-02');
  assert.deepEqual([dec.total, dec.actual, jan.actual, feb.actual], [1, 1, 0, 0]);
  assert.deepEqual(counts(jan), { total: 3, srm: 1, srv: 1, towable: 1 });
  assert.equal(jan.days, 1);
  assert.deepEqual(counts(feb), { total: 1, srm: 0, srv: 0, towable: 1 });
});

test('CN ignores non-vehicles, cancellations and duplicates. Only undated CN, locked and rolling orders are pending', () => {
  const planned = { group: 'locked', model: 'SRC17', cnPlanEnd: '2027-01-20' };
  const { cn, cnPending } = productionPlanning(fixture([
    { ...planned, chassis: 'SRC-100' }, { ...planned, chassis: ' src100 ' },
    { ...planned, chassis: 'SRC200', group: 'dealership' }, { ...planned, chassis: ' ' },
    { ...planned, chassis: 'SRC300', empty: true }, { ...planned, chassis: 'SRC400', status: 'cancelled' },
    { ...planned, chassis: 'SRC500', planningExcluded: true },
    ...['cn', 'locked', 'rolling', 'sea', 'au', 'transport', 'customers', 'later', 'processing'].map((group, i) =>
      ({ chassis: 'SRC60' + i, model: 'SRC17', group })),
    { chassis: 'SRC-600', model: 'SRC17', group: 'cn' },
  ]));
  assert.equal(at(cn, '2027-01').total, 1);
  assert.equal(cnPending, 3);
});

test('Longtree dispatch uses the scheduled week, including empty slots, and subtracts calendar days', () => {
  const { dispatch } = productionPlanning(fixture());
  // Dec 28 minus 50 days is Nov 8. Jan 1, 4 and 5 fall in November too. Jan 25 falls in December.
  assert.deepEqual(counts(at(dispatch, '2026-11')), { total: 6, srm: 0, srv: 1, towable: 5 });
  assert.deepEqual(counts(at(dispatch, '2026-12')), { total: 1, srm: 1, srv: 0, towable: 0 });
});

test('zero sea days retain the slot week rather than shifting by the default transit time', () => {
  const input = fixture();
  input.sources.seaDays = 0;
  const { dispatch } = productionPlanning(input);
  assert.deepEqual(counts(at(dispatch, '2026-12')), { total: 1, srm: 0, srv: 1, towable: 0 });
  assert.deepEqual(counts(at(dispatch, '2027-01')), { total: 6, srm: 1, srv: 0, towable: 5 });
});

test('Towable dispatch puts the remainder on the first weekdays and leaves zero-working-day units unallocated', () => {
  const input = fixture();
  input.sources.seaDays = 2;
  // Jan 1, 4 and 5 receive 2, 2 and 1 units. Only the first day shifts back into December.
  const { dispatch } = productionPlanning(input);
  assert.equal(at(dispatch, '2026-12').towable, 2);
  assert.equal(at(dispatch, '2027-01').towable, 3);
  const shutdown = fixture();
  shutdown.line.buildPlan.months[1].portalWorkingDays = 0;
  const plan = productionPlanning(shutdown);
  assert.equal(at(plan.au, '2027-01').days, 0);
  assert.equal(at(plan.au, '2027-01').towable, 5);
  assert.equal(plan.undated, 5);
  assert.equal(plan.dispatch.reduce((sum, m) => sum + m.towable, 0), 0);
});

test('the monthly summary exposes no individual customer, order, dealer or chassis details', () => {
  const row = { group: 'cn', model: 'SRC17', cnPlanMonth: '2027-01', chassis: 'SRC999888', customer: 'TEST_BUYER', dealer: 'TEST_YARD', orderId: 'TEST_ORDER' };
  const data = productionPlanning(fixture([row]));
  assert.equal(at(data.cn, '2027-01').total, 1);
  assert.doesNotMatch(JSON.stringify(data), /SRC999888|SRM999999|TEST_BUYER|TEST_YARD|TEST_ORDER/);
});

test('the production source shares model order, plan months and sea days with the planning report', async () => {
  const { createProductionLineSource } = await import('../lib/production-line.mjs');
  const year = () => Array.from({ length: 12 }, () => ({ models: [0, 0], workingDays: 15 }));
  const mhPlan2026 = year(), mhPlan2027 = year();
  mhPlan2027[0].models = [1, 2];
  const raw = {
    dispatchPlan: { 2026: { totalProduction: Array(12).fill(0) }, 2027: { totalProduction: Array(12).fill(8), seaDays: 0 } },
    mhPlan2026, mhPlan2027, mhModels: ['SRV19', 'SRM22'], motorhome: {},
  };
  const portal = { current: async () => ({ raw: {}, at: '2026-12-01', plan: { raw, key: 'example' } }) };
  const board = { DEFAULT_BOARD_SETTINGS: {}, boardVehiclesFromSources: () => [], buildProductionBoard: () => ({ rows: [] }), sortBoardRows: r => r };
  const motorhomeCode = {
    YEARS: [2027], readMotorhomeState: () => ({}),
    buildSchedule: year => ['SRV19', 'SRM22', 'SRM22'].map(model => ({ year, monthIndex: 0, date: new Date(year, 0, 4), model })),
  };
  const today = '2026-12-01';
  const sources = await createProductionLineSource({}, { portal, board, motorhomeCode }).current({ today });
  const report = productionPlanning({ line: { today, rows: [], buildPlan: sources.buildPlan }, sources });
  assert.equal(sources.campervanWeeks.slots[0].month, '2027-01');
  assert.equal(report.seaDays, 0);
  assert.deepEqual(counts(at(report.au, '2027-01')), { total: 8, srm: 2, srv: 1, towable: 5 });
  assert.equal(at(report.dispatch, '2027-01').total, 8);
  assert.equal(report.au.length, 14);
});

test('a missing or inconsistent AU plan cannot silently generate dispatch estimates', () => {
  const partial = fixture();
  partial.sources.missingMonths = ['2027-01'];
  assert.equal(at(productionPlanning(partial).au, '2027-01').unavailable, true);
  assert.deepEqual(productionPlanning(partial).dispatch, []);
  const invalid = fixture();
  invalid.line.buildPlan.months[1].total = 1;
  assert.equal(at(productionPlanning(invalid).au, '2027-01').unavailable, true);
  assert.deepEqual(productionPlanning(invalid).dispatch, []);
  const missing = fixture([{ chassis: 'SRC1', group: 'cn', cnPlanMonth: '2027-01' }]);
  missing.line.buildPlan = null;
  assert.deepEqual(productionPlanning(missing).au, []);
  assert.equal(at(productionPlanning(missing).cn, '2027-01').total, 1);
});
