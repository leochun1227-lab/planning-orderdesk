// HTTP API. Each route keeps the request validation and business calls of the
// original Next.js routes (sites/orderdesk/app/api/*); only the storage and
// sign-in layers differ.
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyReport, dayInSydney, reportFingerprint, importProductionSources, normalizeChassis } from '../lib/order-engine.mjs';
import { buildOrderlist } from '../lib/orderlist-export.mjs';
import { forecastResolver } from '../lib/schedule.mjs';
import { createCampervanPlanSource } from '../lib/campervan-plan.mjs';
import { createProductionLineSource, buildProductionLine, loadRollingPlan, longtreePlan, STAGES, BOARD_GROUPS, sortLineRows } from '../lib/production-line.mjs';
import { loadCnCalendar } from '../lib/cn-calendar.mjs';
import { productionPlanning } from '../lib/production-planning.mjs';
import { readProductionScenario } from './production-scenario.mjs';
import { createSharedProduction, suggestedTargets } from './shared-production.mjs';
import { monthlyProduction, readDispatch, scheduleMonths } from '../lib/monthly-schedule.mjs';
import { createTowablePlans, cleanTowableRules } from './towable-plans.mjs';
import { planOrderlistSync, applyOrderlistSync, revertOrderlistSync, orderlistSyncWorkbook } from '../lib/orderlist-sync.mjs';
import { dealerCustomerView, editDealerCustomer, pendingPortalCustomerEdits, applyPortalCustomerEdits, DEALER_PORTAL_BY } from '../lib/dealer-customers.mjs';
import { buildScheduleChangeLog } from '../lib/schedule-change-log.mjs';
import { buildWorkbench, collectDealerPortalNames, setWorkbenchNote, DEALER_PORTAL_NAMES_PATH } from '../lib/workbench.mjs';
import { buildProductionOrderRelease } from '../lib/production-order-release.mjs';
import { decideRequestDate } from '../lib/request-decision.mjs';
import { planLiveProductionStatus, applyLiveProductionStatus, statusSourceProblems } from '../lib/live-production-status.mjs';
import { buildDealerLogistics } from '../lib/dealer-logistics.mjs';
import { forecastMultiplier, DISPLAY_MODELS, NOT_ON_YARD, validateStockModelLists } from '../lib/stock-forecast.mjs';
import { effectiveSimulationCapacity } from '../lib/stock-production-plan.mjs';
import { buildStockSimulation, normalizeSimulationAssumptions } from '../lib/stock-simulator.mjs';
import { stockInputFingerprint, forecastPreviewToken, sourceBlockers, saveStockOpinion, recommendPoolStock, productionLineDisplay, dealerSettingsToken } from '../lib/stock-rolling.mjs';
import { configureDealers, validateDealerSettings } from '../lib/dealership.mjs';
import { stockPlanConfirmation, confirmStockAdjustments } from '../lib/stock-plan-confirmation.mjs';
import { replayInventoryBasis } from '../lib/inventory-basis-replay.mjs';
import { runBalancedRolling } from './balanced-runner.mjs';
import { reviewStockWithAI } from '../lib/stock-rolling-ai.mjs';
import { createPortalSource } from '../lib/portal-source.mjs';
import { PORTAL_DATABASE_URL } from '../lib/campervan-plan.mjs';
import { createCommerceImportSource, commerceRecords, runDay, REQUIRED_FIELDS } from '../lib/commerce-import.mjs';
import { editSapName, sapNameView } from '../lib/sap-name-maintenance.mjs';
import { STALE_MESSAGE } from './store.mjs';
import { COMMERCE_DATABASE_URL, changeOrderDealer, dismissReallocation, noteDispatched } from '../lib/reallocation.mjs';
import { createReallocationSource, collectRequests, collectDeleted, collectCustomerEdits, buildReallocations, portalScheduleIndex, commerceIndex, confirmReallocation, revertReallocation, addManualReallocation, deleteManualReallocation } from '../lib/reallocation.mjs';
import { createSapSource, SAP_MAX_BYTES } from '../lib/sap-grgi.mjs';
import { createSapOrdersSource, sapOrderView, SAP_ORDERS_MAX_BYTES } from '../lib/sap-orders.mjs';
import { portStatus } from '../lib/port-status.mjs';
import { agentAuthorized } from '../lib/planning-agent.mjs';
import { handlePlanningAgent, planningAgentStatus } from '../lib/planning-agent.mjs';
import { syncMail, mailConfig, mailStatus } from '../lib/mail-sync.mjs';
import { MailSyncError } from '../lib/outlook-report.mjs';
import { loginPage } from './auth.mjs';
import { createPortalScheduleSync } from './portal-schedule-sync.mjs';
import { registerDealer } from './dealer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../dist');
const noStore = { 'Cache-Control': 'private, no-store' };
const json = (body, status = 200, headers = noStore) => Response.json(body, { status, headers });
const message = (e, fallback) => (e instanceof Error ? e.message : fallback);

export function createApp({ store, auth, env = process.env, firebase = null, productionSource = null }) {
  const app = new Hono();
  // Orders come from SAP Commerce (the CRM e-mail is retired): on in production unless COMMERCE_IMPORT_ENABLED=false.
  const commerceEnabled = env.COMMERCE_IMPORT_ENABLED === 'true' || (env.COMMERCE_IMPORT_ENABLED !== 'false' && env.NODE_ENV === 'production');
  app.commerceEnabled = commerceEnabled;
  const secureCookie = env.NODE_ENV === 'production';
  const sameOrigin = c => { const origin = c.req.header('origin'); return !!origin && origin === new URL(c.req.url).origin; };
  const forwardedOrigin = c => {
    // Render terminates TLS in front of Node; trust its forwarded proto/host for the origin check.
    const proto = c.req.header('x-forwarded-proto'), host = c.req.header('x-forwarded-host') || c.req.header('host');
    return proto && host ? `${proto.split(',')[0]}://${host}` : new URL(c.req.url).origin;
  };
  const originOk = c => sameOrigin(c) || c.req.header('origin') === forwardedOrigin(c);

  // Mail sync (Microsoft Graph mode) shares the store's read/write contract.
  async function runMailSync(dryRun = false, trigger = 'manual') {
    if (env.MAIL_SYNC_MODE !== 'graph') throw new Error('当前使用 Planning 电脑同步');
    const config = mailConfig(env);
    if (!dryRun && !config.enabled) throw new Error('自动导入尚未启用；请先验证邮箱只读访问');
    return syncMail({ config, dryRun, trigger, read: () => store.readState(), write: (state, etag) => store.writeState(state, etag) });
  }
  app.runMailSync = runMailSync;

  // Render's liveness check must not wait for a remote database. Dependency
  // failures are reported separately below, without restarting a healthy Node process.
  app.get('/api/health', () => json({ ok: true, service: 'regent-orderdesk' }));

  // ---- Planning computer endpoint: bearer token, no browser session ----
  // One source of orders at a time: once the SAP Commerce import is on, the CRM e-mail upload is refused (the SAP GR / GI
  // upload below is a different endpoint and keeps working).
  app.post('/api/planning-agent', c => commerceEnabled ? json({ error: 'Orders now come from SAP Commerce; the CRM e-mail import is switched off. Disable this scheduled task.' }, 409) : handlePlanningAgent(c.req.raw, { env, read: () => store.readState(), write: (state, etag) => store.writeState(state, etag) }));
  const sap = createSapSource(firebase);
  // SAP GR / GI pushed by the in-network computer (same token as the Planning-PC mail import).
  app.post('/api/sap-grgi', async c => {
    if (!await agentAuthorized(c.req.raw, env.PLANNING_AGENT_TOKEN)) return json({ error: 'Agent authorization required' }, 401);
    if (env.PLANNING_AGENT_ENABLED !== 'true') return json({ error: 'Planning computer import is not enabled' }, 409);
    if (Number(c.req.header('content-length')) > SAP_MAX_BYTES) return json({ error: 'Upload too large' }, 413);
    try {
      const text = await c.req.text();
      if (text.length > SAP_MAX_BYTES) return json({ error: 'Upload too large' }, 413);
      return json({ ok: true, ...(await sap.save(JSON.parse(text))) });
    } catch (e) { return json({ error: message(e, 'SAP 数据保存失败') }, 400); }
  });
  // SAP planned / production orders (Plan order or Production order, MRP dates, BOM material), same computer and token.
  const sapOrders = createSapOrdersSource(firebase);
  app.post('/api/sap-orders', async c => {
    if (!await agentAuthorized(c.req.raw, env.PLANNING_AGENT_TOKEN)) return json({ error: 'Agent authorization required' }, 401);
    if (env.PLANNING_AGENT_ENABLED !== 'true') return json({ error: 'Planning computer import is not enabled' }, 409);
    if (Number(c.req.header('content-length')) > SAP_ORDERS_MAX_BYTES) return json({ error: 'Upload too large' }, 413);
    try {
      const text = await c.req.text();
      if (text.length > SAP_ORDERS_MAX_BYTES) return json({ error: 'Upload too large' }, 413);
      return json({ ok: true, ...(await sapOrders.save(JSON.parse(text))) });
    } catch (e) { return json({ error: message(e, 'SAP 订单数据保存失败') }, 400); }
  });


  // ---- sign in ----
  app.get('/login', c => auth.enabled === false ? c.redirect('/') : c.html(loginPage({ returnTo: c.req.query('return_to') || '/' })));
  app.post('/login', async c => {
    const form = await c.req.parseBody();
    const returnTo = String(form.return_to || '/');
    const target = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
    if (!auth.checkPassword(form.password)) { await new Promise(r => setTimeout(r, 600)); return c.html(loginPage({ error: '密码不正确 / Incorrect password', returnTo: target }), 401); }
    return new Response(null, { status: 303, headers: { Location: target, 'Set-Cookie': auth.sessionCookie(form.name, secureCookie) } });
  });
  app.all('/logout', () => new Response(null, { status: 303, headers: { Location: auth.enabled === false ? '/' : '/login', 'Set-Cookie': auth.clearCookie(secureCookie) } }));

  // ---- everything below requires a session ----
  app.use('/api/*', async (c, next) => {
    if (!auth.user(c.req.raw)) return json({ error: '请先登录' }, 401);
    await next();
  });
  registerDealer(app, env, originOk, firebase);
  app.use('/api/*', compress());

  app.get('/api/session', c => json({ user: auth.user(c.req.raw), signIn: auth.enabled !== false, store: store.info() }));
  app.get('/api/readiness', async () => {
    let timer;
    try {
      const revision = await Promise.race([
        store.revision(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Database check timed out')), 2000); }),
      ]);
      return json({ ok: true, revision, store: store.info().backend });
    } catch { return json({ ok: false, error: 'Database is temporarily unavailable' }, 503); }
    finally { clearTimeout(timer); }
  });
  app.get('/api/revision', async c => json({ revision: await store.revision() }));
  // SRV/SRM planned dates, read-only from the Dealer Portal (cached 15 minutes).
  // One shared copy of the Dealer Portal (read every 2 hours at most) for the SRV/SRM plan and 产线.
  const portal = createPortalSource({ url: env.PORTAL_DATABASE_URL || undefined });
  const campervanPlan = createCampervanPlanSource({ url: env.PORTAL_DATABASE_URL || undefined, portal });
  app.get('/api/campervan-plan', async () => {
    try { return json(await campervanPlan.current()); }
    catch (e) { return json({ error: message(e, 'Dealer Portal 排产暂时读取不到'), plan: {} }, 502); }
  });

  // Production line (产线): Longtree + AU production API + Portal GR/GI, read-only, cached 15 minutes.
  const productionLine = productionSource || createProductionLineSource(env, { portal, sap });
  // Longtree's plan (which cars are on the locked line, in which order, planned CN finish) is read from the Feishu table
  // itself: a car with a 钣焊计划上线日期 is in the plan (Planning, 2026-12-10). It is rebuilt whenever the Longtree copy
  // is re-read. The plan-workbook snapshot is no longer the plan; see `legacyPlan` in buildProductionLine.
  const legacyPlan = loadRollingPlan(), cnCalendar = loadCnCalendar(), livePlans = new WeakMap();
  const livePlan = longtree => { if (!(longtree instanceof Map)) return longtreePlan(null, cnCalendar); if (!livePlans.has(longtree)) livePlans.set(longtree, longtreePlan(longtree, cnCalendar)); return livePlans.get(longtree); };
  // Safety net: while Feishu gives no 钣焊计划上线 date for any car (table not read yet after a start, or the plan fields are
  // not visible to this Feishu app), the workbook plan stays in force for as long as it is active, so the line stays as
  // it was instead of emptying the locked line. The page says which plan is in force (plan.source / plan.fallback).
  const workbookFallback = legacyPlan ? { ...legacyPlan, fallback: true } : null;
  const planFor = (longtree, today) => { const live = livePlan(longtree); return live.rows.length || !workbookFallback || (workbookFallback.activeUntil && today > workbookFallback.activeUntil) ? live : workbookFallback; };
  if (env.NODE_ENV === 'production') {
    productionLine.current({ today: dayInSydney(new Date()) }).catch(() => {}); // warm up at start
    // Keep the copies fresh without anyone opening the page or pressing refresh: every source is re-read when its own
    // interval has passed (Portal 2 h, plan 5 min, Longtree 30 min, production 15 min).
    setInterval(() => { productionLine.current({ today: dayInSydney(new Date()) }).catch(() => {}); }, 10 * 60 * 1000).unref?.();
  }
  async function currentLine(force = false, refreshPgi = false, planRefresh) {
    const today = dayInSydney(new Date());
    const [rawSources, { state, etag }] = await Promise.all([productionLine.current({ force, today, refreshPgi, planRefresh }), store.readState()]);
    const sources = { ...rawSources, dealers: configureDealers(rawSources.dealers, state?.stockDealerSettings, today), forecastDealers: configureDealers(rawSources.forecastDealers, state?.stockDealerSettings, today) };
    const args = { orders: state?.orders || {}, ...sources, today, plan: planFor(sources.longtree, today), legacyPlan };
    args.displayModels = state?.stockDisplayModels ?? DISPLAY_MODELS;
    args.notOnYardModels = state?.stockNotOnYardModels ?? NOT_ON_YARD;
    const baseLine = buildProductionLine(args);
    const fingerprint = stockInputFingerprint({ line: baseLine, dealers: sources.forecastDealers, capacity: sources.auCapacity, settings: { ...sources.settings, displayModels: args.displayModels, notOnYardModels: args.notOnYardModels }, orders: args.orders });
    const confirmation = stockPlanConfirmation(state?.stockForecastPlan, fingerprint);
    const chosen = state?.productionStockAdjustments;
    const applied = Boolean(chosen?.enabled && chosen.planId === state?.stockForecastPlan?.id && chosen.fingerprint === fingerprint
      && confirmation.status === 'confirmed' && chosen.confirmationId === confirmation.id && !sourceBlockers(sources).length && sources.auCapacity?.size);
    const sourceCapacity = sources.auCapacity;
    if (applied) { sources.auCapacity = effectiveSimulationCapacity(state.stockForecastPlan.confirmation.report, sourceCapacity); }
    const adjusted = applied ? replayInventoryBasis({ line: baseLine, report: state.stockForecastPlan.confirmation.report, capacity: sources.auCapacity, dealers: sources.forecastDealers }) : null;
    const effectivePlan = adjusted ? { ...state.stockForecastPlan, report: adjusted.report } : state?.stockForecastPlan;
    let rolling = recommendPoolStock({ plan: effectivePlan, fingerprint, line: adjusted?.line || baseLine, dealers: sources.forecastDealers,
      capacity: sources.auCapacity, settings: sources.settings, orders: args.orders, blockers: sourceBlockers(sources) });
    const saved = state?.rollingPlan, active = saved && saved.algorithmVersion === 6 && applied && saved.applicationId === chosen.id
      && saved.fingerprint === fingerprint && saved.opinionId === state.stockForecastPlan.id && saved.confirmationId === confirmation.id;
    if (active) rolling = { ...saved.stockResult, ai: state.stockForecastPlan.ai || null };
    rolling.confirmation = confirmation; rolling.adjustmentsApplied = applied;
    rolling.balanced = Boolean(saved); rolling.balancedActive = Boolean(active);
    const stockAdjustments = { enabled: applied, requested: Boolean(chosen?.enabled), status: applied ? 'applied' : chosen?.enabled ? 'stale' : 'off',
      id: chosen?.id || null, inputToken: fingerprint, planId: state?.stockForecastPlan?.id || null,
      canApply: Boolean(state?.stockForecastPlan?.fingerprint === fingerprint && !sourceBlockers(sources).length && sources.auCapacity?.size),
      summary: confirmation.summary, appliedAt: chosen?.appliedAt || '', appliedBy: chosen?.appliedBy || '', basis: adjusted?.replay || null };
    const balanced = { applicationId: applied ? chosen.id : null, adjustmentsApplied: applied,
      staleReason: saved && !active ? saved.algorithmVersion !== 6 ? 'algorithm' : !applied || saved.applicationId !== chosen?.id ? 'application' : 'inputs' : null,
      maxStockMonths: saved?.maxStockMonths ?? 3, confirmation, customerPercent: saved?.customerPercent ?? 35, status: !saved ? 'empty' : active ? 'ready' : 'stale', quantity: saved?.quantity || 180,
      inputToken: fingerprint, expectedId: saved?.id || null, opinionId: state?.stockForecastPlan?.id || null,
      canGenerate: applied, proposal: saved ? { ...saved, stockResult: undefined } : null };
    const line = active ? buildProductionLine({ ...args, rollingSchedule: saved.schedule, rollingSize: saved.quantity, inventoryBasis: state.stockForecastPlan.confirmation.report })
      : applied ? buildProductionLine({ ...args, inventoryBasis: state.stockForecastPlan.confirmation.report })
      : !chosen && !saved && rolling.admitted.length ? buildProductionLine({ ...args, rollingAdmissions: rolling.items.filter(a => a.admitted) }) : baseLine;
    const recommendations = new Map(rolling.items.map(a => [a.chassis, a]));
    for (const row of line.rows) { const a = recommendations.get(String(row.chassis).replace(/[-\s]/g, '').toUpperCase()); if (a) row.stockRecommendation = a; }
    return { sources, sourceCapacity, line, baseLine, state, etag, fingerprint, rolling, balanced, stockAdjustments };
  }
  // Same access policy as the existing planning page. This configuration
  // contains only monthly aggregates, never orders, credentials or uploads.
  app.get('/api/production-planning/scenario', () => {
    if (!env.ORDERDESK_PRODUCTION_SCENARIO) return json({ available: false });
    try {
      return json({ available: true, snapshot: readProductionScenario(env.ORDERDESK_PRODUCTION_SCENARIO) });
    } catch {
      return json({ error: 'Production scenario unavailable' }, 503);
    }
  });
  const sharedProduction = createSharedProduction({ firebase,store,env });
  const towablePlans = createTowablePlans({firebase,store});
  const planningTargets = shared => shared.targets || (env.ORDERDESK_PRODUCTION_SCENARIO
    ? suggestedTargets(readProductionScenario(env.ORDERDESK_PRODUCTION_SCENARIO)) : null);
  app.get('/api/production-planning/shared', async () => {
    try {
      const [shared,towable] = await Promise.all([sharedProduction.read(),towablePlans.read()]);
      return json({...shared,towableVersion:towable.version});
    }
    catch { return json({ error:'共享计划暂时无法读取 / Shared plan unavailable' },503); }
  });
  app.post('/api/production-planning/shared', async c => {
    if (!originOk(c)) return json({ error:'请求来源无效 / Invalid origin' },403);
    if (!/^application\/json\b/i.test(c.req.header('content-type') || '')) return json({ error:'Expected JSON' },415);
    let body;
    try { body = await planningBody(c,5000); }
    catch { return json({ error:'请求无效 / Invalid request' },400); }
    try { return json(await sharedProduction.save(body)); }
    catch (e) {
      if ([409,400].includes(e?.status)) return json({ error:e.message },e.status);
      return json({ error:'共享计划暂时无法保存 / Could not save plan' },503);
    }
  });
  // Apply the shared plan to the Orderdesk forecast only. Viewing or saving a
  // plan never writes the Dealer Portal, SAP, stock simulations or order status.
  async function monthlyContext(refresh) {
    const [ctx,shared,towable] = await Promise.all([currentLine(refresh),sharedProduction.read(),towablePlans.read()]);
    return { ...ctx,...shared,towable,targets:planningTargets(shared),line:productionLineDisplay(ctx.line),
      dispatch:readDispatch(env.ORDERDESK_DECEMBER_CHASSIS) };
  }
  app.get('/api/monthly-schedule', async c => {
    try { return json(monthlyProduction(await monthlyContext(c.req.query('refresh') === '1')).schedule); }
    catch { return json({ error:'月度排程读取失败，请重试。 / Monthly schedule unavailable.' },503); }
  });
  app.post('/api/monthly-schedule/towable', async c => {
    if (!originOk(c)) return json({ error:'请求来源无效 / Invalid origin' },403);
    if (!/^application\/json\b/i.test(c.req.header('content-type') || '')) return json({error:'Expected JSON'},415);
    let body;
    try { body = await planningBody(c); }
    catch { return json({error:'请求无效 / Invalid request'},400); }
    try {
      const {action,month,version,productionVersion} = body || {};
      const rules = cleanTowableRules(body?.rules,month);
      if (!['preview','save'].includes(action) || ![version,productionVersion].every(v => Number.isSafeInteger(v) && v >= 0))
        return json({error:'计划参数无效 / Invalid plan'},400);
      const ctx = await monthlyContext(false);
      if (!ctx.targets?.some(t => t.month === month) || month < ctx.line.today.slice(0,7)
        || !scheduleMonths(ctx.line.today,ctx.dispatch).includes(month))
        return json({error:'该月份不可编辑 / Month unavailable'},400);
      if (ctx.version !== productionVersion || ctx.towable.version !== version)
        return json({error:'计划已更新，请刷新 / Plan updated, please refresh'},409);
      const prior = ctx.towable.plans[month];
      ctx.towable.plans[month] = { rules,preview:true,savedAt:prior?.savedAt || null };
      const {schedule} = monthlyProduction(ctx);
      if (action === 'save') {
        if ((await sharedProduction.read()).version !== productionVersion)
          return json({error:'生产计划已更新，请刷新 / Production plan updated, please refresh'},409);
        const saved = await towablePlans.save({month,version,rules});
        for (const m of schedule.months) if (m.towable) {
          m.towable.version = saved.version;
          m.towable.preview = false;
          m.towable.savedAt = saved.plans[m.month]?.savedAt || null;
        }
      }
      return json(schedule);
    } catch (e) {
      if ([409,400].includes(e?.status)) return json({error:e.message},e.status);
      return json({error:'Towable 排程暂时不可用 / Towable schedule unavailable'},503);
    }
  });
  app.get('/api/production-planning', async c => {
    try {
      const [{ sources, line }, shared] = await Promise.all([currentLine(c.req.query('refresh') === '1'),sharedProduction.read()]);
      const annual = productionPlanning({ line: productionLineDisplay(line), sources, cnCalendar });
      if (shared.targets) {
        annual.savedAt = shared.savedAt;
        for (const t of shared.targets) {
          const row = annual.capacity.find(m => m.month === t.month);
          if (row) Object.assign(row,{total:t.au,towable:t.Towable,srm:t.SRM,srv:t.SRV});
        }
      }
      return json(annual);
    } catch {
      return json({ error: '生产计划暂时读取不到，请稍后重试。 / Production planning is temporarily unavailable.' }, 502);
    }
  });
  app.get('/api/production-line', async c => {
    try {
      const [ctx,shared,towable] = await Promise.all([currentLine(c.req.query('refresh') === '1'),sharedProduction.read(),towablePlans.read()]);
      const { sources, rolling, balanced, stockAdjustments } = ctx;
      const line = shared.targets || towable.version
        ? monthlyProduction({ ...ctx,...shared,towable,targets:planningTargets(shared) }).line : ctx.line;
      // Display-only additions (after every plan fingerprint is taken): SAP Plan / Production order and the Melbourne-port reading.
      const display = productionLineDisplay(line), orders = await sapOrders.current(), today = dayInSydney(new Date());
      display.rows = display.rows.map(r => r.empty || !r.chassis ? r : { ...r, sapOrder: sapOrderView(orders.rows.get(normalizeChassis(r.chassis))), port: r.group === 'sea' ? portStatus(r.live?.ship, today) : undefined });
      return json({ ...display, sapOrders: { at: orders.at, count: orders.count, error: orders.error }, balanced, stockAdjustments, stockRolling: { ...rolling, items: undefined, monthly: undefined }, groups: BOARD_GROUPS, stages: STAGES, sources: sources.status, refreshing: sources.refreshing });
    } catch (e) { return json({ error: message(e, '产线数据暂时读取不到') }, 502); }
  });
  // ---- 产线顺序 → 排产表 · Orderlist: preview (difference analysis), Excel, overwrite, undo the last overwrite ----
  async function orderlistSyncPlan(force = false) {
    const { line, state, etag, sources } = await currentLine(force);
    return { plan: planOrderlistSync(state, sortLineRows(productionLineDisplay(line).rows)), state, etag, sources };
  }
  // Planning, 2026-12-01: overwrite once right after this version goes live ("你直接覆盖掉吧"). Only when the Orderlist
  // was never overwritten before and every production-line source has loaded without error; later overwrites are by hand.
  // ORDERLIST_SYNC_ON_START=false switches it off.
  app.runOrderlistSyncOnce = async () => {
    const { plan, state, etag, sources } = await orderlistSyncPlan(false);
    if (!state) return { skipped: 'no state' };
    if (state.orderlistSync?.history?.length) return { skipped: 'done before' };
    const bad = Object.entries(sources.status || {}).filter(([, v]) => v?.configured !== false && (!v?.at || v?.error)).map(([k]) => k);
    if (bad.length) return { retry: true, skipped: 'sources not ready: ' + bad.join(', ') };
    if (!plan.moves.length) return { skipped: 'already in order' };
    const next = applyOrderlistSync(state, plan, { by: '自动 · 上线后首次按产线覆盖', now: new Date().toISOString() });
    await store.writeState(next, etag);
    return { applied: plan.moves.length };
  };
  // Planning, 2026-12-03: "得自动覆盖", then "早上7点更新一次，晚上10点更新一次" — the Orderlist follows the production line by itself, twice
  // a day: from each scheduled hour the production tick (every 10 minutes) tries until one run has gone through in
  // that slot (sources not loaded → it tries again at the next tick). It overwrites only when
  // the line order differs and every production-line source has loaded without error. SRV / SRM never enter the Orderlist
  // (planOrderlistSync). The button on 排产表 still works any time, and 撤回上次覆盖 undoes the last overwrite.
  // ORDERLIST_AUTO_SYNC=false switches it off.
  const AUTO_BY = '自动 · 按产线覆盖';
  // Two runs a day (Planning, 2026-12-03): 07:00 and 22:00 Sydney time (AEST / AEDT) by default; ORDERLIST_AUTO_HOURS="7,22".
  const autoHours = [...new Set(String(env.ORDERLIST_AUTO_HOURS || '7,22').split(',').map(h => Number(h.trim())).filter(h => Number.isInteger(h) && h >= 0 && h <= 23))].sort((a, b) => a - b);
  const sydneyHour = d => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Australia/Sydney', hour: '2-digit', hourCycle: 'h23' }).format(d));
  // The run a moment belongs to: '<day>@<hour>' of the latest scheduled hour already reached today, '' before the first.
  const slotOf = d => { const h = sydneyHour(d), hour = autoHours.filter(x => x <= h).pop(); return hour === undefined ? '' : `${dayInSydney(d)}@${hour}`; };
  let orderlistAutoSlot = '', orderlistAutoRun = null;
  app.runOrderlistSyncAuto = ({ force = false, now = new Date() } = {}) => {
    if (env.ORDERLIST_AUTO_SYNC === 'false') return Promise.resolve({ skipped: 'disabled' });
    const slot = slotOf(now);
    if (!force && (!slot || orderlistAutoSlot === slot)) return Promise.resolve({ skipped: 'not now' });
    orderlistAutoRun ??= (async () => {
      const { plan, state, etag, sources } = await orderlistSyncPlan(false);
      if (!state) return { skipped: 'no state' };
      const last = state.orderlistSync?.last;
      // one run per slot, also across a restart: an automatic run (or an undo of one) already in this slot counts
      if (!force && last?.by === AUTO_BY && slotOf(new Date(last.at)) === slot) { orderlistAutoSlot = slot; return { skipped: 'done in this slot' }; }
      const bad = Object.entries(sources.status || {}).filter(([, v]) => v?.configured !== false && (!v?.at || v?.error)).map(([k]) => k);
      if (bad.length) return { skipped: 'sources not ready: ' + bad.join(', ') };
      if (!plan.moves.length) { orderlistAutoSlot = slot; return { skipped: 'already in order' }; }
      const next = applyOrderlistSync(state, plan, { by: AUTO_BY, now: new Date().toISOString(), migration: true });
      await store.writeState(next, etag);
      orderlistAutoSlot = slot;
      viewCache.key = ''; lineDates = { at: 0, body: '' };
      console.log(`Orderlist auto overwrite: ${plan.moves.length} moved`);
      return { applied: plan.moves.length };
    })().finally(() => { orderlistAutoRun = null; });
    return orderlistAutoRun;
  };
  // ---- Orderdesk → Dealer Portal /schedule (Planning, 2026-12-15) ----
  // Written after the 07:00 / 22:00 排产表 overwrite slot, after a SAP Commerce import that changed orders, and from the
  // button; PORTAL_SCHEDULE_SYNC=on + a Portal credential switch the writing on (the preview works without them).
  const portalSchedule = createPortalScheduleSync({ env, firebase, currentLine, sapOrders });
  let portalScheduleSlot = '';
  app.runPortalScheduleAuto = ({ now = new Date() } = {}) => {
    const slot = slotOf(now);
    if (!portalSchedule.enabled || !slot || portalScheduleSlot === slot) return Promise.resolve({ skipped: 'not now' });
    return portalSchedule.run({ trigger: 'scheduled', by: '自动 · 排产表覆盖后' }).then(r => { if (!String(r.skipped || '').startsWith('sources not ready')) portalScheduleSlot = slot; return r; });
  };
  // A customer name changed in Orderdesk (工作台 / 更改客户名字) reaches the Dealer Portal /schedule about a minute later:
  // one write for all the names changed within that minute. Nothing happens while the Portal writing is switched off.
  let portalSoonTimer = null;
  const portalScheduleSoon = by => {
    if (!portalSchedule.enabled || portalSoonTimer) return;
    portalSoonTimer = setTimeout(() => { portalSoonTimer = null; portalSchedule.run({ trigger: 'customer-edit', by }).catch(e => console.error('Portal /schedule write after a customer edit failed:', e.message)); }, 60000);
    portalSoonTimer.unref?.();
  };
  app.runPortalScheduleAfterImport = () => portalSchedule.run({ trigger: 'commerce-import', by: '自动 · SAP Commerce 导入后' });
  app.get('/api/portal-schedule', async () => {
    try { return json(await portalSchedule.preview()); }
    catch (e) { return json({ error: message(e, 'Dealer Portal schedule 暂时读取不到') }, 502); }
  });
  app.post('/api/portal-schedule', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try { return json(await portalSchedule.run({ trigger: 'manual', by: auth.user(c.req.raw)?.name || 'Planning' })); }
    catch (e) { return json({ error: message(e, '写入 Dealer Portal 失败') }, 502); }
  });
  const syncLast = state => { const l = state?.orderlistSync?.last; return l ? { ...l, moves: undefined } : null; };
  app.get('/api/orderlist-sync', async c => {
    try {
      const { plan, state, etag } = await orderlistSyncPlan(c.req.query('refresh') === '1');
      return json({ token: plan.token, summary: plan.summary, rows: plan.rows, lineOnly: plan.lineOnly, stay: plan.stay, last: syncLast(state), history: state.orderlistSync?.history || [], revision: Number(etag) });
    } catch (e) { return json({ error: message(e, '产线顺序暂时读取不到') }, 502); }
  });
  app.get('/api/orderlist-sync/report.xlsx', async () => {
    try {
      const { plan } = await orderlistSyncPlan(false), at = new Date().toISOString();
      const bytes = await orderlistSyncWorkbook(plan, { generatedAt: at });
      return new Response(Uint8Array.from(bytes).buffer, { headers: { ...noStore, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="Orderlist-vs-production-line-${dayInSydney()}.xlsx"` } });
    } catch (e) { return json({ error: message(e, '差异分析导出失败') }, 502); }
  });
  app.post('/api/orderlist-sync/apply', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 1000), { plan, state, etag } = await orderlistSyncPlan(false);
      if (!body.token || body.token !== plan.token) throw conflict('产线顺序或排产表已变化，请重新预览后再覆盖');
      const next = applyOrderlistSync(state, plan, { by: auth.user(c.req.raw)?.name || 'Planning', now: new Date().toISOString() });
      const saved = await store.writeState(next, etag);
      return json({ ok: true, moved: plan.moves.length, revision: saved.revision });
    } catch (e) { return json({ error: message(e, '覆盖失败') }, e.status || 400); }
  });
  app.post('/api/orderlist-sync/undo', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      await planningBody(c, 1000); const { state, etag } = await store.readState();
      if (!state) throw new Error('订单数据尚未导入');
      const saved = await store.writeState(revertOrderlistSync(state, { by: auth.user(c.req.raw)?.name || 'Planning', now: new Date().toISOString() }), etag);
      return json({ ok: true, revision: saved.revision });
    } catch (e) { return json({ error: message(e, '撤回失败') }, e.status || 400); }
  });
  // ---- 更改客户名字: the five dealerships change their own orders' customer names; history below ----
  app.get('/api/dealer-customers', async c => {
    try {
      const { state, etag } = await stateView(); if (!state) throw new Error('订单数据尚未导入');
      return json({ ...dealerCustomerView(state, { completed: c.req.query('completed') === '1', all: c.req.query('all') === '1' }), revision: Number(etag) });
    } catch (e) { return json({ error: message(e, '客户名数据暂时读取不到') }, 502); }
  });
  app.post('/api/dealer-customers', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 2000), { state, etag } = await store.readState();
      if (!state) throw new Error('订单数据尚未导入');
      const next = editDealerCustomer(state, { chassis: body.chassis, customer: body.customer, by: body.by, now: new Date().toISOString(), anyDealer: body.scope === 'planning' });   // 工作台: any dealer's order
      const saved = await store.writeState(next, etag);
      portalScheduleSoon('自动 · Orderdesk 改客户名后');
      return json({ ok: true, revision: saved.revision });
    } catch (e) { return json({ error: message(e, '保存失败') }, e.status || 400); }
  });
  // ---- 排产表: 澳洲下线 (the production line's AU finish) per chassis, next to the request date. Small, cached 5 minutes. ----
  let lineDates = { at: 0, body: '' }, lineDatesRun = null;
  app.get('/api/line-dates', async c => {
    try {
      if (!lineDates.body || Date.now() - lineDates.at > 5 * 60 * 1000 || c.req.query('refresh') === '1') {
        lineDatesRun ??= (async () => {
          const { line } = await currentLine(false), dates = {};
          for (const r of productionLineDisplay(line).rows) {
            if (r.empty || !r.chassis) continue;
            const id = normalizeChassis(r.chassis); if (id && !dates[id]) dates[id] = [r.auEnd || '', r.group || ''];
          }
          lineDates = { at: Date.now(), body: JSON.stringify({ at: new Date().toISOString(), dates }) };
        })().finally(() => { lineDatesRun = null; });
        await lineDatesRun;
      }
      return new Response(lineDates.body, { headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8' } });
    } catch (e) { return json({ error: message(e, '产线数据暂时读取不到') }, 502); }
  });
  // ---- 排产表: VIN per chassis from SAP (pushed by the Planning PC with the Plan / Production orders) ----
  app.get('/api/sap-vins', async () => {
    const o = await sapOrders.current();
    return new Response(JSON.stringify({ at: o.at || '', error: o.error || '', vins: o.vins ? Object.fromEntries(o.vins) : {} }), { headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8' } });
  });
  // ---- 需求交付日期 接受 / 不接受: recorded on the order and in its change log; nothing is rescheduled ----
  app.post('/api/request-decision', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 2000), { state, etag } = await store.readState();
      if (!state) throw new Error('订单数据尚未导入');
      const key = normalizeChassis(body.chassis), now = new Date().toISOString();
      const next = decideRequestDate(state, { chassis: key, decision: body.decision, by: auth.user(c.req.raw)?.name || 'Planning', now });
      const saved = next === state ? { revision: Number(etag) } : await store.writeState(next, etag);
      // The page patches this one order (and its log entry) in place instead of reloading every order.
      return json({ ok: true, revision: saved.revision, order: next.orders[key], event: next.events[`requestDecision_${key}_${now.replace(/\D/g, '').slice(0, 17)}`] || null });
    } catch (e) { return json({ error: message(e, '保存失败') }, e.status || 400); }
  });
  // Dealer analysis (our five dealerships): the same computation, only the dealership part.
  app.get('/api/dealer-analysis', async c => {
    try {
      const { sources, line } = await currentLine(c.req.query('refresh') === '1');
      return json({ today: line.today, dealership: line.dealership, logistics: line.dealership ? buildDealerLogistics(line.rows, { dealers: sources.dealers, today: line.today }) : null, counts: line.counts, sources: { portal: sources.status.portal, dealers: sources.status.dealers, plan: sources.status.plan, longtree: sources.status.longtree, prod: sources.status.prod }, refreshing: sources.refreshing });
    } catch (e) { return json({ error: message(e, 'Dealer 分析暂时读取不到') }, 502); }
  });

  // ---- Reallocation (转配): Portal requests vs CRM report vs Orderdesk schedule ----
  // Memory matters here (512 MB instance, page polled every 5 minutes): the state is read without copying it, the
  // 3 MB Commerce index is reduced to a small map as soon as it arrives, and the computed view is reused until the
  // Orderdesk revision or one of the sources changes.
  let viewCache = { key: '', view: null, body: '' };
  const reallocationSource = createReallocationSource({ portalUrl: (env.PORTAL_DATABASE_URL || PORTAL_DATABASE_URL).replace(/\/+$/, '') + '/reallocation', commerceUrl: env.COMMERCE_DATABASE_URL || undefined,
    mapCommerce: commerceIndex });
  const stateView = () => (store.viewState || store.readState)();
  // Maintenance reads only the SAP index. Opening this page must not run any Portal or scheduling actions.
  app.get('/api/sap-names', async c => {
    try {
      const commerce = await reallocationSource.commerceOnly({ force: c.req.query('refresh') === '1' });
      const { state, etag } = await stateView();
      if (!state) throw new Error('订单数据尚未导入 / No orders loaded');
      return json({ ...sapNameView(state, commerce.rows), revision: Number(etag), commerce: commerce.status });
    } catch (e) { return json({ error: message(e, 'SAP 名称读取失败') }, 502); }
  });
  app.post('/api/sap-names', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 2000), { state, etag } = await stateView();
      if (!state) throw new Error('订单数据尚未导入 / No orders loaded');
      if (body?.revision !== Number(etag)) throw conflict(STALE_MESSAGE);
      const next = editSapName(state, body, { by: auth.user(c.req.raw)?.name || 'Planning' });
      const saved = await store.writeRefs(next.refs, etag);
      return json({ ok: true, revision: saved.revision });
    } catch (e) {
      if (e.message === STALE_MESSAGE) return json({ error: STALE_MESSAGE + ' / Data changed, refresh and retry' }, 409);
      return json({ error: message(e, '保存失败') }, e.status || 400);
    }
  });
  async function reallocationView(force = false) {
    const { state, etag } = await stateView();
    if (!state) throw new Error('订单数据尚未导入');
    const [src, copy] = await Promise.all([reallocationSource.current({ force }), portal.current({ force }).catch(e => ({ raw: {}, error: message(e, 'Portal') }))]);
    const key = [etag, src.status.portal.at, src.status.deleted?.at || '', src.status.commerce?.at || '', copy.at || '', copy.error || ''].join('|');
    if (viewCache.key === key) return viewCache.view;
    const result = buildReallocations({ requests: collectRequests(src.requests, state.reallocations?.manual), deleted: collectDeleted(src.deleted), state, portalSchedule: portalScheduleIndex(copy.raw?.schedule), commerce: src.commerce });
    const view = { ...result, workLogPending: noteDispatched(state, result.rows) !== state, revision: Number(etag), crmReportDate: state.meta?.lastReportDate || '', crmImportedAt: state.meta?.lastImport?.processedAt || '',
      sources: { ...src.status, schedule: { at: copy.at || '', error: copy.error || '' } } };
    // The page only lists dispatched vehicles in a compact, collapsed list: send them without the per-row detail.
    const slim = { ...view, rows: view.rows.map(r => r.bucket === 'done' ? { doneAt: r.doneAt, chassis: r.chassis, requestId: r.requestId, source: r.source, from: r.from, to: r.to, at: r.at, bucket: r.bucket, productionStatus: r.productionStatus, model: r.model, customer: r.customer, flags: [], history: [] } : r) };
    viewCache = { key, view, body: JSON.stringify(slim) };
    return view;
  }
  // A request whose new dealer is shown by both SAP and the Portal schedule (API) is applied without Planning: the order
  // and its Orderlist row move to the new dealer (same as 确认) and the row goes to History. REALLOCATION_AUTO_APPLY=false stops it.
  const reallocationAuto = env.REALLOCATION_AUTO_APPLY !== 'false';
  let autoRun = null;
  app.runReallocationAuto = ({ force = false } = {}) => {
    if (!reallocationAuto) return Promise.resolve({ applied: 0, disabled: true });
    autoRun ??= (async () => {
      const view = await reallocationView(force), ready = view.rows.filter(r => r.ready);
      const newlyDone = view.workLogPending;
      if (!ready.length && !newlyDone) return { applied: 0 };
      const { state, etag } = await store.readState(), now = new Date().toISOString();
      if (Number(etag) !== view.revision) return { applied: 0, skipped: 'stale' };
      let next = noteDispatched(state, view.rows, now); const applied = [];   // work log: vans that just became 已发运
      for (const r of ready) {
        const o = next.orders?.[r.chassis];
        if (!o || o.status === 'cancelled' || o.dealer === r.to) continue;
        next = confirmReallocation(next, { chassis: r.chassis, requestId: r.requestId, to: r.to, by: '自动 · SAP 已是新 Dealer', now, auto: true });
        applied.push(r.chassis);
      }
      if (next === state) return { applied: 0 };
      await store.writeState(next, etag);
      viewCache.key = '';
      if (!applied.length) return { applied: 0, logged: true };
      console.log(`Reallocation auto-applied ${applied.length}: ${applied.join(', ')}`);
      return { applied: applied.length, chassis: applied };
    })().finally(() => { autoRun = null; });
    return autoRun;
  };
  // A customer name typed on the Portal's Reallocation page (request.customerEdit) becomes the Orderdesk order's customer,
  // with the same rules as the 更改客户名字 page. Read with the requests; each edit is applied once. PORTAL_CUSTOMER_SYNC=false stops it.
  const portalCustomerSync = env.PORTAL_CUSTOMER_SYNC !== 'false';
  let customerRun = null;
  app.runPortalCustomerSync = ({ force = false } = {}) => {
    if (!portalCustomerSync) return Promise.resolve({ applied: 0, disabled: true });
    customerRun ??= (async () => {
      const src = await reallocationSource.current({ force }), edits = collectCustomerEdits(src.requests);
      if (!edits.length) return { applied: 0 };
      const seen = await stateView();                                   // no copy of the state unless something is pending
      if (!seen.state || !pendingPortalCustomerEdits(seen.state, edits).length) return { applied: 0 };
      const { state, etag } = await store.readState(), result = applyPortalCustomerEdits(state, edits, { now: new Date().toISOString() });
      if (result.state === state) return { applied: 0 };
      await store.writeState(result.state, etag);
      viewCache.key = '';
      if (result.applied.length) console.log(`Portal customer names applied ${result.applied.length}: ${result.applied.map(a => a.chassis).join(', ')}`);
      return { applied: result.applied.length, chassis: result.applied.map(a => a.chassis), written: true };
    })().finally(() => { customerRun = null; });
    return customerRun;
  };

  // Customer names typed by independent dealers on their own Dealer Portal page (orderCustomerNames in the Portal's
  // Firebase, read-only; lib/workbench.mjs). Checked every 10 minutes: the node is small, and the order state is only
  // copied when an edit is new. After an edit is applied the Portal /schedule is written again so the Portal shows
  // Orderdesk's result. DEALER_PORTAL_NAMES_SYNC=false stops it.
  const dealerNamesSync = env.DEALER_PORTAL_NAMES_SYNC !== 'false';
  const dealerNamesUrl = (env.PORTAL_DATABASE_URL || PORTAL_DATABASE_URL).replace(/\/+$/, '') + `/${DEALER_PORTAL_NAMES_PATH}.json`;
  let dealerNamesRun = null, dealerNamesStatus = { at: '', error: '', edits: 0 };
  app.runDealerPortalNames = ({ fetcher = fetch } = {}) => {
    if (!dealerNamesSync) return Promise.resolve({ applied: 0, disabled: true });
    dealerNamesRun ??= (async () => {
      try {
        const r = await fetcher(dealerNamesUrl, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error(`Dealer Portal orderCustomerNames HTTP ${r.status}`);
        const node = await r.json(), seen = await stateView();
        if (!seen.state) return { applied: 0 };
        const edits = collectDealerPortalNames(node, seen.state.orders);
        dealerNamesStatus = { at: new Date().toISOString(), error: '', edits: edits.length };
        if (!pendingPortalCustomerEdits(seen.state, edits, 'dealerPortalEdit').length) return { applied: 0 };
        const { state, etag } = await store.readState();
        const result = applyPortalCustomerEdits(state, collectDealerPortalNames(node, state.orders), { now: new Date().toISOString(), by: DEALER_PORTAL_BY, source: 'dealer-portal', markerField: 'dealerPortalEdit' });
        if (result.state === state) return { applied: 0 };
        await store.writeState(result.state, etag);
        viewCache.key = '';
        if (result.applied.length) { console.log(`Dealer Portal customer names applied ${result.applied.length}: ${result.applied.map(a => a.chassis).join(', ')}`);
          await portalSchedule.run({ trigger: 'dealer-customer', by: '自动 · Dealer 改客户名后' }).catch(e => console.error('Portal /schedule write after a dealer edit failed:', e.message)); }
        return { applied: result.applied.length, chassis: result.applied.map(a => a.chassis) };
      } catch (e) { dealerNamesStatus = { ...dealerNamesStatus, at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) }; throw e; }
    })().finally(() => { dealerNamesRun = null; });
    return dealerNamesRun;
  };
  app.get('/api/production-order-release', async c => {
    try {
      const refresh = c.req.query('refresh');
      const [{ line, sources, state }, sap] = await Promise.all([
        currentLine(refresh === '1', false, refresh === 'plan' ? 'force' : 'wait'), sapOrders.current(),
      ]);
      const view = buildProductionOrderRelease({ line: productionLineDisplay(line), state, sources, sapOrders: sap.rows });
      const warnings = ['portal', 'sap', 'prod', 'longtree', 'tms'].filter(key => sources.status?.[key]?.error);
      if (!view.weeksAvailable || sources.status?.plan?.error) warnings.push('plan');
      if (sap.error) warnings.push('sapOrders');
      return json({ ...view, sapAt: sap.at, scheduleAt: sources.status?.plan?.at || '', warnings });
    } catch (e) { return json({ error: message(e, '暂时无法读取生产订单和排程') }, 502); }
  });

  // ---- 工作台: SAP orders still to do, new orders / request dates to decide, customer-name changes (lib/workbench.mjs) ----
  app.get('/api/workbench', async c => {
    try {
      const days = Math.min(120, Math.max(7, Number(c.req.query('days')) || 30));
      const { line, sources } = await currentLine(c.req.query('refresh') === '1'), orders = await sapOrders.current(), { state } = await stateView();
      const view = buildWorkbench({ state, lineRows: productionLineDisplay(line).rows, campervanWeeks: sources.campervanWeeks, sapOrders: orders.rows, today: dayInSydney(new Date()), days });
      return json({ ...view, sapOrders: { at: orders.at, count: orders.count, error: orders.error }, dealerNames: { enabled: dealerNamesSync, ...dealerNamesStatus }, sources: sources.status });
    } catch (e) { return json({ error: message(e, '工作台数据暂时读取不到') }, 502); }
  });
  app.post('/api/workbench-note', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 2000), { state, etag } = await store.readState();
      if (!state) throw new Error('订单数据尚未导入');
      const now = new Date().toISOString(), next = setWorkbenchNote(state, { chassis: body.chassis, text: body.text, by: auth.user(c.req.raw)?.name || 'Planning', now });
      if (next !== state) await store.writeState(next, etag);
      const note = next.workbenchNotes?.[normalizeChassis(body.chassis)];
      return json({ ok: true, note: note || null });
    } catch (e) { return json({ error: message(e, '保存失败') }, e.status || 400); }
  });
  // Regent 生产 (order.productionStatus) from the live sources of the 产线 — SAP goods issue, the AU production location,
  // Longtree — instead of the workbook value of 4 Nov (lib/live-production-status.mjs). At most every 30 minutes; nothing is
  // written unless a status changed, and nothing at all while a source has not loaded. PRODUCTION_STATUS_SYNC=false: off.
  const STATUS_SYNC_MS = 30 * 60000;
  let statusSyncAt = 0, statusSyncRun = null;
  app.runProductionStatusSync = ({ force = false } = {}) => {
    if (env.PRODUCTION_STATUS_SYNC === 'false') return Promise.resolve({ changed: 0, disabled: true });
    if (!force && Date.now() - statusSyncAt < STATUS_SYNC_MS) return Promise.resolve({ changed: 0, skipped: 'recent' });
    statusSyncRun ??= (async () => {
      const { line, sources, state, etag } = await currentLine(force, true);
      const blocked = statusSourceProblems(sources.status);
      if (!state || blocked.length) return { changed: 0, skipped: 'sources', blocked };
      const now = new Date();
      const plan = planLiveProductionStatus(state, { rows: line.rows, sap: sources.portal, prod: sources.prod,
        motorhomeDispatch:sources.motorhomeDispatch, today: dayInSydney(now) });
      const result = applyLiveProductionStatus(state, plan, { now: now.toISOString() });
      if (result.state !== state) await store.writeState(result.state, etag);
      statusSyncAt = Date.now();
      if (result.state === state) return { changed: 0 };
      viewCache.key = ''; lineDates = { at: 0, body: '' };
      console.log(`Production status sync: ${result.changed} updated, ${result.finished} finished`);
      return { changed: result.changed, finished: result.finished };
    })().finally(() => { statusSyncRun = null; });
    return statusSyncRun;
  };
  app.get('/api/reallocations', async c => {
    try {
      let view = await reallocationView(c.req.query('refresh') === '1');
      // A write changes the revision this page sends back with its own actions: build the view again after one.
      try { const r = await app.runPortalCustomerSync(); if (r.written) view = await reallocationView(false); } catch (e) { console.error('Portal customer sync failed:', message(e, '')); }
      if (view.rows.some(r => r.ready) || view.workLogPending) { try { const r = await app.runReallocationAuto(); if (r.applied) await reallocationView(false); } catch (e) { console.error('Reallocation auto-apply failed:', message(e, '')); } }
      return new Response(viewCache.body, { headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8' } });
    }
    catch (e) { return json({ error: message(e, 'Reallocation 数据暂时读取不到') }, 502); }
  });
  const reallocationWrite = (fallback, change) => async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 60000), { state, etag } = await store.readState();
      if (!state) throw new Error('订单数据尚未导入');
      if (body.revision !== undefined && String(body.revision) !== String(etag)) throw conflict('数据已被更新，请刷新后重试');
      const next = await change(state, body, { by: auth.user(c.req.raw)?.name || 'Planning', now: new Date().toISOString() });
      const saved = await store.writeState(next, etag);
      return json({ ok: true, revision: saved.revision });
    } catch (e) { return json({ error: message(e, fallback) }, e.status || 400); }
  };
  // Only a request that is still the latest for its chassis, not dispatched and already shown by SAP can be confirmed.
  app.post('/api/reallocations/confirm', reallocationWrite('确认失败', async (state, body, who) => {
    const view = await reallocationView(false), items = Array.isArray(body.items) ? body.items : [body];
    if (!items.length || items.length > 500) throw new Error('确认列表无效');
    let next = state;
    for (const item of items) {
      const chassis = String(item?.chassis || '').replace(/[-\s]/g, '').toUpperCase(), row = view.rows.find(r => r.chassis === chassis);
      if (!row || row.requestId !== item.requestId) throw conflict(`${chassis}：转配申请已变化，请刷新后重试`);
      if (row.bucket !== 'awaiting') throw conflict(`${chassis}：` + (row.bucket === 'done' ? '已发运，无需确认' : row.bucket === 'confirmed' ? '已经确认' : 'SAP 还没有显示新 Dealer，不能确认'));
      next = confirmReallocation(next, { chassis: row.chassis, requestId: row.requestId, to: row.to, ...who });
    }
    return next;
  }));
  // 工作台 › 改客户 / Dealer: move one order to another dealer by hand; the Dealer Portal /schedule follows about a minute later.
  app.post('/api/order-dealer', reallocationWrite('保存失败', (state, body, who) => { const next = changeOrderDealer(state, { chassis: body.chassis, to: body.dealer, ...who }); portalScheduleSoon('自动 · Orderdesk 改 Dealer 后'); return next; }));
  app.post('/api/reallocations/dismiss', reallocationWrite('删除失败', (state, body, who) => dismissReallocation(state, { chassis: body.chassis, requestId: body.requestId, ...who })));
  // 转配核对 › 排产表变更: Orderdesk's own schedule changes per day (lib/schedule-change-log.mjs), read-only.
  app.get('/api/schedule-change-log', async () => {
    try { const { state } = await stateView(); return json(buildScheduleChangeLog(state, { today: dayInSydney(new Date()), days: 14 })); }
    catch (e) { return json({ error: message(e, '读取失败') }, 502); }
  });
  app.post('/api/reallocations/undo', reallocationWrite('撤回失败', (state, body, who) => revertReallocation(state, { chassis: body.chassis, ...who })));
  app.post('/api/reallocations/manual', reallocationWrite('添加失败', (state, body, who) => addManualReallocation(state, { chassis: body.chassis, to: body.to, from: body.from, note: body.note, ...who })));
  app.post('/api/reallocations/manual/delete', reallocationWrite('删除失败', (state, body) => deleteManualReallocation(state, { id: String(body.id || '') })));

  // ---- SAP Commerce import: replaces the CRM e-mail report, same applyReport ----
  // The commerceSalesList job refreshes /commerce once a day; each of its runs (meta.runId) is applied here once.
  // COMMERCE_IMPORT_ENABLED=true turns the automatic import on; preview works at any time and writes nothing.
  const commerceImport = createCommerceImportSource({ url: env.COMMERCE_DATABASE_URL && env.COMMERCE_DATABASE_URL !== 'off' ? env.COMMERCE_DATABASE_URL : COMMERCE_DATABASE_URL });
  const commerceNewSince = /^\d{4}-\d{2}-\d{2}$/.test(env.COMMERCE_IMPORT_NEW_SINCE || '') ? env.COMMERCE_IMPORT_NEW_SINCE : '2026-11-01';
  async function runCommerceImport({ dryRun = false, trigger = 'manual' } = {}) {
    const meta = await commerceImport.meta();
    if (!meta?.runId || !meta.lastRun) throw new Error('SAP Commerce 还没有同步记录');
    // The 10-minute check must stay cheap: whether there is anything to do is decided on the cached state (no copy).
    // A preview only reads (applyReport never mutates its input), so it also works on the cached state; only a real
    // import takes its own writable copy.
    const seen = await stateView(); if (!seen.state) throw new Error('请先导入初始订单');
    const reportDate = runDay(meta), today = dayInSydney();
    const already = s => s.meta?.commerceImport?.runId === meta.runId ? { skipped: 'already', runId: meta.runId, summary: s.meta.commerceImport.summary } : null;
    if (!dryRun && already(seen.state)) return already(seen.state);
    if (!reportDate || reportDate > today) throw new Error('SAP Commerce 同步日期无效');
    if (seen.state.meta?.lastReportDate && reportDate < seen.state.meta.lastReportDate) return { skipped: 'older', runId: meta.runId, reportDate, lastReportDate: seen.state.meta.lastReportDate };
    const { state, etag } = dryRun ? seen : await store.readState();
    if (!dryRun && already(state)) return already(state);
    // Open reallocations are never auto-cancelled; when that list cannot be read, no cancellation is applied at all.
    let hold = new Set(), holdAll = false;
    try { hold = new Set((await reallocationView(false)).rows.filter(r => r.bucket === 'checking' || r.bucket === 'awaiting').map(r => r.chassis)); } catch { holdAll = true; }
    const { records, stats } = commerceRecords({ index: await commerceImport.index(), fields: meta.indexFields, orders: state.orders, newSince: commerceNewSince, hold, holdAll });
    if (records.length < 1 || records.length > 30000) throw new Error('SAP Commerce 无有效记录');
    const active = Object.values(state.orders).filter(o => o.status === 'active').length, cancels = records.filter(r => r.quoteStatus === 'CANCELLED' && state.orders[r.chassis]?.status === 'active').length;
    // The same kind of guard commerce_sync has: a broken SAP read must not empty the schedule.
    if (cancels > Math.max(20, active * 0.03)) throw new Error(`SAP Commerce 一次要取消 ${cancels} 台在排车辆，超出安全上限，已停止 / ${cancels} cancellations exceed the safety limit`);
    const now = new Date().toISOString(), batchId = await reportFingerprint(records, reportDate);
    const result = applyReport(state, records, { batchId, fileName: `SAP Commerce ${meta.runId}`, businessDate: reportDate, reportDate, now });
    const info = { runId: meta.runId, sapRunAt: meta.lastRun, reportDate, trigger, stats: { ...stats, heldAll: holdAll }, summary: result.summary, duplicate: result.duplicate };
    if (dryRun) {
      const changes = Object.values(result.state.events).filter(e => !state.events?.[e.id]).map(e => ({ chassis: e.chassis, dealer: e.dealer, type: e.type, changes: e.changes }));
      return { ...info, dryRun: true, changes: changes.slice(0, 500), enabled: commerceEnabled, newSince: commerceNewSince };
    }
    const next = result.duplicate ? state : result.state;
    next.meta = { ...next.meta, lastReportDate: reportDate, commerceImport: { runId: meta.runId, sapRunAt: meta.lastRun, reportDate, importedAt: now, trigger, summary: result.summary, stats: { ...stats, heldAll: holdAll, skippedNeverInCrm: stats.skippedNeverInCrm.length } } };
    await store.writeState(next, etag);
    if (!result.duplicate && (result.summary?.newCount || result.summary?.changedCount || result.summary?.cancelledCount))
      app.runPortalScheduleAfterImport?.().catch(e => console.error('Portal /schedule write after import failed:', e.message));
    return info;
  }
  app.runCommerceImport = runCommerceImport;
  app.get('/api/commerce-import', async () => {
    try {
      const [{ state }, meta] = await Promise.all([stateView(), commerceImport.meta().catch(() => null)]);
      // What each of the last daily imports changed (shown on the 转配核对 page): the change-log events of that batch.
      const batches = Object.values(state?.imports || {}).filter(i => String(i.fileName || '').startsWith('SAP Commerce')).sort((a, b) => String(b.processedAt).localeCompare(String(a.processedAt))).slice(0, 7);
      const ids = new Set(batches.map(b => b.id)), byBatch = new Map(batches.map(b => [b.id, []]));
      for (const e of Object.values(state?.events || {})) if (ids.has(e.batchId)) byBatch.get(e.batchId).push({ chassis: e.chassis, orderId: e.orderId, dealer: e.dealer, type: e.type, changes: e.changes || [] });
      const history = batches.map(b => ({ id: b.id, run: String(b.fileName).replace('SAP Commerce ', ''), reportDate: b.reportDate, processedAt: b.processedAt, newCount: b.newCount, changedCount: b.changedCount, cancelledCount: b.cancelledCount, changes: byBatch.get(b.id).slice(0, 300) }));
      return json({ enabled: commerceEnabled, newSince: commerceNewSince, last: state?.meta?.commerceImport || null, history,
        sap: meta ? { runId: meta.runId, lastRun: meta.lastRun, vehicles: meta.vehicles, ready: REQUIRED_FIELDS.every(f => meta.indexFields?.includes(f)) } : null,
        pending: Boolean(meta?.runId && state?.meta?.commerceImport?.runId !== meta.runId) });
    } catch (e) { return json({ error: message(e, 'SAP Commerce 状态读取失败') }, 502); }
  });
  app.post('/api/commerce-import', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const { action } = await planningBody(c, 1000); if (!['preview', 'run'].includes(action)) throw new Error('操作无效');
      return json(await runCommerceImport({ dryRun: action === 'preview', trigger: 'manual' }));
    } catch (e) { return json({ error: message(e, 'SAP Commerce 导入失败') }, e.status || 400); }
  });

  function simulationInputs(sources, baseLine, state, supplied, multiplier) {
    if (supplied !== undefined) return supplied;
    const saved = state?.stockForecastPlan?.report;
    if (!saved?.assumptions) return {};
    const known = new Set(sources.forecastDealers.map(d => d.slug));
    const chassis = new Set(baseLine.rows.filter(r => ['au', 'sea', 'cn', 'locked', 'rolling', 'customers'].includes(r.group)).map(r => String(r.chassis).toUpperCase().replace(/[-\s]/g, '')));
    const { defaults } = normalizeSimulationAssumptions({}, sources.forecastDealers, baseLine.rows, state?.stockDisplayModels ?? DISPLAY_MODELS, state?.stockNotOnYardModels ?? NOT_ON_YARD, multiplier);
    const current = new Map(defaults.map(d => [d.slug, d])), previous = new Map((saved.defaults || []).map(d => [d.slug, d]));
    return { ...saved.assumptions, dealers: saved.assumptions.dealers.filter(d => known.has(d.slug)).map(d => {
      const result = { ...d }, old = previous.get(d.slug), next = current.get(d.slug);
      // Defaults follow refreshed sources; deliberate virtual overrides remain intact.
      if (old) for (const field of ['currentStock', 'weeklyStock', 'ideal', 'cap', 'leadDays', 'receiving', 'models'])
        if (JSON.stringify(d[field]) === JSON.stringify(old[field])) result[field] = next[field];
      return result;
    }), auMonthlyProduction: Object.fromEntries(Object.entries(saved.assumptions.auMonthlyProduction || {}).filter(([m]) => m >= baseLine.today.slice(0, 7) && [...sources.auCapacity.keys()].some(d => d.startsWith(m)))), finishDates: Object.fromEntries(Object.entries(saved.assumptions.finishDates || {}).filter(([c]) => chassis.has(c))) };
  }
  async function simulationResponse(c, supplied) {
    let multiplier, months;
    try {
      multiplier = forecastMultiplier(supplied?.multiplier ?? c.req.query('multiplier') ?? 1.3);
      months = Number(supplied?.months ?? c.req.query('months') ?? 8);
      if (![8, 14].includes(months)) throw new Error('预测月份须为8或14 / Forecast months must be 8 or 14');
    } catch (e) { return json({ error: message(e, 'Invalid forecast settings') }, 400); }
    try {
      const { sources, sourceCapacity, baseLine, fingerprint, rolling, state, balanced, stockAdjustments } = await currentLine(supplied?.refresh === true || c.req.query('refresh') === '1');
      if (!sources.forecastDealers) return json({ error: 'Dealer Portal 库存数据尚未读取，不能生成调整建议 / Dealer stock data is not available' }, 503);
      const assumptions = simulationInputs(sources, baseLine, state, supplied?.assumptions, multiplier);
      const report = buildStockSimulation({ dealers: sources.forecastDealers, rows: baseLine.rows, today: baseLine.today, capacity: sourceCapacity, settings: sources.settings, multiplier, months, assumptions, displayModels: state?.stockDisplayModels ?? DISPLAY_MODELS, notOnYardModels: state?.stockNotOnYardModels ?? NOT_ON_YARD });
      return json({ ...report,
        dealerSettingsToken: dealerSettingsToken(sources.forecastDealers),
        lockedLast: baseLine.dealership?.lockedLast || '', adjustedLockedLast: stockAdjustments.basis?.rollingBoundary || '',
        balanced,
        previewToken: forecastPreviewToken(fingerprint, multiplier, months, report.assumptions), expectedPlanId: state?.stockForecastPlan?.id || null,
        savedAt: state?.stockForecastPlan?.savedAt || '', savedCurrent: state?.stockForecastPlan?.fingerprint === fingerprint && state.stockForecastPlan.months === months && state.stockForecastPlan.multiplier === multiplier && JSON.stringify(state?.stockForecastPlan?.report?.assumptions) === JSON.stringify(report.assumptions),
        canSave: !sourceBlockers(sources).length && Boolean(sources.auCapacity?.size), rolling: { ...rolling, aiConfigured: Boolean(env.OPENAI_API?.trim()) },
        sources: sources.status, refreshing: sources.refreshing });
    } catch (e) { return json({ error: message(e, '库存预测暂时无法计算 / Stock forecast is unavailable') }, supplied ? 400 : 502); }
  }
  app.get('/api/stock-forecast', c => simulationResponse(c));
  app.post('/api/stock-forecast/simulate', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try { return await simulationResponse(c, await planningBody(c, 1000000)); }
    catch (e) { return json({ error: message(e, '模拟参数无效') }, 400); }
  });


  app.post('/api/stock-forecast/report.pdf', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 1000000), multiplier = forecastMultiplier(body.multiplier), months = Number(body.months);
      if (![8, 14].includes(months)) throw new Error('预测月份须为8或14');
      const ctx = await currentLine();
      if (!ctx.sources.forecastDealers) throw new Error('Dealer库存数据尚未准备');
      const report = buildStockSimulation({ dealers: ctx.sources.forecastDealers, rows: ctx.baseLine.rows, today: ctx.baseLine.today, capacity: ctx.sourceCapacity, settings: ctx.sources.settings, multiplier, months,
        assumptions: simulationInputs(ctx.sources, ctx.baseLine, ctx.state, body.assumptions, multiplier), displayModels: ctx.state?.stockDisplayModels ?? DISPLAY_MODELS, notOnYardModels: ctx.state?.stockNotOnYardModels ?? NOT_ON_YARD });
      if (body.previewToken !== forecastPreviewToken(ctx.fingerprint, multiplier, months, report.assumptions)) throw conflict('来源或模拟参数已变化，请刷新计算后再下载 / Recalculate before downloading');
      const scheduleOnly = body.format === 'schedule';
      const bytes = scheduleOnly
        ? await (await import('./final-stock-schedule-pdf.mjs')).buildFinalSchedulePdf(report)
        : await (await import('./stock-simulation-pdf.mjs')).buildSimulationPdf({ ...report, sources: ctx.sources.status });
      return new Response(bytes, { headers: { ...noStore, 'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${scheduleOnly ? 'Final_Stock_AU_Schedule' : 'Dealer_Allocations_and_Adjustments'}_${report.today}.pdf"` } });
    } catch (e) { return json({ error: message(e, '报告下载失败 / Report download failed') }, e.status || 400); }
  });

  let rollingBusy = false;
  let rollingJob = null;
  const generateRolling = async (c, suppliedBody) => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    if (rollingBusy) return json({ error: '正在生成排产，请稍后刷新查看。' }, 409);
    rollingBusy = true;
    try {
      const body = suppliedBody || await planningBody(c), ctx = await currentLine();
      if (!ctx.state || body.inputToken !== ctx.fingerprint || body.opinionId !== ctx.state.stockForecastPlan?.id || body.expectedId !== (ctx.state.rollingPlan?.id || null)) throw conflict('来源或排产意见已变化，请刷新后重试。');
      if (!ctx.stockAdjustments.enabled || body.applicationId !== ctx.stockAdjustments.id) throw conflict('请先在产线应用有效的库存调整方案，再重新排产。');
      if (ctx.balanced.confirmation.status !== 'confirmed' || body.confirmationId !== ctx.balanced.confirmation.id) throw conflict('请先确认已保存的库存调整计划作为排产前提，再重新生成。');
      const proposal = await runBalancedRolling({ plan: ctx.state.stockForecastPlan, fingerprint: ctx.fingerprint, line: ctx.baseLine, dealers: ctx.sources.forecastDealers, capacity: ctx.sources.auCapacity,
        settings: ctx.sources.settings, orders: ctx.state.orders, quantity: body.quantity, customerPercent: body.customerPercent, maxStockMonths: body.maxStockMonths, blockers: sourceBlockers(ctx.sources), actor: auth.user(c.req.raw)?.name });
      proposal.applicationId = ctx.stockAdjustments.id;
      const latest = await currentLine();
      if (!latest.stockAdjustments.enabled || latest.stockAdjustments.id !== ctx.stockAdjustments.id || latest.fingerprint !== ctx.fingerprint || latest.state?.stockForecastPlan?.id !== ctx.state.stockForecastPlan.id || latest.balanced.confirmation.status !== 'confirmed' || latest.balanced.confirmation.id !== proposal.confirmationId || sourceBlockers(latest.sources).length) throw conflict('计算期间来源或意见已变化，请刷新后重新生成。');
      ctx.state.rollingPlanHistory = [...(ctx.state.rollingPlanHistory || []), ...(ctx.state.rollingPlan ? [ctx.state.rollingPlan] : [])].slice(-5);
      ctx.state.rollingPlan = proposal;
      ctx.state.stockForecastPlan.admitted = [];
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true, scheduled: proposal.scheduled, newOrders: proposal.newOrders, blocked: proposal.inventoryBlocked, capacityGap: proposal.capacityGap });
    } catch (e) { return json({ error: message(e, '平衡排产失败') }, e.status || 400); }
    finally { rollingBusy = false; }
  };
  app.post('/api/rolling-plan', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    let body; try { body = await planningBody(c); } catch { return json({ error: '请求无效' }, 400); }
    if (!body.background) return generateRolling(c, body);
    if (rollingBusy) return json({ error: '正在生成排产，请稍后刷新查看。' }, 409);
    const job = { id: crypto.randomUUID(), status: 'running', error: '' }; rollingJob = job;
    void generateRolling(c, body).then(async response => {
      const result = await response.json(); job.status = response.ok ? 'done' : 'failed'; job.error = result.error || '';
    }).catch(error => { job.status = 'failed'; job.error = error.message || '排产失败'; });
    return json({ jobId: job.id }, 202);
  });
  app.get('/api/rolling-plan/job', c => {
    if (!rollingJob || rollingJob.id !== c.req.query('id')) return json({ error: '任务已结束或服务已重启，请刷新查看排产结果。' }, 404);
    return json(rollingJob);
  });
  app.get('/api/rolling-plan/report.pdf', async c => {
    try {
      const { state } = await store.readState(), proposal = state?.rollingPlan;
      if (!proposal?.report) return json({ error: '请先生成新版排产报告 / Generate a new rolling report first' }, 409);
      if (c.req.query('id') !== proposal.id) return json({ error: '排产方案已变化，请刷新后下载 / Proposal changed; refresh before downloading' }, 409);
      const { buildRollingPdf } = await import('./rolling-pdf.mjs');
      const bytes = await buildRollingPdf(proposal);
      return new Response(bytes, { headers: { ...noStore, 'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="Rolling_Production_Report_${proposal.createdAt.slice(0, 10)}.pdf"` } });
    } catch (e) { return json({ error: message(e, '排产报告导出失败 / Report export failed') }, 500); }
  });
  app.post('/api/rolling-plan/clear', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c), { state, etag } = await store.readState();
      if (!state?.rollingPlan || body.expectedId !== state.rollingPlan.id) throw conflict('排产已变化，请刷新');
      state.rollingPlanHistory = [...(state.rollingPlanHistory || []), state.rollingPlan].slice(-5); delete state.rollingPlan;
      await store.writeState(state, etag); return json({ ok: true });
    } catch (e) { return json({ error: message(e, '撤回失败') }, e.status || 400); }
  });
  app.post('/api/production-line/stock-adjustments', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    if (rollingBusy) return json({ error: '正在生成排产，请完成后再切换库存调整。' }, 409);
    try {
      const body = await planningBody(c), ctx = await currentLine();
      if (typeof body.enabled !== 'boolean') throw new Error('应用选项无效 / Invalid apply option');
      if (!ctx.state || body.expectedId !== ctx.stockAdjustments.id) throw conflict('应用选项已变化，请刷新后重试。');
      if (body.enabled) {
        const plan = ctx.state.stockForecastPlan;
        if (!ctx.stockAdjustments.canApply || body.inputToken !== ctx.fingerprint || body.planId !== plan?.id) throw conflict('当前没有可应用的库存调整方案，请刷新产线。');
        if (ctx.stockAdjustments.enabled) return json({ ok: true, applicationId: ctx.stockAdjustments.id });
        plan.confirmation = confirmStockAdjustments({ plan, fingerprint: ctx.fingerprint, actor: auth.user(c.req.raw)?.name });
        // Validate all effective rows and capacity before persisting the checkbox.
        replayInventoryBasis({ line: ctx.baseLine, report: plan.confirmation.report, capacity: ctx.sources.auCapacity, dealers: ctx.sources.forecastDealers });
        ctx.state.productionStockAdjustments = { id: crypto.randomUUID(), enabled: true, planId: plan.id, confirmationId: plan.confirmation.id,
          fingerprint: ctx.fingerprint, appliedAt: new Date().toISOString(), appliedBy: auth.user(c.req.raw)?.name || 'Planning' };
      } else ctx.state.productionStockAdjustments = { id: crypto.randomUUID(), enabled: false };
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true, applicationId: ctx.state.productionStockAdjustments.id });
    } catch (e) { return json({ error: message(e, '应用库存调整失败') }, e.status || 400); }
  });

  app.post('/api/stock-forecast/dealers', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c), ctx = await currentLine();
      if (!ctx.state || body.previous !== dealerSettingsToken(ctx.sources.forecastDealers)) throw conflict('Dealer设置已变化，请刷新');
      const values = validateDealerSettings(body.dealers, ctx.sources.forecastDealers || []);
      ctx.state.stockDealerSettings = { ...ctx.state.stockDealerSettings, ...values };
      await store.writeState(ctx.state, ctx.etag); return json({ ok: true });
    } catch (e) { return json({ error: message(e, 'Dealer设置保存失败') }, e.status || 400); }
  });

  app.post('/api/stock-forecast/models', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const text = await c.req.text(); if (text.length > 40000) throw new Error('清单过大');
      const body = JSON.parse(text);
      const { state, etag } = await store.readState(); if (!state) throw new Error('订单尚未准备');
      if (JSON.stringify(body.previous) !== JSON.stringify(state.stockDisplayModels ?? DISPLAY_MODELS)) return json({ error: '清单已变化，请刷新后重试' }, 409);
      const editsNotOnYard = Object.hasOwn(body, 'notOnYardModels');
      if (editsNotOnYard && JSON.stringify(body.previousNotOnYardModels) !== JSON.stringify(state.stockNotOnYardModels ?? NOT_ON_YARD)) return json({ error: '不推荐清单已变化，请刷新后重试' }, 409);
      const lists = validateStockModelLists(body.models, editsNotOnYard ? body.notOnYardModels : state.stockNotOnYardModels ?? NOT_ON_YARD);
      state.stockDisplayModels = lists.displayModels;
      state.stockNotOnYardModels = lists.notOnYardModels;
      await store.writeState(state, etag);
      return json({ ok: true });
    } catch (e) { return json({ error: message(e, '保存失败') }, 400); }
  });

  async function planningBody(c, limit = 20000) {
    const text = await c.req.text(); if (text.length > limit) throw new Error('请求过大 / Request too large');
    return JSON.parse(text);
  }
  const conflict = text => Object.assign(new Error(text), { status: 409 });
  app.post('/api/stock-forecast/save', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c, 1000000), multiplier = forecastMultiplier(body.multiplier), months = Number(body.months);
      if (![8, 14].includes(months)) throw new Error('预测月份须为8或14');
      const ctx = await currentLine();
      if (!ctx.state || !ctx.sources.forecastDealers || !ctx.sources.auCapacity?.size || sourceBlockers(ctx.sources).length) throw new Error('请等待库存、产线和产能数据更新成功后再保存意见。');
      const previous = ctx.state.stockForecastPlan;
      const report = buildStockSimulation({ dealers: ctx.sources.forecastDealers, rows: ctx.baseLine.rows, today: ctx.baseLine.today, capacity: ctx.sourceCapacity, settings: ctx.sources.settings, multiplier, months, assumptions: simulationInputs(ctx.sources, ctx.baseLine, ctx.state, body.assumptions, multiplier), displayModels: ctx.state.stockDisplayModels ?? DISPLAY_MODELS, notOnYardModels: ctx.state.stockNotOnYardModels ?? NOT_ON_YARD });
      if (body.expectedPlanId !== (previous?.id || null) || body.previewToken !== forecastPreviewToken(ctx.fingerprint, multiplier, months, report.assumptions)) throw conflict('数据、模拟参数或保存意见已变化，请重新计算后保存。');
      const next = saveStockOpinion({ previous, report, fingerprint: ctx.fingerprint, actor: auth.user(c.req.raw)?.name });
      // Previously admitted vehicles are explicitly rechecked when saving a new opinion.
      next.admitted = previous?.admitted || [];
      const checked = recommendPoolStock({ plan: next, fingerprint: ctx.fingerprint, line: ctx.baseLine, dealers: ctx.sources.forecastDealers,
        capacity: ctx.sources.auCapacity, settings: ctx.sources.settings, orders: ctx.state.orders });
      next.admitted = checked.admitted;
      ctx.state.stockForecastHistory = [...(ctx.state.stockForecastHistory || []), ...(previous ? [previous] : [])].slice(-5);
      ctx.state.stockForecastPlan = next;
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true, planId: next.id, retained: next.admitted.length, released: (previous?.admitted?.length || 0) - next.admitted.length });
    } catch (e) { return json({ error: message(e, '保存意见失败') }, e.status || 400); }
  });

  app.post('/api/stock-forecast/confirm', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c), ctx = await currentLine(), plan = ctx.state?.stockForecastPlan;
      if (!plan || plan.id !== body.planId || ctx.fingerprint !== body.inputToken || plan.fingerprint !== ctx.fingerprint
        || (body.multiplier !== undefined && Number(body.multiplier) !== plan.multiplier) || (body.months !== undefined && Number(body.months) !== plan.months)
        || body.reportToken !== ctx.balanced.confirmation.reportToken || (body.expectedConfirmationId ?? null) !== (plan.confirmation?.id || null))
        throw conflict('库存调整计划或来源已变化，请刷新、重新保存后确认。');
      if (sourceBlockers(ctx.sources).length || !ctx.sources.auCapacity?.size) throw conflict('请等待库存、产线和产能数据更新成功后再确认。');
      if (ctx.balanced.confirmation.status === 'confirmed') return json({ ok: true, confirmationId: plan.confirmation.id });
      plan.confirmation = confirmStockAdjustments({ plan, fingerprint: ctx.fingerprint, actor: auth.user(c.req.raw)?.name });
      plan.events = [...(plan.events || []), { type: 'confirm-adjustments', at: plan.confirmation.confirmedAt, by: plan.confirmation.confirmedBy,
        confirmationId: plan.confirmation.id, summary: plan.confirmation.summary }].slice(-1000);
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true, confirmationId: plan.confirmation.id, summary: plan.confirmation.summary });
    } catch (e) { return json({ error: message(e, '库存调整确认失败') }, e.status || 400); }
  });

  app.post('/api/stock-forecast/admissions', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c);
      if (!['add', 'remove'].includes(body.mode) || !Array.isArray(body.chassis) || !body.chassis.length || body.chassis.length > 500 || body.chassis.some(id => typeof id !== 'string') || new Set(body.chassis).size !== body.chassis.length) throw new Error('请选择有效且不重复的车架号。');
      const ctx = await currentLine(), plan = ctx.state?.stockForecastPlan;
      if (ctx.state?.rollingPlan) throw conflict('已启用按数量平衡排产，请在滚动排产线重新生成或撤回安排。');
      if (!plan || body.planId !== plan.id) throw conflict('保存意见已变化，请刷新。');
      const eligible = new Set(ctx.rolling.items.filter(a => !a.admitted).map(a => a.chassis));
      if (body.mode === 'add' && (ctx.rolling.status !== 'ready' || body.token !== ctx.rolling.token || body.chassis.some(id => !eligible.has(id)))) throw conflict('推荐已过期或车辆已不满足入线条件，请重新保存意见并核对。');
      if (body.mode === 'remove' && body.chassis.some(id => !plan.admitted.includes(id))) throw conflict('入线列表已变化，请刷新。');
      plan.admitted = body.mode === 'add' ? [...new Set([...plan.admitted, ...body.chassis])] : plan.admitted.filter(id => !body.chassis.includes(id));
      plan.events = [...plan.events, { type: body.mode, chassis: body.chassis, at: new Date().toISOString(), by: auth.user(c.req.raw)?.name || 'Planning' }].slice(-1000);
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true, changed: body.chassis.length });
    } catch (e) { return json({ error: message(e, '滚动排产线更新失败') }, e.status || 400); }
  });

  app.post('/api/stock-forecast/ai-review', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const body = await planningBody(c), ctx = await currentLine(), plan = ctx.state?.stockForecastPlan;
      if (!plan || body.planId !== plan.id || ctx.rolling.status !== 'ready' || body.token !== ctx.rolling.token) throw conflict('请先保存当前意见，再进行AI分析。');
      plan.ai = { ...(await reviewStockWithAI({ env, rolling: ctx.rolling, report: plan.report })), token: ctx.rolling.token, at: new Date().toISOString() };
      await store.writeState(ctx.state, ctx.etag);
      return json({ ok: true });
    } catch (e) { return json({ error: message(e, 'AI分析未完成') }, e.status || 400); }
  });

  app.get('/api/orders', async c => {
    try {
      const payload = await store.ordersPayload();
      if (!payload) return json({ error: '订单数据尚未导入' }, 503);
      const etag = `W/"r${payload.revision}"`;
      const headers = { 'Cache-Control': 'private, no-cache', ETag: etag, 'Content-Type': 'application/json; charset=utf-8' };
      if (c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers });
      return new Response(payload.body, { headers });
    } catch (e) { return json({ error: message(e, '读取失败') }, 502); }
  });

  app.post('/api/import', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const text = await c.req.text(); if (text.length > 12_000_000) throw new Error('文件过大'); const body = JSON.parse(text);
      if (!Array.isArray(body.records) || body.records.length < 1 || body.records.length > 30000) throw new Error('报告无有效记录');
      if (body.records.some(r => typeof r.chassis !== 'string' || typeof r.quoteStatus !== 'string' || r.chassis.length > 60 || typeof r.description !== 'string' || typeof r.customer !== 'string' || typeof r.dealerCode !== 'string')) throw new Error('报告字段无效');
      const { state, etag } = await store.readState(); if (!state) throw new Error('请先导入初始订单');
      const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(body.reportDate || '') ? body.reportDate : dayInSydney();
      if (state.meta.lastReportDate && reportDate < state.meta.lastReportDate) throw new Error('报告日期早于已处理报告');
      if (reportDate > dayInSydney()) throw new Error('报告日期不能晚于今天');
      const batchId = await reportFingerprint(body.records, reportDate);
      // The business date is the report's own day: a report imported late (missed night) is dated the day it covers,
      // exactly as the 00:20 run would have done; today's report gives today.
      const result = applyReport(state, body.records, { batchId, fileName: String(body.fileName || 'CRM Report').slice(0, 160), businessDate: reportDate, reportDate, now: new Date().toISOString() });
      if (!result.duplicate) { result.state.meta.lastReportDate = reportDate; await store.writeState(result.state, etag); }
      return json({ summary: result.summary, duplicate: result.duplicate });
    } catch (e) { return json({ error: message(e, '导入失败') }, 400); }
  });

  app.post('/api/production', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const text = await c.req.text(); if (text.length > 10 * 1024 * 1024) throw new Error('文件过大'); const input = JSON.parse(text);
      const { state, etag } = await store.readState(); if (!state) throw new Error('请先导入初始订单');
      const result = await importProductionSources(state, input.productionSources, { fileName: String(input.fileName || 'Production sources').slice(0, 160), reportDate: input.reportDate, businessDate: dayInSydney(), now: new Date().toISOString() });
      if (!result.duplicate) await store.writeState(result.state, etag);
      return json({ summary: result.summary, duplicate: result.duplicate });
    } catch (e) { return json({ error: message(e, '导入失败') }, 400); }
  });

  app.post('/api/export', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    try {
      const text = await c.req.text(); if (text.length > 1000000) throw new Error('导出请求过大');
      const { ids } = JSON.parse(text); if (!Array.isArray(ids) || ids.length > 30000 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) throw new Error('导出车辆列表无效');
      const { state } = await store.readState(); if (!state) throw new Error('订单数据尚未准备');
      // 'slot:<excel row>' exports a reserved empty Orderlist row (dealer + forecast date only).
      const forecast = forecastResolver(state.calendar);
      const orders = ids.map(id => {
        const slot = /^slot:(\d+)$/.exec(id);
        if (slot) { const row = state.schedule?.rows?.[Number(slot[1]) - 2]; return row && !row.chassis ? { slot: true, chassis: '', dealer: row.dealer, forecastDate: forecast(Number(slot[1])) } : null; }
        return state.orders[id];
      });
      if (orders.some(o => !o)) throw new Error('订单已变化，请刷新后再导出');
      const bytes = await buildOrderlist(orders, state.orderlistExport || {});
      return new Response(Uint8Array.from(bytes).buffer, { headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="Planning-Orderlist.xlsx"', ...noStore } });
    } catch (e) { return json({ error: message(e, '导出失败') }, 400); }
  });

  app.get('/api/mail-sync', async () => {
    try { const { state } = await store.readState(); return json(env.MAIL_SYNC_MODE === 'graph' ? mailStatus(mailConfig(env), state || {}) : planningAgentStatus(env, state || {})); }
    catch { return json({ error: '无法读取邮件同步状态' }, 503); }
  });
  app.post('/api/mail-sync', async c => {
    if (!originOk(c)) return json({ error: '请求来源无效' }, 403);
    if (env.MAIL_SYNC_MODE !== 'graph') return json({ error: '当前由 Planning 电脑读取邮件，请在该电脑运行同步程序' }, 409);
    try {
      const body = await c.req.text(); if (body.length > 1000) return json({ error: '请求过大' }, 413);
      const { action } = JSON.parse(body); if (!['verify', 'sync'].includes(action)) return json({ error: '操作无效' }, 400);
      return json(await runMailSync(action === 'verify'));
    } catch (e) { return json({ error: e instanceof MailSyncError ? e.message : '邮件同步未完成，请检查服务配置或稍后重试' }, 400); }
  });

  app.all('/api/*', () => json({ error: 'Not found' }, 404));

  // ---- the single-page app ----
  const page = async c => {
    if (!auth.user(c.req.raw)) return c.redirect('/login?return_to=' + encodeURIComponent(new URL(c.req.url).pathname));
    if (!existsSync(resolve(dist, 'index.html'))) return c.text('Frontend not built. Run `npm run build`.', 503);
    return c.html(await readFile(resolve(dist, 'index.html'), 'utf8'), 200, noStore);
  };
  app.get('/', page);
  app.get('/assets/*', serveStatic({ root: dist, onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable') }));
  app.get('/favicon.svg', serveStatic({ path: resolve(dist, 'favicon.svg') }));
  app.get('*', page);
  return app;
}
