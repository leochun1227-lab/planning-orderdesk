import test from 'node:test';
import assert from 'node:assert/strict';
import { longtreePlanCell, longtreeForecastCell, parseLongtree, longtreePlan, buildProductionLine, cnFinishKey, createProductionLineSource, LEGACY_PLAN_DAY } from '../lib/production-line.mjs';
import { indexCnCalendar } from '../lib/cn-calendar.mjs';

// Feishu cells as the bitable API returns them: a date lookup is [epoch ms] (Beijing midnight), a text lookup [{ text }].
const ms = day => [Date.parse(`${day}T00:00:00+08:00`)];
const txt = text => [{ text, type: 'text' }];
const rec = (seq, chassis, fields = {}) => ({ fields: { 序号: String(seq), 车架号: chassis, ...fields } });

test('a Longtree plan cell is a day or a month-only label; a day wins', () => {
  assert.deepEqual(longtreePlanCell(ms('2027-01-04')), { date: '2027-01-04', label: null });
  assert.deepEqual(longtreePlanCell(txt('2027-01-15 00:00')), { date: '2027-01-15', label: null });
  assert.deepEqual(longtreePlanCell(txt('总装2月计划')), { date: '', label: { year: 0, month: 2 } });
  assert.deepEqual(longtreePlanCell(txt(' 总装 12 月计划 ')).label, { year: 0, month: 12 });
  assert.deepEqual(longtreePlanCell(txt('2027年总装2月计划')).label, { year: 2027, month: 2 });
  assert.deepEqual(longtreePlanCell(txt('总装2028年1月计划')).label, { year: 2028, month: 1 });
  assert.deepEqual(longtreePlanCell(txt('总装十一月计划')).label, { year: 0, month: 11 });
  assert.deepEqual(longtreePlanCell(txt('总装二月计划')).label, { year: 0, month: 2 });
  assert.deepEqual(longtreePlanCell([{ text: '总装2月计划' }, { text: '2027-02-18 00:00' }]), { date: '2027-02-18', label: null });
  for (const other of [undefined, txt(''), txt('待定'), txt('总装13月计划'), txt('钣焊2月计划')]) assert.deepEqual(longtreePlanCell(other), { date: '', label: null });
});

test('Longtree records carry the plan fields; a month-only label gets its year from the 钣焊 plan day', () => {
  const m = parseLongtree([
    rec(10, 'SRC-266001', { 车型: txt('SRC21'), 钣焊计划上线日期: ms('2027-01-05'), 总装计划上线日期: txt('2027-01-11 00:00'), 总装计划入库日期: ms('2027-01-25') }),
    rec(11, 'SRC266002', { 钣焊计划上线日期: ms('2027-01-22'), 总装计划上线日期: txt('总装2月计划') }),
    rec(12, 'SRC266003', { 钣焊计划上线日期: ms('2027-12-20'), 总装计划上线日期: txt('总装1月计划'), 总装计划入库日期: txt('总装1月计划') }),
    rec(13, 'SRC266004', { 钣焊上线日期: ms('2026-11-11'), 总装计划上线日期: txt('总装3月计划') }), // no 钣焊 plan day: the month from `today` on
    rec(14, 'SRC266005', { 钣焊计划上线日期: txt('待定'), 总装计划入库日期: txt('待定') }),
  ], { today: '2026-12-10' });
  const a = m.get('SRC266001');
  assert.deepEqual([a.weldPlan, a.assemblyPlan, a.finishPlan, a.seq, a.model], ['2027-01-05', '2027-01-11', '2027-01-25', 10, 'SRC21']);
  assert.equal(a.assemblyPlanMonth, undefined);
  const b = m.get('SRC266002');
  assert.equal(b.assemblyPlan, undefined); assert.equal(b.assemblyPlanMonth, '2027-02'); assert.equal(b.finishPlan, undefined);
  assert.deepEqual(b.notes, {}, 'a plan label is not a note on the car');
  assert.equal(m.get('SRC266003').assemblyPlanMonth, '2028-01', 'January after a December 钣焊 plan is next year');
  assert.equal(m.get('SRC266003').finishPlanMonth, '2028-01');
  assert.equal(m.get('SRC266004').assemblyPlanMonth, '2027-03'); assert.equal(m.get('SRC266004').weldAt, '2026-11-11');
  const e = m.get('SRC266005');
  assert.equal(e.weldPlan, undefined); assert.equal(e.finishPlan, undefined); assert.deepEqual(e.notes, {});
});
test('Longtree plan fields: the later row (序号) wins, and a day replaces a month label', () => {
  const m = parseLongtree([
    rec(30, 'SRC266010', { 钣焊计划上线日期: ms('2027-01-12'), 总装计划上线日期: txt('2027-01-18 00:00') }),
    rec(20, 'SRC266010', { 钣焊计划上线日期: ms('2027-01-08'), 总装计划上线日期: txt('总装2月计划'), 总装计划入库日期: ms('2027-02-01') }),
    rec(40, 'SRC266011', { 钣焊计划上线日期: ms('2027-01-12'), 总装计划上线日期: txt('2027-01-18 00:00') }),
    rec(41, 'SRC266011', { 总装计划上线日期: txt('总装2月计划') }),
  ]);
  const a = m.get('SRC266010');
  assert.deepEqual([a.weldPlan, a.assemblyPlan, a.assemblyPlanMonth, a.finishPlan, a.seq], ['2027-01-12', '2027-01-18', undefined, '2027-02-01', 30]);
  const b = m.get('SRC266011');
  assert.deepEqual([b.weldPlan, b.assemblyPlan, b.assemblyPlanMonth], ['2027-01-12', undefined, '2027-02']);
});

// Mon–Fri from 2027-01-04, shut 02-05 … 02-17.
const cal = indexCnCalendar({ from: '2027-01-01', to: '2027-03-07', workdays: [
  '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15',
  '2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22', '2027-01-25', '2027-01-26', '2027-01-27', '2027-01-28', '2027-01-29',
  '2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-18', '2027-02-19', '2027-02-22', '2027-02-23', '2027-02-24', '2027-02-25', '2027-02-26',
  '2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05'] });
const lt = (chassis, extra = {}) => [chassis, { chassis, model: 'SRC21', notes: {}, ...extra }];

test('the plan is every car with a 钣焊计划上线 day, in the order 钣焊 → 总装 (day before month) → 入库 → 序号', () => {
  const longtree = new Map([
    lt('E', { seq: 5, weldPlan: '2027-01-22', assemblyPlanMonth: '2027-02' }),
    lt('D', { seq: 4, weldPlan: '2027-01-22', assemblyPlan: '2027-01-28' }),
    lt('C', { seq: 9, weldPlan: '2027-01-05', assemblyPlan: '2027-01-11', finishPlan: '2027-01-25' }),
    lt('B', { seq: 3, weldPlan: '2027-01-05', assemblyPlan: '2027-01-11', finishPlan: '2027-01-25' }),
    lt('A', { seq: 8, weldPlan: '2027-01-05', assemblyPlan: '2027-01-11', finishPlan: '2027-01-22' }),
    lt('X', { seq: 1, assemblyPlan: '2027-01-11', finishPlan: '2027-01-25' }), // no 钣焊计划上线: not in the plan
    lt('Y', { seq: 2, weldAt: '2026-12-01' }),
  ]);
  const plan = longtreePlan(longtree, cal);
  assert.equal(plan.source, 'longtree'); assert.equal(plan.loaded, true);
  assert.deepEqual(plan.rows.map(r => [r.order, r.chassis]), [[1, 'A'], [2, 'B'], [3, 'C'], [4, 'D'], [5, 'E']]);
  assert.ok(!plan.byChassis.has('X') && !plan.byChassis.has('Y'));
  const by = Object.fromEntries(plan.rows.map(r => [r.chassis, r]));
  assert.equal(by.A.finishCalc, undefined, 'a 总装计划入库 day is the plan: nothing is worked out');
  assert.deepEqual(by.D.finishCalc, { date: '2027-02-24', from: 'assembly', start: '2027-01-28', days: 10 }, '总装计划上线 + 10 working days, over the stop');
  assert.deepEqual(by.E.finishCalc, { date: '2027-02-24', from: 'weld', start: '2027-01-22', days: 14 }, 'only 「总装2月计划」: 钣焊计划上线 + 14 working days');
  assert.equal(by.E.assemblyPlanMonth, '2027-02'); assert.equal(by.E.finishMonth, '');
  for (const none of [new Map(), null, undefined]) {
    const empty = longtreePlan(none, cal);
    assert.deepEqual(empty.rows, []); assert.equal(empty.loaded, false, 'table not read yet');
  }
  assert.equal(longtreePlan(new Map([lt('Y', { weldAt: '2026-12-01' })]), cal).loaded, true, 'table read, no car has a plan day: an empty plan');
});

const row = (id, group, extra = {}) => ({ id, chassis: id, group, customer: 'Fixture Stock', signedAt: '2026-10-01', cnPlanStart: '2026-12-01', cnPlanEnd: '2026-12-20', auPlanStart: '2027-02-01', auPlanEnd: '2027-03-01', locked: false, warnings: [], ...extra });
const line = ({ rows, longtree, legacyPlan = null, today = '2026-12-10', plan = longtreePlan(longtree, cal) }) =>
  buildProductionLine({ board: { rows, completed: 0, averages: {} }, orders: {}, longtree, prod: new Map(), portal: new Map(), today, settings: {}, plan, legacyPlan });

test('a 钣焊计划上线 date puts a car that has not started on the locked line; every other car stays in the order pool', () => {
  const longtree = new Map([
    lt('LATE', { seq: 1, weldPlan: '2026-12-09', assemblyPlan: '2026-12-15', finishPlan: '2027-01-04' }), // plan day passed, not started
    lt('NEXT', { seq: 2, weldPlan: '2027-01-12', assemblyPlan: '2027-01-18' }),
    lt('FEB', { seq: 3, weldPlan: '2027-01-22', assemblyPlanMonth: '2027-02' }),
    lt('BUILT', { seq: 4, weldPlan: '2026-12-09', assemblyPlan: '2026-12-15', finishPlan: '2027-01-04', weldAt: '2026-11-11', assemblyAt: '2026-12-08' }), // already on the line
    lt('NOPLAN', { seq: 5 }),
  ]);
  const out = line({ longtree, rows: [row('FEB', 'later'), row('NEXT', 'rolling'), row('LATE', 'customers'), row('BUILT', 'rolling'), row('NOPLAN', 'locked', { locked: true }), row('UNKNOWN', 'rolling'), row('POOL', 'customers')] });
  const by = Object.fromEntries(out.rows.map(r => [r.chassis, r]));
  assert.deepEqual(out.rows.filter(r => r.group === 'locked').map(r => r.chassis), ['LATE', 'NEXT', 'FEB'], 'in the order of the 钣焊计划上线 date, whatever group the Portal had');
  assert.deepEqual([by.LATE.planOrder, by.NEXT.planOrder, by.FEB.planOrder], [1, 3, 4]);
  assert.deepEqual([by.NEXT.planWeld, by.NEXT.planAssembly, by.NEXT.planRef], ['2027-01-12', '2027-01-18', '']);
  assert.equal(by.FEB.planAssembly, '2027-02'); assert.equal(by.LATE.overdue, true);
  assert.equal(by.BUILT.group, 'cn', 'a car already on the Longtree line is China production, with or without a plan date');
  for (const id of ['NOPLAN', 'UNKNOWN', 'POOL']) assert.equal(by[id].group, 'customers', `${id} stays in the order pool`);
  assert.match(by.NOPLAN.issues.find(i => i.code === 'notInPlan').zh, /飞书没有钣焊计划上线日期/);
  assert.ok(by.UNKNOWN.issues.some(i => i.code === 'notInPlan')); assert.ok(!by.POOL.issues.some(i => i.code === 'notInPlan'), 'the Portal never had it scheduled: nothing to flag');
  // planned CN finish: 总装计划入库日期; worked out when Longtree has no day yet; nothing for a car without plan dates
  assert.deepEqual([by.LATE.cnPlanEnd, by.BUILT.cnPlanEnd, by.NEXT.cnPlanEnd, by.NOPLAN.cnPlanEnd], ['2027-01-04', '2027-01-04', '', '']);
  assert.equal(by.NEXT.cnPlanCalc.date, '2027-02-01'); assert.equal(by.FEB.cnPlanCalc.from, 'weld'); assert.equal(by.NOPLAN.cnPlanCalc, null);
  assert.equal(out.plan.source, 'longtree'); assert.equal(out.plan.count, 4);
});

test('an empty plan: nobody is locked; while the Longtree table has not been read, nothing is flagged', () => {
  const rows = [row('A', 'locked', { locked: true }), row('B', 'rolling')];
  const read = line({ longtree: new Map([lt('A', { weldAt: '2027-05-01' })]), rows });
  assert.deepEqual(read.rows.map(r => r.group), ['customers', 'customers']);
  assert.equal(read.rows.filter(r => r.issues.some(i => i.code === 'notInPlan')).length, 2);
  const unread = line({ longtree: new Map(), rows });
  assert.deepEqual(unread.rows.map(r => r.group), ['customers', 'customers']);
  assert.equal(unread.rows.filter(r => r.issues.some(i => i.code === 'notInPlan')).length, 0);
});

test('the old plan workbook only still gives the planned finish of cars that were being built when Feishu took over', () => {
  const sheet = (chassis, extra) => [chassis, { chassis, order: 1, months: ['2026-12#1'], weldPlan: '2026-11-20', finishPlan: '2026-12-08', ...extra }];
  const legacyPlan = { activeUntil: '2027-01-31', rows: [], byChassis: new Map([sheet('OLD'), sheet('BOTH'), sheet('LATER', { finishPlan: '2027-01-21' }), sheet('NEVER', { finishPlan: '2027-01-21' }), sheet('DONE')]) };
  const longtree = new Map([
    lt('OLD', { weldAt: '2026-11-18', assemblyAt: '2026-12-03' }), // on the line before the switch, no plan dates in Feishu
    lt('BOTH', { weldAt: '2026-11-18', weldPlan: '2026-12-09', assemblyPlan: '2026-12-15', finishPlan: '2027-01-04' }), // Feishu has a plan: Feishu wins
    lt('LATER', { weldAt: '2026-12-21' }), // starts after the switch without plan dates in Feishu
    lt('NEVER', {}), // in the workbook, not started, no 钣焊计划上线 date: back in the order pool
    lt('DONE', { weldAt: '2026-11-10', finishedAt: '2026-12-09' }),
  ]);
  assert.equal(LEGACY_PLAN_DAY, '2026-12-10');
  const rows = ['OLD', 'BOTH', 'LATER', 'NEVER', 'DONE'].map(id => row(id, 'rolling'));
  const by = Object.fromEntries(line({ longtree, rows, legacyPlan, today: '2026-12-22' }).rows.map(r => [r.chassis, r]));
  assert.deepEqual([by.OLD.group, by.OLD.cnPlanEnd], ['cn', '2026-12-08']);
  assert.deepEqual([by.BOTH.group, by.BOTH.cnPlanEnd], ['cn', '2027-01-04']);
  assert.deepEqual([by.LATER.group, by.LATER.cnPlanEnd, by.LATER.cnPlanCalc], ['cn', '', null]);
  assert.deepEqual([by.NEVER.group, by.NEVER.cnPlanEnd, by.NEVER.planOrder], ['customers', '', null], 'the workbook never decides the locked line');
  assert.deepEqual([by.DONE.cnEnd, by.DONE.cnEndActual, by.DONE.cnPlanEnd], ['2026-12-09', true, '2026-12-08']);
  const without = Object.fromEntries(line({ longtree, rows, today: '2026-12-22' }).rows.map(r => [r.chassis, r]));
  assert.equal(without.OLD.cnPlanEnd, '', 'without the snapshot: only what Feishu says');
});

// ---- Longtree's hand-typed expected finish (the 预计发布 column) ------------------------------------------------------------
test('a hand-typed day is read in the forms people type; anything that is not a real day stays a note', () => {
  const today = '2026-12-11', day = v => longtreeForecastCell(v, today);
  for (const v of [ms('2027-01-20'), ms('2027-01-20')[0], txt('2027-01-20 00:00'), txt('2027-01-20'), txt('2027/1/20'), txt('2027.1.20'), txt('20270120'), 20270120, [20270120],
    txt('2027年1月20日'), txt(' 2027 年 1 月 20 号 '), '2027-01-20', txt('待定; 2027-01-20')]) assert.deepEqual(day(v), { date: '2027-01-20', note: '' }, JSON.stringify(v));
  // no year: the first such day from 90 days before today on
  for (const v of ['1月20日', '1月20', '1/20', '1.20', '01-20', '1 月 20 日']) assert.equal(day(txt(v)).date, '2027-01-20', v);
  assert.equal(day(txt('12月5日')).date, '2026-12-05', 'a few days ago: still this year (overdue)');
  assert.equal(day(txt('9月12日')).date, '2026-09-12', '90 days back is the limit');
  assert.equal(day(txt('9月11日')).date, '2027-09-11', 'further back than that: next year');
  assert.equal(day(txt('2月29日')).date, '', '2027 has no 02-29, and the last one is too long ago');
  assert.equal(longtreeForecastCell(txt('2月29日'), '2028-01-10').date, '2028-02-29');
  for (const [v, note] of [[txt('待定'), '待定'], [txt('2月'), '2月'], [txt('总装2月计划'), '总装2月计划'], [txt('2027-02-30'), '2027-02-30'], [txt('13/45'), '13/45'], [1.2, '1.2'], [45000, '45000']])
    assert.deepEqual(day(v), { date: '', note }, JSON.stringify(v));
  for (const v of [undefined, null, '', txt(''), []]) assert.deepEqual(day(v), { date: '', note: '' });
});
test('Longtree records: the hand-typed day comes from the column whose name contains 预计发布, or from the one that is named', () => {
  const m = parseLongtree([
    rec(1, 'SRC266101', { 钣焊计划上线日期: ms('2027-01-22'), 总装计划上线日期: txt('总装2月计划'), 预计发布日期: Date.parse('2027-02-20T00:00:00+08:00') }),
    rec(2, 'SRC266102', { 预计发布备注: txt('等底盘'), 预计发布: txt('2027-03-02') }), // the shortest column name is asked first
    rec(3, 'SRC266103', { 预计发布备注: txt('3月5日'), 预计发布: txt('待定') }), // … and the next one when it has no day
    rec(4, 'SRC266104', { 预计发布日期: txt('待定') }),
    rec(5, 'SRC266105', { 预计入库: ms('2027-01-30'), 总装计划入库日期: ms('2027-01-25') }),
    rec(6, 'SRC266106', { 预计发布日期: ms('2027-01-15') }), rec(7, 'SRC266106', { 预计发布日期: ms('2027-01-19') }), // the later row wins
  ], { today: '2026-12-11' });
  const got = id => [m.get(id).finishForecast, m.get(id).forecastField, m.get(id).notes.finishForecast];
  assert.deepEqual(got('SRC266101'), ['2027-02-20', '预计发布日期', undefined]);
  assert.deepEqual([m.get('SRC266101').weldPlan, m.get('SRC266101').assemblyPlanMonth], ['2027-01-22', '2027-02'], 'the plan fields are read as before');
  assert.deepEqual(got('SRC266102'), ['2027-03-02', '预计发布', undefined]);
  assert.deepEqual(got('SRC266103'), ['2027-03-05', '预计发布备注', undefined]);
  assert.deepEqual(got('SRC266104'), [undefined, undefined, '预计发布日期：待定'], 'no day: nothing to put first, the text is kept as a note');
  assert.deepEqual(got('SRC266105'), [undefined, undefined, undefined], 'a column with another name is not guessed');
  assert.deepEqual(got('SRC266106'), ['2027-01-19', '预计发布日期', undefined]);
  // LONGTREE_FORECAST_FIELD names the column: only that one is read
  const named = parseLongtree([rec(5, 'SRC266105', { 预计入库: ms('2027-01-30'), 预计发布日期: ms('2027-02-20') })], { today: '2026-12-11', forecastField: ' 预计入库 ' }).get('SRC266105');
  assert.deepEqual([named.finishForecast, named.forecastField], ['2027-01-30', '预计入库']);
});
test('a hand-typed day goes before the plan day and the worked-out day of a car not finished yet, and orders 国内生产', () => {
  const longtree = new Map([
    lt('PLAN', { seq: 1, weldPlan: '2026-12-09', assemblyPlan: '2026-12-15', finishPlan: '2027-01-04', weldAt: '2026-11-11', finishForecast: '2027-01-12', forecastField: '预计发布日期' }),
    lt('SOON', { seq: 2, weldPlan: '2026-12-09', assemblyPlan: '2026-12-15', finishPlan: '2027-01-06', weldAt: '2026-11-12' }),
    lt('CALC', { seq: 3, weldPlan: '2027-01-22', assemblyPlanMonth: '2027-02', finishForecast: '2027-03-10', forecastField: '预计发布日期' }),
    lt('NEXT', { seq: 4, weldPlan: '2027-01-25', assemblyPlanMonth: '2027-02' }),
    lt('POOL', { seq: 5, finishForecast: '2027-04-01', forecastField: '预计发布日期' }), // no 钣焊计划上线 date: the day is shown, the car stays in the pool
    lt('DONE', { seq: 6, weldAt: '2026-11-01', finishedAt: '2026-12-08', finishPlan: '2026-12-07', finishForecast: '2026-12-09', forecastField: '预计发布日期' }),
  ]);
  const out = line({ longtree, rows: ['NEXT', 'CALC', 'POOL', 'SOON', 'PLAN', 'DONE'].map(id => row(id, 'rolling')) });
  const by = Object.fromEntries(out.rows.map(r => [r.chassis, r]));
  assert.deepEqual(by.PLAN.cnForecast, { date: '2027-01-12', field: '预计发布日期' });
  assert.deepEqual([by.PLAN.cnPlanEnd, by.PLAN.cnPlanCalc], ['2027-01-04', null], 'what it replaces is still there');
  assert.deepEqual([by.CALC.cnForecast.date, by.CALC.cnPlanEnd, by.CALC.cnPlanMonth, by.CALC.cnPlanCalc.date], ['2027-03-10', '', '', '2027-02-24']);
  assert.deepEqual([by.SOON.cnForecast, by.NEXT.cnForecast], [null, null], 'nothing typed: our own figures as before');
  assert.deepEqual([by.POOL.group, by.POOL.cnForecast.date, by.POOL.planOrder], ['customers', '2027-04-01', null]);
  assert.deepEqual([by.DONE.cnEnd, by.DONE.cnEndActual, by.DONE.cnForecast], ['2026-12-08', true, null], 'finished: the actual day, the typed one is dropped');
  assert.deepEqual([cnFinishKey(by.PLAN), cnFinishKey(by.SOON), cnFinishKey(by.CALC), cnFinishKey(by.NEXT), cnFinishKey(by.DONE)], ['2027-01-12', '2027-01-06', '2027-03-10', '', '2026-12-08']);
  assert.deepEqual(out.rows.filter(r => r.group === 'cn').map(r => r.chassis), ['DONE', 'SOON', 'PLAN'], '国内生产 follows the typed day: 01-12 now comes after 01-06 (the finished car first, as always)');
  assert.deepEqual(out.rows.filter(r => r.group === 'locked').map(r => r.chassis), ['CALC', 'NEXT'], 'the locked line keeps the order of the 钣焊计划上线 dates');
  assert.deepEqual(out.cnForecast, { field: '预计发布日期', count: 3 });
  const none = line({ longtree: new Map([lt('PLAN', { seq: 1, weldPlan: '2026-12-09', finishPlan: '2027-01-04' })]), rows: [row('PLAN', 'rolling')] });
  assert.deepEqual(none.cnForecast, { field: '', count: 0 }); assert.equal(none.rows[0].cnForecast, null);
});
test('the site reads the Feishu table with the column named in LONGTREE_FORECAST_FIELD', async () => {
  const records = [rec(1, 'SRC266201', { 预计入库: ms('2027-01-30'), 预计发布日期: ms('2027-02-20') })];
  const fetcher = async url => {
    const path = new URL(url).pathname, data = path.endsWith('/tenant_access_token/internal') ? { tenant_access_token: 't' }
      : path.endsWith('/get_node') ? { data: { node: { obj_token: 'app' } } } : path.endsWith('/tables') ? { data: { items: [{ table_id: 'tbl' }] } }
        : path.endsWith('/records') ? { data: { items: records, has_more: false } } : null;
    return { ok: Boolean(data), status: data ? 200 : 404, json: async () => ({ code: data ? 0 : 404, ...data }) };
  };
  const board = Promise.resolve({ DEFAULT_BOARD_SETTINGS: {}, boardVehiclesFromSources: () => [], sortBoardRows: r => r, buildProductionBoard: () => ({ rows: [], completed: 0, averages: {} }) });
  const portal = { async current() { return { at: '2026-12-11T00:00:00Z', raw: { datetrack: {}, pgi: {} }, error: '' }; } };
  const read = async env => (await createProductionLineSource({ LONGTREE_APP_ID: 'id', LONGTREE_APP_SECRET: 'secret', ...env }, { fetcher, portal, board }).current({ today: '2026-12-11' })).longtree.get('SRC266201');
  assert.deepEqual([(await read({})).finishForecast, (await read({})).forecastField], ['2027-02-20', '预计发布日期'], 'not set: the column whose name contains 预计发布');
  const named = await read({ LONGTREE_FORECAST_FIELD: '预计入库' });
  assert.deepEqual([named.finishForecast, named.forecastField], ['2027-01-30', '预计入库']);
});

test('API: 产线 takes the locked line from the Longtree (Feishu) plan dates, not from the plan workbook', async () => {
  const { createApp } = await import('../server/app.mjs');
  const { createStore } = await import('../server/store.mjs');
  const { createMemoryFirebase } = await import('../server/firebase.mjs');
  const { loadRollingPlan } = await import('../lib/production-line.mjs');
  const { fixture, row: boardRow } = await import('./helpers/rolling-fixture.mjs');
  // a car of the old workbook without plan dates in Feishu, and a car the workbook never had but Feishu plans
  const inWorkbook = loadRollingPlan().rows.at(-1).chassis;
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: [boardRow(inWorkbook, { group: 'rolling', signedAt: '2026-10-01' }), boardRow('SRC777001', { group: 'customers', signedAt: '2026-10-01' })] });
  f.sources.longtree.set(inWorkbook, { chassis: inWorkbook, notes: {} });
  f.sources.longtree.set('SRC777001', { chassis: 'SRC777001', notes: {}, seq: 1, weldPlan: '2027-01-27', assemblyPlanMonth: '2027-02' });
  const store = createStore(createMemoryFirebase()); await store.writeState({ orders: {}, events: {}, imports: {}, meta: {}, refs: {} }, '0');
  const app = createApp({ store, auth: { user: () => ({ name: 'Planner' }) }, env: {}, productionSource: { current: async () => f.sources } });
  const res = await app.request('/api/production-line'); assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json(), by = Object.fromEntries(body.rows.map(r => [r.chassis, r]));
  assert.equal(body.plan.source, 'longtree'); assert.equal(body.plan.count, 1);
  assert.deepEqual([by.SRC777001.group, by.SRC777001.planOrder, by.SRC777001.planWeld, by.SRC777001.planAssembly], ['locked', 1, '2027-01-27', '2027-02']);
  assert.equal(by.SRC777001.cnPlanCalc.from, 'weld');
  assert.notEqual(by[inWorkbook].group, 'locked'); assert.equal(by[inWorkbook].cnPlanEnd, ''); assert.equal(by[inWorkbook].cnPlanCalc, null);
});

test('API safety net: no 钣焊计划上线 date read from Feishu at all → the workbook plan stays in force while it is active', async () => {
  const { createApp } = await import('../server/app.mjs');
  const { createStore } = await import('../server/store.mjs');
  const { createMemoryFirebase } = await import('../server/firebase.mjs');
  const { loadRollingPlan } = await import('../lib/production-line.mjs');
  const { fixture, row: boardRow } = await import('./helpers/rolling-fixture.mjs');
  const workbook = loadRollingPlan(), inWorkbook = workbook.rows.at(-1).chassis;
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: [boardRow(inWorkbook, { group: 'rolling', signedAt: '2026-10-01' })] });
  f.sources.longtree.set(inWorkbook, { chassis: inWorkbook, notes: {} }); // Longtree read, but no plan field on any car
  const store = createStore(createMemoryFirebase()); await store.writeState({ orders: {}, events: {}, imports: {}, meta: {}, refs: {} }, '0');
  const app = createApp({ store, auth: { user: () => ({ name: 'Planner' }) }, env: {}, productionSource: { current: async () => f.sources } });
  const body = await (await app.request('/api/production-line')).json(), car = body.rows.find(r => r.chassis === inWorkbook);
  // the snapshot runs out after 2027-01-31 (the server's day is the Sydney day)
  const stillActive = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date()) <= workbook.activeUntil;
  assert.equal(body.plan.source, stillActive ? 'workbook' : 'longtree'); assert.equal(body.plan.fallback, stillActive);
  assert.equal(car.group === 'locked', stillActive);
});
