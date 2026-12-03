import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planOrderlistSync, applyOrderlistSync, revertOrderlistSync, orderlistSyncWorkbook } from '../lib/orderlist-sync.mjs';
import { forecastResolver, reconcileSchedule } from '../lib/schedule.mjs';
const calendar = JSON.parse(readFileSync(new URL('./fixtures/calendar.json', import.meta.url)));
const f = forecastResolver(calendar);

// Rows 5000.. : A(au) B(done) empty C(cn) D(not on line) E(locked)
const START = 4998;
const make = () => {
  const rows = Array.from({ length: START + 6 }, () => ({ chassis: null, dealer: 'X' }));
  const put = (i, chassis, dealer) => { rows[START + i] = { chassis, dealer }; };
  put(0, 'SRC000005', 'Geelong'); put(1, 'SRC000002', 'Frankston'); put(2, null, 'Geelong'); put(3, 'SRC000003', 'ST James'); put(4, 'SRC000004', 'Traralgon'); put(5, 'SRC000001', 'Launceston');
  const o = (id, dealer, status = 'active') => ({ id, chassis: id, dealer, status, slotRow: null, forecastDate: null });
  const orders = { SRC000001: o('SRC000001', 'Launceston'), SRC000002: o('SRC000002', 'Frankston', 'completed'), SRC000003: o('SRC000003', 'ST James'), SRC000004: o('SRC000004', 'Traralgon'), SRC000005: o('SRC000005', 'Geelong') };
  rows.forEach((r, i) => { if (r.chassis) Object.assign(orders[r.chassis], { slotRow: i + 2, forecastDate: f(i + 2) }); });
  return { calendar, orders, events: {}, schedule: { rows, pending: [] } };
};
// Production line: E (au) first, then C (cn), then A (locked); B is on the line but completed; SRV is line-only.
const line = [{ chassis: 'SRC-000001', group: 'au' }, { chassis: 'SRC000003', group: 'cn' }, { chassis: 'SRC000002', group: 'transport' }, { chassis: 'SRC000005', group: 'locked' }, { chassis: 'SRV000009', group: 'locked', line: 'SRV' }, { chassis: 'SRC000004', group: 'dealership' }];

test('active line vehicles take their own rows again in line order; everything else stays', () => {
  const s0 = make(), plan = planOrderlistSync(s0, line);
  const at = c => plan.rows.find(r => r.chassis === c);
  assert.deepEqual(plan.rows.map(r => [r.chassis, r.from, r.to]), [['SRC000001', 5005, 5000], ['SRC000003', 5003, 5003], ['SRC000005', 5000, 5005]]);
  assert.equal(plan.summary.moved, 2); assert.equal(at('SRC000003').days, 0);
  assert.deepEqual(plan.lineOnly.map(r => [r.chassis, r.reason]), [['SRC000002', 'completed'], ['SRV000009', 'notInOrderdesk']]);
  assert.deepEqual(plan.stay.map(r => r.chassis), ['SRC000004'], 'dealership group is not part of the order');
  const s1 = applyOrderlistSync(s0, plan, { now: '2026-12-01T00:00:00.000Z' });
  const rows = s1.schedule.rows.slice(START);
  assert.deepEqual(rows.map(r => r.chassis), ['SRC000001', 'SRC000002', null, 'SRC000003', 'SRC000004', 'SRC000005']);
  assert.deepEqual(rows.map(r => r.dealer), ['Launceston', 'Frankston', 'Geelong', 'ST James', 'Traralgon', 'Geelong'], 'a vehicle keeps its dealer; empty slots stay');
  assert.equal(s1.orders.SRC000001.slotRow, 5000); assert.equal(s1.orders.SRC000001.forecastDate, f(5000)); assert.equal(s1.orders.SRC000005.forecastDate, f(5005));
  assert.equal(Object.values(s1.events).length, 2);
  assert.deepEqual(reconcileSchedule(s0, s1).schedule.rows, s1.schedule.rows, 'the save path leaves the new order alone');
  assert.equal(planOrderlistSync(s1, line).summary.moved, 0);
  const s2 = revertOrderlistSync(s1, { now: '2026-12-01T01:00:00.000Z' });
  assert.deepEqual(s2.schedule.rows, s0.schedule.rows); assert.equal(s2.orders.SRC000005.forecastDate, s0.orders.SRC000005.forecastDate);
  assert.throws(() => revertOrderlistSync(s2), /Nothing to undo/);
});

test('a stale plan is refused; undo is refused once a moved vehicle left its new row', () => {
  const s0 = make(), plan = planOrderlistSync(s0, line);
  const changed = { ...s0, schedule: { ...s0.schedule, rows: s0.schedule.rows.map(r => r.chassis === 'SRC000005' ? { ...r, chassis: null } : r) } };
  assert.throws(() => applyOrderlistSync(changed, plan), /preview again/);
  const s1 = applyOrderlistSync(s0, plan);
  s1.schedule.rows[START] = { chassis: null, dealer: 'Launceston' };
  assert.throws(() => revertOrderlistSync(s1), /不能整体撤回/);
});

test('difference analysis workbook has the four sheets', async () => {
  const ExcelJS = (await import('exceljs')).default, wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await orderlistSyncWorkbook(planOrderlistSync(make(), line), { generatedAt: '2026-12-01T00:00:00.000Z' }));
  assert.deepEqual(wb.worksheets.map(w => w.name), ['汇总', '排序明细', '产线有·Orderlist无', '保持原行']);
  assert.equal(wb.getWorksheet('排序明细').rowCount, 4);
});

test('订单池 / 处理中 / 后续排产 are not re-ordered: they keep their rows', () => {
  const s0 = make();
  const plan = planOrderlistSync(s0, [{ chassis: 'SRC000005', group: 'customers' }, { chassis: 'SRC000003', group: 'processing' }, { chassis: 'SRC000001', group: 'au' }]);
  assert.deepEqual(plan.rows.map(r => [r.chassis, r.from, r.to]), [['SRC000001', 5005, 5005]]);
  assert.equal(plan.summary.moved, 0);
  assert.deepEqual(plan.stay.filter(x => x.group).map(x => [x.chassis, x.group]), [['SRC000005', 'customers'], ['SRC000003', 'processing']]);
});

test('automatic overwrite (2026-12-03): same moves, events marked as bookkeeping; SRV / SRM stay out of the Orderlist', () => {
  const s0 = make(), plan = planOrderlistSync(s0, line);
  const manual = applyOrderlistSync(s0, plan, { now: '2026-12-03T00:00:00.000Z' }), auto = applyOrderlistSync(s0, plan, { now: '2026-12-03T00:00:00.000Z', by: '自动 · 按产线覆盖', migration: true });
  assert.deepEqual(auto.schedule.rows, manual.schedule.rows); assert.deepEqual(auto.orders, manual.orders);
  assert.ok(Object.values(auto.events).every(e => e.migration === true && e.scheduleAction === 'lineSync'));
  assert.ok(Object.values(manual.events).every(e => !('migration' in e)));
  assert.equal(auto.orderlistSync.last.by, '自动 · 按产线覆盖');
  assert.ok(!auto.schedule.rows.some(r => /^SR[VM]/.test(String(r.chassis || ''))));
  assert.equal(planOrderlistSync(auto, line).moves.length, 0, 'the next run finds nothing to move');
});
