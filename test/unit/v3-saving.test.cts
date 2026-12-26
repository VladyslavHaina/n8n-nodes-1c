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
		message: /^Data field Date: Dates must look like .* The value is "01\.05\.2020"\.$/,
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
