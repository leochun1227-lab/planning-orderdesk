import { quantity } from './production-expected.mjs';

const names = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const clean = v => String(v ?? '').normalize('NFKC').trim().toLowerCase();
const label = v => clean(v).replace(/[\s_·()/-]/g, '');
const isMonth = v => /^(?:cn|china|国内|中国|生产|国内生产)?(?:month|月份?|年月|month月份?|月份?month)$/.test(label(v));
const isExpected = v => /^(?:国内|中国|cn|china|longtree|生产)*(?:expected|预计|预期|预估)(?:expected|预计|预期|预估|production|total|units|output|qty|月产量|产量|生产|总量|台数|台|国内|中国|cn|china)*$/.test(label(v));
const isTotal = v => /^(?:total|合计|总计|全年|年度合计|\d{4}(?:total|合计))$/.test(label(v));
const fail = () => { throw new Error('Invalid or ambiguous Expected data'); };

function monthKey(value, year, numeric) {
  if (value instanceof Date) return value.toISOString().slice(0, 7);
  const text = clean(value);
  const iso = /^(\d{4})[-/.年](\d{1,2})月?$/.exec(text);
  const cn = /^(\d{1,2})月$/.exec(text);
  const en = /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:[- /](\d{4}))?$/.exec(text);
  const month = en ? names.indexOf(en[1].slice(0, 3)) + 1
    : Number(iso?.[2] ?? cn?.[1] ?? (numeric && /^\d{1,2}$/.test(text) ? text : NaN));
  return month >= 1 && month <= 12 ? (iso?.[1] ?? en?.[2] ?? year) + '-' + String(month).padStart(2, '0') : null;
}

function readCell(cell) {
  const v = cell.value;
  if (cell.isMerged && cell.master !== cell) return null;
  if (v?.richText) return v.richText.map(t => t.text).join('');
  if (v?.formula || v?.sharedFormula) return v.result;
  return v;
}

// Some spreadsheet exporters use x: on the standard spreadsheet elements.
// ExcelJS expects the same namespace as the default. Normalize a memory copy
// only for this variant, leaving the uploaded file and cell contents alone.
async function readBook(buffer) {
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(buffer);
    if (book.worksheets.length) return book;
  } catch { /* Check for the prefixed version before reporting an invalid file. */ }
  const { default: JSZip } = await import('jszip');
  const archive = await JSZip.loadAsync(buffer);
  const workbook = await archive.file('xl/workbook.xml')?.async('string');
  if (!workbook?.includes('<x:workbook ')) fail();
  const files = archive.file(/^xl\/(?:workbook|worksheets\/sheet\d+|styles|sharedStrings)\.xml$/);
  for (const file of files) {
    const xml = await file.async('string');
    if (!xml.includes('xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')) continue;
    archive.file(file.name, xml.replace(/<(\/?)x:/g, '<$1').replace('xmlns:x=', 'xmlns='));
  }
  const copy = new ExcelJS.Workbook();
  await copy.xlsx.load(await archive.generateAsync({type:'arraybuffer'}));
  return copy;
}

/**
 * Read a single unambiguous Expected series. No workbook formulas are executed.
 * @param {ArrayBuffer} arrayBuffer
 * @param {string[]} months
 * @param {string|number} year
 * @returns {Promise<Record<string,string>>}
 */
export async function readExpectedFile(arrayBuffer, months, year) {
  const book = await readBook(arrayBuffer);
  const matches = [];
  for (const sheet of book.worksheets) {
    const rows = [];
    sheet.eachRow(row => {
      const cells = new Map();
      row.eachCell((cell, c) => {
        const value = readCell(cell);
        if (clean(value)) cells.set(c, value);
      });
      if (cells.size) rows.push(cells);
    });
    for (const [i, row] of rows.entries()) {
      for (const [c, name] of row) {
        if (!isExpected(name)) continue;
        const monthCols = [...row].filter(([, v]) => isMonth(v));
        if (monthCols.length > 1) fail();
        if (monthCols.length) {
          const col = monthCols[0][0], pairs = [];
          for (const item of rows.slice(i + 1)) {
            if (isTotal(item.get(col))) break;
            if (!item.has(col) && !item.has(c)) continue;
            pairs.push([monthKey(item.get(col), year, true), item.get(c)]);
          }
          matches.push(pairs);
          continue;
        }
        // The month axis is the closest preceding header. Do not use values
        // in an Upper or another production series as numeric month labels.
        for (let j = i - 1; j >= 0; j--) {
          const header = rows[j], pairs = [];
          const numeric = [...header.values()].some(isMonth);
          for (const [col, value] of header) {
            if (col <= c || isTotal(value)) continue;
            const key = monthKey(value, year, numeric);
            if (key || numeric || row.has(col)) pairs.push([key, row.get(col)]);
          }
          if (!pairs.some(([key]) => key)) continue;
          if ([...row.keys()].some(k => k > c && !header.has(k))) fail();
          matches.push(pairs);
          break;
        }
      }
    }
  }
  if (matches.length !== 1 || !matches[0].length) fail();
  const result = {};
  for (const [month, value] of matches[0]) {
    const n = quantity(clean(value));
    if (!month || !months.includes(month) || Object.hasOwn(result, month) || n === null) fail();
    result[month] = String(n);
  }
  return result;
}
