import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { formData, periodOf, simplify } from '../../nodes/OneC/v3/form';
import type { AddedField } from '../../nodes/shared/describe';
import type { ActionContextOptions } from '../helpers/action-context.cjs';
import { createActionContext } from '../helpers/action-context.cjs';

const credentials = {
	oneCODataApi: { baseUrl: 'https://1c.test/ut', username: 'n8n', timeZone: 'Europe/Chisinau' },
};
const context = (options: ActionContextOptions) =>
	createActionContext({ credentials, ...options }).ctx;

// ---- Period ----

test('a period is counted in the time zone of 1C, its end to the last second', (t) => {
	// Thursday, and 00:30 of the 1st of January in Chisinau.
	mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T22:30:00Z') });
	t.after(() => mock.timers.reset());
	const days = (period: string, custom: IDataObject = {}) => {
		const { start, end } = periodOf(context({ parameters: { period, ...custom } }));
		return [start, end];
	};
	const whole = (first: string, last: string) => [`${first}T00:00:00`, `${last}T23:59:59`];
	assert.deepEqual(days(''), [undefined, undefined]);
	assert.deepEqual(days('today'), whole('2027-01-01', '2027-01-01'));
	assert.deepEqual(days('yesterday'), whole('2026-12-31', '2026-12-31'));
	assert.deepEqual(days('thisWeek'), whole('2026-12-28', '2027-01-03'));
	assert.deepEqual(days('lastWeek'), whole('2026-12-21', '2026-12-27'));
	assert.deepEqual(days('thisMonth'), whole('2027-01-01', '2027-01-31'));
	assert.deepEqual(days('lastMonth'), whole('2026-12-01', '2026-12-31'));
	assert.deepEqual(days('thisYear'), whole('2027-01-01', '2027-12-31'));
	const dates = { start: '2026-02-01', end: '2026-02-28' };
	assert.deepEqual(days('custom', dates), whole('2026-02-01', '2026-02-28'));
	assert.deepEqual(days('custom', { end: '2026-02-28T12:00' }), [undefined, '2026-02-28T12:00:00']);
	assert.throws(() => days('custom', { start: '2026-03-01', end: '2026-02-28' }), /ends before/);
	assert.throws(() => days('month'), /^OneCError: Period must be one of today, .*or custom\.$/);
});

// ---- Rows of a table ----

const ITEMS = [
	{ sku: 'SM-A155F', name: 'Samsung', qty: 2, price: 100, tags: ['a', 'b'] },
	{ sku: 'WAN28263BY', name: 'Bosch', qty: 1, price: 250.5, tags: ['c'] },
	{ sku: 'KI700830', name: 'Tefal', qty: 5, tags: [] },
];
const WEBHOOK = { order: 7, items: ITEMS, taxes: [{ rate: 20 }, { rate: 8 }, { rate: 0 }] };

const COLUMN = { Номенклатура: 'Product (name or code) *', Количество: 'Quantity', Цена: 'Price' };

/** The Fields form with these expressions in the columns of the table Товары, for an input item. */
function table(columns: Record<string, unknown>, json: IDataObject = WEBHOOK) {
	const raw = Object.fromEntries(
		Object.entries(columns).map(([name, value]) => [`Товары.${name}`, value]),
	);
	const options = {
		items: [{ json }],
		nodeOutputs: { Webhook: [{ json: { body: json } }] },
		parameters: {},
	};
	const { fn } = createActionContext({ credentials, ...options });
	// n8n hands over the evaluated form, and keeps the text of the expressions in the node.
	const value = Object.fromEntries(
		Object.entries(raw).map(([name, given]) => {
			const isExpression = typeof given === 'string' && given.startsWith('=');
			return [name, isExpression ? fn.evaluateExpression(given.slice(1), 0) : given];
		}),
	) as IDataObject;
	const schema = Object.entries(COLUMN).map(([name, title]) => ({
		id: `Товары.${name}`,
		displayName: `Goods › ${title}`,
	}));
	const form = { mappingMode: 'defineBelow', schema, matchingColumns: [] };
	return formData(
		context({
			...options,
			parameters: { columns: { ...form, value } },
			rawParameters: { columns: { ...form, value: raw as IDataObject } },
		}),
		'columns',
	);
}
const cells = (expression: unknown, json?: IDataObject) => {
	const { data } = table({ Количество: expression }, json);
	return (data.Товары as IDataObject[] | undefined)?.map((row) => row.Количество);
};

test('a field dragged from the first row stands for every row', () => {
	const { data, rows } = table({
		Номенклатура: '={{ $json.items[0].sku }}',
		Количество: '={{ $json.items[0].qty }}',
		Цена: '={{ $json.items[0].price }}',
	});
	assert.deepEqual(rows, { Товары: 3 });
	// The third row has no price: its cell is left out and the others keep their place.
	assert.deepEqual(data.Товары, [
		{ Номенклатура: 'SM-A155F', Количество: 2, Цена: 100 },
		{ Номенклатура: 'WAN28263BY', Количество: 1, Цена: 250.5 },
		{ Номенклатура: 'KI700830', Количество: 5 },
	]);
	const other = "={{ $('Webhook').item.json.body.items[0].qty }}";
	assert.deepEqual(cells(other), [2, 1, 5]);
	assert.deepEqual(cells('={{ $json["items"][0]["qty"] }}'), [2, 1, 5]);
	assert.deepEqual(cells('={{ $input.item.json.items?.[0]?.qty }}'), [2, 1, 5]);
});

test('the first row stands for every row in each spelling of n8n', () => {
	const qty = 'json.body.items[0].qty';
	for (const expression of [
		`$node["Webhook"].${qty}`,
		`$node['Webhook'].${qty}`,
		`$node.Webhook.${qty}`,
		`$(\`Webhook\`).item.${qty}`,
		`$( "Webhook" ).first().${qty}`,
		'$json.items[ 0 ].qty',
		'$json[`items`][0][`qty`]',
		'$json\n\t.items[0]\n\t.qty',
		'$json ?. items ?. [ 0 ] ?. qty',
		'$json.items [0] ["qty"]',
	]) {
		assert.deepEqual(cells(`={{ ${expression} }}`), [2, 1, 5], expression);
	}
});

test('a number in brackets that is not a row of a known list stops, and never saves one row', () => {
	const message =
		'Goods.Quantity: the node cannot tell which list the number in [ ] belongs to. Write the path of the list before it, such as {{ $json.items[0].sku }}: [0] then stands for each row. For one value in every row write .first() in its place, or take the value out in an Edit Fields node before.';
	for (const expression of [
		'JSON.parse(JSON.stringify($json)).items[0].qty',
		'$json.items.filter(item => item.qty > 0)[0].qty',
		'$items("Webhook")[0].json.body.order',
		'$jmespath($json, "items[0].qty")',
		'$json.items.filter(item => item.sku.split("-")[0] === "SM")[0].qty',
		'$json.sku.replace("-", " ")[0]',
		'Object.values($json.taxes)[0].rate',
	]) {
		assert.throws(() => cells(`={{ ${expression} }}`), { message }, expression);
	}
	// These say themselves how many rows there are.
	assert.deepEqual(cells('={{ $json.items.map(item => [item.qty][0]) }}'), [2, 1, 5]);
	assert.deepEqual(cells('={{ $json.items[0].sku.split("-")[0] }}'), [
		'SM',
		'WAN28263BY',
		'KI700830',
	]);
	assert.deepEqual(cells('=Row [0] of {{ $json.order }}'), ['Row [0] of 7']);
	assert.deepEqual(cells('={{ [3, 4] }}'), [3, 4]);
});

test('a piece of a text is one value for every row, not a row', () => {
	const json = { sku: 'SM-A155F', price: '3999 lei (cu TVA)', note: "a'b/c", items: ITEMS };
	for (const [expression, value] of [
		['$json.price.split(" ")[0]', '3999'],
		['$json.sku.split("-")[1]', 'A155F'],
		['$json.sku.split("-") [ 1 ]', 'A155F'],
		["$json.sku?.split('-')?.[1]", 'A155F'],
		['$json.price.split(/ /)[0] * 1', 3999],
		['$json.price.split("(")[1].split(")")[0]', 'cu TVA'],
		['$json.price.match(/\\d+/)[0]', '3999'],
		['$json.price.match(/\\((.+)\\)/)[1]', 'cu TVA'],
		['$json.price.match( /[\\s(/]([a-z]+)/i )[1]', 'lei'],
		['$json.note.split("/")[0].split("\'")[1]', 'b'],
		['$json.sku.split(String.fromCharCode(45))[0]', 'SM'],
		['$json.sku.split($json.sku.trim().charAt(2))[0]', 'SM'],
	] as Array<[string, unknown]>) {
		assert.deepEqual(cells(`={{ ${expression} }}`, json), [value], expression);
		const { data } = table(
			{ Номенклатура: '={{ $json.items[0].sku }}', Количество: `={{ ${expression} }}` },
			json,
		);
		const rows = data.Товары as IDataObject[];
		assert.deepEqual(
			rows.map((row) => row.Количество),
			[value, value, value],
			expression,
		);
	}
	const { data } = table({ Количество: '={{ $json.items[0].sku.match(/\\d+/)[0] }}' });
	assert.deepEqual(
		(data.Товары as IDataObject[]).map((row) => row.Количество),
		['155', '28263', '700830'],
	);
});

test('a fixed value, sums, texts, a list and .first() give the right rows', () => {
	const beside = (expression: string) => {
		const { data } = table({ Номенклатура: '={{ $json.items[0].sku }}', Количество: expression });
		return (data.Товары as IDataObject[]).map((row) => row.Количество);
	};
	assert.deepEqual(beside('1'), ['1', '1', '1']);
	assert.deepEqual(
		beside('={{ $json.items[0].qty * $json.items[0].price }}').slice(0, 2),
		[200, 250.5],
	);
	assert.deepEqual(beside('={{ $json.items[0].qty.toFixed(2) }}'), ['2.00', '1.00', '5.00']);
	assert.deepEqual(beside('=N {{ $json.items[0].qty }}'), ['N 2', 'N 1', 'N 5']);
	assert.deepEqual(beside('={{ $json.items.map(item => item.qty + 1) }}'), [3, 2, 6]);
	assert.deepEqual(beside('={{ $json.items.first().qty }}'), [2, 2, 2]);
	assert.deepEqual(beside('={{ $json.order }}'), [7, 7, 7]);
	// Without any list in its columns a table gets one row.
	assert.deepEqual(cells('={{ $json.order }}'), [7]);
});

test('rows that cannot be told apart are refused, with what to do', () => {
	const refuses = (columns: Record<string, unknown>, message: string) =>
		assert.throws(() => table(columns), { message });
	refuses(
		{ Количество: '={{ $json.items[0].qty * $json.taxes[0].rate }}' },
		'Goods.Quantity takes rows from two lists: $json.items and $json.taxes. Use one of them.',
	);
	refuses(
		{ Количество: '={{ $json.items[0].tags[0] }}' },
		'Goods.Quantity takes rows from two lists: $json.items and $json.items[0].tags. Use one of them: write .first() in place of [0] after the other.',
	);
	refuses(
		{ Номенклатура: '={{ $json.items[0].sku }}', Цена: '={{ [1] }}' },
		'Goods: Product has 3 rows and Price has 1. [0] stands for each row here; to use one value in every row write .first() in its place.',
	);
	const whole = 'Goods.Product got a whole row. Drag the field inside the first row, such as sku.';
	refuses({ Номенклатура: '={{ $json.items[0] }}' }, whole);
	refuses({ Номенклатура: '={{ $json.items }}' }, whole);
	// One list of the first of several orders is clear.
	assert.deepEqual(
		cells('={{ $json.orders.first().items[0].qty }}', { orders: [{ items: ITEMS }] }),
		[2, 1, 5],
	);
});

test('a list that is not there leaves the columns that have a value all the same', () => {
	const json = { sku: 'SM-A155F', qty: 2, price: 100 };
	const row = (price: string, input: IDataObject) =>
		table({ Номенклатура: '={{ $json.sku }}', Количество: '={{ $json.qty }}', Цена: price }, input);
	const optional = '={{ $json.discounts ? $json.discounts[0].sum : $json.price }}';
	const own = { Номенклатура: 'SM-A155F', Количество: 2 };
	assert.deepEqual(row(optional, json).data.Товары, [{ ...own, Цена: 100 }]);
	const reduced = { ...json, discounts: [{ sum: 80 }] };
	assert.deepEqual(row(optional, reduced).data.Товары, [{ ...own, Цена: 80 }]);
	const [first, second] = table(
		{ Номенклатура: '={{ $json.items[0].sku }}', Цена: '={{ $json.discounts?.[0]?.sum ?? 5 }}' },
		WEBHOOK,
	).data.Товары as IDataObject[];
	assert.deepEqual([first.Цена, second.Цена], [5, 5]);
	// The other columns still lack the list of their rows.
	const lost = table({ Номенклатура: '={{ $json.items[0].sku }}', Цена: optional }, { price: 5 });
	assert.deepEqual([lost.data, [...lost.rowless]], [{}, [['Товары', 'lost']]]);
	assert.deepEqual(row('={{ $json.discounts[0].sum }}', json).data, {});
});

test('a list without rows makes none, and the answer says so', () => {
	const empty = table({ Количество: '={{ $json.items[0].qty }}' }, { items: [] });
	assert.deepEqual([empty.data, empty.rows], [{ Товары: [] }, { Товары: 0 }]);
	const missing = table({ Количество: '={{ $json.items[0].qty }}' }, {});
	assert.deepEqual([missing.data, missing.rows], [{}, { Товары: 0 }]);
	// Columns that are on the form and were left empty say nothing.
	assert.deepEqual(table({ Количество: '', Цена: null }).rows, {});
});

// ---- The form ----

const filled = (value: IDataObject | null, more: IDataObject = {}, options: IDataObject = {}) =>
	context({
		parameters: {
			columns: { mappingMode: 'defineBelow', value, schema: [], ...more } as IDataObject,
			options,
		},
	});

test('empty and hidden fields are left out, added ones and the Source ID stand apart', () => {
	const value = {
		Description: 'Alfa',
		Code: '',
		НаименованиеПолное: null,
		Активен: false,
		Скидка: 0,
		sourceId: 'shop-7',
		'added:24b248b4': 'info@example.com',
		'added:87ae1167': '',
	};
	const schema = [{ id: 'Активен', removed: true }];
	const ctx = filled(value, { schema, matchingColumns: ['ИНН'] });
	assert.deepEqual(formData(ctx, 'columns'), {
		data: { Description: 'Alfa', Скидка: 0 },
		match: ['ИНН'],
		sourceId: 'shop-7',
		added: { '24b248b4': 'info@example.com' },
		rows: {},
		blank: new Set(),
		rowless: new Map(),
		holes: new Map(),
		automatic: false,
		missing: new Set(),
		unused: [],
		twice: [],
		codes: [],
	});
	assert.deepEqual(formData(filled(null), 'columns').data, {});
});

test('More Fields (JSON) wins over the form, also for a link under its other name', () => {
	const value = { Контрагент_Key: 'Alfa', Комментарий: 'form', 'Товары.Количество': 1 };
	const json = '{"Контрагент": "Beta", "Комментарий": null, "Товары": [{"Количество": 2}, {}]}';
	const { data, rows } = formData(filled(value, {}, { data: json }), 'columns');
	assert.deepEqual(data, {
		Контрагент: 'Beta',
		Комментарий: null,
		Товары: [{ Количество: 2 }, {}],
	});
	assert.deepEqual(rows, { Товары: 2 });
	for (const wrong of ['{"a": ', '[1]', '"text"']) {
		assert.throws(() => formData(filled({}, {}, { data: wrong }), 'columns'), /^OneCError: More F/);
	}
});

const TITLES = {
	Description: 'Наименование *',
	Контрагент: 'Client (name or code) *',
	НаименованиеПолное: 'Клиент * (НаименованиеПолное)',
	Адрес: 'Address',
	АдресСтрока: 'Address *',
	'added:e1': 'Contact: Email',
	'Товары.Номенклатура': 'Goods › Product (name or code) *',
	'Товары.Количество': 'Goods › Quantity',
	'Товары.Цена': 'Goods › Price',
	'Услуги.Содержание': 'Services › Text',
};
const mapped = (json: IDataObject, parameters: IDataObject = {}) => {
	const schema = Object.entries(TITLES).map(([id, displayName]) => ({ id, displayName }));
	const columns = { mappingMode: 'autoMapInputData', value: null, schema };
	return formData(
		context({ parameters: { columns, ...parameters }, items: [{ json }] }),
		'columns',
	);
};

test('mapped automatically, an input field has the inner name of a field or its title', () => {
	const row = { Номенклатура_Key: 'x', Номенклатура_Name: 'X', LineNumber: 1, Количество: 2 };
	const own = mapped({
		Description: 'Order',
		Контрагент_Key: 'a key',
		Контрагент_Name: 'Alfa',
		email: 'not for 1C',
		Товары: [row, { Номенклатура_Key: 'y', Количество: 1 }],
	});
	assert.deepEqual(own.data, {
		Description: 'Order',
		Контрагент_Key: 'a key',
		Товары: [
			{ Номенклатура_Key: 'x', Количество: 2 },
			{ Номенклатура_Key: 'y', Количество: 1 },
		],
	});
	assert.deepEqual([own.unused, own.twice, own.rows], [['email'], [], { Товары: 2 }]);
	const titled = mapped({
		НАИМЕНОВАНИЕ: 'Order',
		'Client (name or code) *': 'Alfa',
		'клиент (НаименованиеПолное) ': 'Alfa SRL',
		'contact: email': 'info@example.com',
		goods: [{ product: 'x', 'Quantity ': 2, PRICE: 3 }],
	});
	assert.deepEqual(titled.data, {
		Description: 'Order',
		Контрагент: 'Alfa',
		НаименованиеПолное: 'Alfa SRL',
		Товары: [{ Номенклатура: 'x', Количество: 2, Цена: 3 }],
	});
	assert.deepEqual([titled.added, titled.unused], [{ e1: 'info@example.com' }, []]);
	// The inner name wins, and a title that two fields have says nothing.
	const both = mapped({
		Наименование: 'title',
		Description: 'inner',
		address: 'x',
		Goods: [{ Quantity: 1, Количество: 2 }],
	});
	assert.deepEqual(both.data, { Description: 'inner', Товары: [{ Количество: 2 }] });
	assert.deepEqual([both.unused, both.twice], [['address'], ['Наименование', 'Goods.Quantity']]);
	assert.throws(() => mapped({ email: 'x' }), /has no field of this form/);
});

test('mapped automatically, what the item lacks and what is not used is known', () => {
	const { missing, blank, holes, rowless } = mapped({
		Description: '',
		Контрагент_Key: null,
		Товары: [{ Номенклатура: 'x', Количество: 2 }, { Номенклатура: '' }, {}],
	});
	assert.deepEqual([...blank], ['Description', 'Контрагент']);
	assert.deepEqual(Object.fromEntries(holes.get('Товары') ?? []), {
		Номенклатура: [2, 3],
		Количество: [2, 3],
	});
	assert.ok(missing.has('Адрес') && missing.has('Товары.Цена') && !missing.has('Контрагент'));
	assert.deepEqual([...rowless], [['Услуги', 'mapped']]);
	const json = { Адрес: null, Товары: [{ Номенклатура: 'x' }] };
	const more = mapped({ Description: 'x', Товары: [{ Цена: null }] }, { options: { data: json } });
	assert.equal(more.holes.size, 0);
	assert.ok(!more.missing.has('Адрес') && !more.missing.has('Товары.Количество'));
	// These come from the node itself, from n8n's Google Sheets node, or are used in another field.
	const answer = {
		...{ Ref_Key: 'k', DataVersion: 'v', Posted: true, DeletionMark: false, IsFolder: false },
		...{ Основание: 'k', Основание_Type: 'StandardODATA.X', Основание_Name: 'X', _event: 'new' },
		...{ Contacts: { Email: 'x' }, AddedFields: {}, ДополнительныеРеквизиты: [], row_number: 2 },
		...{ order_number: 7, 'line no': 1, order: 5, Preț: 3 },
	};
	const { unused } = mapped(
		{ Description: 'x', ...answer },
		{ sourceId: '=shop-{{ $json.order_number }}-{{ $json["line no"] }}' },
	);
	assert.deepEqual(unused, ['Основание', 'order', 'Preț']);
});

test('mapped automatically, a column of a table that 1C does not know stops', () => {
	const goods = (row: IDataObject) => mapped({ Description: 'x', Товары: [{ Product: 'x' }, row] });
	assert.throws(() => goods({ Prise: 1, Qty: 2 }), {
		message:
			'Goods has no column Prise or Qty in 1C. The nearest are Price, Quantity, Product. Rename it in the input, or take it out.',
	});
	assert.deepEqual(goods({ Product_Name: 'X', _id: 7, Ref_Key: 'k' }).rows, { Товары: 2 });
	// The rest of the node says what a table has to be.
	for (const value of ['[]', { Product: 'x' }, ['x']] as unknown as IDataObject[]) {
		assert.deepEqual(mapped({ goods: value }).data, { Товары: value });
	}
});

// ---- Simplify ----

test('Simplify keeps zero and No, drops what is empty, and names contacts and added fields', () => {
	const added: AddedField[] = [
		{
			key: 'e1',
			title: 'Email',
			in: 'Contacts1C',
			by: 'Kind',
			value: 'Presentation',
			contact: true,
		},
		{
			key: 'p1',
			title: 'Phone',
			in: 'Contacts1C',
			by: 'Kind',
			value: 'Presentation',
			contact: true,
		},
		{ key: 'd1', title: 'Credit days', in: 'Extra', by: 'Property', value: 'Value' },
		{ key: 's1', title: 'Segment', in: 'Extra', by: 'Property', value: 'Value' },
	];
	const row = {
		Ref_Key: 'k',
		DataVersion: 'AAA=',
		Code: '1',
		Комментарий: '',
		Склад_Key: null,
		Скидка: 0,
		Активен: false,
		Основание: 'o',
		Основание_Type: 'StandardODATA.Document_Заказ',
		Основание_Name: 'Order 1',
		Товары: [{ Ref_Key: 'k', LineNumber: 1, Количество: 0, Текст: '' }],
		Contacts1C: [
			{ Kind_Key: 'e1', Presentation: 'info@example.com', City: '' },
			{ Kind_Key: 'p1', Presentation: '022 1' },
			{ Kind_Key: 'p1', Presentation: '022 2' },
			{ Kind_Key: 'gone', Kind_Name: 'Fax', Presentation: '022 3' },
		],
		Extra: [
			{ Property_Key: 'd1', Value: '30', Value_Type: 'Edm.Double', Value_Name: '30' },
			{
				Property_Key: 's1',
				Value: 'key',
				Value_Type: 'StandardODATA.Catalog_Segments',
				Value_Name: 'Retail',
			},
		],
		_changed: false,
	};
	assert.deepEqual(simplify(row, { added }), {
		Ref_Key: 'k',
		Code: '1',
		Скидка: 0,
		Активен: false,
		Основание: 'o',
		Основание_Name: 'Order 1',
		Товары: [{ Количество: 0 }],
		Contacts: { Email: 'info@example.com', Phone: '022 1, 022 2', Fax: '022 3' },
		AddedFields: { 'Credit days': 30, Segment: 'Retail' },
		_changed: false,
	});
});
