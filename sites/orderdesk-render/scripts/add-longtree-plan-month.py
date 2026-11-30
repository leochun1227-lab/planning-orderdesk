#!/usr/bin/env python3
"""Add one more Longtree monthly plan workbook (sheet 排产) to data/longtree-plan-2026-11-12.json.

Usage: python3 scripts/add-longtree-plan-month.py <2027年1月排产计划.xlsx> 2027-01 ["文件说明"] [data/longtree-plan-2026-11-12.json]

Same rules as the November / December sheets (scripts/extract-longtree-plan.py):
· order: the cars already in the plan keep their place; cars that are new in this sheet are appended in sheet order;
· a car that is also in an earlier sheet stays one row, and the newer sheet's dates win where it has them;
· 国内计划下线 = 总装计划交付日期, else 总装计划下线日期; a cell like 「总装2月计划」 keeps the month; '/' or empty = nothing;
· the plan stays active (排产锁定线 follows it) until the end of the newest month.
"""
import calendar
import importlib.util
import json
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('extract', os.path.join(here, 'extract-longtree-plan.py'))
extract = importlib.util.module_from_spec(spec); spec.loader.exec_module(extract)

MONTH_ZH = lambda ym: f'{int(ym[5:])}'


def main(xlsx, month, label='', path='data/longtree-plan-2026-11-12.json'):
    with open(path, encoding='utf-8') as f:
        doc = json.load(f)
    rows, by = doc['rows'], {r['chassis']: r for r in doc['rows']}
    year, mon = int(month[:4]), int(month[5:])
    cars = extract.read(xlsx, (year, mon))
    added = updated = 0
    for i, car in enumerate(cars, 1):
        ref = f'{month}#{i}'  # position in the sheet (the sheet's own 序号 restarts per section)
        if car['chassis'] in by:
            row = by[car['chassis']]
            if ref not in row['months']:
                row['months'].append(ref)
            for k in ('weldPlan', 'assemblyPlan'):
                if car[k]:
                    row[k] = car[k]
            for pair in (('assemblyEndPlan', 'assemblyEndMonth'), ('finishPlan', 'finishMonth')):
                if any(car[k] for k in pair):
                    for k in pair:
                        row[k] = car[k]
            updated += 1
            continue
        row = {'chassis': car['chassis'], 'order': len(rows) + 1, 'sheet': month, 'seq': i, 'model': car['model'], 'type': car['type'], 'months': [ref],
               **{k: car[k] for k in extract.DATE_KEYS}}
        rows.append(row); by[car['chassis']] = row; added += 1
    sheets = sorted({r['sheet'] for r in rows})
    doc['months'] = sheets
    doc['label'] = ' / '.join(f'{int(s[5:])}' for s in sheets) + ' 月'
    doc['name'] = 'Longtree ' + ' / '.join(f'{s[:4]}年{int(s[5:])}月' if i == 0 or s[:4] != sheets[i - 1][:4] else f'{int(s[5:])}月' for i, s in enumerate(sheets)) + '排产计划'
    if label and label not in doc['files']:
        doc['files'].append(label)
    doc['activeUntil'] = f'{year}-{mon:02d}-{calendar.monthrange(year, mon)[1]}'
    doc['note'] = ('一次性快照：排产按这个顺序；先 11 月表，再接每个新月份表里新增的车。同一台车出现在几个月的表里只算一次，日期取最新的表。'
                   '国内计划下线 = 总装计划交付日期（没有就用总装计划下线日期）；只写了「总装2月计划」之类的记月份，没有就空。')
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    print(f'{month}: {len(cars)} cars in the sheet — {updated} already in the plan (dates updated), {added} new → {len(rows)} cars, active until {doc["activeUntil"]} → {path}')


if __name__ == '__main__':
    main(*sys.argv[1:])
