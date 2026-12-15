// SAP planned / production orders per chassis (Planning, 2026-12-08): is the van on a Plan order or a Production order
// yet, its MRP dates (which SAP's MRP works out backwards from the sales order's delivery date) and its BOM material.
// Pushed by the same in-network computer as GR / GI (planning-pc/Sync-SapGrGi.ps1, read-only in SAP; SAP HANA is not
// reachable from Render). Stored compactly at orderdesk/sap-orders, outside the order state.
//
// Upload: { source, planned: [[chassis, plannedOrder, material, start, finish, deliveryDate, salesOrder]],
//                   production: [[chassis, productionOrder, material, start, finish, deliveryDate, salesOrder, status]] }
// Per chassis a Production order wins over a Plan order (a planned order is converted into it); within one kind the
// latest start date wins.
import { normalizeChassis } from './order-engine.mjs';

export const SAP_ORDERS_PATH = 'orderdesk/sap-orders';
export const SAP_ORDERS_MAX_BYTES = 20 * 1024 * 1024;
// SAP keeps 2050-12-31 (and similar far-future dates) as "no date yet" on planned orders and sales orders: shown as 未定.
const day = v => { const s = String(v ?? '').trim(); const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})/); return m && m[1] > '1971' && m[1] < '2049' ? `${m[1]}-${m[2]}-${m[3]}` : ''; };
const clean = (v, n = 40) => String(v ?? '').replace(/[|\s]+/g, ' ').trim().replace(/^0+(?=\d)/, '').slice(0, n);
export const ORDER_TYPES = { plan: 'Plan order', production: 'Production order' };
const FIELDS = ['type', 'number', 'material', 'start', 'finish', 'delivery', 'salesOrder', 'status'];

/** Validate an upload and fold it to one order per chassis. */
export function foldSapOrders(body) {
  if (!body || !Array.isArray(body.planned) || !Array.isArray(body.production)) throw new Error('planned and production arrays are required');
  if (body.planned.length + body.production.length > 300000) throw new Error('too many rows');
  const rows = new Map();
  const take = (list, type) => {
    let n = 0;
    for (const r of list) {
      if (!Array.isArray(r)) continue;
      const c = normalizeChassis(r[0]), number = clean(r[1], 20);
      if (!c || !/^[A-Z0-9]{4,20}$/.test(c) || !number) continue;
      const x = { type, number, material: clean(r[2]), start: day(r[3]), finish: day(r[4]), delivery: day(r[5]), salesOrder: clean(r[6], 20), status: clean(r[7], 40) };
      const old = rows.get(c);
      if (!old || (old.type === 'plan' && type === 'production') || (old.type === type && x.start >= old.start)) rows.set(c, x);
      n++;
    }
    return n;
  };
  const planned = take(body.planned, 'plan'), production = take(body.production, 'production');
  return { rows, planned, production };
}
/** VIN per chassis (Planning, 2026-12-15: SER02 item 10 + OBJK → ZTSD002.SERNR2, plant 3111 for SRM / SRV, else 3091).
 *  Optional in an upload: [[chassis, vin]]; rows without a VIN are left out. */
export function foldSapVins(list) {
  const out = new Map();
  for (const r of Array.isArray(list) ? list : []) {
    if (!Array.isArray(r)) continue;
    const c = normalizeChassis(r[0]), vin = String(r[1] ?? '').replace(/\s+/g, '').toUpperCase();
    if (c && /^[A-Z0-9]{4,20}$/.test(c) && /^[A-Z0-9]{6,20}$/.test(vin)) out.set(c, vin);
  }
  return out;
}
export const encodeSapOrders = rows => Object.fromEntries([...rows].map(([c, x]) => [c, FIELDS.map(f => x[f] || '').join('|')]));
export const decodeSapOrders = obj => new Map(Object.entries(obj || {}).map(([c, s]) => { const v = String(s).split('|'); return [c, Object.fromEntries(FIELDS.map((f, i) => [f, v[i] || '']))]; }));

/** What the 产线 shows for one chassis (null = SAP has no planned or production order for it). */
export function sapOrderView(x) {
  if (!x?.number) return null;
  return { type: x.type, typeText: ORDER_TYPES[x.type] || x.type, number: x.number, material: x.material, mrpStart: x.start, mrpFinish: x.finish, delivery: x.delivery, salesOrder: x.salesOrder, status: x.status };
}

/** Reads the stored copy (cached; refreshed after an upload or every 10 minutes). */
export function createSapOrdersSource(firebase, { path = SAP_ORDERS_PATH, ttlMs = 10 * 60 * 1000 } = {}) {
  let cache = null, loadedAt = 0;
  return {
    async current() {
      if (!firebase) return { rows: new Map(), at: '', count: 0, error: 'not configured' };
      if (!cache || Date.now() - loadedAt > ttlMs) {
        try { const v = (await firebase.get(path)) || {}; cache = { rows: decodeSapOrders(v.rows), vins: new Map(Object.entries(v.vins || {})), at: v.at || '', count: Number(v.count) || 0, error: v.at ? '' : 'no upload yet' }; }
        catch (e) { cache = { ...(cache || { rows: new Map(), at: '', count: 0 }), error: e instanceof Error ? e.message : String(e) }; }
        loadedAt = Date.now();
      }
      return cache;
    },
    async save(upload, now = new Date()) {
      if (!firebase) throw new Error('Database not configured');
      const { rows, planned, production } = foldSapOrders(upload);
      if (!rows.size) throw new Error('No planned or production orders with a chassis');
      const vins = foldSapVins(upload.vins);
      const doc = { at: now.toISOString(), count: rows.size, plannedRows: planned, productionRows: production, source: clean(upload.source || 'SAP HANA', 60), rows: encodeSapOrders(rows),
        ...(vins.size ? { vins: Object.fromEntries(vins) } : {}) };
      await firebase.put(path, doc);
      cache = { rows, vins, at: doc.at, count: rows.size, error: '' }; loadedAt = Date.now();
      return { at: doc.at, chassis: rows.size, planned, production, vins: vins.size };
    },
  };
}
