#!/usr/bin/env python3
"""Prints the real base "trade" beside the plugin's simulator: compare.py <simulator origin, e.g. http://127.0.0.1:18081>.

For each entity set: the row counts, the first row of each, and the fields whose values differ. Then the stock
balance, the sales turnovers, the latest retail prices and the accounting balance from both.
"""
import base64
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ODATA = '/trade/odata/standard.odata/'
SIDES = {'real': ('http://127.0.0.1:18080', 'n8n:'), 'simulator': (sys.argv[1], 'n8n:secret')}
SKIP = {'DataVersion'}


def get(side, path, **params):
    origin, user = SIDES[side]
    query = urllib.parse.urlencode({'$format': 'json', **params}, quote_via=urllib.parse.quote)
    url = origin + ODATA + urllib.parse.quote(path) + '?' + query
    auth = 'Basic ' + base64.b64encode(user.encode()).decode()
    request = urllib.request.Request(url, headers={'Authorization': auth, 'Accept': 'application/json'})
    try:
        with urllib.request.urlopen(request) as answer:
            body = json.loads(answer.read().decode('utf-8-sig'))['value']
    except urllib.error.HTTPError as error:
        body = f'HTTP {error.code} {error.read().decode("utf-8-sig")}'
    # The Training version serves one request at a time.
    time.sleep(0.2)
    return body


def clean(row):
    return {k: v for k, v in row.items() if k not in SKIP and '@' not in k}


def order(rows):
    return sorted((clean(r) for r in rows), key=lambda r: json.dumps(r, sort_keys=True, ensure_ascii=False))


def show(title, real, simulator):
    print(f'\n== {title}')
    for side, rows in [('real', real), ('simulator', simulator)]:
        if isinstance(rows, str):
            print(f'{side:>9}: {rows}')
        else:
            first = json.dumps(rows[0], ensure_ascii=False, sort_keys=True)[:600] if rows else '-'
            print(f'{side:>9}: {len(rows)} rows, first: {first}')
    if isinstance(real, str) or isinstance(simulator, str):
        return
    if real == simulator:
        print('     same: every row and every value')
        return
    differing = {}
    for a, b in zip(real, simulator):
        for field in sorted(set(a) | set(b)):
            if a.get(field, '(absent)') != b.get(field, '(absent)'):
                differing.setdefault(field, (a.get(field, '(absent)'), b.get(field, '(absent)')))
    for field, pair in differing.items():
        a, b = (json.dumps(value, ensure_ascii=False)[:300] for value in pair)
        print(f'   differs: {field}: real {a}, simulator {b}')


names = {side: {s['name'] for s in get(side, '')} for side in SIDES}
print('only in real:', sorted(names['real'] - names['simulator']))
print('only in simulator:', sorted(names['simulator'] - names['real']))
for name in sorted(names['real'] & names['simulator']):
    show(name, *(order(get(side, name)) for side in SIDES))

NOW = "datetime'2026-11-25T23:59:59'"
STOCK = 'AccumulationRegister_ТоварыНаСкладах'
SALES = 'AccumulationRegister_Продажи'
PRICES = 'InformationRegister_ЦеныНоменклатуры_RecordType'
RETAIL = "ВидЦены_Key eq guid'00000601-1c4a-11ef-80c4-00155d0a0b00'"
show('Stock balance per product and warehouse', *(order(get(side, f'{STOCK}/Balance', Period=NOW)) for side in SIDES))
show('Sales turnovers per product and partner', *(order(get(side, f'{SALES}/Turnovers')) for side in SIDES))
show('Latest retail prices', *(order(get(side, f'{PRICES}/SliceLast', Period=NOW, Condition=RETAIL)) for side in SIDES))
ACCOUNTS = 'AccountingRegister_Хозрасчетный'
show('Accounting balance per account and ExtDimension', *(order(get(side, f'{ACCOUNTS}/Balance', Period=NOW)) for side in SIDES))
