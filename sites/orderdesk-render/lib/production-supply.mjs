// Runtime planning inputs come from Orderdesk, never from a build-time fixture.
/** @typedef {'Towable'|'SRM'|'SRV'} Line */
/** @typedef {Record<Line, number[]>} Matrix */
/** @typedef {Record<Line, number>} Counts */
/** @typedef {{cn:number[], au:Matrix, arrivals:Matrix, demand:Matrix, signed:Matrix}} Schedule */
/** @typedef {{shipments:Matrix, first:Matrix}} Batches */
/** @typedef {{movable:number[],earlyMay:number,spare:number}} LevelingLimits */
/** @typedef {{
 *   months:string[], days:number[], opening:Counts, target:Counts, januaryFloor:Counts,
 *   december:number, decemberPlan:number, plan:{cn:number[],au:Matrix},
 *   expected:Schedule, upper:Schedule,
 *   leveling?: {expected:LevelingLimits, upper:LevelingLimits},
 *   transport:{version:number,fixed:Matrix, advanceMay:number,upperChassis:number,expected:Batches,upper:Batches}
 * }} PlanningSnapshot */

/** @param {PlanningSnapshot} snapshot */
export function createSupply(snapshot) {
  const { transport, ...source } = snapshot;
  const chassisCount = transport.upperChassis;
  const lines = /** @type {const} */ (['Towable', 'SRM', 'SRV']);
  const { expected, upper } = transport;
  const clamp = n => Math.max(0, Math.min(1, n));
  const mix = (a, b, weight) => a + (b - a) * weight;

  // Largest remainders preserve the exact monthly shipment total and integer vehicles.
  function split(n, weights) {
    const total = weights.reduce((a, b) => a + b);
    const shares = weights.map(w => n * w / total);
    const counts = shares.map(Math.floor);
    const remainder = n - counts.reduce((a, b) => a + b);
    const rank = shares.map((v, i) => ({ i, fraction: v - counts[i] }));
    rank.sort((a, b) => b.fraction - a.fraction);
    for (let j = 0; j < remainder; j++) counts[rank[j].i]++;
    return counts;
  }

  /**
   * @param {number[]} totals Monthly China dispatch volumes in source.months order.
   * @returns {{shipments: Record<'Towable'|'SRM'|'SRV', number[]>, arrivals: Record<'Towable'|'SRM'|'SRV', number[]>}}
   */
  function supply(totals) {
    const { months, expected: low, upper: high } = source;
    if (!Array.isArray(totals) || totals.length !== months.length || months.some((_, i) =>
      !Number.isSafeInteger(totals[i]) || totals[i] < 0 || totals[i] > 999999999)) {
      throw new RangeError('Expected seven non-negative whole shipment quantities');
    }
    const blank = () => months.map(() => 0);
    const shipments = { Towable: blank(), SRM: blank(), SRV: blank() };
    const arrivals = { Towable: blank(), SRM: blank(), SRV: blank() };
    // Pre-January dispatches still in transit. Vehicles already on site are in opening.
    for (const line of lines) transport.fixed[line].forEach((n, i) => { arrivals[line][i] = n; });

    // March's SRM/SRV batches differ between schedules despite identical dispatch
    // volumes. Interpolate this timing by the combined Jan–Feb volume.
    const early = series => series.cn[0] + series.cn[1];
    const basis = clamp((totals[0] + totals[1] - early(low)) / (early(high) - early(low)));
    totals.forEach((n, i) => {
      const weight = i < 2 ? clamp((n - low.cn[i]) / (high.cn[i] - low.cn[i])) : basis;
      const mixByLine = lines.map(line => mix(expected.shipments[line][i], upper.shipments[line][i], weight));
      const counts = split(n, mixByLine);
      lines.forEach((line, j) => {
        const units = shipments[line][i] = counts[j];
        if (!units || i + 1 >= months.length) return;
        // first[i] arrives one month after dispatch. The balance arrives two
        // months after dispatch, so the June balance and all July units fall outside.
        let a = expected.first[line][i], b = upper.first[line][i];
        if (line === 'Towable' && i === 4) {
          // Move the advanced May vehicles from July to June, conserving the batch.
          a += transport.advanceMay;
          b += transport.advanceMay;
        }
        if (line === 'Towable' && i === 5) b += transport.upperChassis; // Already included in the batch total
        const first = Math.round(units * mix(a, b, weight) / mixByLine[j]);
        arrivals[line][i + 1] += first;
        if (i + 2 < months.length) arrivals[line][i + 2] += units - first;
      });
    });
    return { arrivals, shipments };
  }
  return { supply, source, chassisCount };
}
