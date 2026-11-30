// SAP Commerce → the same records the CRM e-mail report gave, so order-engine.applyReport (and every schedule rule
// behind it) runs unchanged. Source: the commerceSalesList job's Firebase index (/commerce/index + /commerce/meta),
// written once a day after it has read every dealer account's orders from SAP.
//
// How each CRM column is rebuilt from SAP orders (checked against the CRM-built Orderdesk state on 2026-11-30,
// 2,171 active vehicles):
//   Quote Status  BUYER ORDERED  = the vehicle has a Purchase_Order that is not cancelled (2,057 of 2,068 signed vehicles;
//                                  the 7 "extra" ones had been signed that morning, after the CRM report was produced)
//                 FACTORY DRAWN  = no such PO yet, but firstFactoryDrawDate is set (index field "drawn")
//                 SUBMITTED      = an order exists, nothing drawn yet (Orderdesk: order received)
//                 CANCELLED      = every order of the chassis is cancelled
//   Product Description          = by CPQ product code, learnt from the CRM descriptions Orderdesk already holds
//                                  (137 codes, none ambiguous) — keeps "2 Bunks / 3 Bunks", which SAP file names drop
//   Quote Dealer Store / C Customer / Expected Delivery Date = dealerCode / customer / expected
//
// Deliberate differences from the e-mail:
//   - a vehicle is first seen when its SAP order exists, not at quote stage (SAP does not let this client read quotes);
//   - a chassis whose reallocation is still open is never auto-cancelled: SAP cancels the old dealer's order before the
//     new one exists (SRC266325 stood like that for a week), which is not a cancellation of the vehicle;
//   - finished (completed) vehicles are left exactly as they are (SAP holds every order ever placed, the e-mail only
//     moved what was still in progress), and a baseline record the CRM never carried is not given milestone dates;
//   - only orders first placed on/after `newSince` can create a new Orderdesk order: SAP still lists ~170 open orders
//     from 2024-25 (delivered long ago, test stores) that the CRM report never brought in.
import { normalizeChassis } from './order-engine.mjs';

export const REQUIRED_FIELDS = ['chassis', 'soStatus', 'poStatus', 'dealerCode', 'customer', 'productCode', 'firstPlaced', 'drawn', 'expected'];
const NEW_CHASSIS = /^[A-Z][A-Z0-9]{2}\d{6}$/;
const sydneyDay = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); };

/** index rows ({key: [..]}) + meta.indexFields → objects keyed by normalized chassis (rows without a chassis are dropped). */
export function commerceVehicles(index, fields) {
  const missing = REQUIRED_FIELDS.filter(f => !fields?.includes(f));
  if (missing.length) throw new Error(`SAP Commerce 数据缺少字段 ${missing.join(', ')}：请先部署新版 commerce_sync 并运行一次 / commerce index lacks ${missing.join(', ')}`);
  const out = new Map();
  for (const row of Object.values(index || {})) {
    if (!Array.isArray(row)) continue;
    const v = Object.fromEntries(fields.map((f, i) => [f, row[i] ?? null]));
    const key = normalizeChassis(v.chassis); if (key) out.set(key, v);
  }
  return out;
}

/** CPQ product code → CRM product description ("2026-SRC22F 2 Bunks"), by majority over the orders Orderdesk already knows. */
export function descriptionsByProduct(vehicles, orders) {
  const votes = new Map();
  for (const [key, v] of vehicles) {
    const o = orders[key]; if (!v.productCode || !o?.crmModelYear || !o?.crmModel) continue;
    const d = `${o.crmModelYear}-${o.crmModel}`, m = votes.get(v.productCode) || votes.set(v.productCode, new Map()).get(v.productCode);
    m.set(d, (m.get(d) || 0) + 1);
  }
  return new Map([...votes].map(([code, m]) => [code, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
}

const cancelled = s => s === 'CANCELLED';
export function quoteStatus(v) {
  const hasSo = Boolean(v.so || v.soStatus), hasPo = Boolean(v.po || v.poStatus);
  if ((hasSo || hasPo) && (!hasSo || cancelled(v.soStatus)) && (!hasPo || cancelled(v.poStatus))) return 'CANCELLED';
  if (hasPo && !cancelled(v.poStatus)) return 'BUYER ORDERED';
  return v.drawn ? 'FACTORY DRAWN' : 'SUBMITTED';
}

/**
 * Records for applyReport. `hold`: chassis with an open reallocation (never auto-cancelled); holdAll when that list
 * could not be read. Returns {records, stats}; stats lists what was left out and why.
 */
export function commerceRecords({ index, fields, orders = {}, newSince, hold = new Set(), holdAll = false }) {
  const vehicles = commerceVehicles(index, fields), descriptions = descriptionsByProduct(vehicles, orders);
  const records = [], stats = { vehicles: vehicles.size, heldCancellations: [], skippedOld: 0, skippedCancelledNew: 0, skippedTest: 0, skippedChassis: 0, skippedCompleted: 0, skippedNeverInCrm: [], newWithoutModel: [] };
  let row = 1;
  for (const [key, v] of vehicles) {
    row++;
    const old = orders[key], status = quoteStatus(v);
    if (!old) {
      if (!NEW_CHASSIS.test(key)) { stats.skippedChassis++; continue; }
      if (String(v.dealerCode || '').toUpperCase() === 'TEST') { stats.skippedTest++; continue; }
      if (status === 'CANCELLED') { stats.skippedCancelledNew++; continue; }
      if (!newSince || !v.firstPlaced || sydneyDay(v.firstPlaced) < newSince) { stats.skippedOld++; continue; }
    } else if (old.status === 'completed') { stats.skippedCompleted++; continue; }            // finished vans are history: never re-dated or cancelled
    // A baseline record the CRM report never carried (prototypes such as SRV-25000x) must not get "signed today" /
    // "plans sent today" from an order placed long ago; everything else about it may follow SAP.
    else if (old.crmCustomer == null && old.crmModel == null && ((status === 'BUYER ORDERED' && !old.signedAt) || (status !== 'CANCELLED' && !old.specAt))) { stats.skippedNeverInCrm.push(key); continue; }
    else if (status === 'CANCELLED' && old.status !== 'cancelled' && (holdAll || hold.has(key))) { stats.heldCancellations.push(key); continue; }
    const known = old?.crmModelYear && old?.crmModel ? `${old.crmModelYear}-${old.crmModel}` : '';
    const description = descriptions.get(v.productCode) || known || (old ? '' : v.model || '');
    if (!old && !description) stats.newWithoutModel.push(key);
    records.push({ chassis: key, quoteStatus: status, description, dealerCode: String(v.dealerCode ?? ''), customer: String(v.customer ?? ''), expectedDate: v.expected ? sydneyDay(v.expected) : null, sourceRow: row });
  }
  return { records, stats };
}

export const COMMERCE_IMPORT_TTL_MS = 10 * 60 * 1000;
/** Reads /commerce/meta (tiny) and, only when asked, /commerce/index (~3 MB). */
export function createCommerceImportSource({ url, fetcher = fetch } = {}) {
  const base = String(url || '').replace(/\/+$/, '') + '/commerce';
  const get = async path => { const r = await fetcher(`${base}/${path}.json`, { signal: AbortSignal.timeout(120000) }); if (!r.ok) throw new Error(`SAP Commerce ${path} HTTP ${r.status}`); return r.json(); };
  return { meta: () => get('meta'), index: () => get('index') };
}
export const runDay = meta => sydneyDay(meta?.lastRun);
