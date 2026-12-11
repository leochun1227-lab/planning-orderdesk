import { isCancellationProtected } from '../lib/protected-stock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBalancedRolling, rollingQuantity, weekOf } from '../lib/balanced-rolling.mjs';
import { buildProductionLine, loadRollingPlan } from '../lib/production-line.mjs';
import { buildStockForecast, DISPLAY_MODELS } from '../lib/stock-forecast.mjs';
import { configureDealers, dealerList, dealerSnapshot, validateDealerSettings } from '../lib/dealership.mjs';
import { stockInputFingerprint, saveStockOpinion } from '../lib/stock-rolling.mjs';
import { forecastExportSheets, buildForecastWorkbook } from '../lib/stock-forecast-export.mjs';
import { confirmStockAdjustments } from '../lib/stock-plan-confirmation.mjs';
import { createApp } from '../server/app.mjs';
import { createStore } from '../server/store.mjs';
import { createMemoryFirebase } from '../server/firebase.mjs';
import { dayInSydney } from '../lib/order-engine.mjs';

import { today, plus, row, fixture } from './helpers/rolling-fixture.mjs';

test('balanced schedule fills the target with pool stock and customers at 30–40% each week without moving fixed capacity', () => {
  const f = fixture(), original = structuredClone(f.input), p = buildBalancedRolling(f.input);
  assert.equal(p.quantity, 40); assert.equal(p.scheduled, 40); assert.equal(p.customerCount, 14); assert.equal(p.stockCount, 26);
  assert.equal(p.newOrders + p.inventoryBlocked + p.capacityGap, 0); assert.ok(p.weeks.every(w => w.ratioMet));
  assert.equal(new Set(p.schedule.map(a => a.chassis)).size, p.schedule.length);
  const applied = buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule, rollingSize: p.quantity });
  const selected = new Map(applied.rows.filter(r => r.group === 'rolling').map(r => [r.chassis, r]));
  assert.equal(applied.counts.rolling, 40);
  for (const a of p.schedule) { assert.equal(selected.get(a.chassis).auEnd, a.auEnd); assert.equal(selected.get(a.chassis).rollingKind, a.kind); }
  for (const [day, c] of f.capacity) assert.ok([...selected.values()].filter(r => r.auEnd === day).length <= c.towable);
  assert.equal(applied.rows.filter(r => r.waitingRolling).length, 40 - p.customerCount);
  assert.ok(p.stockResult.monthly.every(d => d.months.every(m => m.after == null || d.cap == null || m.after <= Math.max(d.cap, m.before))));
  assert.deepEqual(f.input, original);
});

test('an incomplete real-order target is rejected; reference ceilings do not create empty slots', () => {
  const short = fixture({ stockCount: 3, customerCount: 7 });
  assert.throws(() => buildBalancedRolling({ ...short.input, quantity: 20 }), /Cannot save an incomplete/);
  const excess = fixture({ overstock: true }), full = buildBalancedRolling({ ...excess.input, quantity: 20 });
  assert.equal(full.scheduled, 20); assert.equal(full.customerCount, 7); assert.equal(full.stockCount, 13);
  assert.equal(full.newOrders + full.inventoryBlocked + full.capacityGap, 0);
  assert.ok(full.stockResult.inventory.some(d => d.peakActual > d.cap));
});

test('quantity, stale opinions, readiness, motorhomes, duplicates and receiving exclusions are enforced', () => {
  for (const q of ['', null, 0, -1, 1.5, 3001, Infinity, 'bad']) assert.throws(() => rollingQuantity(q));
  const f = fixture({ extraRows: [row('SRM990001', { customer: 'MH customer', model: 'SRM22.1' }), row('SRV990001'), row('SRC970001', { signedAt: '' }), row('SRC970002', { dealer: 'Traralgon' }), row('SRC970003', { model: 'SRC20' }), row('SRC970004'), row('SRC970004')] });
  const p = buildBalancedRolling(f.input);
  assert.ok(p.schedule.every(a => !/^(SRM|SRV)/.test(a.chassis) && !['SRC970001', 'SRC970004'].includes(a.chassis)));
  assert.ok(p.schedule.filter(a => a.chassis === 'SRC970002').every(a => a.reallocated && a.dealer !== 'Traralgon'));
  assert.ok(!p.requests.some(a => a.dealer === 'Traralgon'));
  assert.throws(() => buildBalancedRolling({ ...f.input, fingerprint: 'changed' }), /保存/);
  assert.throws(() => buildBalancedRolling({ ...f.input, blockers: ['portal'] }), /保存/);
  const small = fixture({ weeks: 1 });
  assert.throws(() => buildBalancedRolling({ ...small.input, quantity: 100 }), /有效AU产能仅有 20/);
});

test('fixed orders preserve occupied capacity even when chassis/model labels disagree, and count towards the same weekly ratio', () => {
  const extraRows = Array.from({ length: 5 }, (_, i) => row(`SRM97FIX${i}`, { group: 'locked', customer: `Fixed customer ${i}`, model: 'SRC21' }));
  const f = fixture({ extraRows }), p = buildBalancedRolling({ ...f.input, quantity: 39 });
  assert.equal(p.weeks[0].fixedCustomer, 1); assert.ok(p.weeks.every(w => w.ratioMet));
  const applied = buildProductionLine({ ...f.sources, today, orders: {}, rollingSchedule: p.schedule });
  for (const r of f.line.rows.filter(r => r.group === 'locked')) assert.equal(applied.rows.find(a => a.chassis === r.chassis).auEnd, r.auEnd);
  for (const [d, cap] of f.capacity) assert.ok(applied.rows.filter(r => ['locked', 'rolling'].includes(r.group) && r.auEnd === d).length <= cap.towable);
});

test('existing signed pool Stock can be rescheduled without its old forecast date becoming a production lock', () => {
  const delayed = fixture({ weeks: 9 });
  for (const d of delayed.dealers) if (d.target) { d.yard.stock = d.target + 50; d.handover.avgStock = 10; }
  delayed.input.fingerprint = stockInputFingerprint({ line: delayed.line, dealers: delayed.dealers, capacity: delayed.capacity, settings: delayed.sources.settings });
  delayed.input.plan = saveStockOpinion({ report: buildStockForecast({ dealers: delayed.dealers, rows: delayed.line.rows, today }), fingerprint: delayed.input.fingerprint, actor: 'Test' });
  delayed.input.plan.confirmation = confirmStockAdjustments({ plan: delayed.input.plan, fingerprint: delayed.input.fingerprint, actor: 'Test' });
  const later = buildBalancedRolling({ ...delayed.input, quantity: 20, maxStockMonths: 24 });
  assert.ok(later.stockCount > 0); assert.ok(later.stockResult.items.every(a => !a.reallocated), 'automatic selection preserves the pool dealer');
  const mon = weekOf(plus(today, 110)), first = mon < plus(today, 110) ? plus(mon, 7) : mon;
  const ready = plus(first, 14);
  const future = fixture({ stockCount: 1, orders: { SRC990000: { chassis: 'SRC990000', status: 'active', customer: 'Stock', signedAt: today, forecastDate: plus(ready, -40) } } });
  const p = buildBalancedRolling({ ...future.input, quantity: 20 });
  assert.equal(p.stockCount, 1); assert.ok(p.schedule.find(a => a.chassis === 'SRC990000').auEnd >= plus(today, 110), 'a movable pool order is rescheduled from real lead time, not its old forecast slot');
});

test('old source forecast dates do not force draft requests when real pool orders can fill the target', () => {
  const mon = weekOf(plus(today, 110)), first = mon < plus(today, 110) ? plus(mon, 7) : mon, ready = plus(first, 21);
  const orders = Object.fromEntries(Array.from({ length: 57 }, (_, i) => {
    const chassis = `SRC99${String(i + 3).padStart(4, '0')}`;
    return [chassis, { chassis, status: 'active', customer: 'Stock', signedAt: today, forecastDate: plus(ready, -40) }];
  }));
  const f = fixture({ orders, weeks: 7 }), p = buildBalancedRolling({ ...f.input, quantity: 20 });
  assert.equal(p.scheduled, 20); assert.equal(p.newOrders, 0);
  assert.ok(p.stockCount >= 12); assert.ok(p.schedule.every(a => a.auEnd >= plus(today, 110)));
  assert.equal(p.scheduled + p.newOrders + p.inventoryBlocked + p.capacityGap, 20);
});

test('customer delivery requirements survive the source update and urgent customers take priority without bypassing lead time', () => {
  // Planning, 2026-12-02: a line row's request date is the Orderdesk order's, never the Dealer Portal schedule's, so no
  // source types "Urgent" any more (what the Portal row carries is ignored). The planning step still takes a row marked so.
  const ignored = fixture({ extraRows: [row('SRC96URGENT', { customer: 'Urgent Customer', inSchedule: true, requestDate: 'Urgent', orderRow: 9999 })] });
  assert.equal(ignored.line.rows.find(r => r.chassis === 'SRC96URGENT').requestDate, '');
  const f = fixture({ extraRows: [row('SRC96URGENT', { customer: 'Urgent Customer', orderRow: 9999 })], amendLine: line => { line.rows.find(r => r.chassis === 'SRC96URGENT').requestDate = 'Urgent'; } });
  const p = buildBalancedRolling({ ...f.input, quantity: 20 }), urgent = p.schedule.find(a => a.chassis === 'SRC96URGENT');
  assert.ok(urgent); assert.equal(urgent.requestDate, 'Urgent'); assert.ok(urgent.auEnd >= plus(today, 110));
  const changed = structuredClone(f.input.line); changed.rows.find(r => r.chassis === 'SRC96URGENT').requestDate = '2027-01-10';
  assert.notEqual(stockInputFingerprint({ line: changed, dealers: f.dealers, capacity: f.capacity, settings: f.sources.settings }), f.fingerprint);
});

test('independent dealer discovery, missing settings and forecasts preserve all groups and prohibit independent reallocation', () => {
  const raw = { dealerConfigs: { abco: { name: 'ABCO Caravans' }, old: { name: 'Old', isActive: false }, group: { name: 'Group', isGroup: true } }, yard: { other: {}, old: {} }, schedule: [{ Dealer: 'ABCO Caravans' }, { Dealer: 'Sydney' }] };
  const list = dealerList(raw);
  assert.equal(list.filter(d => d.name === 'ABCO Caravans').length, 1); assert.ok(list.some(d => d.slug === 'other')); assert.ok(list.some(d => d.slug === 'sydney' && d.target === 25));
  assert.ok(!list.some(d => ['old', 'group'].includes(d.slug)));
  const snapshot = dealerSnapshot(raw, today, { all: true, towableOnly: true });
  const rows = [row('SRC970001', { group: 'locked', dealer: 'ABCO Caravans', auEnd: plus(today, 110) }), row('SRC970002', { group: 'locked', dealer: 'other', auEnd: plus(today, 110) })];
  const pending = buildStockForecast({ dealers: snapshot, rows, today });
  assert.equal(pending.independent.summary.canceled, 0); assert.equal(pending.independent.summary.pending, 1);
  assert.ok(!pending.independent.dealers.some(d => d.slug === 'other'));
  assert.ok(pending.independent.dealers.filter(d => ['abco', 'other'].includes(d.slug)).every(d => d.settingsNeeded && d.monthly.every(m => m.endStock == null)));
  assert.throws(() => validateDealerSettings([{ slug: 'abco', target: 0, travelDays: 7 }], snapshot));
  const settings = validateDealerSettings([{ slug: 'abco', target: 15, travelDays: 7 }, { slug: 'other', target: 10, travelDays: 0 }], snapshot);
  const configured = configureDealers(snapshot, settings, today), ready = buildStockForecast({ dealers: configured, rows, today });
  assert.equal(ready.independent.actions.length, 2); assert.ok(ready.independent.actions.every(a => a.receive && a.from === a.to && !a.reallocated));
  assert.deepEqual(forecastExportSheets(ready, 'independent').find(s => s.name === 'Independent-月度预测').rows.map(r => r[0]).filter((n, i, a) => a.indexOf(n) === i).sort(), ready.independent.dealers.map(d => d.name).sort());
});

async function apiFixture(options = {}) {
  const f = fixture(options), firebase = createMemoryFirebase(), store = createStore(firebase);
  await store.writeState({ orders: {}, events: {}, imports: {}, meta: {}, refs: {} }, '0');
  const auth = { user: () => ({ name: 'Planner' }) }, app = createApp({ store, auth, env: {}, productionSource: { current: async () => f.sources } });
  const get = async (path = '/api/stock-forecast') => { const r = await app.request(path); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  const post = async (path, body, origin = 'http://localhost') => {
    if (auth.user() && path === '/api/rolling-plan' && !Object.hasOwn(body, 'applicationId')) body = { ...body, applicationId: (await get('/api/production-line')).balanced.applicationId };
    return app.request(path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  };
  const apply = async (enabled = true) => { const a = (await get('/api/production-line')).stockAdjustments; const r = await post('/api/production-line/stock-adjustments', { enabled, expectedId: a.id, inputToken: a.inputToken, planId: a.planId }); assert.equal(r.status, 200, await r.clone().text()); };
  const save = async (report, confirm = true) => { const r = await post('/api/stock-forecast/save', { multiplier: report.multiplier, months: report.months, previewToken: report.previewToken, expectedPlanId: report.expectedPlanId }); assert.equal(r.status, 200, await r.clone().text());
    if (confirm) { const p = (await get()).rolling.confirmation; const c = await post('/api/stock-forecast/confirm', { planId: p.planId, inputToken: p.inputToken, reportToken: p.reportToken, expectedConfirmationId: p.id }); assert.equal(c.status, 200, await c.clone().text()); await apply(); }
  };
  return { ...f, firebase, store, auth, app, get, post, save, apply };
}

test('API generation is persistent, applies exact pool dates, aligns the forecast and can be cleared without editing orders', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const initial = await f.get('/api/production-line'), b = initial.balanced;
  const body = { quantity: 40, inputToken: b.inputToken, opinionId: b.opinionId, expectedId: b.expectedId, confirmationId: b.confirmation.id };
  assert.equal((await f.post('/api/rolling-plan', body, 'https://wrong.example')).status, 403);
  const made = await f.post('/api/rolling-plan', body); assert.equal(made.status, 200, await made.clone().text());
  const live = await f.get('/api/production-line'), forecast = await f.get();
  assert.equal(live.balanced.status, 'ready'); assert.equal(live.counts.rolling, 40); assert.equal(forecast.rolling.balanced, true);
  for (const item of forecast.rolling.items) assert.equal(live.rows.find(r => r.chassis === item.chassis).auEnd, item.auEnd);
  const saved = (await createStore(f.firebase).readState()).state;
  assert.equal(saved.rollingPlan.quantity, 40); assert.deepEqual(saved.orders, {}); assert.ok(saved.rollingPlan.weeks.every(w => w.ratioMet));
  const sheets = forecastExportSheets(forecast);
  assert.equal(sheets.find(s => s.name === '滚动排产订单').rows.length, 40);
  assert.equal(sheets.find(s => s.name === '每周AU下线比例').rows.length, 2);
  const wb = await buildForecastWorkbook(forecast); assert.ok((await wb.xlsx.writeBuffer()).byteLength > 5000);
  assert.equal((await f.post('/api/rolling-plan', body)).status, 409);
  assert.equal((await f.post('/api/stock-forecast/admissions', { mode: 'add', planId: forecast.rolling.planId, token: forecast.rolling.token, chassis: [forecast.rolling.items[0].chassis] })).status, 409);
  const clear = await f.post('/api/rolling-plan/clear', { expectedId: live.balanced.expectedId }); assert.equal(clear.status, 200);
  assert.equal((await f.get('/api/production-line')).balanced.status, 'empty');
});

test('a generation job leaves liveness responsive and rejects overlapping generation requests', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const { balanced: b } = await f.get('/api/production-line'), body = { ...b, confirmationId: b.confirmation.id, quantity: 40 };
  const pending = f.post('/api/rolling-plan', body);
  const repeated = await f.post('/api/rolling-plan', body);
  assert.equal(repeated.status, 409);
  assert.equal((await f.app.request('/api/health')).status, 200);
  assert.equal((await pending).status, 200);
});

test('independent settings persist and invalidate stale opinions and rolling schedules without cancelling missing-data orders', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  let report = await f.get();
  const payload = { dealers: [{ slug: 'abco', target: 12, travelDays: 7 }], previous: report.dealerSettingsToken };
  assert.equal((await f.post('/api/stock-forecast/dealers', payload)).status, 200);
  report = await f.get(); assert.equal(report.rolling.status, 'stale');
  assert.equal(report.independent.dealers.find(d => d.slug === 'abco').cap, 15);
  assert.deepEqual((await createStore(f.firebase).readState()).state.stockDealerSettings.abco, { target: 12, travelDays: 7 });
  assert.equal((await f.post('/api/stock-forecast/dealers', payload)).status, 409);
  assert.equal((await f.post('/api/stock-forecast/dealers', { dealers: [{ slug: 'frankston', target: 10, travelDays: 7 }], previous: report.dealerSettingsToken })).status, 400);
  await f.save(report);
  let live = await f.get('/api/production-line');
  assert.equal((await f.post('/api/rolling-plan', { ...live.balanced, confirmationId: live.balanced.confirmation.id, quantity: 20 })).status, 200);
  f.sources.board.rows[0].signedAt = '';
  live = await f.get('/api/production-line'); assert.equal(live.balanced.status, 'stale');
  assert.equal(live.rows.filter(r => r.rollingKind === 'stock').length, 0);
  f.auth.user = () => null; assert.equal((await f.post('/api/rolling-plan', {})).status, 401);
});

test('background generation returns immediately and exposes the saved result through polling', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const { balanced: b } = await f.get('/api/production-line');
  const response = await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 20, background: true });
  assert.equal(response.status, 202); const { jobId } = await response.json();
  let job;
  for (let i = 0; i < 100; i++) {
    job = await f.get(`/api/rolling-plan/job?id=${jobId}`);
    if (job.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(job.status, 'done', job.error);
  assert.equal((await f.get('/api/production-line')).balanced.proposal.quantity, 20);
});

 test('signed named customers remain eligible when CRM progress is below stock admission rank', () => {
  const f = fixture();
  for (const r of f.input.line.rows) if (r.customer.startsWith('Customer ')) r.regentRank = 0;
  const p = buildBalancedRolling({ ...f.input, quantity: 20 });
  assert.equal(p.customerCount, 7);
});

test('weekly percentage persists with the proposal; PDF downloads the same saved snapshot with ID and session guards', async () => {
  const f = await apiFixture();
  assert.equal((await f.app.request('/api/rolling-plan/report.pdf?id=missing')).status, 409);
  await f.save(await f.get());
  const b = (await f.get('/api/production-line')).balanced;
  const made = await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 40, customerPercent: 50, maxStockMonths: 2.5 });
  assert.equal(made.status, 200, await made.clone().text());
  const live = await f.get('/api/production-line');
  assert.equal(live.balanced.maxStockMonths, 2.5); assert.equal(live.balanced.proposal.report.maxStockMonths, 2.5);
  assert.equal(live.balanced.customerPercent, 50); assert.equal(live.balanced.proposal.customerCount, 20);
  assert.equal(live.balanced.proposal.report.asOf, (await f.store.readState()).state.rollingPlan.report.asOf);
  const path = `/api/rolling-plan/report.pdf?id=${live.balanced.expectedId}`, before = await f.store.readState();
  const pdf = await f.app.request(path); assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.match(pdf.headers.get('content-disposition'), /attachment; filename="Rolling_Production_Report_.*\.pdf"/);
  const bytes = Buffer.from(await pdf.arrayBuffer()); assert.equal(bytes.subarray(0, 5).toString(), '%PDF-'); assert.ok(bytes.length > 5000);
  assert.deepEqual(await f.store.readState(), before, 'export must not recalculate or change the saved proposal');
  assert.equal((await f.app.request('/api/rolling-plan/report.pdf?id=stale')).status, 409);
  f.auth.user = () => null; assert.equal((await f.app.request(path)).status, 401);
});

test('invalid weekly percentages cannot overwrite a saved plan or mutate orders', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const b = (await f.get('/api/production-line')).balanced, before = await f.store.readState();
  for (const percent of [-1, 101, null, 'bad', '']) {
    const r = await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 40, customerPercent: percent });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /比例/);
  }
  for (const value of [0, -1, 25, null, '', 'bad']) {
    const r = await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 40, maxStockMonths: value });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /覆盖/);
  }
  assert.deepEqual(await f.store.readState(), before);
});

test('a background job cannot replace the saved proposal with a partial quantity', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  let b = (await f.get('/api/production-line')).balanced;
  assert.equal((await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 40 })).status, 200);
  f.sources.board.rows = f.sources.board.rows.slice(0, 1);
  await f.save(await f.get());
  b = (await f.get('/api/production-line')).balanced;
  const before = await f.store.readState();
  const started = await f.post('/api/rolling-plan', { quantity: 180, background: true, inputToken: b.inputToken, opinionId: b.opinionId, expectedId: b.expectedId, confirmationId: b.confirmation.id });
  assert.equal(started.status, 202);
  const { jobId } = await started.json(); let job;
  for (let i = 0; i < 200; i++) {
    job = await (await f.app.request(`/api/rolling-plan/job?id=${jobId}`)).json();
    if (job.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(job.status, 'failed'); assert.match(job.error, /不能保存未排满/);
  assert.deepEqual(await f.store.readState(), before);
});

test('save → explicit confirmation → generation persists the chosen inventory basis without changing orders', async () => {
  const f = await apiFixture(), originalOrders = (await f.store.readState()).state.orders;
  await f.save(await f.get(), false);
  let forecast = await f.get(), b = (await f.get('/api/production-line')).balanced;
  assert.equal(b.canGenerate, false); assert.equal(b.confirmation.status, 'unconfirmed');
  const payload = () => ({ quantity: 40, inputToken: b.inputToken, opinionId: b.opinionId, expectedId: b.expectedId, confirmationId: b.confirmation.id });
  const blocked = await f.post('/api/rolling-plan', payload()); assert.equal(blocked.status, 409); assert.match((await blocked.json()).error, /勾选|应用/);
  const c = forecast.rolling.confirmation, confirm = { planId: c.planId, inputToken: c.inputToken, reportToken: c.reportToken, expectedConfirmationId: c.id };
  assert.equal((await f.post('/api/stock-forecast/confirm', confirm, 'https://wrong.example')).status, 403);
  assert.equal((await f.post('/api/stock-forecast/confirm', { ...confirm, reportToken: 'old-token' })).status, 409);
  assert.equal((await f.post('/api/stock-forecast/confirm', { ...confirm, multiplier: 2, months: 14 })).status, 409);
  assert.equal((await f.post('/api/stock-forecast/confirm', confirm)).status, 200);
  b = (await f.get('/api/production-line')).balanced;
  assert.equal(b.canGenerate, false); assert.equal(b.confirmation.status, 'confirmed');
  await f.apply(); b = (await f.get('/api/production-line')).balanced; assert.equal(b.canGenerate, true);
  assert.equal((await f.post('/api/rolling-plan', { ...payload(), confirmationId: null })).status, 409);
  assert.equal((await f.post('/api/rolling-plan', payload())).status, 200);
  const saved = (await createStore(f.firebase).readState()).state;
  assert.equal(saved.stockForecastPlan.confirmation.confirmedBy, 'Planner');
  assert.equal(saved.rollingPlan.confirmationId, saved.stockForecastPlan.confirmation.id);
  assert.equal(saved.rollingPlan.adjustmentBasis.planId, saved.stockForecastPlan.id);
  assert.ok(saved.stockForecastPlan.confirmation.report.own.actions.every(a => a.action !== 'pool'));
  assert.ok(saved.rollingPlan.adjustmentBasis.summary.poolExcluded > 0);
  assert.equal(saved.rollingPlan.scheduled, 40); assert.ok(saved.rollingPlan.stockCount > 0);
  assert.deepEqual(saved.orders, originalOrders);
});

test('saving again and changed source data both invalidate the previous confirmation', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const first = (await f.get('/api/production-line')).balanced;
  const firstConfirmation = first.confirmation.id;
  await f.save(await f.get(), false);
  let b = (await f.get('/api/production-line')).balanced;
  assert.equal(b.canGenerate, false); assert.equal(b.confirmation.status, 'unconfirmed'); assert.equal(b.confirmation.id, null);
  assert.equal((await f.post('/api/rolling-plan', { quantity: 20, inputToken: b.inputToken, opinionId: b.opinionId, expectedId: b.expectedId, confirmationId: firstConfirmation })).status, 409);
  let c = b.confirmation;
  assert.equal((await f.post('/api/stock-forecast/confirm', { planId: c.planId, inputToken: c.inputToken, reportToken: c.reportToken, expectedConfirmationId: null })).status, 200);
  b = (await f.get('/api/production-line')).balanced; assert.notEqual(b.confirmation.id, firstConfirmation);
  c = b.confirmation; f.sources.board.rows[0].signedAt = '';
  b = (await f.get('/api/production-line')).balanced;
  assert.equal(b.canGenerate, false); assert.equal(b.confirmation.status, 'stale');
  assert.equal((await f.post('/api/stock-forecast/confirm', { planId: c.planId, inputToken: b.inputToken, reportToken: c.reportToken, expectedConfirmationId: c.id })).status, 409);
});

test('repeated confirmation is idempotent, guarded by the expected version and the normal session', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const c = (await f.get()).rolling.confirmation, before = await f.store.readState();
  const body = { planId: c.planId, inputToken: c.inputToken, reportToken: c.reportToken, expectedConfirmationId: c.id };
  assert.equal((await f.post('/api/stock-forecast/confirm', body)).status, 200);
  assert.deepEqual(await f.store.readState(), before);
  assert.equal((await f.post('/api/stock-forecast/confirm', { ...body, expectedConfirmationId: null })).status, 409);
  f.auth.user = () => null;
  assert.equal((await f.post('/api/stock-forecast/confirm', body)).status, 401);
});

test('previous non-contiguous scheduling versions are held until regenerated using the locked-line boundary', async () => {
  const f = await apiFixture(); await f.save(await f.get());
  const b = (await f.get('/api/production-line')).balanced;
  assert.equal((await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 40 })).status, 200);
  const saved = await f.store.readState(); saved.state.rollingPlan.algorithmVersion = 4;
  await f.store.writeState(saved.state, saved.etag);
  const live = await f.get('/api/production-line');
  assert.equal(live.balanced.status, 'stale'); assert.equal(live.balanced.staleReason, 'algorithm');
  assert.equal(live.counts.rolling, 0); assert.equal(live.balanced.canGenerate, true);
});

test('checkbox applies all changes before generation, rebuilds the cancelled pool, and restores the source when unticked', async () => {
  const ids = loadRollingPlan().rows.filter(r => !isCancellationProtected(r.chassis)).slice(0,7).map(r => r.chassis);
  const f = await apiFixture({ customerCount: 30, stockCount: 0, extraRows: ids.map((chassis,i) => row(chassis, { group: 'locked', signedAt: i === 6 ? '' : today })) });
  ids.forEach((chassis, i) => f.sources.longtree.set(chassis, { chassis, notes: {}, weldPlan: `2027-01-${11 + i}` })); // locked line = a 钣焊计划上线 date in Longtree (Feishu), in that order
  const own = f.dealers.find(d => d.slug === 'frankston');
  own.vehicles.push({ chassis: 'SRCYARD', model: 'SRC21', category: 'stock', where: 'yard', since: today }); own.yard.stock++;
  const sourceRows = structuredClone(f.sources.board.rows);
  await f.save(await f.get(), false);
  const saved = await f.store.readState(), plan = saved.state.stockForecastPlan;
  const original = await f.get('/api/production-line'), fixed = original.rows.filter(r => r.group === 'locked');
  const cancel = fixed[0], move = fixed[1], delay = fixed[5], unsigned = fixed.find(r => r.chassis === ids[6]);
  delete plan.report.auProduction; // This fixture explicitly verifies legacy Delay / yard-transfer replay.
  plan.report.own.actions = [
    { chassis: cancel.chassis, group: 'locked', action: 'cancel', from: 'frankston', receive: false },
    { chassis: unsigned.chassis, group: 'locked', action: 'cancel', from: 'frankston', receive: false },
    { chassis: move.chassis, group: 'locked', action: 'reallocate', reallocated: true, from: 'frankston', to: 'geelong', proposedDealer: 'Geelong', originalAu: move.auEnd, plannedAu: move.auEnd, plannedArrival: plus(move.auEnd,4), receive: true, model: move.model },
    { chassis: delay.chassis, group: 'locked', action: 'delay', delayed: true, from: 'frankston', to: 'frankston', originalAu: delay.auEnd, plannedAu: plus(delay.auEnd,7), plannedArrival: plus(delay.auEnd,11), receive: true, model: delay.model },
    { chassis: 'SRCYARD', group: 'yard', action: 'reallocate', reallocated: true, from: 'frankston', to: 'geelong', proposedDealer: 'Geelong', depart: today, plannedArrival: plus(today,8), receive: true, model: 'SRC21' },
  ];
  await f.store.writeState(saved.state, saved.etag);
  assert.equal((await f.get('/api/production-line')).stockAdjustments.enabled, false);
  await f.apply();
  let live = await f.get('/api/production-line');
  assert.equal(live.stockAdjustments.enabled, true); assert.equal(live.balanced.canGenerate, true); assert.equal(live.counts.rolling, 0);
  for (const chassis of [cancel.chassis, unsigned.chassis]) {
    const r = live.rows.find(r => r.chassis === chassis); assert.equal(r.group, 'customers'); assert.equal(r.returnedToPool, true); assert.equal(r.auEnd, '');
  }
  assert.equal(live.rows.find(r => r.chassis === move.chassis).dealer, 'Geelong');
  assert.equal(live.rows.find(r => r.chassis === 'SRCYARD').dealer, 'Geelong');
  assert.ok(live.rows.find(r => r.chassis === delay.chassis).auEnd >= plus(delay.auEnd,7));
  const id = live.stockAdjustments.id, counts = live.counts;
  await f.apply(); live = await f.get('/api/production-line'); assert.equal(live.stockAdjustments.id,id); assert.deepEqual(live.counts,counts);
  const b = live.balanced;
  assert.equal((await f.post('/api/rolling-plan', { ...b, confirmationId: b.confirmation.id, quantity: 20 })).status,200);
  live = await f.get('/api/production-line');
  assert.equal(live.balanced.status,'ready'); assert.equal(live.counts.rolling,20);
  assert.equal(live.rows.find(r => r.chassis === cancel.chassis).group,'rolling');
  assert.equal(live.rows.find(r => r.chassis === unsigned.chassis).group,'customers');
  const tail = live.rows.filter(r => r.group === 'locked' && r.auForecast?.kind === 'towable').map(r => r.auEnd).sort().at(-1);
  assert.equal(live.balanced.proposal.basisReplay.rollingBoundary,tail); assert.equal(live.balanced.proposal.start,tail);
  for (const a of live.balanced.proposal.schedule) assert.equal(live.rows.find(r => r.chassis === a.chassis).auEnd,a.auEnd);
  assert.equal((await f.store.readState()).state.rollingPlan.applicationId,id);
  await f.apply(false); live = await f.get('/api/production-line');
  assert.equal(live.stockAdjustments.enabled,false); assert.equal(live.balanced.status,'stale'); assert.equal(live.counts.rolling,0);
  assert.equal(live.rows.find(r => r.chassis === cancel.chassis).group,'locked');
  assert.equal(live.rows.find(r => r.chassis === move.chassis).dealer,'Frankston');
  assert.equal(live.rows.find(r => r.chassis === 'SRCYARD').dealer,'Frankston');
  assert.deepEqual(f.sources.board.rows,sourceRows); assert.deepEqual((await f.store.readState()).state.orders,{});
});
test('checkbox enforces the current plan, expected version, origin and generation identity', async () => {
  const f = await apiFixture(); await f.save(await f.get(),false);
  const a = (await f.get('/api/production-line')).stockAdjustments;
  const body = { enabled:true,expectedId:a.id,inputToken:a.inputToken,planId:a.planId };
  assert.equal((await f.post('/api/production-line/stock-adjustments',body,'https://wrong.example')).status,403);
  assert.equal((await f.post('/api/production-line/stock-adjustments',{ ...body, enabled:'true' })).status,400);
  assert.equal((await f.post('/api/production-line/stock-adjustments',{ ...body, planId:'old-plan' })).status,409);
  await f.apply(); const live = await f.get('/api/production-line'), b = live.balanced;
  assert.equal((await f.post('/api/production-line/stock-adjustments',body)).status,409);
  assert.equal((await f.post('/api/rolling-plan',{ ...b, confirmationId:b.confirmation.id, applicationId:null, quantity:20 })).status,409);
  await f.save(await f.get(),false);
  const stale = await f.get('/api/production-line'); assert.equal(stale.stockAdjustments.status,'stale'); assert.equal(stale.balanced.canGenerate,false);
  await f.apply(); assert.equal((await f.get('/api/production-line')).stockAdjustments.status,'applied');
  f.sources.board.rows[0].signedAt='';
  const changed = await f.get('/api/production-line'); assert.equal(changed.stockAdjustments.status,'stale'); assert.equal(changed.stockAdjustments.canApply,false);
  await f.apply(false); assert.equal((await f.get('/api/production-line')).stockAdjustments.status,'off');
});
