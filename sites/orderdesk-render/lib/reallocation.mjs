// Reallocation (转配) reconciliation.
//
// Sources
//   Portal   scheduling-dd672 /reallocation/<chassis>/<pushId>  — the requests made on the Dealer Portal
//            (schedule-final "Reallocation" page): originalDealer, reallocatedTo, submitTime, status
//            ("completed" once someone pressed Done there), issue.
//   Portal   /schedule  — the Portal's live "Regent Production" status and Dealer per chassis.
//   CRM      the nightly "Planning Outlook CRM Report" already imported into Orderdesk. For Stock vans the
//            CRM "C Customer" is the dealer store ("REGENT RV - PERTH"), and from this version on every
//            import also keeps the row's "Quote Dealer Store" code (order.crmDealerCode).
//   Commerce optional: SAP Commerce index (commerceSalesList, /commerce/index) — same dealer store codes,
//            refreshed by its own job; used as "SAP" only when the order has no store code yet.
//   Orderdesk state.reallocations = { manual: {id: request}, confirmed: {chassis: confirmation} }.
//   Portal   /reallocationDeleted/<chassis>/<pushId> — requests deleted on that Reallocation page (2026-12-02: its
//            Issue column became a Delete button, and requests marked "Dispatched Status Issue" are deleted
//            automatically). The request itself is gone from /reallocation, so it no longer counts anywhere; the copy
//            kept here (with deletedAt / deleteReason) lets this page say that it was deleted.
//   Portal   request.customerEdit = {name, atIso, previous} — a customer name typed on that page; applied to the
//            Orderdesk order by lib/dealer-customers.mjs (applyPortalCustomerEdits).
//
// Buckets (one row per chassis = its latest request; older requests are kept as history).
// Planning, 2026-12-01: "SAP" = the dealer SAP Commerce gives the order (store code kept by the import, or the
// Commerce index when the order has none); "API" = the Dealer of the chassis in the Portal's /schedule (read by API).
//   checking   待确认    not dispatched and SAP does not (yet) show the new dealer — highlighted.
//   awaiting   (no tab)  SAP shows the new dealer: `ready`, applied automatically on the next update (order.dealer +
//              Orderlist row). Planning, 2026-12-22: SAP alone decides; the Portal schedule (API) is no longer waited
//              for (Orderdesk itself writes that schedule since 2026-12-15) and nobody has to confirm. A row only
//              stays here when Orderdesk cannot apply it (no such order, or the order is cancelled).
//   confirmed  History   order.dealer and its Orderlist row belong to the new dealer (automatic, confirmed, or already so).
//   done       History   dispatched (Regent Production "Finished" in the Portal or in Orderdesk) — nothing to do.
//   deleted    History   deleted on the Portal (separate list: view.deleted). applied = Orderdesk had already moved the
//              order for that very request and it still stands at the new dealer — Planning decides whether to undo.
import { normalizeChassis } from './order-engine.mjs';
import { codeDealer, storeDealer, storeKey as norm } from './name-rules.mjs';
export { STORE_DEALERS, EXTRA_DEALER_CODES } from './name-rules.mjs';

// Portal / request spellings that differ from Orderdesk's dealer names.
export const DEALER_ALIASES = { 'vanari': 'Marsden Point', 'newcastle caravans': 'Newcastle Caravans & RV', 'newcastle caravans and rv': 'Newcastle Caravans & RV', 'motorhub': 'MotorHub', 'perth': 'ST James', 'st james': 'ST James' };

/** Orderdesk spelling of a dealer written by the Portal, a request or a person. */
export function canonicalDealer(name, known = []) {
  const n = norm(name); if (!n) return '';
  const hit = known.find(d => norm(d) === n); if (hit) return hit;
  if (DEALER_ALIASES[n]) return DEALER_ALIASES[n];
  return String(name).trim();
}
export const sameDealer = (a, b) => Boolean(norm(a)) && norm(canonicalDealer(a)) === norm(canonicalDealer(b));

/** What the latest CRM report says the dealer is: {dealer, via} or null when the report does not tell. */
export function crmDealer(order, refs) {
  if (!order) return null;
  const byCode = codeDealer(order.crmDealerCode, refs);
  if (byCode) return { dealer: byCode, via: 'code', raw: String(order.crmDealerCode) };
  const raw = order.crmCustomer && order.crmCustomer !== '%%null' ? String(order.crmCustomer).trim() : '';
  const byName = storeDealer(raw, refs);
  return byName ? { dealer: byName, via: 'store', raw } : null;
}

/** "27/11/2026, 03:53:50 pm" (Melbourne, as the Portal writes it) → "2026-11-27T15:53:50" (sortable local time). */
export function portalTime(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2}):(\d{2})\s*([ap]m)?/i.exec(String(s ?? '').trim());
  if (!m) return '';
  let h = Number(m[4]); const ap = (m[7] || '').toLowerCase();
  if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}T${String(h).padStart(2, '0')}:${m[5]}:${m[6]}`;
}

/** An ISO instant → the same "YYYY-MM-DDTHH:mm:ss" Melbourne wall-clock form as portalTime, so both sort together. */
export function melbourneTime(iso) {
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** Flatten the Portal /reallocation node and Orderdesk's manual entries into one list. */
export function collectRequests(portalNode, manual = {}) {
  const list = [];
  for (const [chassis, reqs] of Object.entries(portalNode || {})) {
    for (const [id, r] of Object.entries(reqs || {})) {
      if (!r || typeof r !== 'object') continue;
      list.push({ id, source: 'portal', chassis: normalizeChassis(chassis), from: String(r.originalDealer ?? '').trim(), to: String(r.reallocatedTo ?? '').trim(),
        at: portalTime(r.submitTime), submitTime: r.submitTime || '', portalStatus: r.status || '', portalDone: r.status === 'completed',
        model: r.model || '', customer: r.customer || '', signedPlans: r.signedPlansReceived || '', nzSpec: Boolean(r.nzSpec), issue: r.issue?.type || '', issueAt: r.issue?.timestamp || '' });
    }
  }
  for (const [id, r] of Object.entries(manual || {})) {
    if (!r || r.deleted) continue;
    list.push({ id, source: 'manual', chassis: normalizeChassis(r.chassis), from: r.from || '', to: r.to || '', at: melbourneTime(r.at), submitTime: r.at || '',
      portalStatus: '', portalDone: false, model: '', customer: '', signedPlans: '', nzSpec: false, issue: '', issueAt: '', note: r.note || '', by: r.by || '' });
  }
  return list.filter(r => r.chassis && r.to);
}

/** Flatten the Portal /reallocationDeleted node: requests deleted on the Portal's Reallocation page (newest first). */
export function collectDeleted(node) {
  const list = [];
  for (const [chassis, reqs] of Object.entries(node || {})) {
    for (const [id, r] of Object.entries(reqs || {})) {
      if (!r || typeof r !== 'object') continue;
      list.push({ id, chassis: normalizeChassis(chassis), from: String(r.originalDealer ?? '').trim(), to: String(r.reallocatedTo ?? '').trim(), at: portalTime(r.submitTime), submitTime: r.submitTime || '',
        deletedAt: portalTime(r.deletedAt) || (r.deletedAtIso ? melbourneTime(r.deletedAtIso) : ''), reason: String(r.deleteReason || 'manual'), issue: r.issue?.type || '',
        portalStatus: r.status || '', model: r.model || '', customer: r.customer || '' });
    }
  }
  return list.filter(r => r.chassis).sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '') || (b.at || '').localeCompare(a.at || ''));
}

/**
 * Customer names typed on the Portal's Reallocation page: the newest request.customerEdit per chassis.
 * [{chassis, requestId, name, at (ISO), previous}]
 */
export function collectCustomerEdits(portalNode) {
  const latest = new Map();
  for (const [chassis, reqs] of Object.entries(portalNode || {})) {
    for (const [id, r] of Object.entries(reqs || {})) {
      const e = r?.customerEdit; if (!e || typeof e !== 'object') continue;
      const name = String(e.name ?? r.customer ?? '').replace(/\s+/g, ' ').trim(), at = String(e.atIso || '');
      if (!name || !/^\d{4}-\d{2}-\d{2}T/.test(at)) continue;
      const key = normalizeChassis(chassis), old = latest.get(key);
      if (key && (!old || at > old.at)) latest.set(key, { chassis: key, requestId: id, name, at, previous: String(e.previous ?? '') });
    }
  }
  return [...latest.values()];
}

const FINISHED = 'finished';
const isDispatched = (order, portalRow) => String(portalRow?.['Regent Production'] ?? '').trim().toLowerCase() === FINISHED
  || String(order?.productionStatus ?? '').trim().toLowerCase() === FINISHED || order?.status === 'completed';

/** Portal /schedule (array or object) → Map(chassis → row). */
export function portalScheduleIndex(schedule) {
  const map = new Map();
  for (const r of Array.isArray(schedule) ? schedule : Object.values(schedule || {})) if (r?.Chassis) map.set(normalizeChassis(r.Chassis), r);
  return map;
}
/** Commerce /commerce/index ({key: [chassis, so, po, soStatus, poStatus, active, dealer, dealerCode, ...]}) → Map(chassis → raw names). Resolve against the current refs after each save. */
export function commerceIndex(index) {
  const map = new Map();
  for (const r of Object.values(index || {})) {
    if (!Array.isArray(r)) continue;
    // Pre-chassis orders still supply names. Keep each distinct without matching any chassis lookup.
    const key = normalizeChassis(r[0]) || Symbol();
    map.set(key, { code: r[7] ?? '', storeName: r[6] || '', customer: r[9] || '', active: r[5] === 1, realloc: r[21] === 1, updated: r[18] || '' });
  }
  return map;
}

/**
 * One row per chassis that has a reallocation request.
 * state: Orderdesk state ({orders, refs, schedule, reallocations}); portalSchedule: Map from portalScheduleIndex; commerce: Map or null.
 */
// The 48 requests applied in one go at 22/12/2026 09:52 (Sydney), the moment the rule became "SAP alone decides":
// a one-off catch-up, not daily work, so History does not list them (Planning, 2026-12-22). Their dealers stay changed.
export const RULE_CHANGE_BATCH_AT = '2026-12-21T22:52:01.249Z';
export function buildReallocations({ requests, deleted = [], state, portalSchedule = new Map(), commerce = null }) {
  const orders = state?.orders || {}, refs = state?.refs || {}, confirmed = state?.reallocations?.confirmed || {};
  const dismissed = state?.reallocations?.dismissed || {}, doneSeen = state?.reallocations?.doneSeen || {};
  const knownDealers = [...new Set(Object.values(orders).map(o => o.dealer).filter(Boolean))];
  const slotDealer = new Map(); (state?.schedule?.rows || []).forEach((r, i) => { if (r.chassis) slotDealer.set(r.chassis, { dealer: r.dealer, row: i + 2 }); });
  const byChassis = new Map();
  for (const r of requests) { if (!byChassis.has(r.chassis)) byChassis.set(r.chassis, []); byChassis.get(r.chassis).push(r); }
  const rows = []; let dismissedCount = 0;
  for (const [chassis, list] of byChassis) {
    list.sort((a, b) => (b.at || '').localeCompare(a.at || '') || (a.source === 'manual' ? -1 : 1));
    // Removed from the list by Planning (转配核对 › 待确认 › 删除); a newer request for the chassis shows again.
    if (dismissed[chassis]?.requestId === list[0].id) { dismissedCount++; continue; }
    const req = list[0], order = orders[chassis] || null, portalRow = portalSchedule.get(chassis) || null, rawCommerce = commerce?.get(chassis);
    const com = rawCommerce && { ...rawCommerce, dealer: codeDealer(rawCommerce.code, refs) || storeDealer(rawCommerce.storeName, refs) };
    const to = canonicalDealer(req.to, knownDealers), from = canonicalDealer(req.from, knownDealers);
    const crm = crmDealer(order, refs), conf = confirmed[chassis] || null, slot = slotDealer.get(chassis) || null;
    const dispatched = isDispatched(order, portalRow);
    const crmMatches = crm ? sameDealer(crm.dealer, to) : null;
    const sap = crm || (com?.dealer ? { dealer: com.dealer, via: 'commerce', raw: com.code || com.storeName } : null);
    const sapMatches = sap ? sameDealer(sap.dealer, to) : null;
    const apiDealer = portalRow?.Dealer ? canonicalDealer(portalRow.Dealer, knownDealers) : '';
    const apiMatches = apiDealer ? sameDealer(apiDealer, to) : null;
    const scheduleMatches = order ? sameDealer(order.dealer, to) : null;
    const confirmedHere = Boolean(conf && conf.requestId === req.id && scheduleMatches);
    const flags = [];
    if (!order) flags.push({ code: 'noOrder', level: 'warn', zh: 'Orderdesk 没有这台车，不能确认', en: 'Chassis not in Orderdesk; cannot confirm' });
    if (sap && !sapMatches) flags.push({ code: 'crmDiffers', level: 'danger', zh: `SAP 仍是「${sap.dealer}」，申请转到「${to}」`, en: `SAP still shows "${sap.dealer}", request is to "${to}"` });
    if (order && !sap) flags.push({ code: 'crmUnknown', level: 'warn', zh: 'SAP 看不出 Dealer（等下一次 SAP Commerce 导入的 Dealer 代码）', en: 'SAP does not show the dealer yet (needs the next SAP Commerce store code)' });
    if (portalRow?.Dealer && !apiMatches) flags.push({ code: 'portalDiffers', level: 'warn', zh: `Portal 排产表（API）Dealer 是「${portalRow.Dealer}」`, en: `Portal schedule (API) dealer is "${portalRow.Dealer}"` });
    if (order && !dispatched && !portalRow) flags.push({ code: 'portalMissing', level: 'info', zh: 'Portal 排产表（API）没有这台车', en: 'Not in the Portal schedule (API)' });
    if (com?.dealer && !sameDealer(com.dealer, to)) flags.push({ code: 'commerceDiffers', level: 'info', zh: `SAP Commerce 是「${com.dealer}」`, en: `SAP Commerce shows "${com.dealer}"` });
    if (from && order && !sameDealer(order.dealer, from) && !scheduleMatches) flags.push({ code: 'fromDiffers', level: 'warn', zh: `申请原 Dealer「${from}」与 Orderdesk「${order.dealer}」不同`, en: `Request "from" ${from} ≠ Orderdesk ${order.dealer}` });
    if (req.issue) flags.push({ code: 'issue', level: 'warn', zh: `Portal 标记问题：${req.issue}`, en: `Portal issue: ${req.issue}` });
    const bucket = dispatched ? 'done' : confirmedHere || (scheduleMatches && !conf) ? 'confirmed' : sapMatches ? 'awaiting' : 'checking';
    // Applied automatically on the next update, as soon as SAP shows the requested dealer.
    const ready = bucket === 'awaiting' && Boolean(order) && order.status !== 'cancelled';
    rows.push({
      chassis, requestId: req.id, source: req.source, from, to, at: req.at, submitTime: req.submitTime, note: req.note || '', by: req.by || '',
      portalStatus: req.portalStatus, portalDone: req.portalDone, issue: req.issue, issueAt: req.issueAt, nzSpec: req.nzSpec, signedPlans: req.signedPlans,
      model: order ? `${order.modelYear || ''} ${order.model || ''}`.trim() : req.model, customer: order?.customer || req.customer,
      orderdeskDealer: order?.dealer || '', slotRow: slot?.row ?? null, slotDealer: slot?.dealer || '', forecastDate: order?.forecastDate || '',
      productionStatus: portalRow?.['Regent Production'] || order?.productionStatus || '', orderdeskProductionStatus: order?.productionStatus || '',
      portalDealer: portalRow?.Dealer || '', crmDealer: crm?.dealer || '', crmVia: crm?.via || '', crmRaw: crm?.raw || '',
      sapDealer: sap?.dealer || '', sapVia: sap?.via || '', sapMatches, apiDealer: portalRow?.Dealer || '', apiMatches, ready,
      commerceDealer: com?.dealer || '', commerceStore: com?.storeName || '', commerceUpdated: com?.updated || '',
      crmMatches, scheduleMatches, dispatched, bucket, flags, inOrderdesk: Boolean(order),
      confirmation: conf ? { at: conf.at, by: conf.by, auto: Boolean(conf.auto), previousDealer: conf.previousDealer, requestId: conf.requestId, current: confirmedHere } : null,
      autoConfirmed: bucket === 'confirmed' && !confirmedHere,
      // When Orderdesk first saw this request as dispatched ('' = it already was when the work log started).
      doneAt: bucket === 'done' && doneSeen[chassis]?.requestId === req.id ? doneSeen[chassis].at || '' : '',
      history: list.slice(1).map(r => ({ from: r.from, to: r.to, at: r.at, source: r.source, portalStatus: r.portalStatus })),
    });
  }
  const order = { checking: 0, awaiting: 1, confirmed: 2, done: 3 };
  rows.sort((a, b) => order[a.bucket] - order[b.bucket] || (b.at || '').localeCompare(a.at || ''));
  const counts = { checking: 0, awaiting: 0, confirmed: 0, done: 0, deleted: 0, deletedApplied: 0, dismissed: dismissedCount };
  for (const r of rows) { if (r.confirmation?.auto && r.confirmation.at === RULE_CHANGE_BATCH_AT && r.bucket === 'confirmed') r.hidden = true; else counts[r.bucket]++; }
  // Requests deleted on the Portal: listed on their own (they are no longer requests). `applied`: Orderdesk had already
  // moved the order for that very request and it still stands at the new dealer.
  const gone = deleted.map(d => {
    const order = orders[d.chassis] || null, conf = confirmed[d.chassis] || null, slot = slotDealer.get(d.chassis) || null, portalRow = portalSchedule.get(d.chassis) || null;
    const to = canonicalDealer(d.to, knownDealers), from = canonicalDealer(d.from, knownDealers);
    const applied = Boolean(conf && conf.requestId === d.id && order && sameDealer(order.dealer, to));
    return { chassis: d.chassis, requestId: d.id, source: 'portal', from, to, at: d.at, submitTime: d.submitTime, deletedAt: d.deletedAt, reason: d.reason, issue: d.issue,
      model: order ? `${order.modelYear || ''} ${order.model || ''}`.trim() : d.model, customer: order?.customer || d.customer, orderdeskDealer: order?.dealer || '', slotRow: slot?.row ?? null,
      productionStatus: portalRow?.['Regent Production'] || order?.productionStatus || '', bucket: 'deleted', applied, inOrderdesk: Boolean(order), flags: [], history: [],
      confirmation: applied ? { at: conf.at, by: conf.by, auto: Boolean(conf.auto), previousDealer: conf.previousDealer, requestId: conf.requestId, current: true } : null };
  });
  counts.deleted = gone.length; counts.deletedApplied = gone.filter(r => r.applied).length;
  return { rows, deleted: gone, counts, dealers: knownDealers.sort() };
}

const fail = (text, status = 400) => Object.assign(new Error(text), { status });

export const COMMERCE_DATABASE_URL = 'https://saleslistforplanning-default-rtdb.asia-southeast1.firebasedatabase.app';
export const REALLOCATION_TTL_MS = 2 * 60 * 1000, COMMERCE_TTL_MS = 30 * 60 * 1000;

/**
 * Read-only copies of the Portal /reallocation node (~0.4 MB, every 2 minutes at most) and the SAP Commerce
 * index (~3 MB, every 30 minutes at most; COMMERCE_DATABASE_URL=off disables it). A failed read keeps the last copy.
 */
export function createReallocationSource({ portalUrl, deletedUrl = portalUrl ? portalUrl.replace(/\/+$/, '') + 'Deleted' : '', commerceUrl = COMMERCE_DATABASE_URL, fetcher = fetch, ttlMs = REALLOCATION_TTL_MS, commerceTtlMs = COMMERCE_TTL_MS, mapCommerce = null } = {}) {
  const slot = (url, ttl) => ({ url: url ? url.replace(/\/+$/, '') : '', ttl, data: null, at: '', error: '', inflight: null });
  const portal = slot(portalUrl, ttlMs), commerce = slot(commerceUrl && commerceUrl !== 'off' ? commerceUrl + '/commerce/index' : '', commerceTtlMs);
  // /reallocationDeleted (same Portal database, read with the requests): small, and empty until something is deleted.
  const gone = slot(deletedUrl, ttlMs);
  async function refresh(s, force) {
    if (!s.url) return;
    const stale = !s.at || Date.now() - Date.parse(s.at) > s.ttl;
    if (!force && !stale) return;
    s.inflight ??= (async () => {
      try {
        const r = await fetcher(`${s.url}.json`, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        // mapCommerce: keep only the small chassis → dealer map of the ~3 MB index, not the parsed JSON itself.
        const body = await r.json(); s.data = s === commerce && mapCommerce ? mapCommerce(body) : body; s.at = new Date().toISOString(); s.error = '';
      } catch (e) { s.error = e instanceof Error ? e.message : String(e); if (!s.data && s === portal) throw e; }
    })().finally(() => { s.inflight = null; });
    await s.inflight;
  }
  return {
    async commerceOnly({ force = false } = {}) {
      await refresh(commerce, force);
      return { rows: commerce.data, status: commerce.url ? { at: commerce.at, error: commerce.error } : null };
    },
    async current({ force = false } = {}) {
      await Promise.all([refresh(portal, force), refresh(gone, force).catch(() => {}), refresh(commerce, force).catch(() => {})]);
      return { requests: portal.data || {}, deleted: gone.data || {}, commerce: commerce.data,
        status: { portal: { at: portal.at, error: portal.error }, deleted: gone.url ? { at: gone.at, error: gone.error } : null, commerce: commerce.url ? { at: commerce.at, error: commerce.error } : null } };
    },
  };
}

/** Planning confirms a reallocation: the order and its Orderlist row move to the new dealer. Pure. */
export function confirmReallocation(state, { chassis, requestId, to, by = 'Planning', now = new Date().toISOString(), auto = false }) {
  const key = normalizeChassis(chassis), order = state?.orders?.[key];
  if (!order) throw fail('Orderdesk 没有这台车 / Chassis not in Orderdesk');
  if (order.status === 'cancelled') throw fail('订单已取消 / Order is cancelled');
  const dealer = String(to ?? '').trim(); if (!dealer || dealer.length > 80) throw fail('新 Dealer 无效 / Invalid dealer');
  const rows = state.schedule?.rows ? state.schedule.rows.map(r => ({ ...r })) : null;
  const at = rows ? rows.findIndex(r => r.chassis === key) : -1;
  const before = order.dealer, rowBefore = at >= 0 ? rows[at].dealer : null;
  const changes = [];
  if (before !== dealer) changes.push({ field: 'dealer', before: before ?? null, after: dealer });
  if (at >= 0 && rowBefore !== dealer) { changes.push({ field: 'slotDealer', before: rowBefore, after: dealer }); rows[at] = { ...rows[at], dealer }; }
  const orders = { ...state.orders, [key]: { ...order, dealer, updatedAt: now } };
  const id = `reallocation_${key}_${now.replace(/\D/g, '').slice(0, 14)}`;
  const events = { ...state.events, [id]: { id, orderId: key, chassis: order.chassis, dealer, type: 'changed', date: now.slice(0, 10), at: now, changes, reallocation: { requestId: requestId || null, from: before, to: dealer, by, ...(auto ? { auto: true } : {}) } } };
  const confirmed = { ...(state.reallocations?.confirmed || {}), [key]: { requestId: requestId || null, to: dealer, previousDealer: before ?? null, previousSlotDealer: rowBefore, slotRow: at >= 0 ? at + 2 : null, at: now, by, eventId: id, ...(auto ? { auto: true } : {}) } };
  return { ...state, orders, events, ...(rows ? { schedule: { ...state.schedule, rows } } : {}), reallocations: { ...(state.reallocations || {}), confirmed } };
}

/** Undo a confirmation, only while nothing else has moved the order or its row since. Pure. */
export function revertReallocation(state, { chassis, by = 'Planning', now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis), conf = state?.reallocations?.confirmed?.[key], order = state?.orders?.[key];
  if (!conf || !order) throw fail('没有可撤回的确认 / Nothing to undo');
  if (order.dealer !== conf.to) throw fail('Dealer 已被其他操作修改，不能撤回 / Dealer changed since; cannot undo', 409);
  const rows = state.schedule?.rows ? state.schedule.rows.map(r => ({ ...r })) : null;
  const at = rows ? rows.findIndex(r => r.chassis === key) : -1;
  const changes = [{ field: 'dealer', before: order.dealer, after: conf.previousDealer }];
  if (at >= 0 && conf.previousSlotDealer && rows[at].dealer === conf.to) { changes.push({ field: 'slotDealer', before: rows[at].dealer, after: conf.previousSlotDealer }); rows[at] = { ...rows[at], dealer: conf.previousSlotDealer }; }
  const orders = { ...state.orders, [key]: { ...order, dealer: conf.previousDealer, updatedAt: now } };
  const id = `reallocation_undo_${key}_${now.replace(/\D/g, '').slice(0, 14)}`;
  const events = { ...state.events, [id]: { id, orderId: key, chassis: order.chassis, dealer: conf.previousDealer, type: 'changed', date: now.slice(0, 10), at: now, changes, reallocation: { undo: true, requestId: conf.requestId, by } } };
  const confirmed = { ...state.reallocations.confirmed }; delete confirmed[key];
  return { ...state, orders, events, ...(rows ? { schedule: { ...state.schedule, rows } } : {}), reallocations: { ...state.reallocations, confirmed } };
}

/** A reallocation entered by hand in Orderdesk (not sent to the Portal). Pure. */
export function addManualReallocation(state, { chassis, to, from = '', note = '', by = 'Planning', now = new Date().toISOString(), id = null }) {
  const key = normalizeChassis(chassis);
  if (!/^[A-Z0-9]{4,20}$/.test(key)) throw fail('车架号无效 / Invalid chassis');
  const typed = String(to ?? '').trim(); if (!typed || typed.length > 80) throw fail('请填写新 Dealer / New dealer is required');
  const order = state?.orders?.[key];
  if (!order) throw fail('Orderdesk 没有这台车 / Chassis not in Orderdesk');
  // Only a dealer Orderdesk already knows (any spelling / alias): a typo would otherwise wait for the CRM forever.
  const known = [...new Set([...Object.values(state.orders).map(o => o.dealer), ...(state.schedule?.rows || []).map(r => r.dealer)].filter(Boolean))];
  const dealer = canonicalDealer(typed, known);
  if (!known.some(d => norm(d) === norm(dealer))) throw fail(`Orderdesk 没有 Dealer「${typed}」/ Unknown dealer "${typed}"`);
  if (sameDealer(order.dealer, dealer)) throw fail(`这台车已经是 ${order.dealer} / Already at ${order.dealer}`);
  const rid = id || `m_${key}_${now.replace(/\D/g, '').slice(0, 14)}`;
  const manual = { ...(state.reallocations?.manual || {}), [rid]: { chassis: key, from: String(from || order.dealer || '').trim().slice(0, 80), to: dealer, note: String(note || '').slice(0, 300), by, at: now } };
  return { ...state, reallocations: { ...(state.reallocations || {}), manual } };
}

export function deleteManualReallocation(state, { id }) {
  const manual = { ...(state?.reallocations?.manual || {}) };
  if (!manual[id]) throw fail('手动转配不存在 / Manual entry not found');
  const key = manual[id].chassis;
  if (state.reallocations?.confirmed?.[key]?.requestId === id) throw fail('已确认的转配请先撤回 / Undo the confirmation first', 409);
  delete manual[id];
  return { ...state, reallocations: { ...state.reallocations, manual } };
}

/** 工作台: Planning moves an order to another dealer by hand. Recorded like a confirmed manual reallocation, so it is
 *  listed in 转配核对 › History and can be undone there. Orderdesk's dealer is never overwritten by the SAP import. Pure. */
export function changeOrderDealer(state, { chassis, to, note = '工作台改 Dealer', by = 'Planning', now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis), id = `m_${key}_${now.replace(/\D/g, '').slice(0, 14)}`;
  const added = addManualReallocation(state, { chassis: key, to, note, by, now, id });
  return confirmReallocation(added, { chassis: key, requestId: id, to: added.reallocations.manual[id].to, by, now });
}

/** 转配核对 › 待确认 › 删除: Planning takes a request off Orderdesk's list (for example a van Orderdesk never had).
 *  Nothing is deleted on the Portal; a newer request for the same chassis is listed again. Pure. */
export function dismissReallocation(state, { chassis, requestId, by = 'Planning', now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis); if (!key || !requestId) throw fail('转配申请无效 / Invalid request');
  if (state?.reallocations?.confirmed?.[key]?.requestId === requestId) throw fail('已确认的转配请先撤回 / Undo the confirmation first', 409);
  const dismissed = { ...(state?.reallocations?.dismissed || {}), [key]: { requestId: String(requestId), at: now, by } };
  return { ...state, reallocations: { ...(state?.reallocations || {}), dismissed } };
}

/** Work log: remember when each request was first seen as dispatched (已发运). The first run only takes stock (at: ''),
 *  so vans dispatched long ago are not all logged as "today". Returns the same state when nothing is new. Pure. */
export function noteDispatched(state, rows, now = new Date().toISOString()) {
  const seen = state?.reallocations?.doneSeen, first = !seen, next = { ...(seen || {}) }; let changed = first;
  for (const r of rows || []) {
    if (r.bucket !== 'done' || next[r.chassis]?.requestId === r.requestId) continue;
    next[r.chassis] = { requestId: r.requestId, at: first ? '' : now }; changed = true;
  }
  return changed ? { ...state, reallocations: { ...(state?.reallocations || {}), doneSeen: next } } : state;
}
