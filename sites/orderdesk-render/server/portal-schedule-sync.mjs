// Writes Orderdesk's results into the Dealer Portal Firebase /schedule (lib/portal-schedule.mjs says what goes where).
//
// When ("在更新我们正常的 orderdesk 时候"): right after the 排产表 is overwritten in 产线 order (07:00 / 22:00 Sydney),
// after a SAP Commerce import that changed orders, and from the 写入 Dealer Portal button. A run writes only when the
// rows differ from what is there, and only when every 产线 source has loaded (else the AU finish dates would be missing).
//
// Switched off unless PORTAL_SCHEDULE_SYNC=on and a Portal credential is set (PORTAL_FIREBASE_SERVICE_ACCOUNT, a service
// account of scheduling-dd672, or PORTAL_FIREBASE_DATABASE_SECRET). Without them the preview still works (read-only).
//
// Safety: the /schedule being replaced is first saved, gzipped, at orderdesk/portal-schedule/backups/<time> in Orderdesk's
// own Firebase (the last 10 kept); a run that would write far fewer vans than are there (< 90 %) stops.
import { gzipSync } from 'node:zlib';
import { createFirebase } from './firebase.mjs';
import { PORTAL_DATABASE_URL } from '../lib/campervan-plan.mjs';
import { buildPortalSchedule, diffPortalSchedule, PORTAL_SCHEDULE_PATH } from '../lib/portal-schedule.mjs';

export const PORTAL_SCHEDULE_STATE = 'orderdesk/portal-schedule';
const KEEP_BACKUPS = 10;

export function createPortalScheduleSync({ env = {}, firebase, currentLine, sapOrders, portalFirebase = null, now = () => new Date() }) {
  const credential = env.PORTAL_FIREBASE_SERVICE_ACCOUNT || env.PORTAL_FIREBASE_DATABASE_SECRET;
  const portal = portalFirebase || createFirebase({ FIREBASE_DATABASE_URL: env.PORTAL_DATABASE_URL || PORTAL_DATABASE_URL,
    FIREBASE_SERVICE_ACCOUNT: env.PORTAL_FIREBASE_SERVICE_ACCOUNT || '', FIREBASE_DATABASE_SECRET: env.PORTAL_FIREBASE_DATABASE_SECRET || '' });
  const enabled = env.PORTAL_SCHEDULE_SYNC === 'on' && Boolean(credential || portalFirebase);
  let running = null;

  async function prepare() {
    const { line, state, sources } = await currentLine(false);
    if (!state) throw new Error('订单数据尚未准备');
    const bad = Object.entries(sources.status || {}).filter(([, v]) => v?.configured !== false && (!v?.at || v?.error)).map(([k]) => k);
    const [existing, sap] = await Promise.all([portal.get(PORTAL_SCHEDULE_PATH), sapOrders.current()]);
    const built = buildPortalSchedule({ state, lineRows: line.rows, sapOrders: sap.rows, sapVins: sap.vins || new Map(), existing: existing || [] });
    return { ...built, existing: existing || [], notReady: bad, sapAt: sap.at };
  }
  const oldVans = existing => (Array.isArray(existing) ? existing : Object.values(existing || {})).filter(r => r?.Chassis).length;

  async function preview() {
    const p = await prepare();
    const last = await firebase.get(`${PORTAL_SCHEDULE_STATE}/last`).catch(() => null);
    return { enabled, configured: Boolean(credential), summary: p.summary, hash: p.hash, notReady: p.notReady, sapAt: p.sapAt,
      before: { vans: oldVans(p.existing) }, diff: diffPortalSchedule(p.existing, p.rows), last: last || null };
  }

  function run({ trigger = 'manual', by = 'Planning' } = {}) {
    if (!enabled) return Promise.resolve({ skipped: env.PORTAL_SCHEDULE_SYNC === 'on' ? 'no Portal credential' : 'disabled' });
    running ??= (async () => {
      const p = await prepare();
      if (p.notReady.length) return { skipped: 'sources not ready: ' + p.notReady.join(', ') };
      const before = oldVans(p.existing);
      if (before && p.rows.length < before * 0.9) return { skipped: `only ${p.rows.length} vans against ${before} now in /schedule — not written` };
      const diff = diffPortalSchedule(p.existing, p.rows);
      if (!diff.added.length && !diff.removed.length && !Object.keys(diff.changed).length && !diff.reordered) return { skipped: 'no change' };
      const at = now().toISOString(), id = at.replace(/[-:.TZ]/g, '').slice(0, 14);
      await firebase.put(`${PORTAL_SCHEDULE_STATE}/backups/${id}`, { at, vans: before, gz: gzipSync(JSON.stringify(p.existing)).toString('base64') });
      await portal.put(PORTAL_SCHEDULE_PATH, p.rows);
      const record = { at, by, trigger, vans: p.rows.length, hash: p.hash, added: diff.added.length, removed: diff.removed.length, changed: diff.changed, reordered: diff.reordered, backup: id };
      await firebase.put(`${PORTAL_SCHEDULE_STATE}/last`, record);
      const backups = Object.keys((await firebase.get(`${PORTAL_SCHEDULE_STATE}/backups`, { shallow: 'true' })) || {}).sort();
      for (const old of backups.slice(0, Math.max(0, backups.length - KEEP_BACKUPS))) await firebase.put(`${PORTAL_SCHEDULE_STATE}/backups/${old}`, null);
      console.log(`Portal /schedule written (${trigger}): ${p.rows.length} vans, ${diff.added.length} added, ${diff.removed.length} removed`);
      return { written: true, ...record };
    })().finally(() => { running = null; });
    return running;
  }
  return { enabled, preview, run };
}
