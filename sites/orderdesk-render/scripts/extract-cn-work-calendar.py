#!/usr/bin/env python3
"""Build data/cn-work-calendar.json from Planning's 国内工厂工作日历 workbook (sheets 月度汇总 + 逐月日历).

Usage: python3 scripts/extract-cn-work-calendar.py <国内工厂工作日历_2027.xlsx> [more.xlsx ...] [data/cn-work-calendar.json]

逐月日历 has one block per month: a row of dates (Mon … Sun in columns B … H) and, right under each date, what that day is.
A day is a factory working day when the cell says 上班, 周六增班 (an extra Saturday) or 调休上班 (a weekend make-up day
the factory does work). Everything else (周末休息, 工厂停排, 元旦 / 春节 / … 放假) is not.

With several workbooks (e.g. next year's calendar) the days of a later one replace the same days of an earlier one.
The script stops when a day is missing, sits in the wrong weekday column or has a label it does not know, and prints
each month's working days next to the 目标工作日 of 月度汇总.

Hand corrections (data/cn-work-calendar-adjust.json, next to the output) are never touched: they keep applying on top of
the new file. The script lists them at the end and says which ones the new workbook already agrees with (safe to delete).
"""
import datetime as dt
import json
import os
import sys

import openpyxl

WORK = {'上班': '', '周六增班': '周六增班', '调休上班': '调休上班'}  # label → note kept for weekend days that are worked
REST = '周末休息'


def read(path):
    """→ ({yyyy-mm-dd: label}, {yyyy-mm: 目标工作日})"""
    wb = openpyxl.load_workbook(path)
    ws = wb['逐月日历']
    days = {}
    for row in ws.iter_rows(min_col=2, max_col=8):
        for c in row:
            if not isinstance(c.value, (dt.datetime, dt.date)):
                continue
            d = c.value.date() if isinstance(c.value, dt.datetime) else c.value
            label = str(ws.cell(row=c.row + 1, column=c.column).value or '').strip()
            if d.weekday() != c.column - 2:
                raise SystemExit(f'{path}: {d} is in column {c.column_letter}, which is not its weekday')
            if not (label in WORK or label == REST or label == '工厂停排' or label.endswith('放假')):
                raise SystemExit(f'{path}: {d} ({c.coordinate}) has an unknown label {label!r}')
            if d.isoformat() in days:
                raise SystemExit(f'{path}: {d} appears twice')
            days[d.isoformat()] = label
    targets = {}
    if '月度汇总' in wb.sheetnames:
        for row in wb['月度汇总'].iter_rows(min_col=2, max_col=3):
            month, target = row[0].value, row[1].value
            if isinstance(month, (dt.datetime, dt.date)) and isinstance(target, (int, float)):
                targets[month.strftime('%Y-%m')] = int(target)
    return days, targets


def main(*args):
    books = [a for a in args if a.lower().endswith(('.xlsx', '.xlsm'))]
    out = next((a for a in args if a.lower().endswith('.json')), 'data/cn-work-calendar.json')
    if not books:
        raise SystemExit(__doc__)
    days, targets = {}, {}
    for path in books:
        d, t = read(path)
        days.update(d); targets.update(t)
    keys = sorted(days)
    first, last = dt.date.fromisoformat(keys[0]), dt.date.fromisoformat(keys[-1])
    missing = [(first + dt.timedelta(n)).isoformat() for n in range((last - first).days + 1) if (first + dt.timedelta(n)).isoformat() not in days]
    if missing:
        raise SystemExit(f'days missing between {keys[0]} and {keys[-1]}: {", ".join(missing[:10])}{" …" if len(missing) > 10 else ""}')
    workdays = [k for k in keys if days[k] in WORK]
    doc = {
        'name': '国内工厂（Longtree）工作日历',
        'files': [os.path.basename(p) for p in books],
        'note': '工作日 = 上班 + 周六增班 + 调休上班；周末休息、法定假期和工厂停排不算。extra = 上班的周末；off = 不上班的日子（普通周末除外）；targets = 月度汇总里的目标工作日。',
        'from': keys[0], 'to': keys[-1],
        'workdays': workdays,
        'extra': {k: WORK[days[k]] for k in workdays if WORK[days[k]]},
        'off': {k: days[k] for k in keys if days[k] not in WORK and days[k] != REST},
        'targets': {m: targets[m] for m in sorted(targets)},
    }
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(doc, f, ensure_ascii=False, indent=0)
        f.write('\n')
    print(f'{keys[0]} → {keys[-1]}: {len(workdays)} working days of {len(keys)} → {out}')
    for m in sorted({k[:7] for k in keys}):
        n, t = sum(1 for k in workdays if k.startswith(m)), targets.get(m)
        print(f'  {m}  {n:>2} working days' + ('' if t is None else f'  (目标 {t}{"" if n == t else f"，相差 {n - t:+d}"})'))
    adjust_path = os.path.join(os.path.dirname(os.path.abspath(out)), 'cn-work-calendar-adjust.json')
    if os.path.exists(adjust_path):
        with open(adjust_path, encoding='utf-8') as f:
            adjust = json.load(f)
        worked = set(workdays)
        for kind, label, same in (('off', '不排产', lambda d: d not in worked), ('on', '排产', lambda d: d in worked)):
            for day, reason in sorted((adjust.get(kind) or {}).items()):
                print(f'  手工调整 {day} {label}：{reason}' + ('  ← 新日历已经是这样，可以从 cn-work-calendar-adjust.json 删掉' if same(day) else ''))


if __name__ == '__main__':
    main(*sys.argv[1:])
