import { DEALERSHIPS } from '../lib/dealership.mjs';

const dealerIds = new Set(DEALERSHIPS.map(d => d.slug));
const empty = () => ({version:0, plans:{}});
const keyOf = version => 'v' + String(version).padStart(16, '0');
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const units = n => Number.isSafeInteger(n) && n >= 0 && n <= 5000;
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
const error = (status, message) => Object.assign(new Error(message), {status});
const invalid = () => error(400, '拖挂计划参数无效 / Invalid Towable plan');
const conflict = () => error(409, '拖挂计划已更新，请刷新后重试 / Towable plan changed, refresh and retry');
const unavailable = () => error(503, '拖挂计划暂时不可用 / Towable plans unavailable');

function quota(input, modes) {
  if (!object(input)) throw invalid();
  const {mode, value} = input;
  if (!modes.includes(mode) || !(mode === 'units' ? units(value) : percent(value))) throw invalid();
  return {mode, value};
}

// The persisted plan contains instructions only. Rebuild every entry so no
// client-supplied vehicle list, computed result or other metadata is retained.
export function cleanTowableRules(rules, month) {
  if (!object(rules) || !object(rules.stock) || !object(rules.dealers) ||
      typeof month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) throw invalid();
  const end = new Date(month + '-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const {cutoff} = rules;
  if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > end.getUTCDate()) throw invalid();
  const customer = quota(rules.customer, ['percent', 'units']);
  const stock = {}, dealers = {};
  for (const [key, value] of Object.entries(rules.stock)) {
    if (!/^(?:\d{4}|MY\?) [A-Z0-9-]{1,24}$/.test(key)) throw invalid();
    stock[key] = quota(value, ['units', 'remaining']);
  }
  for (const [id, row] of Object.entries(rules.dealers)) {
    if (!dealerIds.has(id) || !object(row)) throw invalid();
    dealers[id] = {};
    for (const field of ['customer', 'stock']) {
      if (!Object.hasOwn(row, field)) continue;
      if (!units(row[field])) throw invalid();
      dealers[id][field] = row[field];
    }
  }
  return {cutoff, customer, stock, dealers};
}

export function createTowablePlans({firebase, store}) {
  function path() {
    if (!firebase?.get || !firebase?.claim) return null;
    try {
      const root = store?.info?.()?.root;
      return root ? root + '-towable-plans/v1/versions' : null;
    } catch { throw unavailable(); }
  }

  async function latest(base) {
    try {
      const records = await firebase.get(base, {orderBy:'"$key"', limitToLast:'1'});
      if (records == null) return empty();
      if (!object(records)) throw unavailable();
      const key = Object.keys(records).sort().at(-1);
      if (key === undefined) return empty();
      const {version, plans} = JSON.parse(records[key]);
      if (!Number.isSafeInteger(version) || version < 1 || key !== keyOf(version) ||
          !object(plans) || !Object.keys(plans).length) throw unavailable();
      const clean = {};
      for (const [month, {savedAt, rules}] of Object.entries(plans)) {
        if (new Date(savedAt).toISOString() !== savedAt) throw unavailable();
        clean[month] = {savedAt, rules:cleanTowableRules(rules, month)};
      }
      return {version, plans:clean};
    } catch { throw unavailable(); }
  }

  async function read() {
    const base = path();
    return base ? latest(base) : empty();
  }

  async function save(input) {
    const base = path();
    if (!base) throw unavailable();
    const {version, month} = input ?? {};
    if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) throw invalid();
    const rules = cleanTowableRules(input.rules, month);
    const current = await latest(base);
    if (current.version !== version) throw conflict();
    const plans = {...current.plans, [month]:{savedAt:new Date().toISOString(), rules}};
    const next = {version:version + 1, plans};
    // Claim the next whole revision atomically, even when editing different
    // months. JSON text preserves empty maps and group names containing '?'.
    let claimed;
    try { claimed = await firebase.claim(base + '/' + keyOf(next.version), JSON.stringify(next)); }
    catch { throw unavailable(); }
    if (!claimed) throw conflict();
    return next;
  }
  return {read, save};
}
