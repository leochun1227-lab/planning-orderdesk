import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBalancedRolling, rollingCustomerPercent, weekOf } from '../lib/balanced-rolling.mjs';
import { buildProductionLine } from '../lib/production-line.mjs';
import { buildStockForecast } from '../lib/stock-forecast.mjs';
import { recommendPoolStock, stockInputFingerprint, saveStockOpinion } from '../lib/stock-rolling.mjs';
import { confirmStockAdjustments } from '../lib/stock-plan-confirmation.mjs';
import { buildRollingReport } from '../lib/rolling-report.mjs';
import { today, plus, row, fixture, requested } from './helpers/rolling-fixture.mjs';

function refresh(f) {
  f.input.fingerprint = stockInputFingerprint({ line: f.line, dealers: f.dealers, capacity: f.capacity, settings: f.sources.settings });
  f.input.plan = saveStockOpinion({ report: buildStockForecast({ dealers: f.dealers, rows: f.line.rows, today }), fingerprint: f.input.fingerprint, actor: 'Test' });
  f.input.plan.confirmation = confirmStockAdjustments({ plan: f.input.plan, fingerprint: f.input.fingerprint, actor: 'Test' });
  return f;
}
test('all signed customers remain pooled without consuming capacity until explicitly selected', () => {
  const f = fixture(); assert.equal(f.line.counts.rolling, 0);
  assert.equal(f.line.rows.filter(r => r.group === 'customers' && r.customer.startsWith('Customer')).length, 40);
  assert.ok(f.line.rows.filter(r => r.group === 'customers').every(r => !r.auForecast));
  const p = buildBalancedRolling({ ...f.input, quantity: 20 });
  const applied = buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule });
  assert.equal(applied.counts.rolling, 20);
  assert.equal(applied.rows.filter(r => r.group === 'customers' && r.waitingRolling).length, 40 - p.customerCount);
});
test('settable weekly mix is spread across weeks with cumulative whole-unit rounding', () => {
  for (const percent of [0, 25, 35, 50, 100]) {
    const f = fixture({ customerCount: 100, stockCount: 160 });
    const p = buildBalancedRolling({ ...f.input, quantity: 80, customerPercent: percent });
    assert.equal(p.scheduled, 80); assert.equal(p.customerCount, Math.round(80 * percent / 100));
    assert.equal(p.customerPercent, percent); assert.equal(p.weeks.length, 4);
    for (const w of p.weeks) { assert.ok(Math.abs(w.customer - w.target * percent / 100) < 1.00001); assert.equal(w.ratioMet, true); }
    assert.equal(p.quantityMet, true); assert.equal(p.actualGap, 0);
  }
  for (const v of ['', null, -1, 101, Infinity, 'no']) assert.throws(() => rollingCustomerPercent(v));
});
test('quantity wins over mix: use ready signed customers when safe real Stock is insufficient', () => {
  const f = fixture({ stockCount: 3 }), p = buildBalancedRolling({ ...f.input, quantity: 20, customerPercent: 35 });
  assert.equal(p.scheduled, 20); assert.equal(p.stockCount, 3); assert.equal(p.customerCount, 17); assert.equal(p.newOrders, 0);
  assert.ok(p.weeks.some(w => !w.ratioMet));
  const over = fixture({ overstock: true }), q = buildBalancedRolling({ ...over.input, quantity: 20 });
  assert.equal(q.customerCount, 7); assert.equal(q.stockCount, 13); assert.equal(q.scheduled, 20);
});
test('customer receipt date is FIFO; later request dates gate AU finish without losing earlier signatures', () => {
  // Request dates: the Orderdesk orders' (never the Dealer Portal schedule's). Text that is not a date has no source any
  // more; the planning step still holds a row carrying it.
  const f = fixture({ customerCount: 0, stockCount: 60, extraRows: [
    row('SRCFIFO1', { customer: 'Old', signedAt: plus(today, -25) }),
    row('SRCFIFO2', { customer: 'Second', signedAt: plus(today, -20) }),
    row('SRCFIFO3', { customer: 'Third', signedAt: plus(today, -10) }),
    row('SRCUNSIGNED', { customer: 'Unsigned', signedAt: '' }),
    row('SRCBADDATE', { customer: 'Bad date', signedAt: today }),
  ], orders: { SRCFIFO1: requested('SRCFIFO1', plus(today, 128)), SRCFIFO2: requested('SRCFIFO2', plus(today, 111)), SRCFIFO3: requested('SRCFIFO3', plus(today, 111)) },
    amendLine: line => { line.rows.find(r => r.chassis === 'SRCBADDATE').requestDate = '(fixed in August)'; } });
  assert.deepEqual(['SRCFIFO1', 'SRCFIFO2', 'SRCFIFO3'].map(c => f.line.rows.find(r => r.chassis === c).requestDate), [plus(today, 128), plus(today, 111), plus(today, 111)]);
  const p = buildBalancedRolling({ ...f.input, quantity: 60, customerPercent: 100 });
  assert.equal(p.customerCount, 3);
  assert.equal(p.stockCount, 57);
  assert.ok(p.schedule.filter(a => a.kind === 'customer').every(a => a.requestDate <= a.auEnd));
  assert.ok(p.customerHolds.some(h => h.chassis === 'SRCUNSIGNED' && h.reason === 'unsigned'));
  assert.ok(p.customerHolds.some(h => h.chassis === 'SRCBADDATE' && h.reason === 'deliveryDate'));
  const same = fixture({ customerCount: 0, stockCount: 0, extraRows: [
    row('SRCNEW', { customer: 'New', signedAt: plus(today, -1) }), row('SRCOLD', { customer: 'Old', signedAt: plus(today, -20) }), row('SRCMID', { customer: 'Middle', signedAt: plus(today, -10) })] });
  const q = buildBalancedRolling({ ...same.input, quantity: 2, customerPercent: 100 });
  assert.deepEqual(q.schedule.map(a => a.chassis).sort(), ['SRCMID', 'SRCOLD']);
});
test('Stock priority serves own first, then JV then independent; lowest stock / ideal within group wins', () => {
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: [row('SRCOWN', { dealer: 'Geelong' }), row('SRCJV', { dealer: 'Bundaberg' }), row('SRCIND', { dealer: 'ABCO' })] });
  const p = buildBalancedRolling({ ...f.input, quantity: 3, customerPercent: 0 });
  assert.deepEqual(p.stockResult.items.map(a => a.group), ['own', 'jv', 'independent']);
  const even = fixture({ customerCount: 0, stockCount: 0, extraRows: [row('SRCLOW', { dealer: 'Geelong' }), row('SRCHIGH', { dealer: 'Frankston' })] });
  even.dealers.find(d => d.slug === 'geelong').yard.stock = 0;
  even.dealers.find(d => d.slug === 'frankston').yard.stock = 5;
  for (const d of even.dealers) if (!['frankston', 'geelong'].includes(d.slug)) d.yard.stock = 100; refresh(even);
  const q = buildBalancedRolling({ ...even.input, quantity: 1, customerPercent: 0 });
  assert.equal(q.schedule[0].dealer, 'Geelong');
});
test('full-quantity group coverage is weighted and zero handover denominators remain N/A', () => {
  const f = fixture({ customerCount: 10, stockCount: 20 }), p = buildBalancedRolling({ ...f.input, quantity: 20 });
  assert.equal(p.scheduled, 20); assert.equal(p.newOrders, 0); assert.equal(p.quantityMet, true); assert.equal(p.actualGap, 0);
  assert.equal(p.report.models.reduce((n, r) => n + r.totalActual, 0), p.scheduled);
  assert.equal(p.report.ranges.reduce((n, r) => n + r.newOrders, 0), 0);
  assert.ok(p.report.groups.every(g => g.stockMonths === null));
  const own = p.report.groups.find(g => g.group === 'own'), list = p.report.dealers.filter(d => d.group === 'own' && d.actual != null);
  assert.equal(own.actualIdeal, list.reduce((n, d) => n + d.actual, 0) / list.reduce((n, d) => n + d.ideal, 0));
  assert.equal(own.plannedIdeal, own.actualIdeal);
});

test('physical customers, cancelled orders and duplicate chassis cannot fill quantity', () => {
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: [row('SRCPHYSICAL', { customer: 'Physical' }), row('SRCGONE', { customer: 'Gone' }), row('SRCDUP', { customer: 'Dup' }), row('SRCDUP', { customer: 'Dup' })],
    orders: { SRCGONE: { chassis: 'SRCGONE', status: 'cancelled' } } });
  f.dealers[0].vehicles.push({ chassis: 'SRCPHYSICAL', where: 'yard', category: 'customer' }); refresh(f);
  assert.throws(() => buildBalancedRolling({ ...f.input, quantity: 5, customerPercent: 100 }), /Cannot save an incomplete/);
});
test('future-only customers cannot move the entire rolling window past empty earlier capacity', () => {
  const ready = plus(today, 180), f = fixture({ stockCount: 0, customerCount: 0, weeks: 16, extraRows: [row('SRCLATER', { customer: 'Later' })], orders: { SRCLATER: requested('SRCLATER', ready) } });
  assert.throws(() => buildBalancedRolling({ ...f.input, quantity: 1, customerPercent: 100 }), /连续产能窗口/);
});

test('pending inbound does not veto a whole dealer: the 83-customer scenario fills 180 real slots', () => {
  const f = fixture({ customerCount: 83, stockCount: 140, weeks: 12 });
  for (const group of ['own', 'jv', 'independent']) for (const d of f.input.plan.report[group].dealers) {
    f.input.plan.report[group].actions.push({ chassis: `PENDING-${d.slug}`, from: d.slug, model: 'SRC21', group: 'cn', action: 'pending', reason: 'date' });
  }
  f.input.plan.confirmation = confirmStockAdjustments({ plan: f.input.plan, fingerprint: f.input.fingerprint, actor: 'Test' });
  const legacy = recommendPoolStock(f.input); assert.equal(legacy.items.length, 0);
  const p = buildBalancedRolling({ ...f.input, quantity: 180, customerPercent: 35 });
  assert.equal(p.scheduled, 180); assert.equal(p.customerCount, 63); assert.equal(p.stockCount, 117); assert.equal(p.newOrders, 0);
  assert.equal(new Set(p.schedule.map(a => a.chassis)).size, 180);
  assert.ok(p.report.uncertainIncoming > 0); assert.ok(p.report.dealers.some(d => d.uncertainIncoming > 0 && d.before > 0));
  const applied = buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule, rollingSize: 180 });
  assert.equal(applied.counts.rolling, 180); assert.ok(p.weeks.every(w => w.ratioMet));
});

test('automatic selection never changes a pool order dealer or invents additional reallocations', () => {
  const f = fixture({ stockCount: 0, customerCount: 0, weeks: 12, extraRows: Array.from({ length: 180 }, (_, i) => row(`SRCOWN${i}`, { model: 'SRC21', dealer: 'Frankston' })) });
  const original = structuredClone(f.sources.board.rows), p = buildBalancedRolling({ ...f.input, quantity: 180, customerPercent: 0 });
  assert.equal(p.scheduled, 180); assert.equal(p.report.reallocationCount, 0);
  assert.ok(p.schedule.every(a => a.dealer === 'Frankston'));
  assert.ok(p.report.coverExceptions.some(d => d.name === 'Frankston'));
  const applied = buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule });
  assert.equal(applied.counts.rolling, 180); assert.ok(applied.rows.filter(r => r.group === 'rolling').every(r => r.dealer === 'Frankston'));
  assert.deepEqual(f.sources.board.rows, original);
  const jv = fixture({ customerCount: 0, stockCount: 0, extraRows: [row('SRCJVOWN', { dealer: 'Bundaberg' })] });
  const forged = [{ chassis: 'SRCJVOWN', model: 'SRC21', dealer: 'Geelong', originalDealer: 'Bundaberg', fullTarget: true, reallocated: true, auEnd: plus(today, 120) }];
  assert.equal(buildProductionLine({ ...jv.sources, today, orders: {}, rollingSchedule: forged }).counts.rolling, 0);
});

test('nonrecommended models are a fallback cost, while unsigned and actual production still cannot fill slots', () => {
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: [row('SRCOLD', { model: 'SRC20' }), row('SRCNEW', { model: 'SRC21' })] });
  const p = buildBalancedRolling({ ...f.input, quantity: 2, customerPercent: 0 });
  assert.equal(p.stockCount, 2); assert.equal(p.report.nonRecommendedCount, 1);
  assert.equal(buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule }).counts.rolling, 2);
});

test('St James is not preferred solely for faster handovers when both dealers already exceed cover and have equal projected Ideal ratios', () => {
  const f = fixture({ customerCount: 0, stockCount: 0, extraRows: Array.from({ length: 80 }, (_,i) => row(`SRCFAIR${i}`, { dealer: i < 40 ? 'Frankston' : 'ST James', model: 'SRC21' })) });
  const days = [...f.capacity].filter(([d]) => d >= plus(today,110)).flatMap(([d,c]) => Array(c.towable).fill(d)).sort().slice(0,40);
  const common = plus(days.at(-1),23);
  let fractions = 0;
  for (let d = today; d <= common; d = plus(d,1)) fractions += 1 / new Date(Date.UTC(Number(d.slice(0,4)),Number(d.slice(5,7)),0)).getUTCDate();
  for (const d of f.dealers) if (['frankston','st-james'].includes(d.slug)) {
    d.handover.avgStock = d.slug === 'st-james' ? 20 : 2;
    d.yard.stock = d.target * 1.5 + d.handover.avgStock * fractions;
  }
  refresh(f);
  const p = buildBalancedRolling({ ...f.input, quantity: 40, customerPercent: 0, maxStockMonths: 3 });
  const frankston = p.report.dealers.find(d => d.slug === 'frankston'), stjames = p.report.dealers.find(d => d.slug === 'st-james');
  assert.equal(p.report.asOf,common); assert.equal(p.scheduled,40);
  assert.ok(frankston.stock >= 16); assert.ok(stjames.stock <= 24, 'a higher handover denominator must not capture the entire rolling Stock allocation');
  assert.ok(Math.abs(frankston.actualIdeal - stjames.actualIdeal) <= .021);
  assert.equal(frankston.poolAvailable,40); assert.equal(stjames.poolAvailable,40); assert.equal(p.report.reallocationCount,0);
});
