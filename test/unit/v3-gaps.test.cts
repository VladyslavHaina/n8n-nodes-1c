import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import type { MockProperty, MockSet } from '../mock/odata-model.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// What version 3 does with values that do not arrive: the expressions are evaluated by n8n's own engine. The simulator
// gets an invoice with required fields and two tables, and a partner with a table, here only.

const T = { timeout: 60_000 };
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const INVOICES = 'Document_Накладная';
const PARTNERS = 'Catalog_Партнеры';

const field = (name: string, type = 'Edm.String'): MockProperty => ({ name, type, nullable: true });
const propertiesOf = (type: string) => MODEL.types.get(type)?.properties as MockProperty[];

/** A copy of an object of the simulator with its tables, under another name. */
function copyObject(from: string, to: string) {
	const renamed = (text: string) => text.replace(from, to);
	for (const [name, type] of [...MODEL.types]) {
		if (name !== from && !name.startsWith(`${from}_`)) continue;
		const properties = type.properties.map((one) => ({ ...one, type: renamed(one.type) }));
		MODEL.types.set(renamed(name), { ...type, name: renamed(name), properties });
	}
	for (const [name, set] of [...MODEL.sets]) {
		if (name !== from && !name.startsWith(`${from}_`)) continue;
		const parent = set.parent === undefined ? {} : { parent: renamed(set.parent) };
		MODEL.sets.set(renamed(name), { ...set, name: renamed(name), ...parent });
	}
}

/** Another table of an object, with the columns of its table Товары. */
function addTable(object: string, table: string, from = `${ORDERS}_Товары`) {
	for (const suffix of ['', '_RowType']) {
		const name = `${object}_${table}${suffix}`;
		const type = MODEL.types.get(`${from}${suffix}`);
		assert.ok(type);
		MODEL.types.set(name, { ...type, name });
	}
	const set: MockSet = { name: `${object}_${table}`, kind: 'tabular', parent: object, table };
	MODEL.sets.set(set.name, set);
	propertiesOf(object).push(field(table, `Collection(StandardODATA.${object}_${table}_RowType)`));
}

copyObject(ORDERS, INVOICES);
addTable(INVOICES, 'Услуги');
for (const suffix of ['', '_RowType'])
	propertiesOf(`${INVOICES}_Товары${suffix}`).push(field('Примечание'));
copyObject('Catalog_Склады', PARTNERS);
addTable(PARTNERS, 'Контакты');
async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

const credentialsOf = (mock: MockExtension) => ({
	oneCODataApi: {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access: 'readWrite',
	},
});

/** Runs version 3 with these parameters, in which a text that begins with = is an expression over `json`. */
async function run(mock: MockExtension, typed: IDataObject, json: IDataObject = {}) {
	const credentials = credentialsOf(mock);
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
	const fn = createExecuteContext({
		items,
		parameters: evaluated(typed) as IDataObject,
		rawParameters: typed,
		typeVersion: 3,
		credentials,
	});
	const [out] = await oneCV3.execute.call(fn);
	return out[0].json;
}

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
let ids = 0;
const creating = (value: IDataObject, object = INVOICES, data: unknown = '') =>
	record('create', object, { sourceId: `gap-${++ids}`, ...form(value, [], data) });
const changing = (value: IDataObject, data: unknown = '') =>
	record('update', ORDERS, { record: IDS.orderPosted, ...form(value, [], data) });

const cell = (name: string) => `={{ $json.items[0].${name} }}`;
const ROWS = { 'Товары.Номенклатура': cell('sku'), 'Товары.Количество': cell('qty') };
const ITEMS = [
	{ sku: 'SM-A155F', qty: 2 },
	{ sku: 'TS-100', qty: 1 },
];
const FROM_LIST = 'Check that the input has the list that the columns take their rows from.';

const written = (mock: MockExtension) =>
	mock.odata.log.filter(({ method }) => method !== 'GET').length +
	mock.log.filter(({ action }) => action === 'batch').length;
const stored = (mock: MockExtension, set: string, key: string) =>
	mock.odata.state.rows.get(set)?.find((row) => row.Ref_Key === key) as IDataObject;
const rowsOf = (row: IDataObject, table = 'Товары') => (row[table] ?? []) as IDataObject[];

// ---- Rows ----

test('a new document that gets no rows is not saved', T, async (t) => {
	const mock = await start(t);
	const message = `Товары got no rows. ${FROM_LIST}`;
	for (const json of [
		{},
		{ items: [] },
		{ products: ITEMS },
		{ items: ITEMS[0] },
		{ items: JSON.stringify(ITEMS) },
	] as IDataObject[]) {
		await assert.rejects(run(mock, creating(ROWS), json), { message }, JSON.stringify(json));
		// A fixed value beside them makes no row of its own.
		const beside = { ...ROWS, 'Товары.Примечание': 'web', 'Товары.Цена': '={{ 5 }}' };
		await assert.rejects(run(mock, creating(beside), json), { message });
	}
	const upsert = record('createOrUpdate', INVOICES, form({ Number: 'N-1', ...ROWS }, ['Number']));
	await assert.rejects(run(mock, upsert), { message });
	assert.equal(written(mock), 0);

	const services = { 'Услуги.Номенклатура': '={{ $json.services[0].sku }}' };
	const both = { items: ITEMS, services: [] };
	const made = await run(mock, creating({ ...ROWS, ...services }), both);
	assert.deepEqual(
		[made._rows, made._warnings],
		[{ Товары: 2, Услуги: 0 }, [`Услуги got no rows. ${FROM_LIST}`]],
	);
	// These need no list.
	const single = { 'Товары.Номенклатура': '={{ $json.sku }}', 'Товары.Количество': 1 };
	assert.deepEqual((await run(mock, creating(single), ITEMS[0]))._rows, { Товары: 1 });
	const plain = await run(mock, creating({ Комментарий: 'no tables', 'Товары.Цена': '' }));
	assert.deepEqual([plain._rows, plain._warnings], [undefined, undefined]);
	assert.deepEqual((await run(mock, creating(ROWS, INVOICES, { Товары: [] })))._rows, {
		Товары: 0,
	});
	// A client without contacts is a client all the same, and so is one with a list that is empty in another 1C.
	const contacts = { Description: 'P', 'Контакты.Сумма': '={{ $json.contacts[0].id }}' };
	const partner = await run(mock, creating(contacts, PARTNERS), { contacts: [] });
	assert.deepEqual(partner._warnings, [`Контакты got no rows. ${FROM_LIST}`]);
	await assert.rejects(
		run(mock, creating(contacts, PARTNERS)),
		/^NodeOperationError: Контакты got/,
	);
	const schema = ['Description', 'Комментарий', 'Товары.Номенклатура'].map((id) => ({ id }));
	const mapped = { mappingMode: 'autoMapInputData', value: null, schema };
	const synced = { ...creating({}), columns: mapped };
	const copy = await run(mock, synced, { Комментарий: 'copy', Товары: [] });
	assert.deepEqual([copy.Комментарий, copy._warnings], ['copy', ['Saved without rows.']]);
});

test('a list without rows never empties a table, only [] in JSON does', T, async (t) => {
	const mock = await start(t);
	const rows = () => rowsOf(stored(mock, ORDERS, IDS.orderPosted)).length;
	const before = rows();
	assert.ok(before > 0);
	const message =
		'Товары has 1 row in 1C, and the input has none for it. Nothing was saved. To delete all rows write {"Товары":[]} in More Fields (JSON).';
	await assert.rejects(run(mock, changing(ROWS), { items: [] }), { message });
	const { Number: number } = stored(mock, ORDERS, IDS.orderPosted);
	const upsert = record('createOrUpdate', ORDERS, form({ Number: number, ...ROWS }, ['Number']));
	await assert.rejects(run(mock, upsert, { items: [] }), { message });
	const schema = [{ id: 'Комментарий' }, { id: 'Товары.Номенклатура' }];
	const mapped = { mappingMode: 'autoMapInputData', value: null, schema };
	await assert.rejects(run(mock, { ...changing({}), columns: mapped }, { Товары: [] }), {
		message,
	});
	assert.deepEqual([written(mock), rows()], [0, before]);

	const lost = await run(mock, changing({ ...ROWS, Комментарий: 'x', 'Товары.Цена': 5 }));
	assert.deepEqual(lost._warnings, [`Товары got no rows, so it stays as it is. ${FROM_LIST}`]);
	assert.deepEqual([rows(), lost.Комментарий], [before, 'x']);
	assert.deepEqual((await run(mock, changing({}, { Товары: [] })))._rows, { Товары: 0 });
	assert.equal(rows(), 0);
	// Now there is nothing to lose.
	assert.deepEqual((await run(mock, changing(ROWS), { items: [] }))._rows, { Товары: 0 });
});

test('a row without a number or a required value is not saved', T, async (t) => {
	const mock = await start(t);
	const second = (row: IDataObject) => ({ items: [ITEMS[0], row, ITEMS[1]] });
	const refuses = async (json: IDataObject, message: string, value: IDataObject = ROWS) =>
		await assert.rejects(run(mock, creating(value), json), { message });
	const advice =
		'Check that the input has it. Write || 0 at the end of the expression only where 0 is right.';
	for (const qty of [undefined, null, '']) {
		const json = second({ sku: 'TS-100', ...(qty === undefined ? {} : { qty }) });
		await refuses(json, `Товары.Количество got nothing in row 2. ${advice}`);
	}
	const named = { items: Array.from({ length: 8 }, () => ({ sku: 'TS-100', quantity: 1 })) };
	await refuses(
		named,
		`Товары.Количество got nothing in rows 1, 2, 3, 4, 5, 6 and 2 more. ${advice}`,
	);
	await refuses(
		second({ qty: 1 }),
		'Товары.Номенклатура got nothing in row 2. 1C requires it. Check that each row of the input has it.',
	);
	// One value for all rows is missing in all of them.
	const price = { ...ROWS, 'Товары.Цена': '={{ $json.price }}' };
	await refuses({ items: ITEMS }, `Товары.Цена got nothing in rows 1, 2. ${advice}`, price);
	assert.equal(written(mock), 0);

	const zero = { ...ROWS, 'Товары.Количество': '={{ $json.items[0].qty || 0 }}' };
	const made = await run(mock, creating(zero), second({ sku: 'TS-100' }));
	assert.deepEqual(
		rowsOf(made).map((row) => row.Количество),
		[2, 0, 1],
	);
	assert.equal(
		(await run(mock, creating(ROWS), second({ sku: 'TS-100', qty: 0 })))._warnings,
		undefined,
	);
	const note = { ...ROWS, 'Товары.Примечание': cell('note'), 'Товары.Сумма': '' };
	const noted = await run(mock, creating(note), second({ sku: 'TS-100', qty: 1, note: 'fast' }));
	assert.deepEqual(noted._warnings, ['Товары.Примечание got nothing in rows 1, 3.']);
	// JSON says itself what it leaves out.
	const json = { Товары: [{ Номенклатура: 'TS-100' }] };
	assert.equal((await run(mock, creating(price, INVOICES, json)))._warnings, undefined);
});

test('columns that would be lost are named, all of them', T, async (t) => {
	const mock = await start(t);
	const table = rowsOf(stored(mock, ORDERS, IDS.orderPosted));
	const more = ['А', 'Б', 'В', 'Г'].map((name) => `Число${name}`);
	const extra = [
		...more.map((name) => field(name, 'Edm.Int64')),
		field('Дата', 'Edm.DateTime'),
		field('Подарок', 'Edm.Boolean'),
		field('Текст'),
	];
	for (const suffix of ['', '_RowType']) propertiesOf(`${ORDERS}_Товары${suffix}`).push(...extra);
	t.after(() => {
		for (const suffix of ['', '_RowType']) {
			propertiesOf(`${ORDERS}_Товары${suffix}`).splice(-extra.length);
		}
	});
	const empty = { Дата: '0001-01-01T00:00:00', Подарок: false, Текст: '' };
	Object.assign(table[0], Object.fromEntries(more.map((name) => [name, '0'])), empty);
	const price = { 'Товары.Номенклатура': 'SM-A155F', 'Товары.Цена': 12 };
	const lost = (names: string, columns = 'these columns') =>
		`Товары has 1 row in 1C, and the new rows would replace them all without ${names}. Nothing was saved. Fill in ${columns} too. For one that must be empty write 0 if it is a number, else null in JSON, such as {"Товары":[{"Количество":0}]}.`;
	await assert.rejects(run(mock, changing(price)), { message: lost('Количество, Сумма') });
	Object.assign(table[0], Object.fromEntries(more.map((name) => [name, '7'])));
	Object.assign(table[0], { Дата: '2026-12-26T00:00:00', Подарок: true, Текст: 'x' });
	await assert.rejects(run(mock, changing(price)), {
		message: lost('Количество, Сумма, Число а, Число б, Число в, Число г and 3 more'),
	});
	const all = { Номенклатура: 'SM-A155F', Цена: 12, Количество: 0, Сумма: null };
	const none = Object.fromEntries(extra.map(({ name }) => [name, null]));
	await run(mock, changing({}, { Товары: [{ ...all, ...none }] }));
	const [row] = rowsOf(stored(mock, ORDERS, IDS.orderPosted));
	assert.deepEqual([row.Цена, row.Количество, row.Сумма], [12, 0, 0]);
});

test('a second run of the same rows leaves what 1C filled in itself', T, async (t) => {
	const mock = await start(t, { service: 'missing' });
	const items = [
		{ sku: 'Смартфон Samsung Galaxy A15', qty: 2 },
		{ sku: 'Tricou din bumbac', qty: 1 },
	];
	const upsert = record(
		'createOrUpdate',
		INVOICES,
		form({ sourceId: 'web-1', ...ROWS }, ['sourceId']),
	);
	const made = await run(mock, upsert, { items });
	const now = () => rowsOf(stored(mock, INVOICES, String(made.Ref_Key)));
	// 1C's own code gives each row a price, and its server gives the rows in another order.
	for (const row of now()) row.Цена = 99;
	now().reverse();
	const again = await run(mock, upsert, { items });
	assert.deepEqual([again._created, again._rows], [false, { Товары: 2 }]);
	assert.deepEqual(
		now().map((row) => row.Цена),
		[99, 99],
	);
	const other = { items: [{ ...items[0], qty: 3 }, items[1]] };
	await assert.rejects(
		run(mock, upsert, other),
		/would replace them all without Цена\. Nothing was/,
	);
	assert.deepEqual(
		now().map((row) => row.Количество),
		[1, 2],
	);
});

// ---- Fields of the record ----

test('a required field whose expression gives nothing stops a new record', T, async (t) => {
	const mock = await start(t);
	const message =
		'Наименование got nothing, and 1C requires it. Check that the input has this value.';
	const client = { Description: '={{ $json.name }}', КодФискальный: '={{ $json.code }}' };
	for (const name of [undefined, null, '', '  ']) {
		await assert.rejects(run(mock, creating(client, CLIENTS), { name, code: '1' }), { message });
	}
	const upsert = record('createOrUpdate', CLIENTS, form(client, ['КодФискальный']));
	await assert.rejects(run(mock, upsert, { code: '77' }), { message });
	assert.equal(written(mock), 0);

	assert.equal((await run(mock, creating(client, CLIENTS), { name: 'N' })).Description, 'N');
	const known = String(stored(mock, CLIENTS, IDS.alfaTrade).КодФискальный);
	assert.equal((await run(mock, upsert, { code: known }))._created, false);
	assert.equal(stored(mock, CLIENTS, IDS.alfaTrade).Description, 'Alfa-Trade SRL');
	await run(mock, creating({ Description: '', КодФискальный: '5' }, CLIENTS));
	await run(mock, creating(client, CLIENTS, { Description: 'From JSON' }), { code: '6' });
	// The node dates a document itself, and says so when the builder wanted another date.
	const invoice = { Date: '={{ $json.date }}', Склад: '={{ $json.store }}' };
	await assert.rejects(run(mock, creating(invoice), { date: '2026-12-01' }), {
		message: 'Склад got nothing, and 1C requires it. Check that the input has this value.',
	});
	const dated = await run(mock, creating(invoice), { store: 'Magazinul Bălți' });
	assert.match(String(dated.Date), /^20/);
	assert.deepEqual(dated._warnings, ['Date got nothing, so it is the time of this run.']);
	// A copy already has a value.
	const copy = { startFrom: 'copy', sourceRecord: IDS.alfaTrade };
	await run(mock, { ...creating(client, CLIENTS), ...copy }, { code: '7' });
});

// ---- Which record ----

test('a Source ID with a missing part never answers with another record', T, async (t) => {
	const mock = await start(t);
	const order = (sourceId: string) => record('create', ORDERS, { sourceId, ...form({}) });
	const refuses = async (parameters: IDataObject, json: IDataObject, message: string) =>
		await assert.rejects(run(mock, parameters, json), { message });
	const gave = (part: string) =>
		`Source ID: ${part} gave nothing, so every record would get the same ID. Check that the input has this value.`;
	const has = (id: string, word: string) =>
		`Source ID: "${id}" has ${word} in place of a value, so every record would get the same ID. Check that the input has this value.`;
	for (const json of [{}, { n: null }, { n: '' }, { n: ' ' }, { number: 5 }]) {
		await refuses(order('=shop-{{ $json.n }}'), json, gave('{{ $json.n }}'));
		await refuses(
			order('=shop-{{ $json.n }}-{{ $json.id }}'),
			{ ...json, id: 1 },
			gave('{{ $json.n }}'),
		);
	}
	await refuses(order("={{ 'shop-' + $json.n }}"), {}, has('shop-undefined', 'undefined'));
	await refuses(order("={{ 'shop-' + $json.n }}"), { n: null }, has('shop-null', 'null'));
	await refuses(order("={{ 'shop-' + $json.n * 1 }}"), {}, has('shop-NaN', 'NaN'));
	const whole = has('shop-[object Object]', '[object Object]');
	await refuses(order('=shop-{{ $json.n }}'), { n: { id: 1 } }, whole);
	const { sourceId: _own, ...based } = order('');
	const from = { startFrom: 'record', sourceObject: ORDERS, sourceRecord: IDS.orderPosted };
	const inOptions = { ...based, ...from, options: { sourceId: '=part-{{ $json.n }}' } };
	await refuses(inOptions, {}, gave('{{ $json.n }}'));
	const upsert = (value: IDataObject, by: string) =>
		record('createOrUpdate', CLIENTS, form({ Description: 'N', ...value }, [by]));
	await refuses(upsert({ sourceId: '=shop-{{ $json.n }}' }, 'sourceId'), {}, gave('{{ $json.n }}'));
	await refuses(
		upsert({ КодФискальный: '=MD{{ $json.n }}' }, 'КодФискальный'),
		{},
		'КодФискальный: {{ $json.n }} gave nothing, so the node cannot tell which record is meant. Check that the input has this value. If this part may be missing, write the whole text as one {{ }}.',
	);
	const records = `=[{"object":"${CLIENTS}","sourceId":"c-{{ $json["n"] }}","data":{"Description":"N","НаименованиеПолное":"{{ $json.name }}"}}]`;
	const together = record('saveTogether', '', { records });
	await refuses(together, { name: 'N' }, gave('{{ $json["n"] }}'));
	const joined = [{ object: CLIENTS, sourceId: 'c-undefined', data: { Description: 'N' } }];
	await assert.rejects(run(mock, { ...together, records: joined }), {
		message: `Record 1: ${has('c-undefined', 'undefined')}`,
	});
	assert.equal(written(mock), 0);

	for (const [id, json] of [
		['=shop-{{ $json.n }}', { n: 1042 }],
		['=shop-{{ $json.n }}', { n: 0 }],
		["={{ $json.n + ($json.part ? '-' + $json.part : '') }}", { n: 7 }],
		['=item-{{ $json.n }}', { n: 'null-modem-cable' }],
		['=item-{{ $json.n }}', { n: 'nullable, undefinedness, NaNo' }],
	] as Array<[string, IDataObject]>) {
		assert.equal((await run(mock, order(id), json))._replayed, undefined, id);
		assert.equal((await run(mock, order(id), json))._replayed, true, id);
	}
	// What is no ID may be missing.
	await run(mock, together, { n: 9 });
});

test('a value to match on with a missing part never finds another record', T, async (t) => {
	const mock = await start(t);
	const typed = (text: string) => [
		record('createOrUpdate', CLIENTS, form({ Description: `=${text}` }, ['Description'])),
		record('createOrUpdate', CLIENTS, form({}, ['Description'], `={ "Description": "${text}" }`)),
		record('saveTogether', '', {
			records: `=[{ "object": "${CLIENTS}", "match": ["Description"], "data": { "Description": "${text}" } }]`,
		}),
	];
	// Without its other part the name is that of a client who is there.
	const name = 'Alfa-Trade SRL';
	for (const [text, part] of [
		['{{ $json.name }} {{ $json.form }}', '{{ $json.form }}'],
		['{{ $json["form"] }} {{ $json.name }}', '{{ $json["form"] }}'],
	]) {
		const message = `Description: ${part} gave nothing, so the node cannot tell which record is meant. Check that the input has this value. If this part may be missing, write the whole text as one {{ }}.`;
		for (const parameters of typed(text)) {
			for (const json of [{}, { form: '' }, { form: ' ' }, { form: null }, { form: '\u00a0' }]) {
				await assert.rejects(run(mock, parameters, { name, ...json }), { message });
			}
		}
	}
	assert.equal(written(mock), 0);

	const whole = "{{ [$json.name, $json.form].filter(Boolean).join(' ') }}";
	for (const [i, parameters] of typed(whole).entries()) {
		assert.equal((await run(mock, parameters, { name })).Ref_Key, IDS.alfaTrade);
		const made = await run(mock, parameters, { name, form: `${i}` });
		assert.notEqual(made.Ref_Key, IDS.alfaTrade);
		assert.equal((await run(mock, parameters, { name, form: `${i}` })).Ref_Key, made.Ref_Key);
	}
});

test('a Source ID on a record that somebody has deleted stops', T, async (t) => {
	const mock = await start(t);
	const order = (more: IDataObject = {}) =>
		record('create', ORDERS, { sourceId: 'shop-3001', ...form({ Комментарий: 'new' }), ...more });
	const first = await run(mock, order());
	const row = stored(mock, ORDERS, String(first.Ref_Key));
	row.DeletionMark = true;
	const name = `${String(row.Number)} (${String(row.Date).slice(0, 10)})`;
	const message = `This Source ID belongs to ${name}, which is marked for deletion in 1C. Remove the mark, or use another Source ID.`;
	const before = written(mock);
	for (const post of [false, true]) await assert.rejects(run(mock, order({ post })), { message });
	const records = [
		{ object: CLIENTS, sourceId: 'new-client', data: { Description: 'N' } },
		{ object: ORDERS, sourceId: 'shop-3001', data: {} },
	];
	await assert.rejects(run(mock, record('saveTogether', '', { records })), {
		message: `Record 2: ${message}`,
	});
	// Version 2 gives the record back as before.
	const fn = createExecuteContext({
		typeVersion: 2,
		credentials: credentialsOf(mock),
		parameters: {
			...{ resource: 'record', operation: 'create', entitySet: ORDERS, dataMode: 'json' },
			...{ idempotencyKey: 'shop-3001', data: {} },
		},
	});
	const [[{ json }]] = await oneCV2.execute.call(fn);
	assert.deepEqual([json._replayed, json.DeletionMark, written(mock)], [true, true, before]);
	row.DeletionMark = false;
	assert.equal((await run(mock, order()))._replayed, true);
});
