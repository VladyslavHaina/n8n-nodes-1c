#!/usr/bin/env python3
"""Writes the 1C configuration "trade" as XML files that Designer loads: gen.py <out dir>.

The model is the plugin's simulator (test/mock/odata-model.cts) as real 1C metadata. The 1C code is in modules/,
laid out as in the dump, and is copied as it is.
"""
import sys
import uuid
from pathlib import Path

HERE = Path(__file__).parent
OUT = Path(sys.argv[1])

XMLNS = (
    'xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" '
    'xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" '
    'xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.20"'
)
FOLDERS = {
    'Language': 'Languages',
    'Role': 'Roles',
    'CommonModule': 'CommonModules',
    'HTTPService': 'HTTPServices',
    'Catalog': 'Catalogs',
    'Document': 'Documents',
    'Enum': 'Enums',
    'ChartOfCharacteristicTypes': 'ChartsOfCharacteristicTypes',
    'ChartOfAccounts': 'ChartsOfAccounts',
    'InformationRegister': 'InformationRegisters',
    'AccumulationRegister': 'AccumulationRegisters',
    'AccountingRegister': 'AccountingRegisters',
}
# The loader refuses an object without the ids of the types 1C derives from it.
GENERATED = {
    'Catalog': ['Object', 'Ref', 'Selection', 'List', 'Manager'],
    'Document': ['Object', 'Ref', 'Selection', 'List', 'Manager'],
    'Enum': ['Ref', 'Manager', 'List'],
    'ChartOfCharacteristicTypes': ['Object', 'Ref', 'Selection', 'List', 'Characteristic', 'Manager'],
    'ChartOfAccounts': ['Object', 'Ref', 'Selection', 'List', 'Manager', 'ExtDimensionTypes', 'ExtDimensionTypesRow'],
    'InformationRegister': ['Record', 'Manager', 'Selection', 'List', 'RecordSet', 'RecordKey', 'RecordManager'],
    'AccumulationRegister': ['Record', 'Manager', 'Selection', 'List', 'RecordSet', 'RecordKey'],
    'AccountingRegister': ['Record', 'ExtDimensions', 'RecordSet', 'RecordKey', 'Selection', 'List', 'Manager'],
}
objects = []  # (kind, name), in the order of Configuration.xml


def uid(*parts):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'n8n-nodes-1c/trade/' + '/'.join(parts)))


def string(length):
    return (
        f'<v8:Type>xs:string</v8:Type><v8:StringQualifiers><v8:Length>{length}</v8:Length>'
        '<v8:AllowedLength>Variable</v8:AllowedLength></v8:StringQualifiers>'
    )


def number(digits, fraction=0):
    return (
        f'<v8:Type>xs:decimal</v8:Type><v8:NumberQualifiers><v8:Digits>{digits}</v8:Digits>'
        f'<v8:FractionDigits>{fraction}</v8:FractionDigits><v8:AllowedSign>Any</v8:AllowedSign></v8:NumberQualifiers>'
    )


def ref(*names):
    return ''.join(f'<v8:Type>cfg:{name}</v8:Type>' for name in names)


BOOLEAN = '<v8:Type>xs:boolean</v8:Type>'
QUANTITY = number(15, 3)
MONEY = number(15, 2)
ITEM = ref('CatalogRef.Номенклатура')
WAREHOUSE = ref('CatalogRef.Склады')
PARTNER = ref('CatalogRef.Контрагенты')
ACCOUNT = ref('ChartOfAccountsRef.Хозрасчетный')
SUBCONTO = '<v8:TypeSet>cfg:Characteristic.ВидыСубконто</v8:TypeSet>'


def generated(kind, name, categories):
    items = ''
    for category in categories:
        # Characteristic.<name> and DocumentTabularSection.<document>.<table> do not repeat the kind as the others do.
        prefix = '' if category == 'Characteristic' else kind
        type_name = f'{prefix}{category}.{name}'
        items += (
            f'<xr:GeneratedType name="{type_name}" category="{category}">'
            f'<xr:TypeId>{uid(type_name, "type")}</xr:TypeId><xr:ValueId>{uid(type_name, "value")}</xr:ValueId>'
            '</xr:GeneratedType>'
        )
    return f'<InternalInfo>{items}</InternalInfo>'


def fields(owner, tag, specs, extra=''):
    return ''.join(
        f'<{tag} uuid="{uid(owner, tag, name)}"><Properties><Name>{name}</Name><Type>{type_xml}</Type>{extra}</Properties></{tag}>'
        for name, type_xml in specs
    )


def table(kind, owner, name, specs):
    full = f'{owner}.{name}'
    return (
        f'<TabularSection uuid="{uid(kind, full)}">'
        + generated(kind, full, ['TabularSection', 'TabularSectionRow'])
        + f'<Properties><Name>{name}</Name></Properties>'
        + f'<ChildObjects>{fields(kind + "." + full, "Attribute", specs)}</ChildObjects></TabularSection>'
    )


def write(path, text):
    file = OUT / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding='utf-8-sig')


def add(kind, name, properties='', children=''):
    objects.append((kind, name))
    info = generated(kind, name, GENERATED[kind]) if kind in GENERATED else ''
    body = f'<Properties><Name>{name}</Name>{properties}</Properties>'
    # A chart of accounts does not load without this element, even empty.
    if children or kind in GENERATED:
        body += f'<ChildObjects>{children}</ChildObjects>'
    write(
        f'{FOLDERS[kind]}/{name}.xml',
        f'<?xml version="1.0" encoding="UTF-8"?>\n<MetaDataObject {XMLNS}><{kind} uuid="{uid(kind, name)}">{info}{body}</{kind}></MetaDataObject>\n',
    )


def catalog(name, specs=(), properties=''):
    add(
        'Catalog',
        name,
        '<CodeLength>9</CodeLength><DescriptionLength>100</DescriptionLength>' + properties,
        fields(f'Catalog.{name}', 'Attribute', specs),
    )


def document(name, specs, tables, registers=()):
    records = ''.join(f'<xr:Item xsi:type="xr:MDObjectRef">{r}</xr:Item>' for r in registers)
    add(
        'Document',
        name,
        '<NumberType>String</NumberType><NumberLength>11</NumberLength><Autonumbering>true</Autonumbering>'
        '<Posting>Allow</Posting><RealTimePosting>Deny</RealTimePosting>'
        f'<RegisterRecords>{records}</RegisterRecords>',
        fields(f'Document.{name}', 'Attribute', specs)
        + ''.join(table('Document', name, t, s) for t, s in tables.items()),
    )


def register(kind, name, properties, dimensions, resources, attributes=()):
    owner = f'{kind}.{name}'
    add(
        kind,
        name,
        properties,
        fields(owner, 'Resource', resources)
        + fields(owner, 'Dimension', dimensions)
        + fields(owner, 'Attribute', attributes),
    )


def rights(role, new_objects, granted, limits={}):
    # limits: the condition of record-level security on reading an object, by its name.
    def right(name, r):
        limit = limits.get(name) if r == 'Read' else None
        condition = f'<restrictionByCondition><condition>{limit}</condition></restrictionByCondition>' if limit else ''
        return f'<right><name>{r}</name><value>true</value>{condition}</right>'

    entries = ''.join(
        f'<object><name>{name}</name>' + ''.join(right(name, r) for r in names) + '</object>'
        for name, names in granted
    )
    write(
        f'Roles/{role}/Ext/Rights.xml',
        '<?xml version="1.0" encoding="UTF-8"?>\n<Rights xmlns="http://v8.1c.ru/8.2/roles" '
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Rights" version="2.20">'
        f'<setForNewObjects>{new_objects}</setForNewObjects><setForAttributesByDefault>true</setForAttributesByDefault>'
        f'<independentRightsOfChildObjects>false</independentRightsOfChildObjects>{entries}</Rights>\n',
    )


def http_service(name, templates):
    urls = ''
    for template, methods in templates.items():
        label = template.strip('/').replace('.', '_')
        urls += (
            f'<URLTemplate uuid="{uid("HTTPService", name, label)}"><Properties><Name>{label}</Name>'
            f'<Template>{template}</Template></Properties><ChildObjects>'
            + ''.join(
                f'<Method uuid="{uid("HTTPService", name, label, method)}"><Properties><Name>{method}</Name>'
                f'<HTTPMethod>{method}</HTTPMethod><Handler>{handler}</Handler></Properties></Method>'
                for method, handler in methods.items()
            )
            + '</ChildObjects></URLTemplate>'
        )
    add('HTTPService', name, f'<RootURL>{name}</RootURL><ReuseSessions>DontUse</ReuseSessions>', urls)


add('Language', 'Русский', '<LanguageCode>ru</LanguageCode>')
for role in ['ПолныеПрава', 'ТолькоЧтение', 'ТолькоНоменклатура', 'КрупныеЗаказы']:
    add('Role', role)
add('CommonModule', 'НастройкаБазы', '<Server>true</Server>')
add('CommonModule', 'ОстаткиТоваров', '<Server>true</Server>')
http_service('setup', {'/run': {'POST': 'Настроить'}, '/extension': {'POST': 'НастроитьРасширение'}})
ECHO = {method: 'Эхо' for method in ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']}
http_service(
    'test',
    {'/echo': ECHO, '/invoice.pdf': {'GET': 'Счет'}, '/big': {'GET': 'Большой'}, '/plain': {'GET': 'Простой'}},
)

catalog('ЕдиницыИзмерения')
catalog(
    'Номенклатура',
    [
        ('Артикул', string(50)),
        ('ЕдиницаИзмерения', ref('CatalogRef.ЕдиницыИзмерения')),
        ('ВидНоменклатуры', ref('EnumRef.ТипыНоменклатуры')),
        ('Комментарий', string(250)),
    ],
    '<Hierarchical>true</Hierarchical><HierarchyType>HierarchyFoldersAndItems</HierarchyType>',
)
catalog('ХарактеристикиНоменклатуры')
catalog('Склады')
catalog('ВидыЦен')
catalog('Валюты', [('НаименованиеПолное', string(100))])
catalog('Контрагенты', [('НаименованиеПолное', string(250)), ('КодФискальный', string(13))])

GOODS = [('Номенклатура', ITEM), ('Количество', QUANTITY), ('Цена', MONEY), ('Сумма', MONEY)]
document(
    'ЗаказКлиента',
    [
        ('Контрагент', PARTNER),
        ('Склад', WAREHOUSE),
        ('СуммаДокумента', MONEY),
        ('Комментарий', string(0)),
        ('ДокументОснование', ref('DocumentRef.ЗаказКлиента', 'DocumentRef.РеализацияТоваровУслуг')),
    ],
    {'Товары': GOODS},
)
# The simulator has no such documents, only their movements; the tables hold what those movements need.
# Each register lists a second document that never writes to it: with one recorder type real 1C publishes
# Recorder_Key in place of the simulator's Recorder and Recorder_Type.
document(
    'ПриобретениеТоваровУслуг',
    [('Контрагент', PARTNER)],
    {'Товары': [('Номенклатура', ITEM), ('Склад', WAREHOUSE), ('Количество', QUANTITY)]},
    ['AccumulationRegister.ТоварыНаСкладах', 'InformationRegister.ЦеныНоменклатуры'],
)
document(
    'РеализацияТоваровУслуг',
    [('Склад', WAREHOUSE)],
    {'Товары': [('Номенклатура', ITEM), ('Контрагент', PARTNER), ('Количество', QUANTITY), ('Сумма', MONEY)]},
    ['AccumulationRegister.ТоварыНаСкладах', 'AccumulationRegister.Продажи', 'AccountingRegister.Хозрасчетный'],
)
document(
    'УстановкаЦенНоменклатуры',
    [],
    {
        'Товары': [
            ('Номенклатура', ITEM),
            ('ВидЦены', ref('CatalogRef.ВидыЦен')),
            ('Характеристика', ref('CatalogRef.ХарактеристикиНоменклатуры')),
            ('Цена', MONEY),
        ]
    },
    ['InformationRegister.ЦеныНоменклатуры'],
)
document(
    'ВводОстатков',
    [],
    {
        'Остатки': [
            ('Счет', ACCOUNT),
            ('Кредит', BOOLEAN),
            ('Субконто1', SUBCONTO),
            ('Субконто2', SUBCONTO),
            ('Количество', QUANTITY),
            ('Сумма', MONEY),
        ]
    },
    ['AccountingRegister.Хозрасчетный', 'AccumulationRegister.Продажи'],
)

add(
    'Enum',
    'ТипыНоменклатуры',
    '',
    ''.join(
        f'<EnumValue uuid="{uid("Enum.ТипыНоменклатуры", v)}"><Properties><Name>{v}</Name></Properties></EnumValue>'
        for v in ['Товар', 'Услуга', 'Работа']
    ),
)
# Real 1C needs a chart of characteristic types behind the ExtDimension fields; the simulator has none.
add(
    'ChartOfCharacteristicTypes',
    'ВидыСубконто',
    '<CodeLength>9</CodeLength><DescriptionLength>100</DescriptionLength>'
    f'<Type>{ref("CatalogRef.Номенклатура", "CatalogRef.Склады", "CatalogRef.Контрагенты")}</Type>',
)
add(
    'ChartOfAccounts',
    'Хозрасчетный',
    '<ExtDimensionTypes>ChartOfCharacteristicTypes.ВидыСубконто</ExtDimensionTypes>'
    '<MaxExtDimensionCount>2</MaxExtDimensionCount><CodeLength>9</CodeLength><DescriptionLength>100</DescriptionLength>'
    '<OrderLength>9</OrderLength>',
)

register(
    'InformationRegister',
    'ЦеныНоменклатуры',
    '<InformationRegisterPeriodicity>Second</InformationRegisterPeriodicity><WriteMode>RecorderSubordinate</WriteMode>',
    [
        ('Номенклатура', ITEM),
        ('ВидЦены', ref('CatalogRef.ВидыЦен')),
        ('Характеристика', ref('CatalogRef.ХарактеристикиНоменклатуры')),
    ],
    [('Цена', MONEY)],
)
register('InformationRegister', 'Штрихкоды', '', [('Штрихкод', string(200))], [('Номенклатура', ITEM)])
register(
    'InformationRegister',
    'КурсыВалют',
    '<InformationRegisterPeriodicity>Day</InformationRegisterPeriodicity>',
    [('Валюта', ref('CatalogRef.Валюты'))],
    [('Курс', number(10, 4)), ('Кратность', number(10))],
)
register(
    'InformationRegister',
    'пр_Очередь_11_0',
    '',
    [('Идентификатор', string(50))],
    [('Состояние', string(50)), ('Попытки', number(10))],
)
register(
    'AccumulationRegister',
    'ТоварыНаСкладах',
    '<RegisterType>Balance</RegisterType>',
    [('Номенклатура', ITEM), ('Склад', WAREHOUSE)],
    [('ВНаличии', QUANTITY)],
)
register(
    'AccumulationRegister',
    'Продажи',
    '<RegisterType>Turnovers</RegisterType>',
    [('Номенклатура', ITEM), ('Контрагент', PARTNER)],
    [('Количество', QUANTITY), ('Сумма', MONEY)],
)
add(
    'AccountingRegister',
    'Хозрасчетный',
    '<ChartOfAccounts>ChartOfAccounts.Хозрасчетный</ChartOfAccounts><Correspondence>true</Correspondence>',
    # A resource that is not a balance one gets a Dr and a Cr field, as КоличествоDr and КоличествоCr in the simulator.
    fields('AccountingRegister.Хозрасчетный', 'Resource', [('Сумма', MONEY)], '<Balance>true</Balance>')
    + fields('AccountingRegister.Хозрасчетный', 'Resource', [('Количество', QUANTITY)], '<Balance>false</Balance>')
    + fields('AccountingRegister.Хозрасчетный', 'Attribute', [('Содержание', string(150))]),
)

data = [f'{kind}.{name}' for kind, name in objects if kind in GENERATED and kind != 'Enum']
GET = [f'HTTPService.test.URLTemplate.{t}.Method.GET' for t in ['echo', 'invoice_pdf', 'big']]
rights('ПолныеПрава', 'true', [])
rights('ТолькоЧтение', 'false', [(name, ['Read']) for name in data] + [(name, ['Use']) for name in GET])
rights('ТолькоНоменклатура', 'false', [('Catalog.Номенклатура', ['Read'])])
# Sees only orders of more than 5,000.
rights(
    'КрупныеЗаказы',
    'false',
    [('Document.ЗаказКлиента', ['Read'])],
    {'Document.ЗаказКлиента': 'ЗаказКлиента ГДЕ ЗаказКлиента.СуммаДокумента &gt; 5000'},
)

children = ''.join(f'<{kind}>{name}</{kind}>' for kind, name in objects)
# The seven parts every configuration contains, by their fixed class ids.
CLASSES = [
    '9cd510cd-abfc-11d4-9434-004095e12fc7',
    '9fcd25a0-4822-11d4-9414-008048da11f9',
    'e3687481-0a87-462c-a166-9f34594f9bba',
    '9de14907-ec23-4a07-96f0-85521cb6b53b',
    '51f2d5d8-ea4d-4064-8892-82951750031e',
    'e68182ea-4237-4383-967f-90c1e3370bc7',
    'fb282519-d103-4dd3-bc12-cb271d631dfc',
]
contained = ''.join(
    f'<xr:ContainedObject><xr:ClassId>{c}</xr:ClassId><xr:ObjectId>{uid("contained", c)}</xr:ObjectId></xr:ContainedObject>'
    for c in CLASSES
)
write(
    'Configuration.xml',
    f'<?xml version="1.0" encoding="UTF-8"?>\n<MetaDataObject {XMLNS}><Configuration uuid="{uid("Configuration")}">'
    f'<InternalInfo>{contained}</InternalInfo><Properties><Name>Торговля</Name>'
    '<DefaultRunMode>ManagedApplication</DefaultRunMode><ScriptVariant>Russian</ScriptVariant>'
    '<DefaultLanguage>Language.Русский</DefaultLanguage><CompatibilityMode>Version8_3_27</CompatibilityMode>'
    f'</Properties><ChildObjects>{children}</ChildObjects></Configuration></MetaDataObject>\n',
)

for source in (HERE / 'modules').rglob('*.bsl'):
    write(source.relative_to(HERE / 'modules'), source.read_text(encoding='utf-8'))
