// 国内工厂（Longtree）工作日历, and the planned CN finish (国内计划下线) worked out on it (Planning, 2026-12-09).
//
// data/cn-work-calendar.json is Planning's workbook 国内工厂工作日历_2027.xlsx (scripts/extract-cn-work-calendar.py): the
// days the Longtree factory works from 2026-12 to 2027-12 — Mon–Fri minus public holidays and the factory's own stop days
// (工厂停排), plus the extra Saturdays (周六增班) and the weekend make-up days it does work (调休上班).
//
// Longtree's monthly plan sheets follow one fixed rhythm, counted in factory working days:
//   钣焊计划上线 → +4 → 总装计划上线 → +6 → 总装计划下线 → +4 → 总装计划交付
// Checked on this calendar against the December 2026 and January 2027 sheets: 449 / 383 / 473 cars, no exception,
// including the cars that cross the 12-29 … 01-03 stop. So a car whose sheet has no finish day yet (it only says
// 「总装2月计划」, or nothing) gets one worked out from the start date the sheet does give:
//   总装计划上线 + 10 working days, else 钣焊计划上线 + 14 working days.
// It is shown as 推算, next to (never instead of) what the sheet says, and it changes no order and no AU forecast.
import { readFileSync } from 'node:fs';

/** Factory working days from a plan start date to 总装计划交付. */
export const CN_FINISH_AFTER = { assembly: 10, weld: 14 };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** { workdays: [...] } → the same with a sorted list for the arithmetic. */
export function indexCnCalendar(doc) {
  const list = [...new Set(doc?.workdays || [])].filter(d => DAY.test(d)).sort();
  return { ...doc, from: doc?.from || list[0] || '', to: doc?.to || list.at(-1) || '', days: new Set(list), list };
}
export function loadCnCalendar(url = new URL('../data/cn-work-calendar.json', import.meta.url)) {
  try { return indexCnCalendar(JSON.parse(readFileSync(url, 'utf8'))); } catch { return null; }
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
const sheetMonth = r => r.finishMonth || r.assemblyEndMonth || '';
const modelKey = r => String(r.model || '').trim().toUpperCase().replace(/\s+/g, ' ');

/**
 * Longtree plan rows → the same rows, each one without a finish day in the sheets getting
 * `finishCalc: { date, from: 'assembly' | 'weld', start, days }` when a day can be worked out.
 *
 * From 总装计划上线 whenever the sheet has it. From 钣焊计划上线 alone only when the sheet plainly has not reached the
 * car's assembly yet: either it already counts the car in a month (「总装2月计划」), or the car is welded after every
 * car that has an assembly date (the last days a sheet covers). A car left without assembly dates while cars welded on
 * the same day or later have them (SRV, SRM 24.1 / 25.1 …) is not on this rhythm: nothing is worked out for it, nor for
 * any other car of its model.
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
    return date ? { ...r, finishCalc: { date, from, start, days } } : r;
  });
}
