import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IDataObject, INodeExecutionData, INodeProperties } from 'n8n-workflow';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { uuidFromKey } from '../../nodes/shared/uuid';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import { CREDIT_DAYS, EMAIL } from '../mock/extension-describe.cjs';
import type { ExtensionLog, ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { COMMAND, SCAN_ID, startMockExtension } from '../mock/extension-server.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 60_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const SALES = 'AccumulationRegister_Продажи';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const BARCODES = 'InformationRegister_Штрихкоды';
const INVOICES = 'Document_СчетНаОплатуПокупателю';
const LINK = 'https://1c.example/ut#e1cib/data/';

async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

interface Call extends ExecuteContextOptions {
	version?: 2 | 3;
	access?: string;
}

function context(
	mock: MockExtension,
	parameters: IDataObject,
	{ version = 3, access = 'readWrite', ...options }: Call = {},
): FakeExecuteContext {
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access,
	};
	return createExecuteContext({
		parameters,
		typeVersion: version,
		credentials: { oneCODataApi },
		...options,
	});
}

async function items(fn: FakeExecuteContext): Promise<INodeExecutionData[]> {
	const node = fn.getNode().typeVersion === 3 ? oneCV3 : oneCV2;
	return (await node.execute.call(fn))[0];
}

async function run(mock: MockExtension, parameters: IDataObject, call: Call = {}) {
	return (await items(context(mock, parameters, call))).map(({ json }) => json);
}

async function failure(mock: MockExtension, parameters: IDataObject, call: Call = {}) {
	const error: unknown = await run(mock, parameters, call).then(
		(output) => assert.fail(`the node did not fail: ${JSON.stringify(output)}`),
		(reason: unknown) => reason,
	);
	return error as Error & { description?: string };
}

/** A picker of n8n. */
const pick = (value: string) => ({ __rl: true, mode: 'list', value });
const filters = (...rows: Array<[string, string, unknown]>) => ({
	filters: {
		conditions: rows.map(([field, operator, value]) => ({ field: pick(field), operator, value })),
	} as IDataObject,
});
const sort = (field: string, direction: string) => ({
	sort: { rules: [{ field: pick(field), direction }] },
});
const fields = (value: IDataObject, matchingColumns: string[] = []) => ({
	columns: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] } as IDataObject,
});
const record = (operation: string, object: string, more: IDataObject = {}): IDataObject => ({
	resource: 'record',
	operation,
	object: pick(object),
	...more,
});
const register = (operation: string, name: string, more: IDataObject = {}): IDataObject => ({
	resource: 'register',
	operation,
	register: pick(name),
	...more,
});
const system = (operation: string, more: IDataObject = {}) => ({
	resource: 'system',
	operation,
	...more,
});

const bodyOf = (entry: ExtensionLog) => JSON.parse(entry.body.toString('utf8')) as IDataObject;
const calls = (mock: MockExtension, action: string) =>
	mock.log.filter((entry) => entry.action === action);
const sentItems = (mock: MockExtension) =>
	calls(mock, 'batch').flatMap((entry) => bodyOf(entry).items as IDataObject[]);
/** The parameters of the last request to OData. */
const asked = (mock: MockExtension) => Object.fromEntries(mock.odata.log.slice(-1)[0].params);
const written = (mock: MockExtension) =>
	mock.odata.log
		.filter(({ method }) => method !== 'GET')
		.map(({ method, path }) => `${method} ${decodeURIComponent(path).split('/').slice(-1)[0]}`);

// ---- What versions 1 and 2 do, version 3 does too ----

const RAW = { simplify: false };
const old = (resource: string, operation: string, more: IDataObject = {}) => ({
	resource,
	operation,
	...more,
	options: { names: false, ...(more.options as IDataObject) },
});
const stockRow = { Штрихкод: '4840001', Номенклатура_Key: IDS.samsung };
const DATA = { Description: 'Client nou', КодФискальный: '1' };

/** By operation of versions 1 and 2: its parameters, and those of version 3 that give the same data. */
const SAME: Record<string, [IDataObject, IDataObject]> = {
	'record.get': [
		{ entitySet: ORDERS, key: IDS.orderPosted },
		record('get', ORDERS, { record: pick(IDS.orderPosted), ...RAW }),
	],
	'record.getMany': [
		{
			entitySet: ITEMS,
			orderBy: { rules: [{ field: 'Code', direction: 'desc' }] },
			limit: 3,
			options: { includeDeleted: true },
		},
		record('getMany', ITEMS, {
			...RAW,
			...sort('Code', 'desc'),
			limit: 3,
			options: { includeDeleted: true, includeFolders: true },
		}),
	],
	'record.search': [
		{ entitySet: ITEMS, searchText: 'masina bosch', limit: 5 },
		record('getMany', ITEMS, { ...RAW, searchText: 'masina bosch', limit: 5 }),
	],
	'record.create': [
		{ entitySet: CLIENTS, idempotencyKey: 'shop-1', dataMode: 'json', data: DATA },
		record('create', CLIENTS, { sourceId: 'shop-1', ...fields(DATA) }),
	],
	'record.update': [
		{ entitySet: CLIENTS, key: IDS.alfaTrade, dataMode: 'json', data: { КодФискальный: '2' } },
		record('update', CLIENTS, { record: 'Alfa-Trade SRL', ...fields({ КодФискальный: '2' }) }),
	],
	'record.post': [
		{ entitySet: ORDERS, key: IDS.orderDraft },
		record('changeState', ORDERS, { record: IDS.orderDraft, state: 'posted' }),
	],
	'record.unpost': [
		{ entitySet: ORDERS, key: IDS.orderPosted },
		record('changeState', ORDERS, { record: IDS.orderPosted, state: 'unposted' }),
	],
	'record.setDeletionMark': [
		{ entitySet: CLIENTS, key: IDS.alfaTrade, options: { mark: true } },
		record('changeState', CLIENTS, { record: IDS.alfaTrade, state: 'marked' }),
	],
	'record.saveTogether': [
		{ records: [{ object: CLIENTS, sourceId: 's-1', data: DATA }] },
		record('saveTogether', '', { records: [{ object: CLIENTS, sourceId: 's-1', data: DATA }] }),
	],
	'register.balance': [
		{ register: STOCK, period: '2026-11-20', dimensions: ['Номенклатура'] },
		register('getRows', STOCK, {
			...RAW,
			period: 'custom',
			end: '2026-11-20',
			dimensions: ['Номенклатура'],
		}),
	],
	'register.turnovers': [
		{ register: SALES, startPeriod: '2026-01-01', endPeriod: '2026-12-31' },
		register('getRows', SALES, {
			...RAW,
			period: 'custom',
			start: '2026-01-01',
			end: '2026-12-31',
		}),
	],
	'register.balanceAndTurnovers': [
		{ register: STOCK, startPeriod: '2026-01-01', endPeriod: '2026-12-31' },
		register('getRows', STOCK, {
			...RAW,
			view: 'balanceAndTurnovers',
			period: 'custom',
			start: '2026-01-01',
			end: '2026-12-31',
		}),
	],
	'register.sliceLast': [
		{
			register: PRICES,
			conditions: {
				conditions: [{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung }],
			},
		},
		register('getRows', PRICES, { ...RAW, ...filters(['Номенклатура', 'eq', 'SM-A155F']) }),
	],
	'register.sliceFirst': [
		{ register: PRICES, period: '2026-01-01' },
		register('getRows', PRICES, {
			...RAW,
			view: 'sliceFirst',
			period: 'custom',
			start: '2026-01-01',
		}),
	],
	'register.getRecords': [
		{ register: STOCK, limit: 4 },
		register('getRows', STOCK, { ...RAW, view: 'records', limit: 4 }),
	],
	'register.saveRow': [
		{ register: BARCODES, row: stockRow },
		register('saveRow', BARCODES, {
			rowColumns: { value: { Штрихкод: '4840001', Номенклатура: 'SM-A155F' } },
		}),
	],
	'register.deleteRow': [
		{ register: BARCODES, row: stockRow },
		register('deleteRow', BARCODES, { rowKeys: { value: stockRow } }),
	],
	'query.run': [
		{
			queryText: 'ВЫБРАТЬ &Код КАК N',
			queryParameters: { parameters: [{ name: 'Код', type: 'text', value: '1' }] },
		},
		system('runQuery', {
			queryText: 'ВЫБРАТЬ &Код КАК N',
			parameters: { parameters: [{ name: 'Код', value: '1' }] },
		}),
	],
	'report.run': [
		{
			report: 'ОстаткиТоваров',
			reportVariant: 'ПоСкладам',
			reportStart: '2026-12-01',
			reportEnd: '2026-12-31',
			reportParameters: { parameters: [{ name: 'Валюта', value: IDS.mdl }] },
			reportFilters: {
				conditions: [{ field: 'Номенклатура.Артикул', operator: 'contains', value: 'SM-' }],
			},
		},
		{
			resource: 'report',
			operation: 'run',
			report: pick('ОстаткиТоваров'),
			settings: 'ПоСкладам',
			period: 'custom',
			start: '2026-12-01',
			end: '2026-12-31',
			...filters(['Валюта', 'eq', IDS.mdl], ['Номенклатура.Артикул', 'contains', 'SM-']),
		},
	],
	'report.describe': [
		{ report: 'ОстаткиТоваров' },
		system('describe', { object: pick('Report_ОстаткиТоваров') }),
	],
	'printForm.print': [
		{
			entitySet: ORDERS,
			printKeys: IDS.orderPosted,
			printForm: 'СчетНаОплату',
			printFormat: 'pdf',
		},
		record('print', ORDERS, { record: IDS.orderPosted, printForm: 'СчетНаОплату', format: 'pdf' }),
	],
	'file.download': [
		{ fileObject: 'Catalog_ЗаказКлиентаПрисоединенныеФайлы', fileKey: SCAN_ID },
		{
			resource: 'file',
			operation: 'download',
			file: `Catalog_ЗаказКлиентаПрисоединенныеФайлы/${SCAN_ID}`,
		},
	],
	'httpService.call': [
		{ method: 'GET', path: 'n8n-polidataverse/v1/reports' },
		system('callHttpService', { path: 'n8n-polidataverse/v1/reports' }),
	],
};

/** Operations whose data stands in another place of version 3, each with a test of its own. */
const ELSEWHERE = [
	'file.getMany',
	'file.upload',
	'metadata.checkConnection',
	'metadata.describeEntitySet',
	'metadata.listEntitySets',
	'printForm.getMany',
	'product.checkAvailability',
	'report.getMany',
];

test('every operation of versions 1 and 2 is in the list of what version 3 does', () => {
	const all = oneCV2.description.properties
		.filter(({ name }) => name === 'operation')
		.flatMap((property: INodeProperties) =>
			(property.options ?? []).map(
				(option) =>
					`${String(property.displayOptions?.show?.resource?.[0])}.${String((option as { value?: unknown }).value)}`,
			),
		);
	assert.deepEqual(all.sort(), [...Object.keys(SAME), ...ELSEWHERE].sort());
});

// The clock stands in a sentence of Check Connection too.
const CHANGING = /"(?:DataVersion|time)":"[^"]*",?|it is [\dT:-]+/g;

for (const [name, [before, now]] of Object.entries(SAME)) {
	test(`${name} gives the same data in version 3`, T, async (t) => {
		const [resource, operation] = name.split('.');
		const table = { columns: ['N', 'Склад_Name'], rows: [[1, 'Bălți']] };
		const answer = async (parameters: IDataObject, version: 2 | 3) => {
			// A 1C of its own for each, because most of them change it.
			const mock = await start(t, { table });
			const output = await items(context(mock, parameters, { version }));
			return output.map(({ json, binary }) => [
				JSON.stringify(json).replace(CHANGING, ''),
				binary?.data.data,
			]);
		};
		const given = await answer(old(resource, operation, before), 2);
		assert.ok(given.length > 0, 'version 2 gives nothing to compare');
		const got = await answer(now, 3);
		// Create and Update leave out what is empty.
		if (['record.create', 'record.update'].includes(name)) {
			const plain = JSON.parse(String(given[0][0])) as IDataObject;
			const short = JSON.parse(String(got[0][0])) as IDataObject;
			assert.ok(Object.keys(short).length > 3);
			for (const [key, value] of Object.entries(short)) assert.deepEqual(value, plain[key], key);
		} else assert.deepEqual(got, given);
	});
}

test('Describe lists objects and reports, and gives one with its forms and views', T, async (t) => {
	const mock = await start(t);
	const all = await run(mock, system('describe'));
	const of = (name: string) => all.find((json) => json.name === name);
	assert.deepEqual(of(ORDERS), {
		name: ORDERS,
		title: 'Заказ клиента',
		kind: 'document',
		published: true,
		create: true,
		update: true,
	});
	assert.equal(of(INVOICES)?.published, false);
	assert.deepEqual(of('Report_ОстаткиТоваров'), {
		name: 'Report_ОстаткиТоваров',
		title: 'Stocuri: «Остатки товаров»',
		kind: 'report',
	});
	assert.equal(of(`${ORDERS}_Товары`), undefined);
	const [order] = await run(mock, system('describe', { object: pick(ORDERS) }));
	assert.deepEqual([order.title, (order.printForms as unknown[]).length], ['Заказ клиента', 3]);
	const client = (order.fields as IDataObject[]).find(({ name }) => name === 'Контрагент');
	assert.deepEqual([client?.label, client?.kinds, client?.required], ['Клиент', [CLIENTS], true]);
	const [stock] = await run(mock, system('describe', { object: STOCK }));
	assert.deepEqual(stock.views, ['balance', 'turnovers', 'balanceAndTurnovers', 'records']);
	const [invoice] = await run(mock, system('describe', { object: INVOICES }));
	assert.deepEqual([invoice.published, invoice.title], [false, 'Счет на оплату покупателю']);
	assert.match(
		(await failure(mock, system('describe', { object: 'Catalog_X' }))).message,
		/not in the 1C/,
	);

	// Without the extension $metadata alone answers, and without a web server the extension alone.
	const poor = await start(t, { service: 'missing' });
	const names = (await run(poor, system('describe'))).map(({ name }) => name);
	assert.ok(names.includes(ORDERS) && !names.includes(INVOICES));
	const closed = await start(t);
	closed.odata.set({ failNext: { status: 404, times: 99 } });
	const [found] = await run(closed, system('describe', { object: CLIENTS }));
	assert.equal(found.title, 'Контрагенты');
	assert.ok((await run(closed, system('describe'))).length > 10);
});

test(
	'files are listed with the value that Download takes, and found by the number of the record',
	T,
	async (t) => {
		const mock = await start(t);
		const order = { object: pick(ORDERS), record: pick('ЗК00-000002') };
		const list = { resource: 'file', operation: 'getMany', ...order };
		const [file] = await run(mock, list);
		assert.equal(file.file, `Catalog_ЗаказКлиентаПрисоединенныеФайлы/${SCAN_ID}`);
		const binary = {
			data: { data: Buffer.from('scan').toString('base64'), mimeType: 'text/plain' },
		};
		const [added] = await run(
			mock,
			{
				resource: 'file',
				operation: 'upload',
				...order,
				binaryPropertyName: 'data',
				options: { fileName: 'act.txt' },
			},
			{ items: [{ json: {}, binary }] },
		);
		assert.deepEqual([added.name, added.result], ['act.txt', 'created']);
		assert.equal(mock.files[1].owner, `${ORDERS}/${IDS.orderPosted}`);
		// OData is not needed for it.
		assert.equal(mock.odata.log.length, 0);
		const wrong = { resource: 'file', operation: 'download', file: 'act.txt' };
		assert.match((await failure(mock, wrong)).message, /^File must be the value "file"/);
		const older = await start(t, { version: '1.1.0' });
		assert.match(
			(await failure(older, list)).message,
			/^This needs version 1\.2\.0 of the 1C extension, and 1C has 1\.1\.0\. Update it: https/,
		);
		const byKey = { ...list, record: pick(IDS.orderPosted) };
		assert.equal((await run(older, byKey)).length, 1);
		// Whoever has just updated the extension need not wait.
		older.set({ version: '1.2.0' });
		assert.equal((await run(older, list)).length, 1);
	},
);

test(
	'Print sends a link as its key, a name as it is, and language and stamp only when set',
	T,
	async (t) => {
		const mock = await start(t);
		const form = { printForm: 'СчетНаОплату', format: 'pdf' };
		const link = `${LINK}Документ.ЗаказКлиента?ref=80c400155d0a0b0011ef1c4a00000902`;
		await run(mock, record('print', ORDERS, { ...form, record: pick(link) }));
		const plain = { type: ORDERS, form: 'СчетНаОплату', ids: [IDS.orderPosted], format: 'pdf' };
		assert.deepEqual(bodyOf(calls(mock, 'print')[0]), plain);
		const options = { language: 'ro', stamp: true, moreRecords: `ЗК00-000001, ${IDS.orderPosted}` };
		await run(mock, record('print', ORDERS, { ...form, record: IDS.orderDraft, options }));
		assert.deepEqual(bodyOf(calls(mock, 'print')[1]), {
			...plain,
			ids: [IDS.orderDraft, 'ЗК00-000001', IDS.orderPosted],
			language: 'ro',
			stamp: true,
		});
		const other = record('print', CLIENTS, { ...form, record: link });
		assert.match(
			(await failure(mock, other)).message,
			/record of Document_ЗаказКлиента, and Catalog/,
		);
		const older = await start(t, { version: '1.1.0' });
		const stamped = record('print', ORDERS, {
			...form,
			record: IDS.orderDraft,
			options: { stamp: true },
		});
		assert.match((await failure(older, stamped)).message, /^This needs version 1\.2\.0/);
		assert.equal(calls(older, 'print').length, 0);
	},
);

// ---- Reading ----

test('Get simplifies, and finds the record by number, name or link', T, async (t) => {
	const mock = await start(t);
	const [order] = await run(mock, record('get', ORDERS, { record: pick('ЗК00-000002') }));
	assert.equal(order.Контрагент_Name, 'ÎI Popescu Ion');
	assert.deepEqual(
		['DataVersion', 'ДокументОснование_Type', 'Комментарий'].filter((name) => name in order),
		[],
	);
	const [line] = order.Товары as IDataObject[];
	assert.deepEqual(
		[line.Номенклатура_Name, 'LineNumber' in line, 'Ref_Key' in line],
		['Mașină de spălat Bosch Serie 4', false, false],
	);
	const chosen = { fields: ['Контрагент', 'Number'] };
	const [short] = await run(
		mock,
		record('get', ORDERS, { record: IDS.orderPosted, options: chosen }),
	);
	assert.deepEqual(Object.keys(short).sort(), [
		'Number',
		'Ref_Key',
		'Контрагент_Key',
		'Контрагент_Name',
	]);
	const withTable = { ...chosen, tables: ['Товары'] };
	const [both] = await run(
		mock,
		record('get', ORDERS, { record: IDS.orderPosted, options: withTable }),
	);
	assert.equal((both.Товары as unknown[]).length, 1);
	assert.match(
		(await failure(mock, record('get', ORDERS, { record: pick('') }))).message,
		/^Record is empty/,
	);
	assert.equal(
		(await failure(mock, record('get', '', { record: 'x' }))).message,
		'Choose the object.',
	);
});

test('Get Many gives documents newest first, without marked ones and folders', T, async (t) => {
	const mock = await start(t);
	const numbers = async (more: IDataObject) =>
		(await run(mock, record('getMany', ORDERS, more))).map(({ Number: number }) => number);
	assert.deepEqual(await numbers({}), ['ЗК00-000002', 'ЗК00-000001']);
	const marked = { options: { includeDeleted: true } };
	assert.deepEqual((await numbers(marked))[0], 'ЗК00-000003');
	assert.deepEqual(await numbers(sort('Number', 'asc')), ['ЗК00-000001', 'ЗК00-000002']);
	assert.deepEqual(await numbers({ searchText: '000001', limit: 5 }), ['ЗК00-000001']);
	assert.deepEqual(
		await numbers(filters(['Контрагент', 'eq', 'Alfa-Trade SRL'], ['Date', 'ge', '2026-11-20'])),
		['ЗК00-000001'],
	);
	const [item] = await run(mock, record('getMany', ITEMS, { searchText: 'wan28263' }));
	assert.equal(item.Ref_Key, IDS.bosch);
	assert.equal(
		(await run(mock, record('getMany', ITEMS))).some(({ IsFolder }) => IsFolder),
		false,
	);
	const tables = { limit: 1, options: { tables: ['*'] } };
	assert.ok('Товары' in (await run(mock, record('getMany', ORDERS, tables)))[0]);
	const unset = await failure(mock, record('getMany', ORDERS, filters(['', 'eq', 'x'])));
	assert.equal(unset.message, 'Choose a field in each filter.');
});

/** The day of an order as a builder types it, and as {{ $today }} gives it in the zone of the workflow. */
const midnight = { toISO: () => '2026-11-21T00:00:00.000-05:00' } as unknown as string;
const DAYS = ['2026-11-21', midnight, '2026-11-21T00:00:00.000-05:00'];
const FROM = "datetime'2026-11-21T00:00:00'";
const TO = "datetime'2026-11-21T23:59:59'";

test('a day without a time is the whole day in Filters, for each operator', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[string, string, string[]]> = [
		['eq', `Date ge ${FROM} and Date le ${TO}`, ['2']],
		['ne', `Date lt ${FROM} or Date gt ${TO}`, ['3', '1']],
		['le', `Date le ${TO}`, ['2', '1']],
		['gt', `Date gt ${TO}`, ['3']],
		['lt', `Date lt ${FROM}`, ['1']],
		['ge', `Date ge ${FROM}`, ['3', '2']],
	];
	for (const [operator, filter, expected] of cases) {
		for (const day of DAYS) {
			const more = { ...filters(['Date', operator, day]), options: { includeDeleted: true } };
			const rows = await run(mock, record('getMany', ORDERS, more));
			const label = `${operator} ${String(day)}`;
			assert.equal(asked(mock).$filter, `((${filter}))`, label);
			assert.deepEqual(
				rows.map(({ Number: number }) => String(number).slice(-1)),
				expected,
				label,
			);
		}
	}
	// A moment stays a moment, also midnight when it is typed.
	for (const moment of ['2026-11-21T00:00:00', '2026-11-21T14:30']) {
		await run(mock, record('getMany', ORDERS, filters(['Date', 'le', moment])));
		assert.match(String(asked(mock).$filter), new RegExp(`Date le datetime'${moment}`));
	}
	// Both conditions of a day stay together beside another one.
	const any = { ...filters(['Date', 'eq', DAYS[0]], ['Number', 'eq', 'x']) };
	await run(mock, record('getMany', ORDERS, { ...any, options: { combine: 'or' } }));
	assert.ok(asked(mock).$filter.includes(`(Date ge ${FROM} and Date le ${TO}) or (Number eq 'x')`));
	// Versions 1 and 2 mean midnight, as before.
	const older = { conditions: [{ field: 'Date', operator: 'eq', value: '2026-11-21' }] };
	const version2 = { resource: 'record', operation: 'getMany', entitySet: ORDERS, filters: older };
	assert.deepEqual(await run(mock, version2, { version: 2 }), []);
	assert.ok(asked(mock).$filter.startsWith(`((Date eq ${FROM}))`));
});

test('a day is whole in Get Rows and beside a condition on table rows too', T, async (t) => {
	const mock = await start(t, { table: { columns: ['Ref_Key'], rows: [] } });
	const rows = { ...filters(['Period', 'eq', midnight]), view: 'records' };
	await run(mock, register('getRows', STOCK, rows));
	assert.equal(asked(mock).$filter, `((Period ge ${FROM} and Period le ${TO}))`);
	const day = { name: 'P1', type: 'date', value: '2026-11-21T00:00:00' };
	const last = { ...day, value: '2026-11-21T23:59:59' };
	for (const [operator, text, parameters] of [
		['eq', '(T.Date BETWEEN &P1 AND &P2)', [day, { ...last, name: 'P2' }]],
		['ne', 'NOT (T.Date BETWEEN &P1 AND &P2)', [day, { ...last, name: 'P2' }]],
		['le', 'T.Date <= &P1', [last]],
		['gt', 'T.Date > &P1', [last]],
		['lt', 'T.Date < &P1', [day]],
		['ge', 'T.Date >= &P1', [day]],
	] as const) {
		for (const value of DAYS) {
			const more = filters(['Товары.Количество', 'gt', 0], ['Date', operator, value]);
			await run(mock, record('getMany', ORDERS, more));
			const query = bodyOf(calls(mock, 'query').slice(-1)[0]);
			assert.ok(String(query.text).includes(`(${text} AND T.Ref IN`), String(query.text));
			assert.deepEqual((query.parameters as unknown[]).slice(1), parameters);
		}
	}
});

test('Create or Update matches a date as it is, not by its day', T, async (t) => {
	const mock = await start(t);
	const more = fields({ Date: '2026-11-21', Комментарий: 'x' }, ['Date']);
	await run(mock, record('createOrUpdate', ORDERS, more));
	const [lookup] = mock.odata.log.filter(({ path }) => path.endsWith(`/${ORDERS}`));
	assert.equal(Object.fromEntries(lookup.params).$filter, `(Date eq ${FROM})`);
});

test(
	'a condition on table rows goes through one query, and the records come in its order',
	T,
	async (t) => {
		const table = { columns: ['Ref_Key'], rows: [[IDS.orderPosted], [IDS.orderDraft]] };
		const mock = await start(t, { table });
		const parameters = record('getMany', ORDERS, {
			...filters(['Товары.Количество', 'gt', 0]),
			searchText: 'ЗК00',
			limit: 2,
		});
		assert.deepEqual(
			(await run(mock, parameters)).map(({ Ref_Key }) => Ref_Key),
			[IDS.orderPosted, IDS.orderDraft],
		);
		const [{ text, limit }] = calls(mock, 'query').map(bodyOf);
		assert.match(
			String(text),
			/R\.Количество > &P0.*T\.Number LIKE.*ORDER BY T\.Date DESC, T\.Ref$/s,
		);
		assert.equal(limit, 2);
		const raw = { ...parameters, options: { rawFilter: 'Posted eq true' } };
		assert.match((await failure(mock, raw)).message, /^A Raw Filter does not work together/);
		await run(mock, { ...parameters, returnAll: true });
		assert.equal(bodyOf(calls(mock, 'query')[1]).limit, 1000);
	},
);

const NO_RIGHT = {
	status: 401,
	body: { 'odata.error': { code: '20', message: { lang: 'ru', value: 'Нет прав' } } },
};

test('a user who may see only some records gets those, with a word about it', T, async (t) => {
	const mock = await start(t);
	const list = record('getMany', CLIENTS, { limit: 2 });
	await run(mock, list);
	mock.odata.set({ failNext: NO_RIGHT });
	const [first, second] = await run(mock, list);
	assert.deepEqual(first._warnings, ['1C shows this user only some of the records.']);
	assert.equal(second._warnings, undefined);
	mock.odata.set({ failNext: { ...NO_RIGHT, times: 2 } });
	assert.equal((await failure(mock, list)).message, 'The 1C user has no right to this data.');
	mock.odata.set({ failNext: NO_RIGHT });
	const none = { ...list, ...filters(['Code', 'eq', 'none']) };
	assert.equal(
		(await failure(mock, none)).message,
		'This 1C user may see none of the matching records.',
	);
	mock.odata.set({ failNext: NO_RIGHT });
	const [row] = await run(mock, register('getRows', STOCK));
	assert.ok('_warnings' in row);
});

test(
	'an AI agent gets the fields that are typed in the node, a link with its name',
	T,
	async (t) => {
		const mock = await start(t);
		const tool = { nodeType: 'oneCTool' as const };
		const fromAi = "={{ $fromAI('order') }}";
		const get = record('get', ORDERS, { options: { fields: ['Number', 'Контрагент'] } });
		const parameters = { ...get, record: pick('ЗК00-000002') };
		const rawParameters = { ...get, record: { ...pick(fromAi), mode: 'key' } };
		assert.deepEqual(await run(mock, parameters, { ...tool, rawParameters }), [
			{
				Ref_Key: IDS.orderPosted,
				Number: 'ЗК00-000002',
				Контрагент_Key: IDS.popescu,
				Контрагент_Name: 'ÎI Popescu Ion',
			},
		]);
		const rows = register('getRows', STOCK, { dimensions: ['Номенклатура'] });
		const [refused] = await run(mock, rows, tool);
		assert.equal(refused.message, 'Choose the fields the AI may see.');
		const [closed] = await run(mock, system('describe'), tool);
		assert.equal(closed.error, 'TOOL_REFUSED');
	},
);

// ---- Registers ----

test(
	'Get Rows takes the balance by itself, sorts it, and keeps the last second of a day',
	T,
	async (t) => {
		const mock = await start(t);
		const list = register('getRows', STOCK, {
			dimensions: ['Номенклатура'],
			period: 'custom',
			end: '2026-10-31',
			...sort('ВНаличииBalance', 'desc'),
			limit: 2,
		});
		const rows = await run(mock, list);
		assert.deepEqual(
			rows.map((row) => row.Номенклатура_Name),
			['Încălțăminte sport Adidas Runfalcon', 'Смартфон Samsung Galaxy A15'],
		);
		const query = asked(mock);
		assert.equal(query.Period, "datetime'2026-11-01T00:00:00'");
		assert.equal(query.$orderby, 'ВНаличииBalance desc');
		const sales = await run(mock, register('getRows', SALES, { limit: 1 }));
		assert.ok('КоличествоTurnover' in sales[0]);
		assert.equal(asked(mock).StartPeriod, "datetime'0001-01-01T00:00:00'");
		assert.ok('Цена' in (await run(mock, register('getRows', PRICES)))[0]);
		assert.ok('Штрихкод' in (await run(mock, register('getRows', BARCODES)))[0]);
	},
);

test('All Rows are limited by the period, and account codes stand on either side', T, async (t) => {
	const mock = await start(t);
	const october = { period: 'custom', start: '2026-10-01', end: '2026-10-31' };
	const rows = await run(mock, register('getRows', STOCK, { view: 'records', ...october }));
	assert.equal(rows.length, 10);
	assert.ok(rows.every(({ Period }) => String(Period).startsWith('2026-10')));
	const undated = register('getRows', BARCODES, { view: 'records', ...october });
	assert.match((await failure(mock, undated)).message, /have no date in 1C/);
	const codes = { options: { accountCodes: '216, 217' } };
	const ACCOUNTS = 'AccountingRegister_Хозрасчетный';
	await failure(mock, register('getRows', ACCOUNTS, { view: 'records', ...codes }));
	assert.equal(
		asked(mock).$filter,
		"((startswith(AccountDr/Code, '216') or startswith(AccountCr/Code, '216') or startswith(AccountDr/Code, '217') or startswith(AccountCr/Code, '217')))",
	);
	const other = register('getRows', STOCK, { view: 'records', ...codes });
	assert.match((await failure(mock, other)).message, /only for accounting registers/);
	// 1C takes a condition on the account of a total only in its own place.
	const onAccount = filters(
		['Account', 'eq', '216'],
		['BalancedAccount', 'ne', IDS.accounts['217']],
	);
	const turnovers = register('getRows', ACCOUNTS, { view: 'turnovers', ...onAccount });
	await run(mock, turnovers).catch(() => undefined);
	const query = asked(mock);
	assert.equal(query.AccountCondition, `(Account_Key eq guid'${IDS.accounts['216']}')`);
	assert.equal(query.Condition, `(BalancedAccount_Key ne guid'${IDS.accounts['217']}')`);
});

test(
	'Entries are sorted by $orderby, newest first, and limited by period and account',
	T,
	async (t) => {
		const mock = await start(t);
		const ACCOUNTS = 'AccountingRegister_Хозрасчетный';
		const entries = {
			name: 'RecordsWithExtDimensions',
			binding: ACCOUNTS,
			returnType: `${ACCOUNTS}_RecordType`,
			params: ['Condition', 'EndPeriod', 'Order', 'StartPeriod', 'Top'].map((name) => ({
				name,
				type: 'Edm.String',
			})),
			sideEffecting: false,
		};
		const model = { ...MODEL, functions: [...MODEL.functions, entries] };
		mock.odata.set({ failNext: { status: 200, body: edmx(model) } });
		const [about] = await run(mock, system('describe', { object: ACCOUNTS }));
		assert.ok((about.views as string[]).includes('entries'));
		const ask = async (more: IDataObject) => {
			const value = [{ Сумма: 5, Содержание: '', Recorder: 'x', Recorder_Type: 'y' }];
			mock.odata.set({ failNext: { status: 200, body: { value } } });
			const rows = await run(mock, register('getRows', ACCOUNTS, { view: 'entries', ...more }));
			assert.deepEqual(rows, [{ Сумма: 5, Recorder: 'x' }]);
			assert.match(mock.odata.log.slice(-1)[0].path, /RecordsWithExtDimensions$/);
			return asked(mock);
		};
		const plain = await ask({ limit: 3 });
		assert.equal(plain.$orderby, 'Period desc,Recorder asc,LineNumber asc');
		assert.deepEqual([plain.$top, plain.StartPeriod, plain.Top], ['4', undefined, undefined]);
		const own = await ask({
			period: 'custom',
			start: '2026-12-01',
			options: { accountCodes: '216' },
			...filters(['Сумма', 'gt', 1]),
			...sort('AccountDr.Code', 'asc'),
		});
		assert.equal(own.$orderby, 'AccountDr/Code asc');
		assert.equal(own.StartPeriod, "datetime'2026-12-01T00:00:00'");
		assert.equal(
			own.Condition,
			"((Сумма gt 1)) and ((startswith(AccountDr/Code, '216') or startswith(AccountCr/Code, '216')))",
		);
	},
);

// ---- Create ----

const LINES = {
	'Товары.Номенклатура': ['SM-A155F', 'WAN28263BY'],
	'Товары.Количество': [2, 1],
	'Товары.Цена': 10,
};

test('Create makes one order with its rows, once for one Source ID', T, async (t) => {
	const mock = await start(t);
	const order = record('create', ORDERS, {
		sourceId: 'shop-1042',
		post: true,
		...fields({ Контрагент: 'Alfa-Trade SRL', ДокументОснование: 'ЗК00-000001', ...LINES }),
	});
	const [made] = await run(mock, order);
	assert.equal(made.Ref_Key, uuidFromKey(`${ORDERS}\nshop-1042`));
	assert.deepEqual([made.Posted, made._rows], [true, { Товары: 2 }]);
	const row = mock.odata.state.rows.get(ORDERS)?.find((one) => one.Ref_Key === made.Ref_Key);
	assert.deepEqual(
		(row?.Товары as IDataObject[]).map((line) => [
			line.Номенклатура_Key,
			line.Количество,
			line.Цена,
		]),
		[
			[IDS.samsung, 2, 10],
			[IDS.bosch, 1, 10],
		],
	);
	// A link of several kinds gets its kind.
	assert.deepEqual(
		[row?.ДокументОснование, row?.ДокументОснование_Type],
		[IDS.orderDraft, `StandardODATA.${ORDERS}`],
	);
	const [again] = await run(mock, order);
	assert.deepEqual([again.Ref_Key, again._replayed, again._rows], [made.Ref_Key, true, undefined]);
	assert.match(
		(await failure(mock, record('create', ORDERS, fields({})))).message,
		/^Enter a Source ID: the number/,
	);
	// The value of a list by its title, in any letter case.
	const service = { Description: 'Montaj', ВидНоменклатуры: 'услуга' };
	const [item] = await run(mock, record('create', ITEMS, { sourceId: 'i-1', ...fields(service) }));
	assert.equal(item.ВидНоменклатуры, 'Услуга');
	assert.deepEqual(calls(mock, 'batch'), []);
});

test(
	'two items with one Source ID and different data stop before anything is saved',
	T,
	async (t) => {
		const mock = await start(t);
		const order = record('create', ORDERS, { sourceId: 'shop-1', ...fields({}) });
		const each = (...quantities: number[]) => ({
			items: quantities.map(() => ({ json: {} })),
			itemParameters: quantities.map((n) => fields({ 'Товары.Количество': n })),
		});
		assert.equal(
			(await failure(mock, order, each(1, 2, 3))).message,
			'Items 1 and 2 have the same Source ID and different data. One order is one item: drag its rows from the list without Split Out, or join the items with the Aggregate node.',
		);
		assert.deepEqual(written(mock), []);
		const [first, second] = await run(mock, order, each(1, 1));
		assert.deepEqual([first._replayed, second._replayed], [undefined, true]);
		// The rows of the first item would be replaced by those of the last.
		const upsert = record('createOrUpdate', ORDERS, {});
		const row = (n: number) => fields({ Number: 'W-1', 'Товары.Количество': n }, ['Number']);
		const rows = { items: [{ json: {} }, { json: {} }], itemParameters: [row(1), row(2)] };
		assert.match(
			(await failure(mock, upsert, rows)).message,
			/^Items 1 and 2 have the same values to match on and different rows\. One order is one item/,
		);
	},
);

test(
	'Create from another record or a copy goes through the extension, once for one source',
	T,
	async (t) => {
		const mock = await start(t);
		const from = { startFrom: 'record', sourceObject: pick(ORDERS), sourceRecord: 'ЗК00-000002' };
		const parameters = record('create', ORDERS, { ...from, ...fields({ Комментарий: 'new' }) });
		const [made] = await run(mock, parameters);
		const key = uuidFromKey(`${ORDERS}\nfrom\n${ORDERS}\n${IDS.orderPosted}`);
		assert.equal(made.Ref_Key, key);
		const [item] = sentItems(mock);
		assert.deepEqual(
			[item.mode, item.id, item.basedOn, (item.data as IDataObject).Комментарий],
			['create', key, { type: ORDERS, id: IDS.orderPosted }, 'new'],
		);
		const options = { sourceId: 'part-2' };
		await run(mock, { ...parameters, options });
		assert.equal(sentItems(mock)[1].id, uuidFromKey(`${ORDERS}\npart-2`));
		const copy = { startFrom: 'copy', sourceRecord: IDS.orderDraft, sourceId: 'copy-1' };
		await run(mock, record('create', ORDERS, { ...copy, ...fields({}) }));
		assert.equal(sentItems(mock)[2].copyOf, IDS.orderDraft);
		const added = {
			[`added:${EMAIL}`]: 'info@example.com',
			[`added:${CREDIT_DAYS}`]: '2026-12-24T22:00:00.000Z',
			Description: 'Nou',
		};
		await run(mock, record('create', CLIENTS, { sourceId: 'c-1', ...fields(added) }));
		assert.deepEqual(sentItems(mock)[3].added, {
			[EMAIL]: 'info@example.com',
			// A date with a zone as the local time of 1C.
			[CREDIT_DAYS]: '2026-12-25T00:00:00',
		});

		const older = await start(t, { version: '1.1.0' });
		assert.match((await failure(older, parameters)).message, /^This needs version 1\.2\.0/);
		assert.deepEqual([calls(older, 'batch'), written(older)], [[], []]);
	},
);

test("a refused posting leaves a draft, and the error has 1C's own reason", T, async (t) => {
	const mock = await start(t);
	const bosch = 'Mașină de spălat Bosch Serie 4';
	const lines = { 'Товары.Номенклатура': bosch, 'Товары.Количество': 1000 };
	const order = (post: boolean) =>
		record('create', ORDERS, {
			sourceId: 's',
			post,
			...fields({ Склад: 'Magazinul Bălți', ...lines }),
		});
	// The node knows the extension and the objects from these, so the next call to it is the trial run.
	await run(
		mock,
		record('update', ORDERS, { record: IDS.orderPosted, ...fields({ Date: '2026-12-01' }) }),
	);
	await run(mock, { ...order(false), sourceId: 'before' });
	mock.refuseNext(422, 'refused', 'Record 1: refused.', ['Не хватает товара: Bosch']);
	const error = await failure(mock, order(true));
	assert.match(error.message, /The document is saved in 1C but not posted\.$/);
	assert.match(String(error.description), /^Не хватает товара: Bosch Request /);
	const trial = bodyOf(calls(mock, 'batch').slice(-1)[0]);
	const [item] = trial.items as IDataObject[];
	assert.deepEqual([trial.dryRun, item.mode, item.post, item.data], [true, 'update', true, {}]);
	const [draft] = await run(mock, order(false));
	assert.deepEqual([draft._replayed, draft.Posted], [true, false]);
});

// ---- Create or Update ----

const byCode = (value: IDataObject, match = ['КодФискальный']) =>
	record('createOrUpdate', CLIENTS, fields(value, match));

test('Create or Update makes a client once and then changes it', T, async (t) => {
	const mock = await start(t);
	const client = { Description: 'Client nou', КодФискальный: '777' };
	const [made] = await run(mock, byCode(client));
	assert.deepEqual([made._created, made.Description], [true, 'Client nou']);
	assert.equal(made.Ref_Key, uuidFromKey(`${CLIENTS}\nmatch\n(кодфискальный eq '777')`));
	const [changed] = await run(mock, byCode({ ...client, Description: 'Alt nume' }));
	assert.deepEqual(
		[changed._created, changed.Ref_Key, changed.Description],
		[false, made.Ref_Key, 'Alt nume'],
	);
	const [old] = await run(mock, byCode({ КодФискальный: '1003600012345', Description: 'Alfa' }));
	assert.deepEqual([old._created, old.Ref_Key], [false, IDS.alfaTrade]);
	// By the Source ID the same record is found again.
	const own = { sourceId: 'crm-5', Description: 'Prin CRM' };
	const [first] = await run(mock, byCode(own, ['sourceId']));
	const [second] = await run(mock, byCode({ ...own, Description: 'Redenumit' }, ['sourceId']));
	assert.deepEqual([first._created, second._created], [true, false]);
	assert.equal(first.Ref_Key, uuidFromKey(`${CLIENTS}\ncrm-5`));
	assert.deepEqual([second.Ref_Key, second.Description], [first.Ref_Key, 'Redenumit']);
});

test('six runs at once for one new client make one client', T, async (t) => {
	const mock = await start(t);
	const before = mock.odata.state.rows.get(CLIENTS)?.length ?? 0;
	const client = byCode({ Description: 'Client nou', КодФискальный: '888' });
	const made = await Promise.all(Array.from({ length: 6 }, async () => await run(mock, client)));
	assert.equal(new Set(made.map(([json]) => json.Ref_Key)).size, 1);
	assert.equal(made.filter(([json]) => json._created).length, 1);
	assert.equal(mock.odata.state.rows.get(CLIENTS)?.length, before + 1);
});

test('a client that another run makes after this one looked for it is used', T, async (t) => {
	const mock = await start(t);
	const client = byCode({ Description: 'Client nou', КодФискальный: '888' });
	const fn = context(mock, client);
	const send = fn.helpers.httpRequestWithAuthentication;
	let other: IDataObject[] | undefined;
	fn.helpers.httpRequestWithAuthentication = async function (this: unknown, name, options) {
		const answer: unknown = await send.call(this as never, name, options);
		if (!other && decodeURIComponent(String(options.url)).includes("eq '888'")) {
			other = await run(mock, client);
		}
		return answer;
	} as typeof send;
	const [{ json }] = await items(fn);
	assert.deepEqual([other?.[0]._created, json._created], [true, false]);
	assert.equal(json.Ref_Key, other?.[0].Ref_Key);
});

test('Create or Update stops where it is not clear which record is meant', T, async (t) => {
	const mock = await start(t);
	const says = async (parameters: IDataObject, message: RegExp) =>
		assert.match((await failure(mock, parameters)).message, message);
	await says(byCode({ Description: 'x' }, []), /^Choose the fields to match on\.$/);
	await says(byCode({ Description: 'x' }), /^The field to match on, КодФискальный, is empty\.$/);
	const clients = mock.odata.state.rows.get(CLIENTS) as IDataObject[];
	Object.assign(clients[1], { КодФискальный: '1003600012345' });
	await says(
		byCode({ КодФискальный: '1003600012345' }),
		/^2 records of Catalog_Контрагенты have КодФискальный 1003600012345: Alfa-Trade SRL \(000000001\), ÎI Popescu Ion \(000000002\)\. Match on one more field, or give the record's key\.$/,
	);
	Object.assign(clients[2], { DeletionMark: true });
	await says(
		byCode({ КодФискальный: '1009600056789' }),
		/^The only match, Ştefan şi Fiii SRL \(000000003\), is marked for deletion\. Clear the mark/,
	);
	const [made] = await run(mock, byCode({ Description: 'Nou', КодФискальный: '999' }));
	const row = clients.find(({ Ref_Key }) => Ref_Key === made.Ref_Key);
	Object.assign(row as IDataObject, { КодФискальный: '9990' });
	await says(
		byCode({ КодФискальный: '999' }),
		/^This node has already made Nou .* other values now/,
	);
});

// ---- Update and Change State ----

test('a posted document is changed in one step of the extension, or not at all', T, async (t) => {
	const mock = await start(t);
	const change = record('update', ORDERS, {
		record: 'ЗК00-000002',
		...fields({ Комментарий: 'changed' }),
	});
	const [order] = await run(mock, change);
	assert.deepEqual([order.Posted, order.Комментарий], [true, 'changed']);
	assert.deepEqual(
		sentItems(mock).map(({ mode, id }) => [mode, id]),
		[['update', IDS.orderPosted]],
	);
	const none = record('update', ORDERS, { record: IDS.orderDraft, ...fields({ Комментарий: '' }) });
	assert.match((await failure(mock, none)).message, /^There is nothing to change/);
	const post = { ...none, ...fields({ Комментарий: 'x' }), post: true };
	assert.equal((await run(mock, post))[0].Posted, true);

	for (const [settings, how] of [
		[{ service: 'missing' }, 'the 1C extension'],
		[{ safeMode: true }, 'Safe mode of the 1C extension switched off'],
	] as const) {
		const other = await start(t, settings);
		assert.equal(
			(await failure(other, change)).message,
			`The document is posted. Set it to Unposted with Change State, update it, then set it to Posted. With ${how} this is one step.`,
		);
		assert.deepEqual([written(other), sentItems(other)], [[], []]);
		// A draft needs no extension.
		const [draft] = await run(other, { ...change, record: IDS.orderDraft });
		assert.deepEqual([draft.Комментарий, draft._warnings], ['changed', undefined]);
	}
});

test('Change State says when the record is already so, and what cannot be so', T, async (t) => {
	const mock = await start(t);
	const set = (object: string, state: string, key: string) =>
		record('changeState', object, { record: key, state });
	const [same] = await run(mock, set(ORDERS, 'posted', IDS.orderPosted));
	assert.equal(same._changed, false);
	const says = async (parameters: IDataObject, message: RegExp) =>
		assert.match((await failure(mock, parameters)).message, message);
	await says(set(CLIENTS, 'posted', IDS.alfaTrade), /^Only documents can be posted/);
	await says(set(CLIENTS, 'started', IDS.alfaTrade), /^Only a business process can be started/);
	await says(set(ORDERS, 'completed', IDS.orderDraft), /^Only a task can be completed/);
	await says(set(ORDERS, 'open', IDS.orderDraft), /^New State must be one of completed, /);
});

// ---- Save Several Together ----

test('Save Several Together finds, copies and adds, by names and titles', T, async (t) => {
	const mock = await start(t);
	const records = [
		{ object: CLIENTS, match: ['КодФискальный'], data: { КодФискальный: '1003600012345' } },
		{
			object: CLIENTS,
			sourceId: 'c-7',
			data: { Description: 'Nou' },
			contacts: { email: 'a@example.com' },
			added: { 'Credit days': 45 },
		},
		{
			object: ORDERS,
			basedOn: { object: ORDERS, record: 'ЗК00-000002' },
			data: { Контрагент: { sourceId: 'c-7' } },
			post: true,
		},
		{ object: ORDERS, copyOf: 'ЗК00-000001', sourceId: 'copy-1' },
		{ object: ITEMS, record: 'SM-A155F', data: { Артикул: 'SM-A155G' } },
		{ object: BARCODES, data: { Штрихкод: '4840001', Номенклатура: 'SM-A155F' } },
	];
	const together = record('saveTogether', '', { records, options: { checkOnly: true } });
	const answer = await run(mock, together);
	assert.deepEqual(
		answer.map(({ result, saved }) => [result, saved]),
		[
			['updated', false],
			['created', false],
			['created', false],
			['created', false],
			['updated', false],
			['saved', false],
		],
	);
	const client = uuidFromKey(`${CLIENTS}\nc-7`);
	const [found, made, invoice, copy, named, row] = sentItems(mock);
	assert.deepEqual([found.mode, found.id], ['update', IDS.alfaTrade]);
	assert.deepEqual(made.added, { [EMAIL]: 'a@example.com', [CREDIT_DAYS]: 45 });
	assert.deepEqual(invoice.basedOn, { type: ORDERS, id: IDS.orderPosted });
	assert.equal((invoice.data as IDataObject).Контрагент_Key, client);
	assert.deepEqual([copy.copyOf, copy.checkRequired], [IDS.orderDraft, false]);
	assert.deepEqual([named.mode, named.id], ['update', IDS.samsung]);
	assert.deepEqual(row, {
		type: BARCODES,
		mode: 'save',
		data: { Штрихкод: '4840001', Номенклатура_Key: IDS.samsung },
	});
	assert.equal(bodyOf(calls(mock, 'batch')[0]).dryRun, true);
});

test('Save Several Together says which entry is wrong before 1C is asked to save', T, async (t) => {
	const mock = await start(t);
	const says = async (records: IDataObject[], message: RegExp) =>
		assert.match((await failure(mock, record('saveTogether', '', { records }))).message, message);
	const data = { Description: 'x' };
	await says([{ object: CLIENTS, data }], /^Record 1: give one of sourceId/);
	await says([{ object: CLIENTS, source_id: '1' }], /^Record 1 cannot have "source_id"\. It takes/);
	await says(
		[{ object: BARCODES, sourceId: '1' }],
		/cannot have "sourceId"\. It takes object, data\./,
	);
	await says(
		[{ object: CLIENTS, sourceId: '1', added: { Limit: 1 } }],
		/^Record 1: Catalog_Контрагенты has no added "Limit"\. It has Credit days \(Main\) \(/,
	);
	await says(
		[{ object: ORDERS, record: IDS.orderDraft, copyOf: IDS.orderDraft }],
		/^Record 1: basedOn or copyOf is for a new record/,
	);
	const twice = [data, { Description: 'y' }].map((one) => ({
		object: CLIENTS,
		sourceId: '1',
		data: one,
	}));
	await says(twice, /^Records 1 and 2 are the same record with different data/);
	assert.equal(calls(mock, 'batch').length, 0);
	const older = await start(t, { version: '1.1.0' });
	const records = [{ object: ORDERS, copyOf: IDS.orderDraft }];
	const parameters = record('saveTogether', '', { records });
	assert.match((await failure(older, parameters)).message, /^This needs version 1\.2\.0/);
});

// ---- Report, System ----

test(
	'a slow report is asked for until it is ready, and a cancelled run stops its job',
	T,
	async (t) => {
		const table = { columns: ['N'], rows: [[1]] };
		const mock = await start(t, { jobAnswers: 1, table });
		const report = { resource: 'report', operation: 'run', report: 'СписокСкладов' };
		assert.deepEqual(await run(mock, report), [{ N: 1 }]);
		assert.deepEqual(
			mock.log.map(({ action }) => action),
			['report', 'result', 'result'],
		);
		// 1C was restarted meanwhile, and its jobs are gone.
		mock.log.length = 0;
		const running = run(mock, report);
		await sleep(1000);
		mock.refuseNext(404, 'not_found', '1C no longer has this job. Run the report again.');
		assert.deepEqual(await running, [{ N: 1 }]);
		assert.equal(calls(mock, 'report').length, 2);
		mock.set({ jobAnswers: 99 });
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 300);
		const { message } = await failure(mock, report, { abortSignal: stop.signal });
		assert.equal(message, 'The request was cancelled.');
		assert.equal(mock.log.slice(-1)[0].query.cancel, '1');
		// An AI agent waits no hour.
		const [row] = await run(mock, report, { nodeType: 'oneCTool' });
		assert.deepEqual([row.N, mock.log.slice(-1)[0].query.wait], [1, undefined]);
	},
);

test('an AI agent is not told which version of the extension 1C lacks', T, async (t) => {
	const mock = await start(t, { version: '1.1.0' });
	const parameters = { parameters: [{ name: 'A', value: '1' }] };
	const query = system('runQuery', { queryText: 'ВЫБРАТЬ &A КАК A', parameters });
	const [told] = await run(mock, query, { nodeType: 'oneCTool' });
	assert.deepEqual(told, { error: 'CONFIGURATION', message: MESSAGES.CONFIGURATION });
	assert.match((await failure(mock, query)).message, /and 1C has 1\.1\.0\. Update it: https:/);
});

test('one list of a report holds its own settings and its filters', T, async (t) => {
	const mock = await start(t, { table: { columns: ['N'], rows: [[1]] } });
	const report = (...rows: Array<[string, string, unknown]>) => ({
		resource: 'report',
		operation: 'run',
		report: 'ОстаткиТоваров',
		...filters(...rows),
	});
	const link = `${LINK}Справочник.Склады?ref=80c400155d0a0b0011ef1c4a00000501`;
	await run(mock, report(['Склад', 'eq', link], ['Номенклатура.Артикул', 'notEmpty', '']));
	assert.deepEqual(bodyOf(calls(mock, 'report').slice(-1)[0]).filters, [
		{ field: 'Склад', operator: 'eq', value: IDS.warehouseCentral },
		{ field: 'Номенклатура.Артикул', operator: 'notEmpty', value: '' },
	]);
	const { message } = await failure(mock, report(['Валюта', 'contains', 'MD']));
	assert.equal(message, 'Валюта is a setting of the report. Use Equals for it.');
});

test('an older extension that takes only keys in a filter is named', T, async (t) => {
	const mock = await start(t, { version: '1.1.0' });
	const byName = filters(['Склад', 'eq', 'Magazinul Bălți']);
	const report = { resource: 'report', operation: 'run', report: 'ОстаткиТоваров' };
	const fn = context(mock, { ...report, ...byName });
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (this: unknown, name, options) {
		if (options.method === 'POST') {
			mock.refuseNext(400, 'bad_value', '"Magazinul Bălți" is not a record key.');
		}
		return (await send.call(this as never, name, options)) as unknown;
	} as typeof send;
	await assert.rejects(items(fn), /and 1C has 1\.1\.0\. Update it: https:/);
});

test(
	'Run Query leaves the type of a parameter to 1C, and sends a link as its key',
	T,
	async (t) => {
		const mock = await start(t, { table: { columns: ['N'], rows: [[1]] } });
		const link = `${LINK}Catalog.Контрагенты?ref=80c400155d0a0b0011ef1c4a00000801`;
		const values = {
			Клиент: link,
			Код: 7,
			Дата: '2026-12-24T23:30:00.000Z',
			Список: ['a', 2, true],
		};
		const query = system('runQuery', {
			queryText: 'ВЫБРАТЬ 1 ГДЕ &Клиент = &Код И &Дата В (&Список)',
			parameters: { parameters: Object.entries(values).map(([name, value]) => ({ name, value })) },
		});
		await run(mock, query);
		assert.deepEqual(bodyOf(calls(mock, 'query')[0]).parameters, [
			{ name: 'Клиент', value: IDS.alfaTrade },
			{ name: 'Код', value: '7' },
			{ name: 'Дата', value: '2026-12-25T01:30:00' },
			{ name: 'Список', value: ['a', '2', true] },
		]);
		const older = await start(t, { version: '1.1.0', table: { columns: ['N'], rows: [[1]] } });
		assert.match((await failure(older, query)).message, /^This needs version 1\.2\.0/);
		const plain = system('runQuery', { queryText: 'ВЫБРАТЬ 1 КАК N' });
		assert.deepEqual(await run(older, plain), [{ N: 1 }]);
	},
);

test(
	'Publish Objects shows first what it would publish, and then reads $metadata again',
	T,
	async (t) => {
		const mock = await start(t);
		const publish = system('publishObjects', { publish: ['*Document'], previewOnly: true });
		const [preview] = await run(mock, publish);
		assert.deepEqual(bodyOf(calls(mock, 'publish')[0]), { objects: [INVOICES], dryRun: true });
		assert.equal(
			preview.message,
			'Nothing was saved. Turn off Preview Only to publish these 2 objects.',
		);
		const reads = () => mock.odata.log.filter(({ path }) => path.endsWith('$metadata')).length;
		assert.equal(reads(), 1);
		const [done] = await run(mock, { ...publish, previewOnly: false });
		assert.deepEqual([done.saved, 'message' in done], [true, false]);
		await run(mock, record('getMany', CLIENTS));
		assert.equal(reads(), 2);
		assert.match(
			(await failure(mock, system('publishObjects', { publish: [] }))).message,
			/^Choose what to publish/,
		);
	},
);

test('Run Command and Get Event Log pass on what the form says', T, async (t) => {
	const mock = await start(t);
	const command = system('runCommand', {
		command: COMMAND,
		parameters: { parameters: [{ name: 'Text', value: 'Salut' }] },
		options: { object: CLIENTS, records: `Alfa-Trade SRL, ${IDS.alfaTrade}` },
	});
	assert.deepEqual(await run(mock, command), [{ result: { Sent: 2 }, messages: [] }]);
	assert.deepEqual(mock.commands[0], {
		id: COMMAND,
		parameters: { Text: 'Salut' },
		records: [
			{ type: CLIENTS, id: 'Alfa-Trade SRL' },
			{ type: CLIENTS, id: IDS.alfaTrade },
		],
	});
	const log = system('getEventLog', { onlyErrors: false, options: { start: '2026-12-25' } });
	assert.equal((await run(mock, log)).length, 2);
	const [error] = await run(mock, { ...log, onlyErrors: true });
	assert.equal(error.level, 'error');
	assert.deepEqual(calls(mock, 'eventlog')[1].query, {
		from: '2026-12-25T00:00:00',
		limit: '50',
		errors: '1',
	});
});

test('what needs no web server asks OData for nothing', T, async (t) => {
	const mock = await start(t, { table: { columns: ['N'], rows: [[1]] } });
	const order = { object: ORDERS, record: IDS.orderPosted };
	const printed = { ...order, printForm: 'СчетНаОплату', format: 'pdf' };
	const calledFor = [
		{ resource: 'report', operation: 'run', report: 'СписокСкладов' },
		{ resource: 'record', operation: 'print', ...printed },
		{ resource: 'file', operation: 'getMany', ...order },
		system('runQuery', { queryText: 'ВЫБРАТЬ 1 КАК N' }),
		system('runCommand', { command: COMMAND }),
		system('getEventLog', { options: { start: '2026-12-25' } }),
	];
	for (const parameters of calledFor) assert.ok((await run(mock, parameters)).length > 0);
	assert.equal(mock.odata.log.length, 0);
});
