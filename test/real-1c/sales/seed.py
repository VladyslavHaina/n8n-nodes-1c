"""Fills the base "sales" through OData as the user n8n, one request at a time. Run once, right after setup."""
import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

BASE = 'http://127.0.0.1:18080/sales/odata/standard.odata/'
# The Training version allows only empty passwords.
AUTH = 'Basic ' + base64.b64encode(b'n8n:').decode()

MANUFACTURERS = ['Lactate Codru', 'Moara Veche', 'Northfield Tools']
CENTRAL, DEPOT = WAREHOUSES = ['Chișinău Central', 'Bălți Depot']

# The catalog keeps 25 characters of a name, so 1C stores this one as "Stainless steel thermos f".
THERMOS = 'Stainless steel thermos flask with a double wall, a leak-proof lid and carrying strap, 1 litre, blue'
KETTLE = 'Discontinued kettle 1.7 L'

# name, kind, manufacturer
PRODUCTS = [
    ('Brânză de vaci 9% 500 g', 'Goods', 'Lactate Codru'),
    ('Smântână 20% 350 g', 'Goods', 'Lactate Codru'),
    ('Lapte 2,5% 1 L', 'Goods', 'Lactate Codru'),
    ('Caşcaval 45% 300 g', 'Goods', 'Lactate Codru'),  # ş with a cedilla, as old databases have it
    ('Pâine albă feliată 500 g', 'Goods', 'Moara Veche'),
    ('Făină de grâu 1 kg', 'Goods', 'Moara Veche'),
    ('Mălai extra 1 kg', 'Goods', 'Moara Veche'),
    ("Baker's yeast 100 g", 'Goods', 'Moara Veche'),
    ('Țuică de prune 0,5 L', 'Goods', None),
    ('Șervețele umede 72 buc', 'Goods', None),
    ('Hammer 16 oz "Pro"', 'Goods', 'Northfield Tools'),
    ('Nuts & bolts set M8', 'Goods', 'Northfield Tools'),
    ('Cordless drill 18 V', 'Goods', 'Northfield Tools'),
    (THERMOS, 'Goods', 'Northfield Tools'),
    (KETTLE, 'Goods', None),
    ('Delivery in Chișinău', 'Service', None),
    ('Tool sharpening', 'Service', 'Northfield Tools'),
]

# name: (date, price) pairs. Șervețele and the kettle have no price. The 2027 price is in the future on purpose.
PRICES = {
    'Brânză de vaci 9% 500 g': [('2026-10-01', 45), ('2026-11-10', 47.5)],
    'Smântână 20% 350 g': [('2026-10-01', 29.9)],
    'Lapte 2,5% 1 L': [('2026-10-01', 19), ('2027-01-01', 21)],
    'Caşcaval 45% 300 g': [('2026-10-01', 79)],
    'Pâine albă feliată 500 g': [('2026-10-01', 13), ('2026-11-10', 13.5)],
    'Făină de grâu 1 kg': [('2026-10-01', 16)],
    'Mălai extra 1 kg': [('2026-10-01', 18.25)],
    "Baker's yeast 100 g": [('2026-10-01', 6)],
    'Țuică de prune 0,5 L': [('2026-10-01', 140)],
    'Hammer 16 oz "Pro"': [('2026-10-01', 180), ('2026-11-10', 189.99)],
    'Nuts & bolts set M8': [('2026-10-01', 52)],
    'Cordless drill 18 V': [('2026-10-01', 1990), ('2026-11-10', 1890)],
    THERMOS: [('2026-10-01', 399)],
    'Delivery in Chișinău': [('2026-10-01', 75)],
    'Tool sharpening': [('2026-10-01', 40)],
}

# document set, date, warehouse, post it, rows of (product, quantity, price)
INVOICES = [
    ('SupplierInvoice', '2026-11-02T09:00:00', CENTRAL, True, [
        ('Brânză de vaci 9% 500 g', 40, 32), ('Smântână 20% 350 g', 30, 21), ('Lapte 2,5% 1 L', 60, 14),
        ('Caşcaval 45% 300 g', 25, 58), ('Pâine albă feliată 500 g', 50, 9), ('Făină de grâu 1 kg', 80, 11)]),
    ('SupplierInvoice', '2026-11-03T09:00:00', DEPOT, True, [
        ('Hammer 16 oz "Pro"', 15, 120), ('Nuts & bolts set M8', 40, 35), ('Cordless drill 18 V', 6, 1450),
        (THERMOS, 12, 260), ("Baker's yeast 100 g", 100, 4), ('Făină de grâu 1 kg', 20, 11)]),
    ('SupplierInvoice', '2026-11-05T09:00:00', CENTRAL, True, [
        ('Țuică de prune 0,5 L', 24, 95), ('Șervețele umede 72 buc', 36, 18), ('Hammer 16 oz "Pro"', 5, 120)]),
    # Dated in the future on purpose: a balance asked without a Period counts it.
    ('SupplierInvoice', '2027-06-01T09:00:00', CENTRAL, True, [('Lapte 2,5% 1 L', 500, 14)]),
    # Sells all the bread: a product with a zero balance has no Balance row.
    ('SalesInvoice', '2026-11-04T14:00:00', CENTRAL, True, [
        ('Brânză de vaci 9% 500 g', 12, 45), ('Pâine albă feliată 500 g', 50, 13), ('Lapte 2,5% 1 L', 20, 19)]),
    ('SalesInvoice', '2026-11-06T12:00:00', DEPOT, True, [
        ('Hammer 16 oz "Pro"', 3, 180), ('Cordless drill 18 V', 6, 1990), ('Făină de grâu 1 kg', 5, 16)]),
    ('SalesInvoice', '2026-11-07T10:00:00', CENTRAL, False, [('Țuică de prune 0,5 L', 4, 140)]),
]


def key(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'sales/' + name))


def call(method, path, body=None):
    request = urllib.request.Request(
        BASE + urllib.parse.quote(path, safe="/?&=$'(),"),
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={'Authorization': AUTH, 'Content-Type': 'application/json', 'Accept': 'application/json'},
    )
    for attempt in (1, 2):
        try:
            with urllib.request.urlopen(request) as response:
                text = response.read().decode('utf-8-sig')
                return json.loads(text) if text else None
        except urllib.error.HTTPError as error:
            raise SystemExit(f'{method} {path}: HTTP {error.code} {error.read().decode("utf-8-sig")}')
        except urllib.error.URLError:
            # Publishing another base restarts Apache and cuts this request.
            if attempt == 2:
                raise
            time.sleep(3)


def seed():
    for name in MANUFACTURERS:
        call('POST', 'Catalog_Manufacturers?$format=json', {'Ref_Key': key(name), 'Description': name})
    for name in WAREHOUSES:
        call('POST', 'Catalog_Warehouses?$format=json', {'Ref_Key': key(name), 'Description': name})
    for name, kind, manufacturer in PRODUCTS:
        product = {'Ref_Key': key(name), 'Description': name, 'Kind': kind, 'DeletionMark': name == KETTLE}
        if manufacturer:
            product['Manufacturer_Key'] = key(manufacturer)
        call('POST', 'Catalog_Products?$format=json', product)
    for name, prices in PRICES.items():
        for date, price in prices:
            record = {'Period': date + 'T00:00:00', 'Product_Key': key(name), 'Price': price}
            call('POST', 'InformationRegister_Prices?$format=json', record)
    call('PATCH', 'Constant_PriceCurrency(0)?$format=json', {'Value': 'MDL'})
    for kind, date, warehouse, post, rows in INVOICES:
        document = {
            'Ref_Key': key(kind + date),
            'Date': date,
            'Warehouse_Key': key(warehouse),
            # 1C answers 500 to a row without LineNumber.
            'Products': [
                {'LineNumber': n, 'Product_Key': key(product), 'Quantity': quantity, 'Price': price,
                 'Amount': quantity * price}
                for n, (product, quantity, price) in enumerate(rows, 1)
            ],
        }
        call('POST', f'Document_{kind}?$format=json', document)
        if post:
            call('POST', f"Document_{kind}(guid'{document['Ref_Key']}')/Post?PostingModeOperational=false")


def check():
    """Compares 1C's own balances and latest prices on 1 December 2026 with the tables above."""
    period = "Period=datetime'2026-12-01T00:00:00'"
    names = {key(name): name for name, _, _ in PRODUCTS}

    stock = {}
    for kind, date, warehouse, post, rows in INVOICES:
        if post and date < '2026-12-01':
            for product, quantity, _ in rows:
                sign = 1 if kind == 'SupplierInvoice' else -1
                stock[product, warehouse] = stock.get((product, warehouse), 0) + sign * quantity
    stock = {pair: quantity for pair, quantity in stock.items() if quantity}
    warehouses = {key(name): name for name in WAREHOUSES}
    rows = call('GET', f'AccumulationRegister_ProductsInWarehouses/Balance?$format=json&{period}')['value']
    found = {(names[row['Product_Key']], warehouses[row['Warehouse_Key']]): int(row['QuantityBalance'])
             for row in rows if row['Product_Key'] in names}
    if found != stock:
        raise SystemExit(f'Stock differs.\n1C: {found}\nexpected: {stock}')

    latest = {name: max(pair for pair in prices if pair[0] < '2026-12-01')[1] for name, prices in PRICES.items()}
    rows = call('GET', f'InformationRegister_Prices/SliceLast?$format=json&{period}')['value']
    found = {names[row['Product_Key']]: row['Price'] for row in rows}
    if found != latest:
        raise SystemExit(f'Prices differ.\n1C: {found}\nexpected: {latest}')
    print(f'seeded: {len(PRODUCTS)} products, {len(stock)} stock rows and {len(latest)} latest prices match 1C')


seed()
check()
