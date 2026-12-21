import {
  bpKey, storeKey, customerKey, override, codeDealer, storeDealer, customerDefault, dealerNameSet,
  STOCK_NAMES, EXTRA_DEALER_CODES, STORE_DEALERS,
} from './name-rules.mjs';

const keys = { bp: bpKey, store: storeKey, customer: customerKey };
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const sort = new Intl.Collator('en', { numeric: true }).compare;
const invalid = message => Object.assign(new Error(message), { status: 400 });

/** Only the overrides are written. Original references and individual orders remain untouched. */
export function editSapName(state, { kind, name, value }, { by = 'Planning', now = new Date().toISOString() } = {}) {
  if (typeof kind !== 'string' || !Object.hasOwn(keys, kind) || typeof name !== 'string') throw invalid('名称类型无效 / Invalid name type');
  name = clean(name);
  const key = keys[kind](name);
  if (!key || name.length > 200 || name === '%%null') throw invalid('请填写有效名称（最多 200 字）/ Enter a valid name');
  if (kind === 'bp') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/.test(key)) throw invalid('BP 编号无效 / Invalid BP code');
    name = key;
  }
  if (kind === 'customer' && key === 'stock') throw invalid('Stock 是保留名称 / Stock is reserved');
  const refs = state.refs || {}, rules = refs.sapNames || {}, entries = { ...rules[kind] };
  if (value === null) {
    if (!Object.hasOwn(entries, key)) throw invalid('没有可恢复的自定义规则 / No custom rule to reset');
    delete entries[key];
  } else {
    if (kind === 'customer') {
      if (!['stock', 'customer'].includes(value)) throw invalid('请选择 Stock 或保留原名 / Choose Stock or original name');
    } else {
      if (typeof value !== 'string' || !clean(value) || value.length > 80 || clean(value) === '待核对') throw invalid('请填写 Dealer 名称（最多 80 字）/ Enter a dealer name');
      value = clean(value);
    }
    if (override(refs, kind, key)?.value === value) throw invalid('规则没有变化 / No change');
    entries[key] = { name, value, by, at: now };
  }
  return { ...state, refs: { ...refs, sapNames: { ...rules, [kind]: entries } } };
}

/** Union of the imported references, built-in rules, imported orders and SAP Commerce.
 * Count a chassis once per name even when it appears in both data sources.
 * Never infer a BP mapping from the current dealer of a potentially reallocated order.
 */
export function sapNameView(state, commerce) {
  const { refs = {}, orders = {} } = state, names = dealerNameSet(refs);
  const groups = { bp: new Map(), customer: new Map(), store: new Map() };
  const dealers = new Set();
  const addDealer = value => { if (value && value !== '待核对') dealers.add(value); };
  function add(kind, raw, chassis, code, store) {
    const name = clean(raw);
    if (!name || name === '%%null') return;
    const key = keys[kind](name);
    if (!key) return;
    const map = groups[kind];
    if (!map.has(key)) map.set(key, { key, name: kind === 'bp' ? key : name, codes: new Set(), stores: new Set(), ids: new Set() });
    const row = map.get(key);
    if (typeof chassis === 'string' && chassis) row.ids.add(chassis);
    if (kind !== 'bp' && code) row.codes.add(code);
    if (kind === 'bp' && store) row.stores.add(store);
  }

  for (const [id, row] of commerce || []) {
    const code = bpKey(row.code), store = clean(row.storeName);
    add('bp', code, id, code, store);
    add('store', store, id, code);
    // Commerce also includes historical retail customers outside Orderdesk. Only bring in their Stock aliases.
    const key = customerKey(row.customer);
    if (customerDefault(row.customer, key, names).value === 'stock' || override(refs, 'customer', key)) add('customer', row.customer, id, code);
  }
  for (const [id, order] of Object.entries(orders)) {
    const code = bpKey(order.crmDealerCode);
    add('bp', code, id);
    add('customer', order.crmCustomer, id, code);
    addDealer(order.dealer);
  }
  for (const row of state.schedule?.rows || []) addDealer(row.dealer);
  for (const code of [...Object.keys(refs.dealers || {}), ...Object.keys(EXTRA_DEALER_CODES)]) add('bp', code);
  for (const name of [...refs.dealerNames || [], ...STOCK_NAMES]) add('customer', name);
  for (const name of Object.keys(STORE_DEALERS)) add('store', name);
  for (const kind of Object.keys(groups)) {
    for (const rule of Object.values(refs.sapNames?.[kind] || {})) add(kind, rule.name);
  }

  const base = { ...refs, sapNames: undefined };
  function defaults(kind, key, name) {
    if (kind === 'customer') return customerDefault(name, key, names);
    const value = kind === 'bp' ? codeDealer(key, base) : storeDealer(name, base);
    const source = !value ? 'unknown' : kind === 'store' ? 'builtin' : refs.dealers?.[key] ? 'reference' : 'extra';
    return { value, source };
  }
  function rows(kind) {
    return [...groups[kind].values()].map(({ key, name, codes, stores, ids }) => {
      const rule = override(refs, kind, key), original = defaults(kind, key, name);
      const value = rule?.value ?? original.value;
      if (kind !== 'customer') addDealer(value);
      const related = [...codes].sort(sort).map(code => ({ code, dealer: codeDealer(code, refs) }));
      return { key, name, value, count: ids.size, related, stores: [...stores].sort(sort),
        source: rule ? 'custom' : original.source, original: original.value, originalSource: original.source,
        by: rule?.by, at: rule?.at };
    }).sort((a, b) => b.count - a.count || sort(a.name, b.name));
  }
  return { bp: rows('bp'), customer: rows('customer'), store: rows('store'), dealers: [...dealers].sort(sort) };
}
