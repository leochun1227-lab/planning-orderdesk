// One shared, read-only copy of the Dealer Portal nodes the production board needs (~11–12 MB per
// read, billed to the Portal's Firebase). Used by the SRV/SRM plan and the production-line page.
// Read only when someone opens a page and the copy is older than the interval; a stale copy is
// served at once while a new one loads; a failed read keeps the last good copy.
import { PORTAL_BOARD_SOURCES, PORTAL_DATABASE_URL } from './campervan-plan.mjs';
import { PORTAL_DEALER_SOURCES } from './dealership.mjs';

export const PORTAL_TTL_MS = 2 * 60 * 60 * 1000;
// GR / GI come from SAP directly (sap-grgi.mjs). tmssystem = the Portal's Vessel movements & ETA
// (container / vessel / ETA per chassis, ~2.4 MB), shown on the production line.
// + the five dealerships' yards, transit overrides and handovers (dealership.mjs, ~2.5 MB).
export const PORTAL_EXTRA_SOURCES = [['tms', 'tmssystem'], ...PORTAL_DEALER_SOURCES];
// The Production & dispatch plan (monthly totals) and the motorhome schedule (SRM / SRV quantities, model names, and the
// saved schedule + orders that give each SRV / SRM its week, ~200 KB): re-read every 5 minutes on their own, so the AU
// finish forecast follows a Portal change within minutes. mhPlan2026 / mhPlan2027 / mhModels are cut from the schedule.
export const PORTAL_PLAN_SOURCES = [['dispatchPlan', 'productionDispatchPlanning'], ['motorhome', 'motorhomeSchedule']];
export const PORTAL_PLAN_TTL_MS = 5 * 60 * 1000;
const PGI_TTL_MS = 5 * 60 * 1000;

export function createPortalSource({ url = PORTAL_DATABASE_URL, ttlMs = PORTAL_TTL_MS, planTtlMs = PORTAL_PLAN_TTL_MS, fetcher = fetch } = {}) {
  const base = url.replace(/\/+$/, '');
  let copy = null, inflight = null, error = '', plan = null, planInflight = null, planError = '';
  let pgiAt = 0, pgiInflight = null;
  async function get(path) {
    const r = await fetcher(`${base}/${path.split('/').map(encodeURIComponent).join('/')}.json`, { signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`Portal ${path} ${r.status}`);
    return r.json();
  }
  async function load() {
    try {
      const raw = Object.fromEntries(await Promise.all([...PORTAL_BOARD_SOURCES, ...PORTAL_EXTRA_SOURCES].map(async ([name, path]) => [name, await get(path)])));
      copy = { at: new Date().toISOString(), raw }; error = '';
      pgiAt = Date.now();
    } catch (e) { error = e instanceof Error ? e.message : String(e); if (!copy) throw e; }
    return copy;
  }
  async function loadPgi() {
    const prior = copy;
    const pgi = await get('pgirecord');
    // A newer full snapshot wins. The narrower read must not change the
    // board's refresh deadline or mutate a snapshot already in use.
    if (copy !== prior) return;
    copy = { ...prior, raw: { ...prior.raw, pgi } };
    pgiAt = Date.now();
  }
  async function loadPlan() {
    try {
      const raw = Object.fromEntries(await Promise.all(PORTAL_PLAN_SOURCES.map(async ([name, path]) => [name, await get(path)])));
      Object.assign(raw, { mhPlan2026: raw.motorhome?.plans?.['2026'], mhPlan2027: raw.motorhome?.plans?.['2027'], mhModels: raw.motorhome?.models });
      plan = { at: new Date().toISOString(), raw, key: JSON.stringify(raw) }; planError = '';
    } catch (e) { planError = e instanceof Error ? e.message : String(e); if (!plan) throw e; }
    return plan;
  }
  return {
    async current({ force = false, refreshPgi = false, planRefresh = 'background' } = {}) {
      const stale = !copy || Date.now() - Date.parse(copy.at) > ttlMs;
      if (force || stale) inflight ??= load().finally(() => { inflight = null; });
      const planStale = !plan || Date.now() - Date.parse(plan.at) > planTtlMs;
      // A release-page refresh only needs the small plan, not a full board reload.
      if (force || planRefresh === 'force' || planStale) planInflight ??= loadPlan().finally(() => { planInflight = null; });
      // Either read can finish (and clear its shared slot) while the other is
      // pending. Capture both and handle rejections immediately, including
      // background refreshes, before waiting for the larger board response.
      const copyRead = inflight, planRead = planInflight;
      copyRead?.catch(() => {});
      planRead?.catch(() => {});
      if (force || !copy || (refreshPgi && copyRead)) await copyRead;
      if (refreshPgi) {
        // The scheduled status writer must not classify a vehicle using the
        // usual stale-on-error response. Other readers retain that behaviour.
        if (error) throw new Error(error);
        if (Date.now() - pgiAt >= PGI_TTL_MS) {
          pgiInflight ??= loadPgi().finally(() => { pgiInflight = null; });
          await pgiInflight;
          if (error) throw new Error(error);
        }
      }
      if (force || !plan || planRefresh !== 'background') await planRead?.catch(() => {});
      return { ...copy, plan, planError, error, refreshing: Boolean(inflight) };
    },
  };
}
