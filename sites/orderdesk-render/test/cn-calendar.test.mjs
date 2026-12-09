import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { indexCnCalendar, loadCnCalendar, addWorkdays, deriveCnFinish, CN_FINISH_AFTER } from '../lib/cn-calendar.mjs';
import { buildProductionLine, loadRollingPlan, cnFinishKey, sortLineRows } from '../lib/production-line.mjs';

// A small factory calendar: Mon–Fri from 2027-01-25 to 2027-03-05, shut 02-05 … 02-17, plus one extra Saturday (02-27).
const cal = indexCnCalendar({ from: '2027-01-25', to: '2027-03-07', workdays: [
  '2027-01-25', '2027-01-26', '2027-01-27', '2027-01-28', '2027-01-29', '2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04',
  '2027-02-18', '2027-02-19', '2027-02-22', '2027-02-23', '2027-02-24', '2027-02-25', '2027-02-26', '2027-02-27',
  '2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05'] });

test('working days are counted after the start day, skipping weekends, holidays and factory stop days', () => {
  assert.equal(addWorkdays(cal, '2027-01-25', 1), '2027-01-26');
  assert.equal(addWorkdays(cal, '2027-01-29', 1), '2027-02-01', 'over a weekend');
  assert.equal(addWorkdays(cal, '2027-02-04', 1), '2027-02-18', 'over the Spring Festival stop');
  assert.equal(addWorkdays(cal, '2027-02-10', 1), '2027-02-18', 'a start on a day off counts from the next working day');
  assert.equal(addWorkdays(cal, '2027-02-26', 1), '2027-02-27', 'an extra Saturday is a working day');
  assert.equal(addWorkdays(cal, '2027-01-25', 10), '2027-02-19');
});
test('nothing is assumed outside the calendar', () => {
  assert.equal(addWorkdays(cal, '2027-01-22', 3), '', 'start before the calendar');
  assert.equal(addWorkdays(cal, '2027-03-04', 2), '', 'answer after the calendar');
  assert.equal(addWorkdays(cal, '2027-03-10', 1), '');
  for (const bad of ['', '2027-2-1', null, undefined]) assert.equal(addWorkdays(cal, bad, 1), '');
  assert.equal(addWorkdays(cal, '2027-01-25', 0), ''); assert.equal(addWorkdays(null, '2027-01-25', 1), '');
});

const p = extra => ({ chassis: 'X', model: 'SRC21', weldPlan: '', assemblyPlan: '', assemblyEndPlan: '', assemblyEndMonth: '', finishPlan: '', finishMonth: '', ...extra });
test('a car without a finish day in the sheets gets one from its plan start: assembly + 10 working days, else weld + 14', () => {
  assert.deepEqual(CN_FINISH_AFTER, { assembly: 10, weld: 14 });
  const rows = [
    p({ chassis: 'DAY', weldPlan: '2027-01-25', assemblyPlan: '2027-01-29', assemblyEndPlan: '2027-02-19', finishPlan: '2027-02-25' }),
    p({ chassis: 'END', assemblyPlan: '2027-01-25', assemblyEndPlan: '2027-02-02' }), // 总装计划下线 only: still a sheet day
    p({ chassis: 'MONTH', weldPlan: '2027-01-25', assemblyPlan: '2027-01-29', assemblyEndMonth: '2027-02' }),
    p({ chassis: 'LABEL', weldPlan: '2027-01-26', assemblyEndMonth: '2027-02' }), // counted in a month, no 总装 date
    p({ chassis: 'TAIL', weldPlan: '2027-02-01' }), // welded after every car that has an assembly date
    p({ chassis: 'NONE' }),
  ];
  const out = Object.fromEntries(deriveCnFinish(rows, cal).map(r => [r.chassis, r]));
  assert.equal(out.DAY.finishCalc, undefined); assert.equal(out.DAY, rows[0], 'a row with a sheet day is passed through untouched');
  assert.equal(out.END.finishCalc, undefined);
  assert.deepEqual(out.MONTH.finishCalc, { date: rows[0].finishPlan, from: 'assembly', start: '2027-01-29', days: 10 }, 'the same day the sheet gives the dated car');
  assert.deepEqual(out.LABEL.finishCalc, { date: '2027-02-26', from: 'weld', start: '2027-01-26', days: 14 });
  assert.deepEqual(out.TAIL.finishCalc, { date: '2027-03-03', from: 'weld', start: '2027-02-01', days: 14 });
  assert.equal(out.NONE.finishCalc, undefined);
  assert.equal(rows[2].finishCalc, undefined, 'input rows are not changed');
  assert.equal(deriveCnFinish(rows, null), rows, 'no calendar: the sheets as they are');
});
test('a car the sheet leaves without assembly dates while later cars have them is not on the rhythm', () => {
  const rows = [
    p({ chassis: 'A', weldPlan: '2027-01-27', assemblyPlan: '2027-02-02', assemblyEndMonth: '2027-02' }),
    p({ chassis: 'V1', model: 'SRV22.1', weldPlan: '2027-01-26' }), // dated cars are welded later than this one
    p({ chassis: 'V2', model: 'srv22.1 ', weldPlan: '2027-02-01' }), // same model at the end of the sheet: not worked out either
    p({ chassis: 'T', weldPlan: '2027-02-01' }),
    p({ chassis: 'OLD', weldPlan: '2027-01-20', assemblyEndMonth: '2027-02' }), // start before the calendar
    p({ chassis: 'FAR', assemblyPlan: '2027-03-01' }), // answer after the calendar
  ];
  const out = Object.fromEntries(deriveCnFinish(rows, cal).map(r => [r.chassis, r.finishCalc?.date || '']));
  assert.deepEqual(out, { A: '2027-02-27', V1: '', V2: '', T: '2027-03-03', OLD: '', FAR: '' });
});

test('产线 row: the worked-out day is extra (cnPlanCalc); the sheet values, the order and the sort key stay as they were', () => {
  const row = (id, group, extra = {}) => ({ id, chassis: id, group, cnPlanStart: '', cnPlanEnd: '2027-05-05', auPlanStart: '', auPlanEnd: '', locked: false, warnings: [], ...extra });
  const board = { rows: [row('A', 'rolling'), row('B', 'rolling'), row('C', 'rolling'), row('D', 'later')], completed: 0, averages: {} };
  const sheets = [p({ chassis: 'A', order: 1, months: ['2027-01#1'], weldPlan: '2027-01-25', assemblyPlan: '2027-01-29', assemblyEndMonth: '2027-02' }),
    p({ chassis: 'B', order: 2, months: ['2027-01#2'], finishPlan: '2027-02-19' }), p({ chassis: 'C', order: 3, months: ['2027-01#3'], finishMonth: '2027-02' })];
  const line = rows => buildProductionLine({ board, orders: {}, longtree: new Map(), prod: new Map(), portal: new Map(), today: '2027-01-20', settings: {},
    plan: { activeUntil: '2027-01-31', rows, byChassis: new Map(rows.map(r => [r.chassis, r])) } });
  const before = line(sheets), after = line(deriveCnFinish(sheets, cal));
  const by = Object.fromEntries(after.rows.map(r => [r.chassis, r]));
  assert.deepEqual(by.A.cnPlanCalc, { date: '2027-02-25', from: 'assembly', start: '2027-01-29', days: 10 });
  assert.equal(by.A.cnPlanEnd, ''); assert.equal(by.A.cnPlanMonth, '2027-02', 'what the sheet says is kept');
  assert.equal(by.B.cnPlanEnd, '2027-02-19'); assert.equal(by.B.cnPlanCalc, null);
  assert.equal(by.C.cnPlanCalc, null); assert.equal(by.C.cnPlanMonth, '2027-02');
  assert.equal(by.D.cnPlanCalc, null); assert.equal(by.D.cnPlanEnd, '', 'not in the plan sheets: nothing, never the Portal');
  assert.equal(cnFinishKey(by.A), '2027-02-32', 'the server sort key ignores the worked-out day');
  const strip = l => l.rows.map(({ cnPlanCalc, ...r }) => r);
  assert.deepEqual(strip(after), strip(before), 'every other field and the row order are unchanged');
  assert.deepEqual(sortLineRows(after.rows).map(r => r.chassis), sortLineRows(before.rows).map(r => r.chassis));
});

// ---- the real files ---------------------------------------------------------------------------------------------------
test('国内工厂 calendar file: consistent, and the months add up to the 目标工作日 it was built for', () => {
  const c = loadCnCalendar();
  assert.ok(c, 'data/cn-work-calendar.json loads');
  assert.deepEqual(c.list, c.workdays, 'working days are sorted and unique');
  assert.ok(c.list[0] >= c.from && c.list.at(-1) <= c.to);
  for (const d of Object.keys(c.extra)) assert.ok(c.days.has(d), `${d} (extra) is a working day`);
  for (const d of Object.keys(c.off)) assert.ok(!c.days.has(d), `${d} (off) is not a working day`);
  for (let t = Date.parse(`${c.from}T00:00:00Z`); t <= Date.parse(`${c.to}T00:00:00Z`); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10), weekend = [0, 6].includes(new Date(t).getUTCDay());
    if (weekend) assert.equal(c.days.has(d), d in c.extra, `${d}: a weekend day works only as an extra day`);
    else assert.ok(c.days.has(d) !== (d in c.off), `${d}: a weekday either works or has a reason in off`);
  }
  for (const [month, target] of Object.entries(c.targets)) assert.equal(c.list.filter(d => d.startsWith(month)).length, target, `${month} working days`);
  for (const holiday of ['2027-01-01', '2027-02-06', '2027-10-01']) assert.ok(!c.days.has(holiday));
});
test('the Longtree plan sheets follow weld +4 → assembly +6 → assembly end +4 → delivery on this calendar', () => {
  // The worked-out days rest on this. If it fails after a new month is added, Longtree has changed its rhythm (or the
  // calendar is not the one it works to): look at CN_FINISH_AFTER in lib/cn-calendar.mjs again.
  const c = loadCnCalendar(), { rows } = JSON.parse(readFileSync(new URL('../data/longtree-plan-2026-11-12.json', import.meta.url), 'utf8'));
  const at = new Map(c.list.map((d, i) => [d, i]));
  for (const [a, z, days] of [['weldPlan', 'assemblyPlan', 4], ['assemblyPlan', 'assemblyEndPlan', 6], ['assemblyEndPlan', 'finishPlan', 4]]) {
    const pairs = rows.filter(r => r[a] >= c.from && r[z] && r[z] <= c.to);
    const ok = pairs.filter(r => at.has(r[a]) && at.get(r[z]) - at.get(r[a]) === days).length;
    assert.ok(pairs.length >= 300, `${a} → ${z}: ${pairs.length} cars to check`);
    assert.ok(ok >= pairs.length * 0.98, `${a} → ${z}: ${ok} of ${pairs.length} cars are ${days} working days apart`);
  }
});
test('the loaded plan: a worked-out day only where the sheets have none, never on or before the start it comes from', () => {
  const plan = loadRollingPlan(), c = loadCnCalendar();
  const calc = plan.rows.filter(r => r.finishCalc);
  for (const r of calc) {
    assert.ok(!r.finishPlan && !r.assemblyEndPlan, `${r.chassis} has no sheet day`);
    assert.ok(c.days.has(r.finishCalc.date) && r.finishCalc.date > r.finishCalc.start, `${r.chassis} ${r.finishCalc.date}`);
    assert.equal(r.finishCalc.start, r.finishCalc.from === 'assembly' ? r.assemblyPlan : r.weldPlan);
  }
  assert.equal(loadRollingPlan(undefined, null).rows.filter(r => r.finishCalc).length, 0, 'without the calendar: the sheets as they are');
});
