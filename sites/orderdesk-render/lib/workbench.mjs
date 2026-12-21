// 工作台 (Planning, 2026-12-18): the lists Planning's own operator works through, in one place.
//   sap        vans already shipped (海运) or in Australia that SAP has no usable Production order for:
//                none      no Plan order and no Production order
//                plan      only a Plan order (not converted / issued yet)
//                undated   a Production order whose MRP dates are still SAP's 2050 placeholder
//              each with its container, vessel and Melbourne ETA (Dealer Portal Shipment data). Vans still in China
//              (cn / locked) are listed too, as information: for them a missing Production order is not yet late.
//   newOrders  active orders received in the last `days` days, plus every order whose request date still waits for a
//              decision. An order received from APPROVAL_SINCE on shows its request date on the 排产表 only once accepted.
//   customers  customer-name changes of the last `days` days: from SAP Commerce (our five dealerships), from the Dealer
//              Portal (independent dealers) or typed in Orderdesk.
// Read-only: nothing here changes an order. The decisions are saved through /api/request-decision.
import { normalizeChassis, COMMERCE_NAME_DEALERS } from './order-engine.mjs';
import { CAMPERVAN } from './campervan-plan.mjs';
import { requestDateOf, currentDecision, canDecide, needsApproval, APPROVAL_SINCE } from './request-decision.mjs';
import { portStatus } from './port-status.mjs';

export const SAP_REQUIRED_GROUPS = ['sea', 'au'];          // a Production order must exist
export const SAP_INFO_GROUPS = ['cn', 'locked'];           // listed for information
const addDays = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** 'none' | 'plan' | 'undated' | '' (a Production order with MRP dates). */
export function sapOrderProblem(sap) {
  if (!sap?.number) return 'none';
  if (sap.type !== 'production') return 'plan';
  return sap.start && sap.finish ? '' : 'undated';
}

export function buildWorkbench({ state, lineRows = [], campervanWeeks = null, sapOrders = new Map(), today, days = 30 }) {
  const orders = state?.orders || {}, since = addDays(today, -days);

  // Match every group shown on 产线 before narrowing to the stages used for SAP.
  // The customer editor loads separately and uses the same normalized chassis list.
  const lineCampervans = new Set(), sap = [], seen = new Set();
  for (const r of lineRows) {
    if (!r || r.empty || !r.chassis || r.planningExcluded) continue;
    const c = normalizeChassis(r.chassis);
    if (CAMPERVAN.test(c)) { lineCampervans.add(c); continue; }
    const required = SAP_REQUIRED_GROUPS.includes(r.group);
    if (!required && !SAP_INFO_GROUPS.includes(r.group)) continue;
    if (!c || seen.has(c)) continue; seen.add(c);
    const x = sapOrders.get(c), problem = sapOrderProblem(x); if (!problem) continue;
    const o = orders[c], ship = r.live?.ship || null, port = ship ? portStatus(ship, today) : null;
    const note = state?.workbenchNotes?.[c];
    sap.push({ note: note?.text || '', noteAt: note?.at || '', noteBy: note?.by || '',
      chassis: o?.chassis || r.chassis, id: c, group: r.group, required, problem, dealer: o?.dealer || r.dealer || '', customer: o?.customer || r.customer || '', model: o?.model || r.model || '',
      orderType: x?.type || '', orderNumber: x?.number || '', mrpStart: x?.start || '', mrpFinish: x?.finish || '', salesOrder: x?.salesOrder || '',
      container: ship?.container || '', voyage: ship?.voyage || '', eta: ship?.eta || '', arrived: Boolean(ship?.arrived), port: port ? { code: port.code, zh: port.zh, en: port.en } : null, auEnd: r.auEnd || '',
    });
  }
  const rank = { sea: 0, au: 1, cn: 2, locked: 3 };
  sap.sort((a, z) => rank[a.group] - rank[z.group] || (a.eta || '9999').localeCompare(z.eta || '9999') || a.id.localeCompare(z.id));

  // ---- new orders ----
  const newOrders = [];
  for (const o of Object.values(orders)) {
    if (!o || o.status !== 'active') continue;
    const chassis = normalizeChassis(o.chassis || o.id);
    // A Motorised order without a dated slot stays on this tab even after 30 days.
    // The name editor and SAP lists still use their original line membership rules.
    const waitingForSlot = Boolean(campervanWeeks?.waiting?.has(chassis));
    if (!waitingForSlot && lineCampervans.has(chassis)) continue;
    const received = String(o.receivedAt || '').slice(0, 10), date = requestDateOf(o), decision = currentDecision(o);
    const pending = Boolean(date && !decision && canDecide(o) && needsApproval(o)), recent = received >= since;
    // Keep future allocations visible while the production-line cache catches up.
    const awaitingLine = CAMPERVAN.test(chassis) && campervanWeeks?.byChassis?.get(chassis)?.date >= today;
    if (!pending && !recent && !waitingForSlot && !awaitingLine) continue;
    newOrders.push({ id: o.id, chassis: o.chassis || o.id, dealer: o.dealer || '', customer: o.customer || '', model: o.model || '', modelYear: o.modelYear || '', receivedAt: received, signedAt: o.signedAt || '',
      requestDate: date, requestText: date ? '' : String(o.requestDate ?? ''), decision, pending, needsApproval: needsApproval(o), campervan: CAMPERVAN.test(chassis), waitingForSlot,
      decidedBy: decision ? o.requestDecision?.by || '' : '', decidedAt: decision ? o.requestDecision?.at || '' : '' });
  }
  newOrders.sort((a, z) => z.receivedAt.localeCompare(a.receivedAt) || a.id.localeCompare(z.id));

  // ---- customer-name changes ----
  const customers = [];
  for (const e of Object.values(state?.events || {})) {
    if (!e || String(e.date || '') < since) continue;
    const ch = (e.changes || []).find(x => x?.field === 'customer'); if (!ch) continue;
    if (lineCampervans.has(normalizeChassis(e.chassis || e.orderId))) continue;
    const edit = e.customerEdit, source = !edit ? 'commerce' : String(edit.source || '').startsWith('portal') || String(edit.source || '').startsWith('dealer-portal') ? 'portal' : 'orderdesk';
    const o = orders[e.orderId], dealer = o?.dealer || e.dealer || '';
    customers.push({ id: e.id, at: e.at || e.date, date: e.date, chassis: e.chassis || e.orderId, dealer, own: COMMERCE_NAME_DEALERS.includes(dealer), source, by: edit?.by || '',
      before: edit ? edit.before ?? '' : ch.before ?? '', after: edit ? edit.after ?? '' : ch.after ?? '', shown: o?.customer || '' });
  }
  customers.sort((a, z) => String(z.at).localeCompare(String(a.at)));

  const count = (list, f) => list.filter(f).length;
  return {
    today, days, approvalSince: APPROVAL_SINCE, sap, newOrders, customers: customers.slice(0, 1500), lineCampervans: [...lineCampervans],
    counts: {
      sapSea: count(sap, x => x.group === 'sea'), sapAu: count(sap, x => x.group === 'au'), sapInfo: count(sap, x => !x.required),
      pending: count(newOrders, x => x.pending), newOrders: count(newOrders, x => x.receivedAt >= since), newCampervan: count(newOrders, x => x.campervan && x.receivedAt >= since),
      customers: customers.length,
    },
  };
}

// ---- Customer names typed by independent dealers on their Dealer Portal page (Planning, 2026-12-18) ----
// The Portal (zyansaber/dealertest2 › Dealer Portal › order list) saves an edit at
//   orderCustomerNames/<dealer slug>/<chassis> = { chassis, dealerSlug, name, previous, updatedAt }
// in its own Firebase. Orderdesk reads that node (read-only) and applies each edit once with
// dealer-customers.applyPortalCustomerEdits: the name becomes the order's customer, and from then on the SAP Commerce
// import no longer changes it. Edits for our five dealerships are ignored (their names come from SAP Commerce), and so
// is an edit filed under another dealer than the order's.
export const DEALER_PORTAL_NAMES_PATH = 'orderCustomerNames';
const slug = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
export function collectDealerPortalNames(node, orders = {}) {
  const out = [];
  for (const [dealerSlug, list] of Object.entries(node && typeof node === 'object' ? node : {})) {
    for (const [key, e] of Object.entries(list && typeof list === 'object' ? list : {})) {
      if (!e || typeof e !== 'object') continue;
      const chassis = normalizeChassis(e.chassis || key), name = String(e.name ?? '').replace(/\s+/g, ' ').trim(), at = String(e.updatedAt || '');
      const o = orders[chassis];
      if (!o || !name || !/^\d{4}-\d{2}-\d{2}T/.test(at)) continue;
      if (COMMERCE_NAME_DEALERS.includes(o.dealer) || slug(o.dealer) !== slug(dealerSlug)) continue;
      out.push({ chassis, requestId: `dealer-portal:${slug(dealerSlug)}`, name, at, previous: String(e.previous ?? '') });
    }
  }
  return out;
}

// ---- 跟进备注 on the SAP list: what the operator has done about a van ("已通知 xx", "等 BOM") ----
// state.workbenchNotes[chassis] = { text, at, by }; an empty text removes the note. Pure.
export function setWorkbenchNote(state, { chassis, text, by = 'Planning', now = new Date().toISOString() }) {
  const key = normalizeChassis(chassis);
  if (!state?.orders?.[key]) throw Object.assign(new Error('Orderdesk 没有这台车 / Chassis not in Orderdesk'), { status: 400 });
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), notes = { ...(state.workbenchNotes || {}) };
  if ((notes[key]?.text || '') === clean) return state;
  if (clean) notes[key] = { text: clean, at: now, by: String(by || 'Planning').slice(0, 60) }; else delete notes[key];
  return { ...state, workbenchNotes: notes };
}
