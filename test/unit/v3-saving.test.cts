import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// What a save tells: values that went nowhere, rows that are gone, numbers that are missing, and where a value is wrong.

const T = { timeout: 60_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';

async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

/** Runs the node with these parameters, in which a text that begins with = is an expression over `json`. */
async function runAll(
	mock: MockExtension,
	typed: IDataObject,
	json: IDataObject = {},
	typeVersion = 3,
): Promise<IDataObject[]> {
	const login = { username: 'n8n', password: 'secret', access: 'readWrite' };
	const credentials = { oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, ...login } };
	const items = [{ json }];
	const { evaluateExpression } = createExecuteContext({ items, parameters: typed, credentials });
	const evaluated = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(evaluated);
		if (value !== null && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, evaluated(one)]));
		}
		const isExpression = typeof value === 'string' && value.startsWith('=');
		return isExpression ? evaluateExpression(value.slice(1), 0) : value;
	};
	const parameters = evaluated(typed) as IDataObject;
	const options = { items, parameters, rawParameters: typed, typeVersion, credentials };
	const fn = createExecuteContext(options);
	const [out] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return out.map((item) => item.json);
}
const run = async (...args: Parameters<typeof runAll>) => (await runAll(...args))[0];

const form = (value: IDataObject, matchingColumns: string[] = [], data: unknown = '') => ({
	columns: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] } as IDataObject,
	options: { data } as IDataObject,
});
const record = (operation: string, object: string, more: IDataObject): IDataObject => ({
	resource: 'record',
	operation,
	object,
	...more,
});
const together = (records: unknown, options: IDataObject = {}) =>
	record('saveTogether', '', { records: records as IDataObject[], options });

const writes = (mock: MockExtension) =>
	mock.odata.log.filter(({ method }) => method !== 'GET').length +
	mock.log.filter(({ action }) => action === 'batch').length;
const stored = (mock: MockExtension, set: string, key: unknown) =>
	mock.odata.state.rows.get(set)?.find((row) => row.Ref_Key === key) as IDataObject;

const lastBatch = (mock: MockExtension) => {
	const [last] = mock.log.filter(({ action }) => action === 'batch').slice(-1);
	return (JSON.parse(last.body.toString('utf8')) as { items: IDataObject[] }).items;
};
/** Puts what the extension has just created into the OData simulator too, which keeps records of its own. */
function publish(mock: MockExtension) {
	for (const { type, id, data } of lastBatch(mock)) {
		mock.odata.addRow(String(type), { ...(data as IDataObject), Ref_Key: id });
	}
}

const cell = (name: string) => `={{ $json.items[0].${name} }}`;
const ROWS = {
	'Товары.Номенклатура': cell('sku'),
	'Товары.Количество': cell('qty'),
	'Товары.Цена': cell('price'),
};
const GOODS = [
	{ sku: 'SM-A155F', qty: 2, price: 100 },
	{ sku: 'TS-100', qty: 1, price: 50 },
];

// ---- A Source ID that is there already ----

const other = (name: string, fields: string) =>
	`This Source ID already has ${name}. 1C holds other values than this run gave for ${fields}, and this run saved nothing. For a new record use another Source ID; to change this one use Create or Update.`;
const nameOf = ({ Number: number, Date: date }: IDataObject) =>
	`${String(number)} (${String(date).slice(0, 10)})`;

test('the same Source ID with other values says that they were not saved', T, async (t) => {
	const mock = await start(t);
	const fields = { Контрагент: '={{ $json.client }}', Комментарий: '={{ $json.note }}', ...ROWS };
	const send = async (json: IDataObject, value: IDataObject = fields) =>
		await run(mock, record('create', ORDERS, { sourceId: 'price-list', ...form(value) }), {
			client: 'Alfa-Trade SRL',
			items: GOODS,
			...json,
		});
	const made = await send({ note: 'a' });
	const before = writes(mock);
	const again = async (json: IDataObject, value?: IDataObject) => {
		const { _replayed, _rows, _warnings } = await send(json, value);
		assert.deepEqual([_replayed, _rows], [true, undefined]);
		return _warnings;
	};
	const says = (what: string) => [other(nameOf(made), what)];
	// The same webhook again, also without a value that is not given now.
	assert.equal(await again({ note: 'a' }), undefined);
	assert.equal(await again({}), undefined);
	const [first, second] = GOODS;
	const dearer = { items: [first, { ...second, price: 51 }] };
	assert.deepEqual(await again({ note: 'a', ...dearer }), says('Товары'));
	assert.deepEqual(await again({ note: 'b', ...dearer }), says('Товары, Комментарий'));
	assert.deepEqual(await again({ note: 'a', items: [first] }), says('Товары'));
	assert.deepEqual(await again({ client: 'ÎI Popescu Ion' }), says('Клиент'));
	// A person has changed the order in 1C.
	stored(mock, ORDERS, made.Ref_Key).Комментарий = 'manager';
	assert.deepEqual(await again({ note: 'a' }), says('Комментарий'));
	stored(mock, ORDERS, made.Ref_Key).Комментарий = 'a';
	// A date that the node sets is no value of the run, and one that is given is.
	assert.deepEqual(await again({}, { Date: '2026-12-01' }), says('Дата'));
	assert.equal(writes(mock), before);
});

test('what 1C no longer finds is left out of the comparison and stops nothing', T, async (t) => {
	const mock = await start(t);
	const { Ref_Key: client } = mock.odata.addRow(CLIENTS, { Description: 'Old name' });
	const send = async (items: IDataObject[]) =>
		(
			await run(
				mock,
				record('create', ORDERS, { sourceId: 'x', ...form({ Контрагент: 'Old name', ...ROWS }) }),
				{ items },
			)
		)._warnings;
	const { Ref_Key: key } = await run(
		mock,
		record('create', ORDERS, { sourceId: 'x', ...form({ Контрагент: 'Old name', ...ROWS }) }),
		{ items: GOODS },
	);
	stored(mock, CLIENTS, client).Description = 'New name';
	assert.equal(await send(GOODS), undefined);
	const [first, second] = GOODS;
	assert.equal(await send([first, { ...second, sku: 'gone' }]), undefined);
	assert.deepEqual(await send([first, { ...second, sku: 'gone', price: 51 }]), [
		other(nameOf(stored(mock, ORDERS, key)), 'Товары'),
	]);
});

test('a text that 1C cut and a number that it rounded are no other values', T, async (t) => {
	const mock = await start(t);
	const item = async (Description: string) =>
		await run(mock, record('create', ITEMS, { sourceId: 'long', ...form({ Description }) }));
	const long = 'Vas '.repeat(40);
	assert.match(String((await item(long))._warnings), /Description: 1C stored a different value/);
	assert.equal((await item(long))._warnings, undefined);
	assert.match(String((await item(`x${long}`))._warnings), /gave for Наименование, and/);
	const order = async (price: number) =>
		await run(mock, record('create', ORDERS, { sourceId: 'cut', ...form(ROWS) }), {
			items: [{ sku: 'TS-100', qty: 1, price }],
		});
	assert.match(String((await order(10 / 3))._warnings), /Цена: 1C stored a different value/);
	assert.equal((await order(10 / 3))._warnings, undefined);
	assert.match(String((await order(10 / 3 + 0.01))._warnings), /gave for Товары, and/);
});

test('a record made from another one before says so without a Source ID', T, async (t) => {
	const mock = await start(t);
	const from = { startFrom: 'record', sourceObject: ORDERS, sourceRecord: IDS.orderPosted };
	const based = async (Комментарий: string) =>
		await run(mock, record('create', ORDERS, { ...from, ...form({ Комментарий }) }));
	const { Ref_Key: key } = await based('one');
	publish(mock);
	const made = stored(mock, ORDERS, key);
	assert.equal((await based('one'))._warnings, undefined);
	assert.deepEqual((await based('two'))._warnings, [
		other('X', 'Комментарий').replace(
			'This Source ID already has X.',
			`${nameOf(made)} was made from the same source record before.`,
		),
	]);
});

test('Save Several Together says it of each record that was there', T, async (t) => {
	const mock = await start(t);
	const list = (price: number, name: string) => [
		{ object: CLIENTS, sourceId: 'c', data: { Description: name } },
		{
			object: ORDERS,
			sourceId: 'o',
			data: { Товары: [{ Номенклатура: 'TS-100', Количество: 1, Цена: price }] },
		},
	];
	const warnings = async (price: number, name: string, options?: IDataObject) =>
		(await runAll(mock, together(list(price, name), options))).map(({ _warnings }) => _warnings);
	assert.deepEqual(await warnings(5, 'N'), [undefined, undefined]);
	publish(mock);
	assert.deepEqual(await warnings(5, 'N'), [undefined, undefined]);
	for (const checkOnly of [true, false]) {
		const [client, order] = await warnings(6, 'M', { checkOnly });
		const end =
			'and this run did not change it. For a new record use another Source ID; to change this one give match or record in place of sourceId.';
		assert.match(String(client), /^This Source ID already has N .* gave for Наименование, and/);
		assert.ok(String(client).endsWith(end));
		assert.match(String(order), /1C holds other values than this run gave for Товары, and/);
	}
});

test('the form says that what comes again needs its date in the Source ID', () => {
	const [field] = oneCV3.description.properties.filter(({ name }) => name === 'sourceId');
	assert.match(String(field.description), /a weekly price list, put the date into it\.$/);
});

// ---- Fields to match on ----

test('a space, a line break or a non-breaking space makes no second record', T, async (t) => {
	const mock = await start(t);
	const upsert = async (Артикул: string, Description = ' Ware ') =>
		await run(mock, record('createOrUpdate', ITEMS, form({ Артикул, Description }, ['Артикул'])));
	const made = await upsert('\u00a0QX-7\n');
	// Other fields stay as they are given.
	assert.deepEqual([made._created, made.Артикул, made.Description], [true, 'QX-7', ' Ware ']);
	for (const article of ['QX-7', ' QX-7', 'QX-7 ', '\tQX-7\r\n', '\u00a0qx-7']) {
		const { _created, Ref_Key: key, Артикул: saved } = await upsert(article);
		assert.deepEqual([_created, key], [false, made.Ref_Key], JSON.stringify(article));
		assert.equal(saved, article.trim());
	}
	const { КодФискальный: code } = stored(mock, CLIENTS, IDS.alfaTrade);
	const client = { КодФискальный: ` ${String(code)}\n`, Description: 'W' };
	const list = [{ object: CLIENTS, match: ['КодФискальный'], data: client }];
	assert.equal((await run(mock, together(list))).Ref_Key, IDS.alfaTrade);
	assert.equal((lastBatch(mock)[0].data as IDataObject).КодФискальный, code);
	// Spaces do not count for the length, and a space inside is a part of the value.
	const full = 'x'.repeat(100);
	assert.equal((await upsert(` ${full} `)).Артикул, full);
	await assert.rejects(upsert(`${full}x`), /takes only 100 characters/);
	assert.equal((await upsert('QX -7'))._created, true);
});

// ---- Rows ----

test('an update that leaves fewer rows says so', T, async (t) => {
	const plain = await start(t, { service: 'missing' });
	const three = [1, 2, 3].map((qty) => ({ sku: IDS.samsung, qty, price: 1 }));
	const upsert = async (items: IDataObject[]) => {
		const value = { Number: 'W-1', ...ROWS };
		const typed = record('createOrUpdate', ORDERS, form(value, ['Number']));
		return (await run(plain, typed, { items }))._warnings;
	};
	assert.equal(await upsert(three), undefined);
	assert.deepEqual(await upsert(three.slice(1)), ['Товары had 3 rows in 1C and now has 2.']);
	assert.equal(await upsert(three.slice(1)), undefined);
	assert.equal(await upsert(three), undefined);

	const mock = await start(t);
	const row = { Номенклатура: 'TS-100', Количество: 1, Цена: 1, Сумма: 1 };
	const order = stored(mock, ORDERS, IDS.orderPosted);
	order.Товары = [1, 2, 3].map((LineNumber) => ({ LineNumber, Цена: 1 }));
	const change = async (data: IDataObject, options?: IDataObject) =>
		(await run(mock, together([{ object: ORDERS, record: IDS.orderPosted, data }], options)))
			._warnings;
	assert.deepEqual(await change({ Товары: [row] }, { checkOnly: true }), [
		'Товары had 3 rows in 1C and would have 1.',
	]);
	assert.equal(await change({ Комментарий: 'x' }), undefined);
	assert.equal(await change({ Товары: [row, row, row, row] }), undefined);
	assert.deepEqual(await change({ Товары: [row] }), ['Товары had 4 rows in 1C and now has 1.']);
	assert.deepEqual(await change({ Товары: [] }), ['Товары had 1 row in 1C and now has 0.']);
	assert.equal(await change({ Товары: [] }), undefined);
});

test('the expected version is compared in the same step as the posting', T, async (t) => {
	const mock = await start(t);
	const { DataVersion } = stored(mock, ORDERS, IDS.orderDraft);
	const post = (expectedDataVersion: string) =>
		record('update', ORDERS, {
			record: IDS.orderDraft,
			columns: { mappingMode: 'defineBelow', value: null, matchingColumns: [], schema: [] },
			post: true,
			options: { expectedDataVersion },
		});
	const approve = post('={{ $json.version }}');
	const before = writes(mock);
	await assert.rejects(run(mock, approve, {}), {
		message:
			'Expected Data Version: {{ $json.version }} gave nothing, so a change of somebody else would go unnoticed. Check that the input has this value.',
	});
	await assert.rejects(run(mock, approve, { version: 'AAAAAAAAAAA=' }), /changed in 1C/);
	assert.equal(writes(mock), before);
	await run(mock, approve, { version: DataVersion });
	const [{ version, post: isPosted, data }] = lastBatch(mock);
	assert.deepEqual([version, isPosted, data], [DataVersion, true, {}]);
});

test('a number that one row lacks stops Save Several Together', T, async (t) => {
	const mock = await start(t);
	const good = { Номенклатура: 'TS-100', Количество: 1, Цена: 5, Сумма: 5 };
	const { Цена: _price, ...bare } = good;
	const list = (id: IDataObject, ...rows: IDataObject[]) =>
		together([
			{ object: CLIENTS, sourceId: 'c', data: { Description: 'N' } },
			{ object: ORDERS, ...id, data: { Товары: rows } },
		]);
	const nothing = (where: string) => ({
		message: `Record 2: Товары.Цена got nothing in ${where}. Write 0 only where 0 is right.`,
	});
	const before = writes(mock);
	for (const id of [{ sourceId: 'o' }, { record: IDS.orderPosted }]) {
		await assert.rejects(run(mock, list(id, good, bare)), nothing('row 2'));
		await assert.rejects(run(mock, list(id, { ...good, Цена: null })), nothing('row 1'));
		const empty = { ...good, Цена: ' ' };
		await assert.rejects(run(mock, list(id, empty, good, bare)), nothing('rows 1, 3'));
	}
	assert.equal(writes(mock), before);
	// A column that no row has is left out on purpose, 0 is a value, and a text may be missing.
	await run(mock, list({ sourceId: 'a' }, bare, bare));
	await run(mock, list({ sourceId: 'b' }, good, { ...bare, Цена: 0 }));
	await run(
		mock,
		list({ sourceId: 'd' }, { ...good, LineNumber: 1 }, { ...good, Номенклатура: null }),
	);
});

// ---- Errors ----

test('an error about a value says where it stands and what it is', T, async (t) => {
	const mock = await start(t);
	const create = async (value: IDataObject, items: IDataObject[] = GOODS) =>
		await run(mock, record('create', ORDERS, { sourceId: 'e', ...form(value) }), { items });
	const [first, second] = GOODS;
	const wrong = (price: unknown) => [first, { ...second, price } as IDataObject];
	const number = 'is not a number. Write it with a point, such as 12.50.';
	await assert.rejects(create(ROWS, wrong('7 499,00')), {
		message: `Товары.Цена, row 2: "7 499,00" ${number}`,
	});
	await assert.rejects(create({ СуммаДокумента: '2 buc' }), {
		message: `Data field СуммаДокумента: "2 buc" ${number}`,
	});
	await assert.rejects(create(ROWS, wrong('1e5')), {
		message: /^Товары\.Цена, row 2: Numbers must be written with digits.* The value is "1e5"\.$/,
	});
	await assert.rejects(create({ Date: '01.05.2020' }), {
		message:
			/^Data field Date: Dates must look like .* The value is "01\.05\.2020"\. Write \{\{ DateTime\.fromFormat\(/,
	});
	await assert.rejects(
		create({ СуммаДокумента: 'x'.repeat(5000) }),
		({ message }: Error) => message.length < 300,
	);
});

test('every error of Save Several Together says which record it is', T, async (t) => {
	const mock = await start(t);
	const client = { object: CLIENTS, sourceId: 'c', data: { Description: 'N' } };
	const order = { object: ORDERS, sourceId: 'o' };
	const row = { Номенклатура: 'TS-100', Количество: 1 };
	const cases: Array<[IDataObject, RegExp]> = [
		[
			{ ...order, data: { Товары: [row, { ...row, Количество: '12,50' }] } },
			/^Record 2: Товары\.Количество, row 2: "12,50" is not a number\. Write it with a point/,
		],
		[
			{ ...order, data: { Контрагент: 'Nimeni SRL' } },
			/^Record 2: Data field Контрагент: 1C has no record in .* for "Nimeni SRL"/,
		],
		[
			{ ...order, data: { Klient: 'x' } },
			/^Record 2: Data has fields that cannot be written to Document_ЗаказКлиента: Klient\./,
		],
		[{ ...order, object: 'Catalog_Нет', data: {} }, /^Record 2: The entity set Catalog_Нет is not/],
	];
	for (const [wrong, message] of cases) {
		await assert.rejects(run(mock, together([client, wrong])), { message });
		const old = { resource: 'record', operation: 'saveTogether', records: [client, wrong] };
		await assert.rejects(run(mock, old, {}, 2), { message });
	}
	await assert.rejects(run(mock, together([client, { object: ORDERS, record: '404', data: {} }])), {
		message: /^Record 2, record: 1C has no record/,
	});
	assert.equal(writes(mock), 0);
});

test('Records that the quotes of a name broke says how to write the name', T, async (t) => {
	const mock = await start(t);
	const typed = (name: string) =>
		`=[{"object":"${CLIENTS}","sourceId":"c","data":{"Description":${name}}}]`;
	const message =
		'Records is not valid JSON. A text that may hold quotes or line breaks goes in as {{ JSON.stringify($json.name) }}, without quotes around it.';
	for (const name of ['ООО "Рассвет"', 'line 1\nline 2']) {
		await assert.rejects(run(mock, together(typed('"{{ $json.name }}"')), { name }), { message });
		await run(mock, together(typed('{{ JSON.stringify($json.name) }}')), { name });
		assert.equal((lastBatch(mock)[0].data as IDataObject).Description, name);
	}
	await assert.rejects(run(mock, together('{}')), /^NodeOperationError: Records must be a list of/);
	await assert.rejects(run(mock, together('')), /^NodeOperationError: Records must be a list of/);
});

test('an update whose list is missing says that, and not that all is empty', T, async (t) => {
	const mock = await start(t);
	const update = async (value: IDataObject) =>
		await run(mock, record('update', ORDERS, { record: IDS.orderPosted, ...form(value) }));
	await assert.rejects(update(ROWS), {
		message:
			'Товары got no rows. Check that the input has the list that the columns take their rows from. Nothing was saved.',
	});
	await assert.rejects(update({}), /There is nothing to change: every field is empty\./);
	assert.equal(writes(mock), 0);
	const { _warnings: warnings } = await update({ ...ROWS, Комментарий: 'x' });
	assert.match(String(warnings), /^Товары got no rows, so it stays as it is\./);
});
