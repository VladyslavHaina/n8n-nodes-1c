import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	parseCommerceMl,
	type CmlItem,
	type CmlParseResult,
} from '../../nodes/shared/commerceml/parse';
import { CML_MAX_DESCRIPTION, CML_MAX_ITEMS } from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { decodeXmlBuffer } from '../../nodes/shared/xml/decode';
import { XmlError } from '../../nodes/shared/xml/reader';

const FIXTURE_DIR = join(__dirname, '../../../test/fixtures/commerceml');
const FIXTURES = [
	'import0_1.xml',
	'offers0_1.xml',
	'offers_changes.xml',
	'rests_bitrix.xml',
	'import_210.xml',
	'import_nons.xml',
];

// The synthetic GUIDs of the fixtures: 1a groups, 2a properties, 2b values, 3a products, 3b variants, 4a price
// types, 5a warehouses.
function guid(prefix: string, n: number): string {
	return `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function readFixture(name: string): Buffer {
	return readFileSync(join(FIXTURE_DIR, name));
}

function parseFixture(name: string): CmlParseResult {
	return parseCommerceMl(decodeXmlBuffer(readFixture(name)), name);
}

function parse(xml: string): CmlParseResult {
	return parseCommerceMl(xml, 'test.xml');
}

function cml(body: string): string {
	return `<КоммерческаяИнформация>${body}</КоммерческаяИнформация>`;
}

function ofKind<K extends CmlItem['kind']>(
	result: CmlParseResult,
	kind: K,
): Array<Extract<CmlItem, { kind: K }>> {
	return result.items.filter((item): item is Extract<CmlItem, { kind: K }> => item.kind === kind);
}

function base(fileName: string, generatedAt: string | null, isFullExport: boolean | null) {
	return { fileName, generatedAt, isFullExport };
}

function badResponse(message: RegExp) {
	return (err: unknown): boolean => {
		assert.ok(err instanceof OneCError, `expected a OneCError, got ${String(err)}`);
		assert.equal(err.code, 'BAD_RESPONSE');
		assert.match(err.message, message);
		return true;
	};
}

// Test-only windows-1251 encoder for ASCII and Russian letters (section 13).
function cp1251(text: string): Buffer {
	return Buffer.from(
		Array.from(text, (char) => {
			const code = char.charCodeAt(0);
			if (code < 0x80) return code;
			if (code >= 0x410 && code <= 0x44f) return code - 0x350;
			if (char === 'Ё') return 0xa8;
			if (char === 'ё') return 0xb8;
			throw new Error(`No windows-1251 byte for ${char}`);
		}),
	);
}

test('import0_1.xml (2.07, urn:1C.ru:commerceml_2, UTF-8 BOM) is a full catalog', () => {
	assert.deepEqual([...readFixture('import0_1.xml').subarray(0, 3)], [0xef, 0xbb, 0xbf]);
	const result = parseFixture('import0_1.xml');
	assert.equal(result.kind, 'catalog');
	assert.equal(result.items[0].generatedAt, '2026-11-24T10:15:00');
	assert.equal(result.items[0].isFullExport, true);
	assert.equal(result.documentCount, 0);
	assert.deepEqual(
		result.items.map((item) => item.kind),
		['group', 'group', 'group', 'group', 'group', 'property', 'property'].concat(
			Array<string>(6).fill('product'),
		),
	);
});

test('nested Группы/Группа give each group its parentId, parents first', () => {
	const groups = ofKind(parseFixture('import0_1.xml'), 'group');
	assert.deepEqual(
		groups.map(({ id, name, parentId }) => ({ id, name, parentId })),
		[
			{ id: guid('1a', 1), name: 'Мебель', parentId: null },
			{ id: guid('1a', 2), name: 'Столы', parentId: guid('1a', 1) },
			{ id: guid('1a', 3), name: 'Стулья', parentId: guid('1a', 1) },
			{ id: guid('1a', 4), name: 'Барные стулья', parentId: guid('1a', 3) },
			{ id: guid('1a', 5), name: 'Текстиль', parentId: null },
		],
	);
});

test('a property has its valueType and the values of ВариантыЗначений/Справочник', () => {
	const fileBase = base('import0_1.xml', '2026-11-24T10:15:00', true);
	assert.deepEqual(ofKind(parseFixture('import0_1.xml'), 'property'), [
		{
			kind: 'property',
			id: guid('2a', 1),
			name: 'Цвет',
			valueType: 'Справочник',
			values: [
				{ id: guid('2b', 1), value: 'Натуральный дуб' },
				{ id: guid('2b', 2), value: 'Белый' },
			],
			...fileBase,
		},
		{
			kind: 'property',
			id: guid('2a', 2),
			name: 'Страна происхождения',
			valueType: 'Строка',
			values: [],
			...fileBase,
		},
	]);
});

test('a product has every field of section 10.6', () => {
	const [table] = ofKind(parseFixture('import0_1.xml'), 'product');
	assert.deepEqual(table, {
		kind: 'product',
		id: guid('3a', 1),
		productId: guid('3a', 1),
		variantId: null,
		sku: 'СТ-100',
		name: 'Стол обеденный "Кодры"',
		description: 'Массив дуба.\nРазмер 160 x 90 см.',
		unit: { code: '796', name: 'Штука', short: 'шт' },
		groupIds: [guid('1a', 2)],
		barcode: '4840000000017',
		images: [`import_files/3a/${guid('3a', 1)}_1.jpg`, `import_files/3a/${guid('3a', 1)}_2.jpg`],
		properties: [
			{ id: guid('2a', 1), value: guid('2b', 1) },
			{ id: guid('2a', 2), value: 'Молдова' },
		],
		requisites: [
			{ name: 'ВидНоменклатуры', value: 'Товар' },
			{ name: 'ТипНоменклатуры', value: 'Запас' },
			{ name: 'Полное наименование', value: 'Стол обеденный из массива дуба' },
		],
		taxes: [{ name: 'НДС', rate: '20' }],
		deleted: false,
		...base('import0_1.xml', '2026-11-24T10:15:00', true),
	});
});

test('a product Ид splits at the first #, and nothing after # gives variantId null', () => {
	const ids = ofKind(parseFixture('import0_1.xml'), 'product')
		.slice(1, 4)
		.map(({ id, productId, variantId }) => ({ id, productId, variantId }));
	assert.deepEqual(ids, [
		{ id: `${guid('3a', 2)}#${guid('3b', 1)}`, productId: guid('3a', 2), variantId: guid('3b', 1) },
		{ id: `${guid('3a', 2)}#${guid('3b', 2)}`, productId: guid('3a', 2), variantId: guid('3b', 2) },
		{ id: `${guid('3a', 3)}#`, productId: guid('3a', 3), variantId: null },
	]);
	const [offer] = ofKind(
		parse(
			cml(
				'<ПакетПредложений><Предложения><Предложение><Ид>p#v#w</Ид></Предложение></Предложения></ПакетПредложений>',
			),
		),
		'offer',
	);
	assert.deepEqual([offer.productId, offer.variantId], ['p', 'v#w']);
});

test('Статус="Удален" or ПометкаУдаления true marks a product or an offer deleted', () => {
	const products = ofKind(parseFixture('import0_1.xml'), 'product');
	assert.deepEqual(
		products.map(({ name, deleted }) => [name, deleted]),
		[
			['Стол обеденный "Кодры"', false],
			['Стул барный (белый)', false],
			['Стул барный (натуральный дуб)', false],
			['Скатерть льняная', false],
			['Стол журнальный', true],
			['Табурет', true],
		],
	);
	const offers = ofKind(
		parse(
			cml(
				'<ПакетПредложений><Предложения>' +
					'<Предложение Статус="Удален"><Ид>a</Ид></Предложение>' +
					'<Предложение><Ид>b</Ид><ПометкаУдаления>true</ПометкаУдаления></Предложение>' +
					'<Предложение Статус="Изменен"><Ид>c</Ид><ПометкаУдаления>false</ПометкаУдаления></Предложение>' +
					'</Предложения></ПакетПредложений>',
			),
		),
		'offer',
	);
	assert.deepEqual(
		offers.map((offer) => offer.deleted),
		[true, true, false],
	);
});

test('every item carries the fileName, generatedAt and isFullExport of its file', () => {
	const files: Record<string, [string, boolean]> = {
		'import0_1.xml': ['2026-11-24T10:15:00', true],
		'offers0_1.xml': ['2026-11-24T10:16:00', true],
		'offers_changes.xml': ['2026-11-24T14:30:00', false],
		'rests_bitrix.xml': ['2026-11-24T15:00:00', false],
		'import_210.xml': ['2026-11-24T09:00:00', false],
		'import_nons.xml': ['2026-11-24T08:00:00', true],
	};
	for (const name of FIXTURES) {
		const result = parseFixture(name);
		assert.ok(result.items.length > 0, name);
		for (const item of result.items) {
			assert.deepEqual(
				{ fileName: item.fileName, generatedAt: item.generatedAt, isFullExport: item.isFullExport },
				base(name, ...files[name]),
			);
		}
	}
});

test('offers0_1.xml: price types, warehouses, prices, Склад stock attributes and Количество', () => {
	const result = parseFixture('offers0_1.xml');
	const fileBase = base('offers0_1.xml', '2026-11-24T10:16:00', true);
	assert.equal(result.kind, 'offers');
	assert.equal(result.items[0].isFullExport, true);
	assert.deepEqual(ofKind(result, 'priceType'), [
		{ kind: 'priceType', id: guid('4a', 1), name: 'Розничная', currency: 'MDL', ...fileBase },
		{ kind: 'priceType', id: guid('4a', 2), name: 'Оптовая', currency: 'MDL', ...fileBase },
	]);
	assert.deepEqual(ofKind(result, 'warehouse'), [
		{ kind: 'warehouse', id: guid('5a', 1), name: 'Основной склад', ...fileBase },
		{ kind: 'warehouse', id: guid('5a', 2), name: 'Магазин Центр', ...fileBase },
	]);
	const offers = ofKind(result, 'offer');
	assert.deepEqual(offers[0], {
		kind: 'offer',
		id: guid('3a', 1),
		productId: guid('3a', 1),
		variantId: null,
		sku: 'СТ-100',
		name: 'Стол обеденный "Кодры"',
		prices: [
			{ priceTypeId: guid('4a', 1), price: 4500, currency: 'MDL', unit: 'шт', coefficient: 1 },
			{ priceTypeId: guid('4a', 2), price: 3990.5, currency: 'MDL', unit: 'шт', coefficient: 1 },
		],
		quantity: 7,
		stock: [
			{ warehouseId: guid('5a', 1), quantity: 5 },
			{ warehouseId: guid('5a', 2), quantity: 2 },
		],
		deleted: false,
		...fileBase,
	});
	assert.deepEqual(
		offers.slice(1).map(({ id, variantId, prices, quantity, stock }) => ({
			id,
			variantId,
			price: prices[0].price,
			quantity,
			stock,
		})),
		[
			{
				id: `${guid('3a', 2)}#${guid('3b', 1)}`,
				variantId: guid('3b', 1),
				price: 1250.5,
				quantity: 12,
				stock: [
					{ warehouseId: guid('5a', 1), quantity: 12 },
					{ warehouseId: guid('5a', 2), quantity: 0 },
				],
			},
			{
				id: guid('3a', 3),
				variantId: null,
				price: 320,
				quantity: 3.75,
				stock: [{ warehouseId: guid('5a', 1), quantity: 3.75 }],
			},
		],
	);
});

test('offers_changes.xml: ИдХарактеристики gives the variant and the id a full package uses, Склады gives stock', () => {
	const result = parseFixture('offers_changes.xml');
	assert.equal(result.kind, 'offerChanges');
	assert.equal(result.items[0].isFullExport, false);
	const [chair, table] = ofKind(result, 'offer');
	const fullPackageChair = ofKind(parseFixture('offers0_1.xml'), 'offer')[1];
	assert.deepEqual(
		[chair.id, chair.productId, chair.variantId],
		[fullPackageChair.id, guid('3a', 2), guid('3b', 1)],
	);
	assert.deepEqual(chair.prices, [
		{ priceTypeId: guid('4a', 1), price: 1190, currency: 'MDL', unit: 'шт', coefficient: 1 },
	]);
	assert.deepEqual(chair.stock, [{ warehouseId: guid('5a', 1), quantity: 9 }]);
	assert.deepEqual([table.id, table.variantId, table.quantity], [guid('3a', 1), null, 4]);
	assert.deepEqual(table.stock, [
		{ warehouseId: guid('5a', 1), quantity: 3 },
		{ warehouseId: guid('5a', 2), quantity: 1 },
	]);
	assert.equal('sku' in table, false);
	assert.equal('name' in table, false);
});

test('rests_bitrix.xml: stock from Остатки/Остаток/Склад with Ид and Количество', () => {
	const result = parseFixture('rests_bitrix.xml');
	assert.deepEqual([result.kind, result.items[0].isFullExport], ['offers', false]);
	assert.deepEqual(
		ofKind(result, 'offer').map(({ id, prices, quantity, stock }) => ({
			id,
			prices,
			quantity,
			stock,
		})),
		[
			{
				id: guid('3a', 1),
				prices: [],
				quantity: null,
				stock: [
					{ warehouseId: guid('5a', 1), quantity: 5 },
					{ warehouseId: guid('5a', 2), quantity: 2 },
				],
			},
			{
				id: `${guid('3a', 2)}#${guid('3b', 2)}`,
				prices: [],
				quantity: null,
				stock: [{ warehouseId: guid('5a', 1), quantity: 0 }],
			},
		],
	);
});

test('import_210.xml: urn:1C.ru:commerceml_210, 2.08, flag attribute true, price types and warehouses in Классификатор', () => {
	const result = parseFixture('import_210.xml');
	assert.deepEqual([result.kind, result.items[0].isFullExport], ['catalog', false]);
	assert.deepEqual(
		ofKind(result, 'priceType').map(({ id, name, currency }) => ({ id, name, currency })),
		[{ id: guid('4a', 11), name: 'Розничная', currency: 'MDL' }],
	);
	assert.deepEqual(
		ofKind(result, 'warehouse').map(({ id, name }) => ({ id, name })),
		[{ id: guid('5a', 11), name: 'Склад Бельцы' }],
	);
	const [cup] = ofKind(result, 'product');
	assert.equal(cup.name, 'Cană ceramică');
	assert.deepEqual(cup.unit, { code: null, name: null, short: 'шт' });
	assert.equal(cup.description, '<p>Cană de 300 ml</p>');
	assert.deepEqual(cup.taxes, [{ name: 'НДС', rate: 'Без НДС' }]);
});

test('import_nons.xml: no namespace and the flag as a child element', () => {
	const result = parseFixture('import_nons.xml');
	assert.deepEqual([result.kind, result.items[0].isFullExport], ['catalog', true]);
	assert.deepEqual(
		ofKind(result, 'product').map(({ id, name }) => ({ id, name })),
		[{ id: guid('3a', 21), name: 'Чайник электрический Ёлка' }],
	);
});

test('a windows-1251 file gives the same result as its UTF-8 original', () => {
	const utf8 = readFixture('import_nons.xml').toString('utf8');
	const declared = utf8.replace('encoding="UTF-8"', 'encoding="windows-1251"');
	assert.notEqual(declared, utf8);
	assert.deepEqual(
		parseCommerceMl(decodeXmlBuffer(cp1251(declared)), 'import_nons.xml'),
		parseFixture('import_nons.xml'),
	);
});

test('a namespace prefix on the elements works the same', () => {
	const result = parse(
		'<c:КоммерческаяИнформация xmlns:c="urn:1C.ru:commerceml_2" ВерсияСхемы="2.07">' +
			'<c:Каталог СодержитТолькоИзменения="false"><c:Товары><c:Товар>' +
			'<c:Ид>p1</c:Ид><c:Наименование>Стол</c:Наименование>' +
			'</c:Товар></c:Товары></c:Каталог></c:КоммерческаяИнформация>',
	);
	assert.deepEqual([result.kind, result.items[0].isFullExport], ['catalog', true]);
	assert.deepEqual(
		ofKind(result, 'product').map(({ id, name }) => ({ id, name })),
		[{ id: 'p1', name: 'Стол' }],
	);
});

test('the element under the root sets the kind; Документ is counted and its lines are not products', () => {
	const orders = parse(
		cml(
			'<Документ><Ид>1</Ид><Товары><Товар><Ид>p1</Ид><Наименование>Стол</Наименование></Товар></Товары></Документ>' +
				'<Документ><Ид>2</Ид></Документ>',
		),
	);
	assert.deepEqual([orders.kind, orders.documentCount, orders.items], ['documents', 2, []]);
	const classifierOnly = parse(
		cml('<Классификатор><Группы><Группа><Ид>g1</Ид></Группа></Группы></Классификатор>'),
	);
	assert.deepEqual([classifierOnly.kind, classifierOnly.items.length], ['catalog', 1]);
	assert.equal(parse(cml('<Классификатор/><ПакетПредложений/>')).kind, 'offers');
	assert.equal(parse(cml('<Каталог/><ПакетПредложений/>')).kind, 'catalog');
	assert.equal(parse(cml('<ИзмененияПакетаПредложений/>')).kind, 'offerChanges');
	assert.equal(parse(cml('')).kind, 'unknown');
	assert.equal(
		parse(cml('<Контейнер><Документ><Ид>1</Ид></Документ></Контейнер>')).kind,
		'unknown',
	);
});

test('the change flag: false is a full export, true is changes only, missing is null; the attribute wins', () => {
	// The group gives each file an item to carry the flag.
	const group = '<Классификатор><Группы><Группа><Ид>g1</Ид></Группа></Группы></Классификатор>';
	const flag = (section: string) => parse(cml(section + group)).items[0].isFullExport;
	assert.equal(flag('<Каталог СодержитТолькоИзменения="false"/>'), true);
	assert.equal(flag('<ПакетПредложений СодержитТолькоИзменения=" true "/>'), false);
	assert.equal(flag('<ИзмененияПакетаПредложений СодержитТолькоИзменения="1"/>'), false);
	assert.equal(
		flag('<Каталог><СодержитТолькоИзменения>0</СодержитТолькоИзменения></Каталог>'),
		true,
	);
	assert.equal(flag('<Каталог/>'), null);
	assert.equal(flag('<Каталог СодержитТолькоИзменения="maybe"/>'), null);
	assert.equal(flag('<Классификатор СодержитТолькоИзменения="false"/>'), null);
	assert.equal(
		flag(
			'<Каталог СодержитТолькоИзменения="true"><СодержитТолькоИзменения>false</СодержитТолькоИзменения></Каталог>',
		),
		false,
	);
});

test('a root without ДатаФормирования gives its items a null generatedAt', () => {
	const result = parse(cml('<Каталог><Товары><Товар><Ид>p1</Ид></Товар></Товары></Каталог>'));
	assert.deepEqual(
		base(result.items[0].fileName, result.items[0].generatedAt, result.items[0].isFullExport),
		base('test.xml', null, null),
	);
});

test('numbers take . or , as the decimal mark; empty or anything else is null', () => {
	const offer = (value: string) =>
		ofKind(
			parse(
				cml(
					'<ПакетПредложений><Предложения><Предложение><Ид>p1</Ид>' +
						`<Цены><Цена><ИдТипаЦены>t1</ИдТипаЦены><ЦенаЗаЕдиницу>${value}</ЦенаЗаЕдиницу>` +
						`<Коэффициент>${value}</Коэффициент></Цена></Цены>` +
						`<Количество>${value}</Количество><Склад ИдСклада="w1" КоличествоНаСкладе="${value}"/>` +
						'</Предложение></Предложения></ПакетПредложений>',
				),
			),
			'offer',
		)[0];
	const cases: Array<[string, number | null]> = [
		['1250.50', 1250.5],
		['1250,50', 1250.5],
		['-3', -3],
		[' 7 ', 7],
		['0', 0],
		['', null],
		['1 250', null],
		['1e3', null],
		['1.2.3', null],
		['12.', null],
		['abc', null],
	];
	for (const [value, expected] of cases) {
		const { prices, quantity, stock } = offer(value);
		assert.deepEqual(
			[prices[0].price, prices[0].coefficient, quantity, stock[0].quantity],
			[expected, expected, expected, expected],
			value,
		);
	}
});

test('strings are trimmed and lose control characters; a description keeps line breaks and tabs', () => {
	const result = parse(
		cml(
			'<Каталог><Товары><Товар>' +
				'<Ид>\n\t p1 \t</Ид><Наименование> Стол&#x7;\u0001\u0085 дубовый </Наименование>' +
				'<Описание>\r\n Строка 1\r\nСтрока\t2\u0000&#x1b;[31m\rСтрока 3\r</Описание>' +
				'<Артикул> </Артикул><Штрихкод/><Картинка> </Картинка>' +
				'</Товар></Товары></Каталог>' +
				'<ПакетПредложений><Предложения><Предложение><Ид>p1</Ид>' +
				'<Склад ИдСклада=" w1&#9; " КоличествоНаСкладе=" 5 "/>' +
				'</Предложение></Предложения></ПакетПредложений>',
		),
	);
	const [product] = ofKind(result, 'product');
	assert.deepEqual(
		[product.id, product.name, product.description],
		['p1', 'Стол дубовый', 'Строка 1\nСтрока\t2[31m\nСтрока 3'],
	);
	assert.deepEqual([product.sku, product.barcode, product.images], [null, null, []]);
	assert.deepEqual(ofKind(result, 'offer')[0].stock, [{ warehouseId: 'w1', quantity: 5 }]);
});

test('a description is cut to CML_MAX_DESCRIPTION characters without splitting a surrogate pair', () => {
	const description = (text: string) =>
		ofKind(
			parse(
				cml(
					`<Каталог><Товары><Товар><Ид>p1</Ид><Описание>${text}</Описание></Товар></Товары></Каталог>`,
				),
			),
			'product',
		)[0].description;
	assert.equal(description('я'.repeat(CML_MAX_DESCRIPTION + 5)), 'я'.repeat(CML_MAX_DESCRIPTION));
	assert.equal(
		description(`${'a'.repeat(CML_MAX_DESCRIPTION - 1)}😀`),
		'a'.repeat(CML_MAX_DESCRIPTION - 1),
	);
	assert.equal(description(' \n '), null);
});

test('the unit comes from БазоваяЕдиница attributes, its text as the short name, or is null', () => {
	const unit = (element: string) =>
		ofKind(
			parse(cml(`<Каталог><Товары><Товар><Ид>p1</Ид>${element}</Товар></Товары></Каталог>`)),
			'product',
		)[0].unit;
	assert.deepEqual(
		unit(
			'<БазоваяЕдиница Код="796" НаименованиеПолное="Штука" МеждународноеСокращение="PCE">шт</БазоваяЕдиница>',
		),
		{ code: '796', name: 'Штука', short: 'шт' },
	);
	assert.deepEqual(unit('<БазоваяЕдиница Код="796" МеждународноеСокращение="PCE"/>'), {
		code: '796',
		name: null,
		short: 'PCE',
	});
	assert.deepEqual(unit('<БазоваяЕдиница> кг </БазоваяЕдиница>'), {
		code: null,
		name: null,
		short: 'кг',
	});
	assert.equal(unit('<БазоваяЕдиница/>'), null);
	assert.equal(unit(''), null);
});

test('a property or requisite with several Значение gives one pair per value', () => {
	const [product] = ofKind(
		parse(
			cml(
				'<Каталог><Товары><Товар><Ид>p1</Ид>' +
					'<ЗначенияСвойств><ЗначенияСвойства><Ид>color</Ид><Значение>red</Значение><Значение>blue</Значение></ЗначенияСвойства></ЗначенияСвойств>' +
					'<ЗначенияРеквизитов><ЗначениеРеквизита><Наименование>ОписаниеФайла</Наименование><Значение>a.jpg#Front</Значение><Значение>b.jpg#Back</Значение></ЗначениеРеквизита></ЗначенияРеквизитов>' +
					'</Товар></Товары></Каталог>',
			),
		),
		'product',
	);
	assert.deepEqual(product.properties, [
		{ id: 'color', value: 'red' },
		{ id: 'color', value: 'blue' },
	]);
	assert.deepEqual(product.requisites, [
		{ name: 'ОписаниеФайла', value: 'a.jpg#Front' },
		{ name: 'ОписаниеФайла', value: 'b.jpg#Back' },
	]);
});

test('an element without its Ид is skipped, and a subgroup then keeps the nearest parent with one', () => {
	const result = parse(
		cml(
			'<Классификатор><Группы><Группа><Ид>g1</Ид><Группы><Группа><Наименование>no id</Наименование>' +
				'<Группы><Группа><Ид>g3</Ид></Группа></Группы></Группа></Группы></Группа></Группы>' +
				'<Свойства><Свойство><Наименование>no id</Наименование></Свойство><Свойство><Ид>s1</Ид>' +
				'<ВариантыЗначений><Справочник><Значение>no id</Значение></Справочник></ВариантыЗначений></Свойство></Свойства></Классификатор>' +
				'<Каталог><Товары><Товар><Наименование>no id</Наименование></Товар><Товар><Ид> </Ид></Товар></Товары></Каталог>' +
				'<ПакетПредложений><Предложения><Предложение><Наименование>no id</Наименование></Предложение>' +
				'<Предложение><Ид>p1</Ид><Цены><Цена><ЦенаЗаЕдиницу>5</ЦенаЗаЕдиницу></Цена></Цены><Склад КоличествоНаСкладе="5"/>' +
				'<Остатки><Остаток><Склад><Количество>5</Количество></Склад></Остаток></Остатки></Предложение></Предложения></ПакетПредложений>',
		),
	);
	assert.deepEqual(
		ofKind(result, 'group').map(({ id, parentId }) => ({ id, parentId })),
		[
			{ id: 'g1', parentId: null },
			{ id: 'g3', parentId: 'g1' },
		],
	);
	assert.deepEqual(ofKind(result, 'property'), [
		{ kind: 'property', id: 's1', name: '', values: [], ...base('test.xml', null, null) },
	]);
	assert.equal(ofKind(result, 'product').length, 0);
	assert.deepEqual(
		ofKind(result, 'offer').map(({ id, prices, stock }) => ({ id, prices, stock })),
		[{ id: 'p1', prices: [], stock: [] }],
	);
});

test('a root other than КоммерческаяИнформация is refused as BAD_RESPONSE', () => {
	for (const xml of ['<Каталог><Товары/></Каталог>', '<edmx:Edmx xmlns:edmx="urn:x"/>']) {
		assert.throws(() => parse(xml), badResponse(/^The file is not a CommerceML document$/));
	}
});

test(
	'more than CML_MAX_ITEMS items is an error, and exactly CML_MAX_ITEMS is not',
	{ timeout: 60000 },
	() => {
		const warehouses = (count: number) =>
			cml(
				`<Классификатор><Склады>${'<Склад><Ид>w</Ид></Склад>'.repeat(count)}</Склады></Классификатор>`,
			);
		assert.equal(parse(warehouses(CML_MAX_ITEMS)).items.length, CML_MAX_ITEMS);
		assert.throws(
			() => parse(warehouses(CML_MAX_ITEMS + 1)),
			badResponse(new RegExp(`^The CommerceML file has more than ${CML_MAX_ITEMS} items$`)),
		);
	},
);

test('I12: __proto__, constructor and prototype in names and values stay data', () => {
	const result = parse(
		cml(
			'<constructor СодержитТолькоИзменения="true"/><toString/>' +
				'<Каталог><Товары><Товар><Ид>__proto__</Ид><Наименование>constructor</Наименование>' +
				'<ЗначенияРеквизитов><ЗначениеРеквизита><Наименование>__proto__</Наименование><Значение>polluted</Значение></ЗначениеРеквизита></ЗначенияРеквизитов>' +
				'<prototype>x</prototype></Товар></Товары></Каталог>',
		),
	);
	assert.equal(result.kind, 'catalog');
	assert.equal(result.items[0].isFullExport, null);
	const [product] = ofKind(result, 'product');
	assert.deepEqual(
		[product.id, product.productId, product.name],
		['__proto__', '__proto__', 'constructor'],
	);
	assert.deepEqual(product.requisites, [{ name: '__proto__', value: 'polluted' }]);
	assert.equal(Object.getPrototypeOf(product.requisites[0]), Object.prototype);
	assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
});

test('I13: a DOCTYPE, an entity declaration, an unknown entity or broken XML is an XmlError', () => {
	for (const xml of [
		'<!DOCTYPE КоммерческаяИнформация><КоммерческаяИнформация/>',
		'<!DOCTYPE x [<!ENTITY a "b">]><КоммерческаяИнформация>&a;</КоммерческаяИнформация>',
		cml('<Каталог><Товары><Товар><Ид>&nbsp;</Ид></Товар></Товары></Каталог>'),
		cml('<Каталог>'),
		'',
	]) {
		assert.throws(() => parse(xml), XmlError, xml);
	}
});
