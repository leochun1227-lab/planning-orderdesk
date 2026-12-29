/** @typedef {{id:string, type:'customer'|'stock', group:string, dealer:string}} TowableCandidate */
/** @typedef {{
 *   customer?:{mode:'percent'|'units',value:number},
 *   stock?:Record<string,{mode:'units'|'remaining',value:number}>,
 *   dealers?:Record<string,{customer?:number,stock?:number}>
 * }} TowableRules */
/** @typedef {{id:string,reason:'customer'|'stock'|'dealer'|'fill'}} TowablePick */
/** @typedef {{code:'customer'|'stock'|'dealer-customer'|'dealer-stock'|'capacity',key:string,wanted:number,actual:number}} TowableIssue */

function units(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a non-negative whole vehicle count');
  return n;
}

function share(base, percent) {
  if (!Number.isFinite(percent) || percent < 0) throw new RangeError('Invalid percentage');
  return Number((base * percent / 100).toFixed(10));
}

function groupGoals(rows, remaining, rules) {
  const goals = new Map(), fractions = [];
  // Break equal remainders by the first eligible vehicle, independent of edit order.
  for (const group of new Set([...rows.map(r => r.group), ...Object.keys(rules)])) {
    if (!Object.hasOwn(rules, group)) continue;
    const {mode, value} = rules[group];
    if (mode === 'remaining') {
      const exact = share(remaining, value);
      goals.set(group, Math.floor(exact));
      fractions.push({group, fraction: Number((exact % 1).toFixed(10))});
    } else {
      goals.set(group, units(value));
    }
  }
  const extra = Math.round(Number(fractions.reduce((n, f) => n + f.fraction, 0).toFixed(10)));
  fractions.sort((a, b) => b.fraction - a.fraction);
  for (const {group} of fractions.slice(0, extra)) goals.set(group, goals.get(group) + 1);
  return goals;
}

// Min-cost flow from source -> group -> original vehicle's dealer -> sink.
// Each explicit goal is a hard ceiling, including zero. An open endpoint costs
// more than all rank differences combined, so we meet as many requested units
// as possible and use original priority to choose between feasible solutions.
function select(rows, limit, groups, dealers, prefer) {
  if (!limit || !rows.length) return [];
  if (!groups.size && !dealers.size) {
    if (prefer.size) rows.sort((a,b) => Number(prefer.has(b.id))-Number(prefer.has(a.id)));
    return rows.slice(0, limit);
  }
  const graph = [[], []], source = 0, sink = 1;
  function edge(from, to, left, cost) {
    const forward = {to, left, cost, rev:graph[to].length};
    graph[from].push(forward);
    graph[to].push({to:from, left:0, cost:-cost, rev:graph[from].length - 1});
    return forward;
  }
  const maxFlow = Math.min(rows.length,limit);
  const rankCost = rows.length * maxFlow + 1;
  const penalty = prefer.size ? (maxFlow + 1)*rankCost : rankCost;
  function axis(goals, start) {
    const nodes = new Map();
    for (const key of [null, ...goals.keys()]) {
      const node = graph.push([]) - 1;
      nodes.set(key, node);
      edge(start ? source : node, start ? node : sink, goals.get(key) ?? limit, key === null ? penalty : 0);
    }
    return key => nodes.get(key) ?? nodes.get(null);
  }
  const group = axis(groups, true), dealer = axis(dealers, false);
  const vehicles = rows.map((row, i) => edge(group(row.group), dealer(row.dealer), 1,
    i + (prefer.size && !prefer.has(row.id) ? rankCost : 0)));

  // Shortest augmenting paths can undo a previously selected vehicle to make
  // room for a different group/dealer combination. Reverse arcs can be negative.
  for (let count = 0; count < limit; count++) {
    const distance = graph.map(() => Infinity), via = [], queue = [source], queued = [true];
    distance[source] = 0;
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      queued[node] = false;
      if (node === sink) continue;
      for (const e of graph[node]) {
        const d = distance[node] + e.cost;
        if (!e.left || d >= distance[e.to]) continue;
        distance[e.to] = d;
        via[e.to] = e;
        if (!queued[e.to]) { queue.push(e.to); queued[e.to] = true; }
      }
    }
    if (!via[sink]) break;
    for (let node = sink; node !== source;) {
      const e = via[node], reverse = graph[node][e.rev];
      e.left--; reverse.left++;
      node = reverse.to;
    }
  }
  return rows.filter((_, i) => !vehicles[i].left);
}

/** Candidates are already ETA-eligible and in production priority order.
 * @param {{candidates:TowableCandidate[],capacity:number,rules?:TowableRules,dealerIds:string[],blocked?:Set<string>,prefer?:Set<string>}} options
 * @returns {{picks:TowablePick[],customerGoal:number,stockGoals:Record<string,number>,issues:TowableIssue[]}}
 */
export function allocateTowables({candidates, capacity, rules = {}, dealerIds, blocked = new Set(), prefer = new Set()}) {
  units(capacity);
  const seen = new Set(), customers = [], stock = [], issues = [];
  for (const row of candidates) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    (row.type === 'customer' ? customers : stock).push(row);
  }
  function dealerGoals(type) {
    const goals = new Map();
    for (const dealer of dealerIds) {
      const n = rules.dealers?.[dealer]?.[type];
      if (n != null) goals.set(dealer, units(n));
    }
    return goals;
  }
  const customerDealers = dealerGoals('customer'), stockDealers = dealerGoals('stock');
  const customerGoal = rules.customer?.mode === 'units' ? units(rules.customer.value)
    : Math.round(share(customers.length, rules.customer?.value ?? 100));
  // Replacing a vehicle that cannot fit the working days must not change
  // the denominator of a percentage of eligible orders.
  const selectable = row => !blocked.has(row.id);
  const sold = select(customers.filter(selectable), Math.min(capacity, customerGoal), new Map(), customerDealers, prefer);
  const remaining = capacity - sold.length;
  const groups = groupGoals(stock, remaining, rules.stock ?? {});
  const inventory = select(stock.filter(selectable), remaining, groups, stockDealers, prefer);
  const picks = sold.map(({id}) => ({id, reason:'customer'})), fill = [];
  for (const {id, group, dealer} of inventory) {
    if (stockDealers.has(dealer)) picks.push({id, reason:'dealer'});
    else if (groups.has(group)) picks.push({id, reason:'stock'});
    else fill.push({id, reason:'fill'});
  }
  picks.push(...fill);

  function check(code, key, wanted, actual) {
    if (actual < wanted) issues.push({code, key, wanted, actual});
  }
  check('customer', 'customer', customerGoal, sold.length);
  for (const [key, n] of customerDealers) check('dealer-customer', key, n, sold.filter(r => r.dealer === key).length);
  for (const [key, n] of groups) check('stock', key, n, inventory.filter(r => r.group === key).length);
  for (const [key, n] of stockDealers) check('dealer-stock', key, n, inventory.filter(r => r.dealer === key).length);
  check('capacity', 'capacity', capacity, picks.length);
  return {picks, customerGoal, stockGoals:Object.fromEntries(groups), issues};
}
