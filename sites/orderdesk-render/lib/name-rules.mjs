// Shared by imports, customer edits, reallocation checks and the maintenance page.
// Keep the original reference lists intact so removing an override restores the original decision.
export const normalizedName = v => String(v??'').toLowerCase().replace(/[<>]/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export const REVIEWED_STOCK_CUSTOMERS = ['newcastle caravans rvs','the caravan hub townsville','vanari caravans marsden point','united rv pty ltd','regent rv traralgon','leisure lion pty ltd','snowy river wangaratta store','regent rv pty ltd','snowy river perth'];
// These records identify people as well as a company; retain the full customer text.
const PERSONAL_COMPANY_CUSTOMERS = new Set(['turnkey international pty ltd luke chant','kylie morley zaytype pty ltd','cali pty ltd damien hancock','jim selby dragonfly industries pty ltd','tjm building pty ltd tom mcinnes']);
export const STOCK_NAMES = [...REVIEWED_STOCK_CUSTOMERS,
  'dway plant hire','regent rv factory','regentrv factory','leisure lion toowoomba','leisure lion newcastle','vanari caravans','snowy river townsville','green rv forest glen','green rv slacks creek','regent rv perth','regent rv frankston','abco caravan services pty ltd','leisure lion bundaberg','vanari caravans christchurch','vanari christchurch','destiny rv store'
];

// CRM / SAP Commerce store names (and their CRM "C Customer" variants) → Orderdesk dealer. Only names that
// identify one dealer: generic company names (e.g. "REGENT RV PTY LTD", "VANARI CARAVANS") are left out on purpose.
export const STORE_DEALERS = {
  'regent rv perth': 'ST James', 'snowy river perth': 'ST James', 'snowy river st james': 'ST James',
  'snowy river geelong': 'Geelong', 'regent rv frankston': 'Frankston', 'snowy river frankston': 'Frankston', 'united rv pty ltd': 'Frankston',
  'regent rv traralgon': 'Traralgon', 'snowy river traralgon': 'Traralgon', 'snowy river launceston': 'Launceston',
  'leisure lion newcastle': 'Heatherbrae', 'leisure lion heatherbrae': 'Heatherbrae', 'leisure lion toowoomba': 'Toowoomba', 'regentrv toowoomba': 'Toowoomba',
  'leisure lion gympie': 'Gympie', 'leisure lion bundaberg': 'Bundaberg', 'snowy river bundaberg': 'Bundaberg',
  'green rv forest glen': 'Forest Glen', 'green rv slacks creek': 'Slacks Creek', 'green rv show': 'Green Show',
  'snowy river wangaratta': 'Wangaratta', 'snowy river wangaratta store': 'Wangaratta',
  'regent rv townsville': 'Townsville', 'snowy river townsville': 'Townsville', 'snowy river townsville stock': 'Townsville', 'the caravan hub townsville': 'Townsville',
  'vanari caravans marsden point': 'Marsden Point', 'vanari caravans christchurch': 'Christchurch', 'vanari christchurch': 'Christchurch',
  'destiny rv': 'Destiny RV', 'destiny rv store': 'Destiny RV', 'abco caravan services pty ltd': 'ABCO', 'abco caravans boambee valley': 'ABCO',
  'regent rv factory': 'Snowy Stock', 'regent rv factory regent rv factory': 'Snowy Stock',
  'caravan and camper sales wa': 'Caravan and Camper WA', 'caravan and camper sales wa store': 'Caravan and Camper WA',
  'newcastle caravans and rvs': 'Newcastle Caravans & RV', 'newcastle caravans and rv store': 'Newcastle Caravans & RV',
  'cmg campers christchurch': 'CMG Campers', 'motorhub ltd store': 'MotorHub', 'bendigo caravan group bendigo': 'Bendigo',
  'newcastle rv super centre beresfield': 'Newcastle RV', 'auswide caravans south nowra': 'Auswide', 'dario caravans pooraka': 'Dario',
  'great ocean road rv and caravans wmb': 'Warrnambool', 'great ocean road rv and caravans': 'Warrnambool',
};
// SAP Commerce store codes that are missing from Orderdesk's refs.dealers (seen in the Commerce index 2026-11-30).
export const EXTRA_DEALER_CODES = { '201223': 'Bendigo', '204646': 'Newcastle RV', '204669': 'Auswide', '204676': 'Dario', '204025': 'Warrnambool', '204680': 'CMG Campers' };

export const bpKey = code => String(code ?? '').replace(/[<>]/g, '').trim();
export const storeKey = name => String(name ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
function normalizedCustomer(raw) {
  let name = normalizedName(raw);
  const words = name.split(' '), half = words.length / 2;
  if (Number.isInteger(half) && words.slice(0, half).join(' ') === words.slice(half).join(' ')) name = words.slice(0, half).join(' ');
  return name.replace(/ stock$/, '');
}

// The original PTY heuristic distinguishes e.g. "Alex (Acme Pty Ltd)" from "Alex Acme Pty Ltd".
// Keep those records separate even though normalization otherwise ignores punctuation.
const personalDetails = raw => /[()]/.test(raw) && !/\((?:wa|nsw|vic|qld|sa|nt|tas|act|aust|australia)\)/i.test(raw);
export function customerKey(raw) {
  const key = normalizedCustomer(raw);
  return /\bpty\b/.test(key) && personalDetails(raw) ? key + ' ()' : key;
}

const own = (values, key) => values && Object.hasOwn(values, key) ? values[key] : undefined;
export const override = (refs, kind, key) => own(refs?.sapNames?.[kind], key);
export function importDealer(code, refs) {
  const key = bpKey(code);
  return key ? override(refs, 'bp', key)?.value ?? own(refs?.dealers, key) ?? '' : '';
}
// The six additional codes historically apply only to reallocation checks. A saved BP rule applies to both.
export function codeDealer(code, refs) {
  const key = bpKey(code);
  return importDealer(key, refs) || own(EXTRA_DEALER_CODES, key) || '';
}
export function storeDealer(name, refs) {
  const key = storeKey(name);
  return override(refs, 'store', key)?.value ?? own(STORE_DEALERS, key) ?? '';
}

export function customerDefault(raw, key, dealerNames) {
  key = key.replace(/ \(\)$/, '');
  if (PERSONAL_COMPANY_CUSTOMERS.has(key) || /\bcustomer\b/.test(key)) return { value: 'customer', source: 'personal' };
  if (dealerNames.has(key)) return { value: 'stock', source: 'reference' };
  if (key === 'stock' || STOCK_NAMES.includes(key)) return { value: 'stock', source: 'builtin' };
  const brand = /^(?:snowy\s?river|regent\s?rv|leisure lion|vanari|destiny rv|green rv)\b/.test(key);
  const caravan = /\b(?:caravans?|rvs?)\b/.test(key);
  // Personal names with parenthesized company details remain personal records.
  const company = /\bpty\b/.test(key) && !personalDetails(raw);
  return { value: brand || caravan || company ? 'stock' : 'customer', source: 'auto' };
}
export const dealerNameSet = refs => new Set((refs?.dealerNames || []).map(normalizedName));
export function customerName(raw, refs = {}) {
  const text = String(raw ?? '').trim(), key = customerKey(text);
  const value = override(refs, 'customer', key)?.value ?? customerDefault(text, key, dealerNameSet(refs)).value;
  return value === 'stock' ? 'Stock' : text;
}
