// Fictional factory. Each line normally receives half of each shipment in
// the next period and half in the following period. All values are synthetic.
const rates = { Towable: 8, SRM: 4, SRV: 12 };
const byLine = fn => Object.fromEntries(Object.entries(rates).map(([k,r]) => [k,fn(r,k)]));
const periods = n => Array(7).fill(n);
const normal = Object.values(rates).reduce((a,b) => a+b);
const shift = 2;
const chassis = 2;

function schedule(extra) {
  return {
    cn: [normal+3*extra, normal+3*extra, ...Array(5).fill(normal)],
    au: byLine(r => [r, r, r+extra/2, r+extra, r+extra/2, r, r]),
    arrivals: byLine((r,k) => {
      const advance = k === 'Towable' ? shift : 0;
      return [r, r+extra/2, r+extra, r+extra/2, r, r+advance, r-advance];
    }),
    demand: byLine(r => periods(2*r+1)),
    signed: byLine(r => periods(r/4)),
  };
}

function route(extra) {
  return {
    shipments: byLine(r => [r+extra, r+extra, ...Array(5).fill(r)]),
    first: byLine((r,k) => {
      const half = r/2;
      const pending = extra && k === 'Towable' ? chassis : 0;
      return [half+extra/2, half+extra/2, half, half, half, half-pending];
    }),
  };
}

export function fixture() {
  return {
    months: periods(0).map((_,i) => '2149-0' + (i+1)),
    days: periods(6),
    opening: byLine(r => 2*r),
    target: byLine(r => 2*r),
    januaryFloor: byLine(r => r/2),
    december: normal,
    decemberPlan: normal*2,
    plan: { cn: periods(2*normal), au: byLine(r => periods(2*r)) },
    expected: schedule(0),
    upper: schedule(4),
    transport: {
      version: 1,
      fixed: byLine(r => [r,r/2]),
      advanceMay: shift,
      upperChassis: chassis,
      expected: route(0),
      upper: route(4),
    },
  };
}
