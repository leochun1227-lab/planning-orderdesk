// 国内工厂（Longtree）工作日历, and the planned CN finish (国内计划下线) worked out on it (Planning, 2026-12-09).
//
// data/cn-work-calendar.json is Planning's workbook 国内工厂工作日历_2027.xlsx (scripts/extract-cn-work-calendar.py): the
// days the Longtree factory works from 2026-12 to 2027-12 — Mon–Fri minus public holidays and the factory's own stop days
// (工厂停排), plus the extra Saturdays (周六增班) and the weekend make-up days it does work (调休上班).
//
// The workbook is Planning's own forecast of that calendar, so it gets corrected as Longtree's real plan shows up.
// data/cn-work-calendar-adjust.json holds those corrections, by hand, on top of the workbook: a day under `off` is not
// worked, a day under `on` is. (2026-12-11: 2027-01-28 and 01-29 off — Longtree's Feishu plan has no car on them.)
// Editing that file is all a calendar change takes; re-running the extract script never touches it.
//
// Longtree's plan follows one fixed rhythm, counted in factory working days:
//   钣焊计划上线 → +4 → 总装计划上线 → +6 → 总装计划下线 → +4 → 总装计划交付 (= 总装计划入库 in the Feishu table)
// Checked on this calendar against the December 2026 and January 2027 plan workbooks (449 / 383 / 473 cars) and, on
// 2026-12-10, against the plan fields of the Feishu table (钣焊计划上线 → 总装计划上线: 357 cars, → 总装计划入库: 227 cars):
// no exception, including the cars that cross the 12-29 … 01-03 stop. So a car whose plan has no finish day yet (it only
// says 「总装2月计划」, or nothing) gets one worked out from the start date the plan does give:
//   总装计划上线 + 10 working days, else 钣焊计划上线 + 14 working days.
// It is shown as 推算, next to (never instead of) what the plan says, and it changes no order and no AU forecast.
import { readFileSync } from 'node:fs';

/** Factory working days from a plan start date to 总装计划交付. */
export const CN_FINISH_AFTER = { assembly: 10, weld: 14 };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * { workdays: [...] } → the same with a sorted list for the arithmetic.
 * `adjust` = hand corrections on top of the workbook, { off: { day: reason }, on: { day: reason } }: a day under `off` is
 * not worked, a day under `on` is (`off` wins when a day is under both). Only days inside the calendar count. `adjusted`
 * is what they really change — a day the workbook already has that way is not a change.
 */
export function indexCnCalendar(doc, adjust = null) {
  const base = [...new Set(doc?.workdays || [])].filter(d => DAY.test(d)).sort(), worked = new Set(base);
  const from = doc?.from || base[0] || '', to = doc?.to || base.at(-1) || '';
  const inside = map => Object.entries(map && typeof map === 'object' ? map : {}).filter(([d]) => DAY.test(d) && d >= from && d <= to).sort(([a], [z]) => a.localeCompare(z));
  const asked = new Set(inside(adjust?.off).map(([d]) => d));
  const off = Object.fromEntries(inside(adjust?.off).filter(([d]) => worked.has(d)));
  const on = Object.fromEntries(inside(adjust?.on).filter(([d]) => !worked.has(d) && !asked.has(d)));
  const list = [...base.filter(d => !(d in off)), ...Object.keys(on)].sort();
  return { ...doc, from, to, days: new Set(list), list, adjusted: { off, on } };
}
const readJson = url => JSON.parse(readFileSync(url, 'utf8'));
/** The calendar the site works on: the workbook plus the hand corrections. `adjustUrl = null` gives the workbook alone. */
export function loadCnCalendar(url = new URL('../data/cn-work-calendar.json', import.meta.url), adjustUrl = new URL('../data/cn-work-calendar-adjust.json', import.meta.url)) {
  let doc; try { doc = readJson(url); } catch { return null; }
  let adjust = null;
  // A typo in the hand-edited file must not take the page down: say so in the log and work on the workbook alone.
  if (adjustUrl) try { adjust = readJson(adjustUrl); } catch (e) { if (e?.code !== 'ENOENT') console.warn(`cn-work-calendar-adjust.json is not valid JSON, ignored: ${e?.message || e}`); }
  return indexCnCalendar(doc, adjust);
}

/** The n-th factory working day after `day` (n ≥ 1; `day` itself is never counted). '' when `day` or the answer is
 *  outside the calendar: nothing is assumed about days the calendar does not cover. */
export function addWorkdays(calendar, day, n) {
  if (!calendar?.list?.length || !DAY.test(day || '') || !Number.isInteger(n) || n < 1 || day < calendar.from || day > calendar.to) return '';
  let lo = 0, hi = calendar.list.length; // lo → number of working days on or before `day`
  while (lo < hi) { const mid = (lo + hi) >> 1; if (calendar.list[mid] <= day) lo = mid + 1; else hi = mid; }
  return calendar.list[lo - 1 + n] || '';
}

const sheetDay = r => r.finishPlan || r.assemblyEndPlan || '';
/** The plan names a month for the car (finish, assembly end or — Feishu — assembly start): Longtree has it on the rhythm. */
const sheetMonth = r => r.finishMonth || r.assemblyEndMonth || r.assemblyPlanMonth || '';
const modelKey = r => String(r.model || '').trim().toUpperCase().replace(/\s+/g, ' ');

/**
 * Longtree plan rows (the Feishu plan fields, or the rows of a plan workbook) → the same rows, each one without a finish
 * day getting `finishCalc: { date, from: 'assembly' | 'weld', start, days }` when a day can be worked out. When the count
 * passes days the hand corrections changed, `finishCalc.adjusted = { off: [...], on: [...] }` names them (for the page).
 *
 * From 总装计划上线 whenever the plan has that day. From 钣焊计划上线 alone only when the plan plainly has not reached the
 * car's assembly yet: either it already counts the car in a month (「总装2月计划」), or the car is welded after every
 * car that has an assembly date (the last days a workbook covers). A car left without assembly dates while cars welded
 * on the same day or later have them (SRV, SRM 24.1 / 25.1 …) is not on this rhythm: nothing is worked out for it, nor
 * for any other car of its model.
 */
export function deriveCnFinish(rows, calendar) {
  if (!calendar || !Array.isArray(rows)) return rows;
  const weldOnly = r => DAY.test(r.weldPlan || '') && !r.assemblyPlan && !sheetDay(r) && !sheetMonth(r);
  const horizon = rows.reduce((m, r) => (r.assemblyPlan && DAY.test(r.weldPlan || '') && r.weldPlan > m ? r.weldPlan : m), '');
  const offRhythm = new Set(rows.filter(r => weldOnly(r) && r.weldPlan <= horizon).map(modelKey));
  return rows.map(r => {
    if (sheetDay(r)) return r;
    const from = DAY.test(r.assemblyPlan || '') ? 'assembly'
      : DAY.test(r.weldPlan || '') && !r.assemblyPlan && (sheetMonth(r) || (r.weldPlan > horizon && !offRhythm.has(modelKey(r)))) ? 'weld' : '';
    if (!from) return r;
    const start = from === 'assembly' ? r.assemblyPlan : r.weldPlan, days = CN_FINISH_AFTER[from], date = addWorkdays(calendar, start, days);
    if (!date) return r;
    const passed = map => Object.keys(map || {}).filter(d => d > start && d <= date);
    const off = passed(calendar.adjusted?.off), on = passed(calendar.adjusted?.on);
    return { ...r, finishCalc: { date, from, start, days, ...(off.length || on.length ? { adjusted: { off, on } } : {}) } };
  });
}
