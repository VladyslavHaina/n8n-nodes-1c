#!/usr/bin/env python3
"""Loads the simulator's sample data into the real base "trade" through OData, one request at a time.

data.json is JSON.stringify(seedData(), null, '\t') of test/mock/odata-model.cts. The simulator stores register
movements with no documents behind them; here each recorder becomes a real document, and posting it writes the
same movements.
"""
import base64
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = 'http://127.0.0.1:18080/trade/odata/standard.odata/'
# The Training version refuses passwords, so the read-write user signs in with an empty one.
AUTH = 'Basic ' + base64.b64encode('n8n:'.encode()).decode()
DATA = json.loads((Path(__file__).parent / 'data.json').read_text(encoding='utf-8'))
TYPE = 'StandardODATA.'
# The three kinds behind the ExtDimension fields; the simulator has no such objects, so the keys are ours.
KINDS = {
    'Номенклатура': '00000c01-1c4a-11ef-80c4-00155d0a0b00',
    'Склады': '00000c02-1c4a-11ef-80c4-00155d0a0b00',
    'Контрагенты': '00000c03-1c4a-11ef-80c4-00155d0a0b00',
}


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {'Authorization': AUTH, 'Content-Type': 'application/json', 'Accept': 'application/json'}
    url = ROOT + urllib.parse.quote(path, safe="/()'") + '?$format=json'
    for attempt in (1, 2):
        try:
            urllib.request.urlopen(urllib.request.Request(url, data, headers, method=method)).close()
            break
        except urllib.error.HTTPError as error:
            sys.exit(f'{method} {path}: HTTP {error.code}\n{error.read().decode()}')
        except OSError:
            # Another base was published and Apache restarted: once more.
            if attempt == 2:
                raise
            time.sleep(3)
    print(method, path)


def recorders(set_name, document):
    groups = {}
    for row in DATA[set_name]:
        if row['Recorder_Type'] == TYPE + document:
            groups.setdefault(row['Recorder'], []).append(row)
    return groups


def lines(rows, fields):
    return [
        {'LineNumber': i + 1, **{ours: row[theirs] for ours, theirs in fields.items() if theirs in row}}
        for i, row in enumerate(rows)
    ]


def side(row):
    return 'Cr' if 'AccountCr_Key' in row else 'Dr'


def opening_line(row):
    s = side(row)
    line = {'Счет_Key': row[f'Account{s}_Key'], 'Кредит': s == 'Cr', 'Сумма': row['Сумма']}
    line['Количество'] = row.get(f'Количество{s}', 0)
    for n in '12':
        if f'ExtDimension{s}{n}' in row:
            line[f'Субконто{n}'] = row[f'ExtDimension{s}{n}']
            line[f'Субконто{n}_Type'] = row[f'ExtDimension{s}{n}_Type']
    return line


for name in ['ЕдиницыИзмерения', 'Номенклатура', 'ХарактеристикиНоменклатуры', 'Склады', 'ВидыЦен', 'Валюты', 'Контрагенты']:
    for row in DATA[f'Catalog_{name}']:
        call('POST', f'Catalog_{name}', row)

for name, key in KINDS.items():
    # A type description names types as 1C code does, not as the _Type fields do (StandardODATA.Catalog_...).
    row = {'Ref_Key': key, 'Description': name, 'ValueType': {'Types': [f'CatalogRef.{name}']}}
    call('POST', 'ChartOfCharacteristicTypes_ВидыСубконто', row)

entries = DATA['AccountingRegister_Хозрасчетный_RecordType']
for account in DATA['ChartOfAccounts_Хозрасчетный']:
    used = next((r for r in entries if r[f'Account{side(r)}_Key'] == account['Ref_Key']), {})
    types = [used.get(f'ExtDimension{side(used)}{n}_Type') for n in '12'] if used else []
    kinds = [
        {'LineNumber': i + 1, 'ExtDimensionType_Key': KINDS[t.removeprefix(TYPE + 'Catalog_')]}
        for i, t in enumerate(t for t in types if t)
    ]
    # The simulator's entries have one side only; real 1C writes such an entry only for an off-balance account.
    call('POST', 'ChartOfAccounts_Хозрасчетный', {**account, 'OffBalance': bool(used), 'ExtDimensionTypes': kinds})

documents = []  # (date, set, key, post it)
for row in DATA['Document_ЗаказКлиента']:
    order = {k: v for k, v in row.items() if k != 'Posted'}
    call('POST', 'Document_ЗаказКлиента', order)
    documents.append((row['Date'], 'Document_ЗаказКлиента', row['Ref_Key'], row.get('Posted', False)))


def document(name, key, rows, fields):
    date = rows[0]['Period']
    call('POST', f'Document_{name}', {'Ref_Key': key, 'Date': date, **fields})
    documents.append((date, f'Document_{name}', key, True))


stock = 'AccumulationRegister_ТоварыНаСкладах_RecordType'
for key, rows in recorders(stock, 'Document_ПриобретениеТоваровУслуг').items():
    goods = lines(rows, {'Номенклатура_Key': 'Номенклатура_Key', 'Склад_Key': 'Склад_Key', 'Количество': 'ВНаличии'})
    document('ПриобретениеТоваровУслуг', key, rows, {'Товары': goods})

shipped = recorders(stock, 'Document_РеализацияТоваровУслуг')
for key, rows in recorders('AccumulationRegister_Продажи_RecordType', 'Document_РеализацияТоваровУслуг').items():
    names = ['Номенклатура_Key', 'Контрагент_Key', 'Количество', 'Сумма']
    fields = {'Товары': lines(rows, {n: n for n in names})}
    # A sale with no stock movement in the simulator is a sale with no warehouse here.
    if key in shipped:
        fields['Склад_Key'] = shipped[key][0]['Склад_Key']
    document('РеализацияТоваровУслуг', key, rows, fields)

prices = recorders('InformationRegister_ЦеныНоменклатуры_RecordType', 'Document_УстановкаЦенНоменклатуры')
for key, rows in prices.items():
    names = ['Номенклатура_Key', 'ВидЦены_Key', 'Характеристика_Key', 'Цена']
    document('УстановкаЦенНоменклатуры', key, rows, {'Товары': lines(rows, {n: n for n in names})})

for key, rows in recorders('AccountingRegister_Хозрасчетный_RecordType', 'Document_ВводОстатков').items():
    balances = [{'LineNumber': i + 1, **opening_line(row)} for i, row in enumerate(rows)]
    document('ВводОстатков', key, rows, {'Остатки': balances})

for name in ['Штрихкоды', 'КурсыВалют', 'пр_Очередь_11_0']:
    for row in DATA[f'InformationRegister_{name}']:
        call('POST', f'InformationRegister_{name}', row)

# In the order of their dates, so that a sale finds the goods of the receipt before it.
for date, set_name, key, post in sorted(documents):
    if post:
        call('POST', f"{set_name}(guid'{key}')/Post")
