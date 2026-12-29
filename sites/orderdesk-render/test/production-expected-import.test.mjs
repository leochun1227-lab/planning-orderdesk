import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { readExpectedFile } from '../lib/production-expected-import.mjs';

const months = ['2026-12', '2027-01', '2027-02', '2027-03'];
// Minimal in-memory OOXML fixture, with unmodified raw cells for dates and formulas.
async function read(rows, prefixed = false) {
  const zip = new JSZip();
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('xl/workbook.xml', '<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets><sheet name="CN" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="'+rel+'/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/styles.xml', '<styleSheet xmlns="'+ns+'"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>');
  const data = rows.map((row, i) => '<row r="'+(i+1)+'">'+row.map((v,j) => {
    const ref = String.fromCharCode(65+j)+(i+1);
    if (v == null) return '';
    if (typeof v === 'object') return '<c r="'+ref+'" '+v.xml+'</c>';
    return '<c r="'+ref+'" t="'+(typeof v==='string'?'str':'n')+'"><v>'+v+'</v></c>';
  }).join('')+'</row>').join('');
  zip.file('xl/worksheets/sheet1.xml', '<worksheet xmlns="'+ns+'"><sheetData>'+data+'</sheetData></worksheet>');
  if (prefixed) {
    for (const path of ['xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']) {
      const body = await zip.file(path).async('string');
      zip.file(path, body.replace(/<(\/?)([a-zA-Z])/g,'<$1x:$2').replace('xmlns=', 'xmlns:x='));
    }
  }
  return readExpectedFile(await zip.generateAsync({type:'arraybuffer'}), months, 2027);
}

test('Open XML sheets with a prefixed spreadsheet namespace are supported', async () => {
  assert.deepEqual(await read([['Month','Expected','Upper'],['2027-01',101,300]], true), {'2027-01':'101'});
});

test('reads only Expected horizontally and handles zero, year rollover and a total', async () => {
  assert.deepEqual(await read([['Month','2026-12','Jan','2月','Total'],['Upper',55,66,77,198],
    ['国内 Expected',0,42,30,72]]),{'2026-12':'0','2027-01':'42','2027-02':'30'});
});

test('vertical months include Excel dates and cached formulas', async () => {
  assert.deepEqual(await read([['月份','上限','预期产量 (Expected)'],
    [{xml:'s="1"><v>46388</v>'},200,{xml:'><f>3+4</f><v>7</v>'}],['2027年2月',400,20]]),
    {'2027-01':'7','2027-02':'20'});
});

test('missing or ambiguous headers, duplicate months, incomplete and invalid data fail atomically', async () => {
  const h = ['Month','Expected'];
  for (const table of [[['Month','Upper'],['Jan',3]],[['Month','Expected Upper'],['Jan',3]],
    [[...h,'Expected'],['Jan',3,4]],[h,['Jan',1],['1月',1]],
    [h,['Jan',5],['Feb',null]],[h,['Jan',-1]],[h,['Jan',1.5]],[h,['2028-01',7]],
    [['Month','Jan','Feb'],['Expected',4,null]],[h,['Jan',{xml:'><f>1+1</f>'}]]]) {
    await assert.rejects(read(table));
  }
  await assert.rejects(readExpectedFile(new ArrayBuffer(10),months,2027));
});
