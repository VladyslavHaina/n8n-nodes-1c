import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, IHttpRequestOptions, INodeExecutionData } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import {
	MAX_BYTES_TOOL,
	TIMEOUT_TOOL_MS,
	TIMEOUT_VIRTUAL_MS,
	TOOL_MAX_OUTPUT_CHARS,
} from '../../nodes/shared/constants';
import { batchVersion, extensionRequest } from '../../nodes/shared/extension';
import { odataRequest } from '../../nodes/shared/odata/client';
import { MESSAGES, OneCError } from '../../nodes/shared/odata/errors';
import { uuidFromKey } from '../../nodes/shared/uuid';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2 } from '../helpers/one-c.cjs';
import type { ExtensionLog, ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import {
	REQUEST_ID,
	SCAN_ID,
	SERVICE,
	startMockExtension,
	XLSX,
} from '../mock/extension-server.cjs';
import { IDS, PDF, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const ORDERS = 'Document_ЗаказКлиента';
const CLIENTS = 'Catalog_Контрагенты';
const ITEMS = 'Catalog_Номенклатура';
const FILES = 'Catalog_ЗаказКлиентаПрисоединенныеФайлы';
const MISSING = '11111111-1111-1111-1111-111111111111';
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const TEXT = 'ВЫБРАТЬ Т.Наименование ИЗ Справочник.Номенклатура КАК Т';

interface Call extends ExecuteContextOptions {
	access?: 'read' | 'readWrite';
	password?: string;
	version?: 1 | 2;
}

interface Failure {
	message: string;
	description?: string | null;
	httpCode?: string | null;
}

async function start(t: TestContext, settings?: ExtensionSettings): Promise<MockExtension> {
	const mock = await startMockExtension(settings);
	t.after(() => mock.close());
	return mock;
}

function credentials(mock: MockExtension, access = 'readWrite', password = 'secret') {
	return {
		oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password, access },
	};
}

function context(
	mock: MockExtension,
	parameters: IDataObject,
	{ access, password, version = 2, ...options }: Call = {},
): FakeExecuteContext {
	const fn = createExecuteContext({
		parameters,
		credentials: credentials(mock, access, password),
		...options,
	});
	const node = fn.getNode();
	fn.getNode = () => ({ ...node, typeVersion: version });
	return fn;
}

async function execute(fn: FakeExecuteContext): Promise<INodeExecutionData[]> {
	const [output] = await oneCV2.execute.call(fn);
	return output;
}

async function run(
	mock: MockExtension,
	parameters: IDataObject,
	call: Call = {},
): Promise<IDataObject[]> {
	return (await execute(context(mock, parameters, call))).map((item) => item.json);
}

async function failure(result: Promise<unknown>): Promise<Failure> {
	const error: unknown = await result.then(
		(output) => assert.fail(`the node did not fail: ${JSON.stringify(output)}`),
		(reason: unknown) => reason,
	);
	assert.ok(error instanceof NodeApiError || error instanceof NodeOperationError, String(error));
	return error as Failure;
}

const body = (entry: ExtensionLog): IDataObject =>
	JSON.parse(entry.body.toString('utf8')) as IDataObject;

const query = (extra: IDataObject = {}): IDataObject => ({
	resource: 'query',
	operation: 'run',
	queryText: TEXT,
	limit: 50,
	...extra,
});
const withParameters = (...parameters: IDataObject[]) => query({ queryParameters: { parameters } });
const report = (extra: IDataObject = {}): IDataObject => ({
	resource: 'report',
	operation: 'run',
	report: 'ОстаткиТоваров',
	reportFormat: 'rows',
	limit: 50,
	...extra,
});
const print = (extra: IDataObject = {}): IDataObject => ({
	resource: 'printForm',
	operation: 'print',
	entitySet: ORDERS,
	printKeys: IDS.orderPosted,
	printForm: 'СчетНаОплату',
	printFormat: 'pdf',
	...extra,
});
const file = (operation: string, extra: IDataObject = {}): IDataObject => ({
	resource: 'file',
	operation,
	entitySet: ORDERS,
	key: IDS.orderPosted,
	...extra,
});
const together = (records: unknown, extra: IDataObject = {}): IDataObject => ({
	resource: 'record',
	operation: 'saveTogether',
	records: records as IDataObject[],
	...extra,
});
const client = (sourceId: unknown, extra: IDataObject = {}) => ({
	object: CLIENTS,
	sourceId,
	data: { Description: 'Client nou' },
	...extra,
});
const CHECK = { resource: 'metadata', operation: 'checkConnection' };
const UNKNOWN = 'It is not known whether 1C did this.';
const actions = (mock: MockExtension) => mock.log.map((entry) => entry.action);

// ---- Query ----

test('Query sends the text, its parameters and the limit in one POST', T, async (t) => {
	const mock = await start(t, {
		table: {
			columns: ['Наименование', 'Цена', 'Склад_Key', 'Склад_Name', 'Дата'],
			rows: [['Mașină «Bosch» "7 kg" + sac', 12.5, IDS.warehouseCentral, 'Central', null]],
		},
	});
	const queryText = `${TEXT} ГДЕ Т.Наименование = &Имя`;
	const row = { name: '&Имя', type: 'text', value: 'Mașină «Bosch» "7 kg" + d\'Or' };
	const fn = context(mock, { ...withParameters(row), queryText: `\n${queryText} `, limit: 20 });
	assert.deepEqual(await execute(fn), [
		{
			json: {
				Наименование: 'Mașină «Bosch» "7 kg" + sac',
				Цена: 12.5,
				Склад_Key: IDS.warehouseCentral,
				Склад_Name: 'Central',
				Дата: null,
			},
			pairedItem: { item: 0 },
		},
	]);
	const [sent, ...more] = mock.log;
	assert.deepEqual(more, []);
	assert.equal(`${sent.method} ${sent.url}`, `POST ${SERVICE}query`);
	assert.equal(sent.headers['content-type'], 'application/json; charset=utf-8');
	assert.deepEqual(body(sent), {
		text: queryText,
		parameters: [{ name: 'Имя', type: 'text', value: 'Mașină «Bosch» "7 kg" + d\'Or' }],
		limit: 20,
	});
	assert.equal(fn.requests[0].options.timeout, TIMEOUT_VIRTUAL_MS);
	assert.equal(mock.odata.log.length, 0);
});

test('Query parameters reach 1C as values of their type, also in lists', T, async (t) => {
	const mock = await start(t);
	const key = IDS.samsung.toUpperCase();
	await run(
		mock,
		withParameters(
			{ name: 'Текст', value: 15 },
			{ name: 'Число', type: 'number', value: ' -12.50 ' },
			{ name: 'Да', type: 'boolean', value: 'true' },
			{ name: 'Нет', type: 'boolean', value: false },
			{ name: 'День', type: 'date', value: '2026-12-25' },
			// 23:30 in UTC is the next day in Chișinău.
			{ name: 'Момент', type: 'date', value: '2026-12-24T23:30:00.000Z' },
			{ name: 'Товар', type: 'record', object: ITEMS, value: key },
			{ name: 'Список', type: 'record', object: ITEMS, value: [key, IDS.bosch] },
			{ name: 'Пусто', type: 'number', value: [] },
		),
	);
	assert.deepEqual(body(mock.log[0]).parameters, [
		{ name: 'Текст', type: 'text', value: '15' },
		{ name: 'Число', type: 'number', value: -12.5 },
		{ name: 'Да', type: 'boolean', value: true },
		{ name: 'Нет', type: 'boolean', value: false },
		{ name: 'День', type: 'date', value: '2026-12-25T00:00:00' },
		{ name: 'Момент', type: 'date', value: '2026-12-25T01:30:00' },
		{ name: 'Товар', type: ITEMS, value: IDS.samsung },
		{ name: 'Список', type: ITEMS, value: [IDS.samsung, IDS.bosch] },
		{ name: 'Пусто', type: 'number', value: [] },
	]);
});

test('a wrong query parameter is refused with its name and nothing is sent', T, async (t) => {
	const mock = await start(t);
	const wrong: Array<[IDataObject, RegExp]> = [
		[{ name: 'Код товара', value: 'x' }, /^Query parameter "Код товара": use the name from/],
		[{ name: '', value: 'x' }, /^Query parameter "": use the name from/],
		[{ name: '1Код', value: 'x' }, /^Query parameter "1Код"/],
		[{ name: 'N', type: 'number', value: '12,5' }, /^Query parameter N: Numbers must be written/],
		[{ name: 'N', type: 'number', value: '' }, /^Query parameter N: Numbers must be written/],
		[{ name: 'D', type: 'date', value: '31.12.2026' }, /^Query parameter D: Dates must look like/],
		[{ name: 'D', type: 'date', value: '2026-02-30' }, /^Query parameter D: Dates must look like/],
		[{ name: 'B', type: 'boolean', value: 'да' }, /^Query parameter B: Expected true or false/],
		[{ name: 'K', type: 'record', value: IDS.bosch }, /^Query parameter K: choose the object/],
		[
			{ name: 'K', type: 'record', object: ITEMS, value: [IDS.bosch, '000000011'] },
			/^Query parameter K: Not a valid GUID/,
		],
	];
	for (const [row, message] of wrong) {
		assert.match((await failure(run(mock, withParameters(row)))).message, message);
	}
	const notRows = await failure(run(mock, query({ queryParameters: { parameters: 'Код=1' } })));
	assert.equal(notRows.message, 'Query Parameters must be a list of rows.');
	assert.equal(mock.log.length, 0);
});

test('an empty query and a limit out of range are refused before any request', T, async (t) => {
	const mock = await start(t);
	for (const queryText of ['', ' \n\t ']) {
		assert.equal((await failure(run(mock, query({ queryText })))).message, 'Enter the query.');
	}
	for (const limit of [0, -1, 2.5, 1001, 'много']) {
		const { message } = await failure(run(mock, query({ limit })));
		assert.equal(message, 'Limit must be a whole number from 1 to 1000.', String(limit));
	}
	assert.equal(mock.log.length, 0);
});

test('a table inside a query row becomes a list of objects, at any depth', T, async (t) => {
	const series = { columns: ['Серия'], rows: [['A-1'], ['A-2']] };
	const mock = await start(t, {
		table: {
			columns: ['Номер', 'Товары'],
			rows: [
				[
					'000000001',
					{
						columns: ['Номенклатура_Key', 'Номенклатура_Name', 'Серии'],
						rows: [
							[IDS.samsung, 'Samsung A15', series],
							[EMPTY_GUID, null, { columns: ['Серия'], rows: [] }],
						],
					},
				],
				['000000002', null],
			],
		},
	});
	assert.deepEqual(await run(mock, query()), [
		{
			Номер: '000000001',
			Товары: [
				{
					Номенклатура_Key: IDS.samsung,
					Номенклатура_Name: 'Samsung A15',
					Серии: [{ Серия: 'A-1' }, { Серия: 'A-2' }],
				},
				{ Номенклатура_Key: null, Номенклатура_Name: null, Серии: [] },
			],
		},
		{ Номер: '000000002', Товары: null },
	]);
});

test('the last row says when 1C has more rows than the limit', T, async (t) => {
	const mock = await start(t, { table: { columns: ['N'], rows: [[1], [2], [3]] } });
	for (const parameters of [query(), report()]) {
		assert.deepEqual(await run(mock, { ...parameters, limit: 2 }), [
			{ N: 1 },
			{ N: 2, truncated: true },
		]);
		assert.deepEqual(await run(mock, { ...parameters, limit: 3 }), [{ N: 1 }, { N: 2 }, { N: 3 }]);
	}
	mock.set({ table: { columns: ['N'], rows: [] } });
	assert.deepEqual(await run(mock, query()), []);
});

test("the reason of 1C for a refused query is shown with its number in 1C's log", T, async (t) => {
	const mock = await start(t);
	const { message, description, httpCode } = await failure(
		run(mock, query({ queryText: `${TEXT} ГДЕ Т.Артикул = &Артикул` })),
	);
	const log = `Request ${REQUEST_ID} in 1C's event log.`;
	assert.equal(message, '1C could not run this query.');
	assert.equal(description, `{(1, 1)}: Не задано значение параметра "Артикул" ${log}`);
	assert.equal(httpCode, '400');
	// Whoever shows only `error` to a customer shows none of 1C's words.
	const change = query({ queryText: 'УДАЛИТЬ Справочник.Склады' });
	assert.deepEqual(await run(mock, change, { continueOnFail: true }), [
		{
			error: '1C could not run this query.',
			details: `{(1, 1)}: Синтаксическая ошибка ${log}`,
		},
	]);
});

test(
	'Return All reads a query and a report whole, or says that they are too long',
	T,
	async (t) => {
		const mock = await start(t, {
			table: { columns: ['N'], rows: Array.from({ length: 1200 }, (_, i) => [i]) },
		});
		for (const parameters of [query(), report()]) {
			const items = await run(mock, { ...parameters, returnAll: true });
			assert.equal(items.length, 1200);
			assert.ok(items.every((item) => !('truncated' in item)));
			assert.equal(body(mock.log[mock.log.length - 1]).limit, 100_000);
		}
		mock.set({ table: { columns: ['N'], rows: Array.from({ length: 100_001 }, (_, i) => [i]) } });
		for (const parameters of [query(), report()]) {
			const { message } = await failure(run(mock, { ...parameters, returnAll: true }));
			assert.equal(message, 'More than 100000 rows match. Add a filter.');
		}
	},
);

test('a report that ends on {{ $today }} has the whole day in it', T, async (t) => {
	const mock = await start(t);
	// What n8n gives for {{ $today }} and for {{ $now }}: Luxon's DateTime with the zone of the workflow.
	const luxon = (iso: string | null) => ({ toISO: () => iso }) as unknown as string;
	const cases: Array<[string, string]> = [
		['2026-12-24T00:00:00.000+02:00', '2026-12-24T23:59:59'],
		['2026-12-24T14:30:00.123+02:00', '2026-12-24T14:30:00'],
	];
	for (const [iso, end] of cases) {
		for (const value of [luxon(iso), iso, new Date(iso)]) {
			await run(mock, report({ reportStart: value as string, reportEnd: value as string }));
			const sent = body(mock.log[mock.log.length - 1]);
			assert.equal(sent.periodEnd, end);
			assert.equal(sent.periodStart, end.replace('23:59:59', '00:00:00'));
		}
	}
	// {{ DateTime.fromISO('25.12.2026') }} is no date, and must not run the report for another period.
	const asked = mock.log.length;
	const { message } = await failure(run(mock, report({ reportEnd: luxon(null) })));
	assert.match(message, /^Dates must look like/);
	assert.equal(mock.log.length, asked);
});

test('with Continue On Fail the good items keep their place beside a failed one', T, async (t) => {
	const mock = await start(t, { table: { columns: ['N'], rows: [[1], [2]] } });
	const items = [{ json: {} }, { json: {} }, { json: {} }];
	const itemParameters = [{}, { queryText: `${TEXT} ГДЕ Т.Код = &Код` }, { limit: 1 }];
	const call = { items, itemParameters, continueOnFail: true };
	assert.deepEqual(await execute(context(mock, query(), call)), [
		{ json: { N: 1 }, pairedItem: { item: 0 } },
		{ json: { N: 2 }, pairedItem: { item: 0 } },
		{
			json: {
				error: '1C could not run this query.',
				details: `{(1, 1)}: Не задано значение параметра "Код" Request ${REQUEST_ID} in 1C's event log.`,
			},
			pairedItem: { item: 1 },
		},
		{ json: { N: 1, truncated: true }, pairedItem: { item: 2 } },
	]);
	assert.equal(mock.log.length, 3);
});

test(
	'a text parameter whose value is an object is refused',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		await failure(
			run(mock, withParameters({ name: 'Имя', type: 'text', value: { name: 'Bosch' } })),
		);
		assert.equal(mock.log.length, 0);
	},
);

// ---- Report ----

test('Report sends the variant, the period, the parameters and the filters', T, async (t) => {
	const mock = await start(t, {
		table: { columns: ['Склад_Name', 'Количество'], rows: [['Depozit «Bălți»', 7]] },
	});
	const parameters = report({
		reportVariant: 'ПоСкладам',
		reportStart: '2026-12-01',
		reportEnd: '2026-12-31',
		reportParameters: { parameters: [{ name: 'Валюта', value: ` ${IDS.mdl} ` }] },
		reportFilters: {
			conditions: [
				{ field: 'Номенклатура.Артикул', operator: 'contains', value: 'Șurub 5+5 "M"' },
				{ field: 'Склад', operator: 'ne', value: IDS.warehouseBalti },
			],
		},
		limit: 10,
	});
	assert.deepEqual(await run(mock, parameters), [{ Склад_Name: 'Depozit «Bălți»', Количество: 7 }]);
	assert.equal(`${mock.log[0].method} ${mock.log[0].url}`, `POST ${SERVICE}report?wait=1`);
	assert.deepEqual(body(mock.log[0]), {
		name: 'ОстаткиТоваров',
		variant: 'ПоСкладам',
		format: 'rows',
		periodStart: '2026-12-01T00:00:00',
		periodEnd: '2026-12-31T23:59:59',
		parameters: [{ name: 'Валюта', value: IDS.mdl }],
		filters: [
			{ field: 'Номенклатура.Артикул', operator: 'contains', value: 'Șurub 5+5 "M"' },
			{ field: 'Склад', operator: 'ne', value: IDS.warehouseBalti },
		],
		limit: 10,
	});
});

test(
	'empty report settings are sent as nothing, and times as the local time of 1C',
	T,
	async (t) => {
		const mock = await start(t);
		await run(mock, report({ reportVariant: '', reportStart: '', reportEnd: ' ' }));
		assert.deepEqual(body(mock.log[0]), {
			name: 'ОстаткиТоваров',
			variant: null,
			format: 'rows',
			periodStart: null,
			periodEnd: null,
			parameters: [],
			filters: [],
			limit: 50,
		});
		const at = '2026-12-24T23:30:00.000+00:00';
		await run(
			mock,
			report({
				reportStart: at,
				reportParameters: { parameters: [{ name: 'Период', value: at }] },
				reportFilters: { conditions: [{ field: 'Склад', operator: 'eq', value: at }] },
			}),
		);
		const { periodStart, periodEnd, parameters, filters } = body(mock.log[1]);
		assert.equal(periodStart, '2026-12-25T01:30:00');
		assert.equal(periodEnd, null);
		assert.deepEqual(parameters, [{ name: 'Период', value: '2026-12-25T01:30:00' }]);
		assert.deepEqual(filters, [{ field: 'Склад', operator: 'eq', value: '2026-12-25T01:30:00' }]);
	},
);

test('a report whose job another web server process has is made directly', T, async (t) => {
	const table = { columns: ['N'], rows: [[1]] };
	const mock = await start(t, {
		version: '1.2.0',
		jobAnswers: 1,
		jobsElsewhere: true,
		table,
	});
	assert.deepEqual(await run(mock, report()), [{ N: 1 }]);
	const reports = mock.log.filter(({ action }) => action === 'report');
	assert.deepEqual(
		reports.map(({ query: { wait } }) => wait),
		['1', undefined],
	);
	const stops = mock.log.filter(({ query: { cancel } }) => cancel === '1');
	assert.ok(stops.length > 1, 'one of the tries may reach the process that knows the job');
	// When the first one does, the others are left out.
	mock.log.length = 0;
	mock.set({ jobAnswers: 9, jobsElsewhere: false });
	const running = run(mock, report());
	await sleep(1000);
	mock.refuseNext(404, 'not_found', '1C no longer has this job. Run the report again.');
	assert.deepEqual(await running, [{ N: 1 }]);
	assert.deepEqual(
		mock.log.map(({ action, query: { cancel } }) => cancel ?? action),
		['report', 'result', '1', 'report'],
	);
});

test('a report as cells has the column letters of Excel, without empty cells', T, async (t) => {
	const wide = Array.from({ length: 703 }, (_, i) =>
		[25, 26, 701, 702].includes(i) ? `c${i}` : '',
	);
	const mock = await start(t, { cells: [['Товар', '', 'Сумма'], wide, ['x'], ['y']] });
	const cells = await run(mock, report({ reportFormat: 'cells', limit: 3 }));
	assert.equal(body(mock.log[0]).format, 'cells');
	assert.deepEqual(cells, [
		{ A: 'Товар', C: 'Сумма' },
		{ Z: 'c25', AA: 'c26', ZZ: 'c701', AAA: 'c702' },
		{ A: 'x', truncated: true },
	]);
	const all = await run(mock, report({ reportFormat: 'cells', limit: 4 }));
	assert.deepEqual(all[3], { A: 'y' });
});

test('a report as PDF or Excel is a file with the name 1C gives it', T, async (t) => {
	const mock = await start(t);
	const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
	const formats: Array<[string, string, Buffer]> = [
		['pdf', 'application/pdf', PDF],
		['xlsx', excel, XLSX],
	];
	for (const [reportFormat, type, bytes] of formats) {
		const name = `Stocuri- «Остатки товаров».${reportFormat}`;
		const [item, ...rest] = await execute(
			context(mock, report({ reportFormat, binaryPropertyName: 'отчет' })),
		);
		assert.deepEqual(rest, []);
		assert.deepEqual(item.json, { name, size: bytes.length });
		assert.deepEqual(Object.keys(item.binary ?? {}), ['отчет']);
		const saved = item.binary?.['отчет'];
		assert.equal(saved?.fileName, name);
		assert.equal(saved?.mimeType, type);
		assert.ok(Buffer.from(saved?.data ?? '', 'base64').equals(bytes), 'the bytes are unchanged');
	}
});

test('Get Many lists the reports and Describe gives what a report can be set to', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual(await run(mock, { resource: 'report', operation: 'getMany' }), [
		{ name: 'ОстаткиТоваров', title: 'Stocuri: «Остатки товаров»' },
		{ name: 'СписокСкладов', title: 'Depozite' },
		{ name: 'ОборотнаяВедомость', title: 'Balanță de verificare' },
	]);
	const [described] = await run(mock, report({ operation: 'describe' }));
	assert.equal(
		`${mock.log[1].method} ${mock.log[1].url}`,
		`GET ${SERVICE}report?name=${encodeURIComponent('ОстаткиТоваров')}`,
	);
	assert.deepEqual(Object.keys(described), ['name', 'variants', 'parameters', 'filterFields']);
	assert.deepEqual((described.parameters as IDataObject[])[0], {
		name: 'Период',
		title: 'Период',
		type: 'Стандартный период',
	});
});

test('what a report cannot do is told in the words of the extension', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[IDataObject, string, string]> = [
		[
			{ report: 'ОборотнаяВедомость' },
			'422',
			'The report ОборотнаяВедомость draws its table with its own code. Read it as cells, PDF or Excel.',
		],
		[{ report: 'НетТакого' }, '404', '1C has no report НетТакого.'],
		[{ reportVariant: 'Лишний' }, '404', 'The report has no variant Лишний.'],
		[
			{ report: 'СписокСкладов', reportEnd: '2026-12-31' },
			'422',
			'This report takes no period here. Choose Period: As in the Settings, and set dates under Filters.',
		],
		[
			{ reportParameters: { parameters: [{ name: 'Курс', value: '1' }] } },
			'404',
			'The report has no parameter Курс.',
		],
		[
			{ reportFilters: { conditions: [{ field: 'Цвет', operator: 'eq', value: 'x' }] } },
			'404',
			'The report cannot be filtered by Цвет.',
		],
	];
	for (const [extra, status, message] of cases) {
		const error = await failure(run(mock, report(extra)));
		assert.equal(error.message, message);
		assert.equal(error.httpCode, status, message);
	}
	const [cells] = await run(mock, report({ report: 'ОборотнаяВедомость', reportFormat: 'cells' }));
	assert.deepEqual(cells, { A: 'Итого', C: '2598' });
});

test('a report without a name, with a wrong date or limit is refused before 1C', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[IDataObject, RegExp]> = [
		[{ report: ' ' }, /^Choose the report\.$/],
		[{ operation: 'describe', report: '' }, /^Choose the report\.$/],
		[{ reportStart: '01.12.2026' }, /^Dates must look like/],
		[{ reportEnd: '2026-13-01' }, /^Dates must look like/],
		[{ limit: 0 }, /^Limit must be a whole number/],
		[{ reportFilters: { conditions: 'Склад' } }, /^Report Filters must be a list of rows\.$/],
	];
	for (const [extra, message] of cases) {
		assert.match((await failure(run(mock, report(extra)))).message, message);
	}
	assert.equal(mock.log.length, 0);
	const unnamed = report({ reportFormat: 'pdf', binaryPropertyName: ' ' });
	const { message } = await failure(run(mock, unnamed));
	assert.equal(message, 'Enter the name of the field for the file.');
});

// ---- Print Form ----

test('Get Many lists the print forms of an object', T, async (t) => {
	const mock = await start(t);
	const forms = { resource: 'printForm', operation: 'getMany', entitySet: ORDERS };
	assert.deepEqual(await run(mock, forms), [
		{ id: 'СчетНаОплату', title: 'Счёт на оплату / Cont de plată' },
		{ id: 'СчетНаОплату#2', title: 'Factură în limba română' },
		{ id: 'Договор', title: '' },
	]);
	assert.equal(mock.log[0].url, `${SERVICE}printforms?type=${encodeURIComponent(ORDERS)}`);
	assert.deepEqual(await run(mock, { ...forms, entitySet: CLIENTS }), []);
});

test('Print sends the keys, given as text or as a list, and returns one file', T, async (t) => {
	const mock = await start(t);
	const upper = IDS.orderPosted.toUpperCase();
	const several = [
		`${upper}, ${IDS.orderDraft}`,
		` ${upper};${IDS.orderDraft}\n`,
		[upper, '', IDS.orderDraft],
	];
	for (const printKeys of several) {
		const [item] = await execute(context(mock, print({ printKeys })));
		assert.deepEqual(item.json, { name: 'Счёт на оплату - Cont de plată.pdf', size: PDF.length });
	}
	for (const entry of mock.log) {
		assert.equal(`${entry.method} ${entry.url}`, `POST ${SERVICE}print`);
		assert.deepEqual(body(entry), {
			type: ORDERS,
			form: 'СчетНаОплату',
			ids: [IDS.orderPosted, IDS.orderDraft],
			format: 'pdf',
		});
	}
	const [one] = await execute(
		context(mock, print({ printForm: 'СчетНаОплату#2', printFormat: 'xlsx' })),
	);
	assert.equal(one.json.name, 'Factură în limba română Заказ 000000002.xlsx');
	assert.ok(Buffer.from(one.binary?.data.data ?? '', 'base64').equals(XLSX));
});

test('a print form comes as cells too, except one that 1C makes as a Word file', T, async (t) => {
	const mock = await start(t, { cells: [['Cont de plată № 2'], ['', 'Итого:', '1 299,00']] });
	assert.deepEqual(await run(mock, print({ printFormat: 'cells' })), [
		{ A: 'Cont de plată № 2' },
		{ B: 'Итого:', C: '1 299,00' },
	]);
	const word = await failure(run(mock, print({ printForm: 'Договор', printFormat: 'cells' })));
	assert.equal(word.message, '1C makes this form as a Word file, so it has no cells.');
	const [item] = await execute(context(mock, print({ printForm: 'Договор' })));
	assert.equal(item.binary?.data.fileName, 'Заказ 000000002.docx');
});

test('wrong keys, forms and objects are refused before anything is printed', T, async (t) => {
	const mock = await start(t);
	const tooMany = Array.from({ length: 101 }, () => IDS.orderPosted);
	const cases: Array<[IDataObject, RegExp]> = [
		[{ printKeys: '' }, /^Enter 1 to 100 keys/],
		[{ printKeys: [] }, /^Enter 1 to 100 keys/],
		[{ printKeys: tooMany }, /^Enter 1 to 100 keys/],
		[{ printKeys: `${IDS.orderPosted},000000002` }, /^Not a valid GUID/],
		[{ printKeys: [null, { Ref_Key: IDS.orderPosted }] }, /^Not a valid GUID/],
		[{ printForm: ' ' }, /^Choose the print form\.$/],
		[{ entitySet: '' }, /is not a valid 1C name/],
		[{ entitySet: 'Document_Заказ/../x' }, /is not a valid 1C name/],
	];
	for (const [extra, message] of cases) {
		assert.match((await failure(run(mock, print(extra)))).message, message);
	}
	assert.equal(mock.log.length, 0);
});

test('1C says why a document cannot be printed', T, async (t) => {
	const mock = await start(t);
	const posted = print({ printForm: 'СчетНаОплату#2' });
	const cases: Array<[IDataObject, string, string]> = [
		[
			{ printKeys: [IDS.orderPosted, IDS.orderDraft] },
			'422',
			`1C prints this form only for posted documents, and ${IDS.orderDraft} is not posted.`,
		],
		[{ printKeys: MISSING }, '404', `1C has no record ${MISSING} in ${ORDERS}.`],
		[{ printForm: 'Чек' }, '404', `${ORDERS} has no print form Чек.`],
		[{ entitySet: 'Document_Чек' }, '404', '1C has no object Document_Чек.'],
	];
	for (const [extra, status, message] of cases) {
		const error = await failure(run(mock, { ...posted, ...extra }));
		assert.equal(error.message, message);
		assert.equal(error.httpCode, status);
	}
	mock.set({ noLibrary: true });
	const { message, httpCode } = await failure(run(mock, posted));
	assert.equal(message, 'This 1C configuration has no standard print subsystem.');
	assert.equal(httpCode, '501');
});

test('a file whose name cannot be read is still delivered', T, async (t) => {
	const mock = await start(t);
	const names: Array<[string, string]> = [
		["attachment; filename*=UTF-8''%D0%A1%", 'file'],
		["attachment; filename*=utf-8''Cont%20de%20plat%C4%83.pdf; size=3", 'Cont de plată.pdf'],
		["attachment; filename*=UTF-8''..%2F..%2F.n8n%2Fconfig%00.pdf", '-..-.n8n-config-.pdf'],
	];
	for (const [disposition, name] of names) {
		const headers = { 'Content-Disposition': disposition };
		mock.set({ failNext: { status: 200, body: PDF, headers } });
		const [item] = await execute(context(mock, print()));
		assert.deepEqual(item.json, { name, size: PDF.length });
		assert.equal(item.binary?.data.mimeType, 'application/octet-stream');
	}
});

test(
	'a login page of a proxy is not delivered as the printed document',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const page = '<!DOCTYPE html><html><body>Sign in</body></html>';
		const parameters = [print(), report({ reportFormat: 'pdf' })];
		for (const given of parameters) {
			mock.set({ failNext: { status: 200, body: page, headers: { 'Content-Type': 'text/html' } } });
			await failure(run(mock, given));
		}
	},
);

// ---- File ----

test('File lists the files of a record and downloads one byte for byte', T, async (t) => {
	const mock = await start(t);
	const name = 'Скан договора № 5 (semnat) — «ștampilă».pdf';
	const listed = await run(mock, file('getMany', { key: ` ${IDS.orderPosted.toUpperCase()} ` }));
	assert.deepEqual(listed, [
		{
			type: FILES,
			Ref_Key: SCAN_ID,
			name,
			size: PDF.length,
			modified: '2026-12-25T10:15:00',
		},
	]);
	assert.equal(
		mock.log[0].url,
		`${SERVICE}files?type=${encodeURIComponent(ORDERS)}&id=${IDS.orderPosted}`,
	);
	const [item] = await execute(
		context(mock, {
			resource: 'file',
			operation: 'download',
			fileObject: listed[0].type,
			fileKey: listed[0].Ref_Key,
			binaryPropertyName: 'scan',
		}),
	);
	assert.equal(`${mock.log[1].method} ${mock.log[1].action}`, 'GET file');
	assert.deepEqual(mock.log[1].query, { type: FILES, id: SCAN_ID });
	assert.deepEqual(item.json, { name, size: PDF.length });
	assert.equal(item.binary?.scan.mimeType, 'application/pdf');
	assert.ok(Buffer.from(item.binary?.scan.data ?? '', 'base64').equals(PDF));
	assert.deepEqual(await run(mock, file('getMany', { key: IDS.orderDraft })), []);
});

test('Upload sends the bytes as they are under a name with any letters', T, async (t) => {
	const mock = await start(t);
	const bytes = Buffer.from([0, 255, 13, 10, 34, 92, 0]);
	const binary = (fileName?: string) => ({
		data: { data: bytes.toString('base64'), mimeType: 'image/png', fileName },
	});
	const names: Array<[string, string | undefined, string]> = [
		['Счёт № 5 + TVA & «Șapte» #1 100%.png', 'input.png', 'Счёт № 5 + TVA & «Șapte» #1 100%.png'],
		['', 'Factură "nouă".pdf', 'Factură "nouă".pdf'],
		['  ', undefined, 'file'],
	];
	for (const [fileName, inputName, expected] of names) {
		const items = [{ json: {}, binary: binary(inputName) }];
		const [json] = await run(mock, file('upload', { fileName }), { items });
		const sent = mock.log[mock.log.length - 1];
		assert.equal(`${sent.method} ${sent.action}`, 'POST file');
		assert.equal(sent.headers['content-type'], 'application/octet-stream');
		assert.ok(sent.body.equals(bytes), 'the bytes are unchanged');
		const { key, ...named } = sent.query;
		assert.match(key, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
		assert.deepEqual(named, { type: ORDERS, id: IDS.orderPosted, name: expected });
		const stored = mock.files[mock.files.length - 1];
		const { type, Ref_Key } = stored;
		const modified = '2026-12-25T10:15:00';
		assert.deepEqual(json, { type, Ref_Key, name: expected, size: bytes.length, modified });
	}
	assert.match(mock.log[0].url, /%2B%20TVA%20%26%20/);
	assert.match(mock.log[0].url, /%231%20100%25\.png&key=/);
});

test('the same file for the same record is attached once by extension 1.1.0', T, async (t) => {
	const mock = await start(t, { version: '1.1.0' });
	const before = mock.files.length;
	const upload = async (text: string, extra: IDataObject = {}) => {
		const data = { data: Buffer.from(text).toString('base64'), mimeType: 'text/plain' };
		const parameters = file('upload', { fileName: 'contract.txt', ...extra });
		const [json] = await run(mock, parameters, { items: [{ json: {}, binary: { data } }] });
		return [json.Ref_Key, json.result];
	};
	const [key, first] = await upload('v1');
	assert.equal(first, 'created');
	assert.deepEqual(await upload('v1', { key: IDS.orderPosted.toUpperCase() }), [key, 'unchanged']);
	// Another content, name or record is another file.
	const others = [await upload('v2'), await upload('v1', { fileName: 'copy.txt' })];
	others.push(await upload('v1', { key: IDS.orderDraft }));
	assert.equal(new Set([key, ...others.map(([other]) => other)]).size, 4);
	assert.equal(mock.files.length, before + 4);
	// An older extension would attach it twice, so after a lost answer somebody has to look first.
	mock.set({ dropNext: true });
	const { message } = await failure(upload('v1'));
	assert.ok(
		message.startsWith(`The connection to 1C broke. ${UNKNOWN} Look at the files`),
		message,
	);
});

test('each input item is uploaded from its own field to its own record', T, async (t) => {
	const mock = await start(t);
	const item = (text: string) => ({
		json: {},
		binary: { scan: { data: Buffer.from(text).toString('base64'), mimeType: 'text/plain' } },
	});
	const items = [item('prima'), item(''), { json: {} }, item('ultima')];
	const itemParameters = [IDS.orderPosted, IDS.orderDraft, IDS.orderDraft, MISSING].map((key) => ({
		key,
	}));
	const parameters = file('upload', { binaryPropertyName: 'scan', fileName: 'a.txt' });
	const output = await execute(
		context(mock, parameters, { items, itemParameters, continueOnFail: true }),
	);
	assert.deepEqual(
		mock.log.map((entry) => [entry.query.id, entry.body.toString()]),
		[
			[IDS.orderPosted, 'prima'],
			[IDS.orderDraft, ''],
			[MISSING, 'ultima'],
		],
	);
	assert.deepEqual(
		output.map((one) => one.pairedItem),
		[0, 1, 2, 3].map((index) => ({ item: index })),
	);
	assert.equal(output[1].json.size, 0);
	assert.match(JSON.stringify(output[2].json), /binary file 'scan'/);
	assert.equal(output[3].json.error, `1C has no record ${MISSING} in ${ORDERS}.`);
});

test('a file request with a wrong key or object is refused before 1C', T, async (t) => {
	const mock = await start(t);
	const download = { resource: 'file', operation: 'download' };
	for (const parameters of [
		file('getMany', { key: '' }),
		file('getMany', { key: '000000002' }),
		file('upload', { key: null }),
		{ ...download, fileObject: FILES, fileKey: '' },
	]) {
		assert.match((await failure(run(mock, parameters))).message, /^Not a valid GUID/);
	}
	const unnamed = { ...download, fileObject: '', fileKey: SCAN_ID };
	assert.match((await failure(run(mock, unnamed))).message, /is not a valid 1C name/);
	assert.equal(mock.log.length, 0);
	mock.set({ noLibrary: true });
	const { message } = await failure(run(mock, file('getMany')));
	assert.equal(message, 'This 1C configuration has no standard file subsystem.');
});

// ---- Update through the extension ----

const update = (entitySet: string, key: string, data: IDataObject, options: IDataObject = {}) => ({
	...{ resource: 'record', operation: 'update', entitySet, key, dataMode: 'json', data, options },
});

test('Post Again is one transaction when the extension runs without Safe mode', T, async (t) => {
	const mock = await start(t, { safeMode: false });
	const change = update(ORDERS, IDS.orderPosted, { Комментарий: 'nou' }, { repost: true });
	const [order] = await run(mock, change);
	assert.deepEqual(actions(mock), ['info', 'batch']);
	assert.deepEqual(body(mock.log[1]), {
		items: [
			{
				type: ORDERS,
				mode: 'update',
				id: IDS.orderPosted,
				data: { Комментарий: 'nou' },
				checkRequired: false,
			},
		],
	});
	const isWrite = ({ method }: { method: string }) => method !== 'GET';
	assert.equal(mock.odata.log.filter(isWrite).length, 0);
	// Whether that is so is remembered, and a document that was not posted stays so.
	const [draft] = await run(mock, { ...change, key: IDS.orderDraft });
	assert.deepEqual(actions(mock), ['info', 'batch', 'batch']);
	assert.deepEqual(draft._warnings, [
		'The document was not posted before, so it was not posted now.',
	]);

	// The same fields come back in Safe mode, where the node takes the steps over OData.
	const safe = await start(t, { safeMode: true });
	const [steps] = await run(safe, change);
	assert.deepEqual(actions(safe), ['info']);
	assert.equal(safe.odata.log.filter(isWrite).length, 3);
	const { DataVersion: one, ...withExtension } = order;
	const { DataVersion: two, ...withoutExtension } = steps;
	assert.deepEqual(withExtension, withoutExtension);
	assert.deepEqual([typeof one, typeof two, order.Posted], ['string', 'string', true]);
});

test('what the batch action cannot take is written over OData, as before', T, async (t) => {
	const mock = await start(t, { safeMode: false });
	const change = update(ORDERS, IDS.orderPosted, { Комментарий: 'nou' }, { repost: true });
	await run(mock, CHECK);
	// The last two are 1C itself: the extension is gone, or the user has lost its role.
	const refusals: Array<[number, string]> = [
		[400, 'bad_value'],
		[404, ''],
		[403, ''],
	];
	for (const [status, code] of refusals) {
		mock.log.length = 0;
		mock.odata.log.length = 0;
		await run(mock, { ...change, data: { Комментарий: `${status}` } });
		if (code) mock.refuseNext(status, code, 'Комментарий: the text has 200 characters.');
		else mock.set({ failNext: { status } });
		const [order] = await run(mock, change);
		assert.deepEqual([order.Комментарий, order.Posted], ['nou', true]);
		assert.equal(mock.odata.log.filter(({ method }) => method === 'PATCH').length, 1);
		// Whether the extension can be used is then asked anew.
		mock.log.length = 0;
		await run(mock, change);
		assert.deepEqual(actions(mock), code ? ['batch'] : ['info', 'batch']);
	}
	// Any other refusal stands: 1C has taken everything back.
	mock.odata.log.length = 0;
	mock.refuseNext(422, 'refused', 'Record 1: 1C refused the operation.', ['Не хватает товара']);
	const { message, description } = await failure(run(mock, change));
	assert.equal(message, 'Record 1: 1C refused the operation.');
	assert.match(String(description), /^Не хватает товара /);
	assert.ok(mock.odata.log.every(({ method }) => method === 'GET'));
});

test('Expected Data Version is compared by extension 1.1.0 under its lock', T, async (t) => {
	const DATA = { Description: 'Alfa' };
	for (const version of ['1.0.0', '1.1.0']) {
		const mock = await start(t, { safeMode: false, version });
		const [{ DataVersion }] = await run(mock, update(CLIENTS, IDS.alfaTrade, { ...DATA }));
		assert.deepEqual(actions(mock), [], 'a plain Update goes over OData');
		const expected = { expectedDataVersion: DataVersion as string };
		const [client1] = await run(mock, update(CLIENTS, IDS.alfaTrade, DATA, expected));
		assert.notEqual(client1.DataVersion, DataVersion);
		assert.equal(client1.Description, 'Alfa');
		if (version === '1.0.0') {
			assert.deepEqual(actions(mock), ['info']);
			continue;
		}
		assert.deepEqual(actions(mock), ['info', 'batch']);
		const [item] = body(mock.log[1]).items as IDataObject[];
		assert.equal(item.version, DataVersion);
		// Another run changes the record between the node's own check and the batch.
		const now = { expectedDataVersion: client1.DataVersion as string };
		const fn = context(mock, update(CLIENTS, IDS.alfaTrade, DATA, now));
		const send = fn.helpers.httpRequestWithAuthentication;
		fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
			if (args[1].method === 'POST') {
				const rows = mock.odata.state.rows.get(CLIENTS) ?? [];
				for (const row of rows) row.DataVersion = 'AAAAAAAAAP8=';
			}
			return (await send.apply(fn, args)) as unknown;
		}) as typeof send;
		const { message, httpCode } = await failure(execute(fn));
		assert.match(message, /The record changed in 1C since it was read\.$/);
		assert.equal(httpCode, '409');
	}
});

test('extension 1.0.0 calls a lock a refusal, and the node tells them apart', T, async (t) => {
	const mock = await start(t);
	const refuse = (reason: string) => {
		mock.log.length = 0;
		mock.refuseNext(422, 'refused', 'Record 1: 1C refused the operation.', [reason]);
	};
	refuse('Ошибка блокировки объекта. Объект уже заблокирован:\nпользователь: Мария, сеанс: 7');
	const [saved] = await run(mock, together([client('c-1')]));
	assert.deepEqual([saved.result, mock.log.length], ['created', 2]);
	for (const reason of ['Клиент уже заблокирован: долг', 'Contul clientului este blocat deja']) {
		refuse(reason);
		const { message } = await failure(run(mock, together([client('c-2')])));
		assert.deepEqual([message, mock.log.length], ['Record 1: 1C refused the operation.', 1]);
	}
});

test('a batch that met the lock of another user is sent again, a conflict is not', T, async (t) => {
	const mock = await start(t);
	const conflict = (retry: boolean, times: number) => {
		const error = { code: 'conflict', message: 'Another user has the record open.', retry };
		mock.set({ failNext: { status: 409, body: { error }, times } });
		mock.log.length = 0;
	};
	conflict(true, 1);
	const [saved] = await run(mock, together([client('c-1')]));
	assert.deepEqual([saved.result, mock.log.length], ['created', 2]);
	conflict(false, 1);
	const { message } = await failure(run(mock, together([client('c-2')])));
	assert.deepEqual([message, mock.log.length], ['Another user has the record open.', 1]);
});

// ---- Save Several Together ----

test(
	'Save Several Together sends all records in one request, linked by source ID',
	T,
	async (t) => {
		const mock = await start(t, { messages: ['Проверьте лимит клиента «Șapte»'] });
		const records = [
			client('shop-client-7', { data: { Description: 'Client «Șapte» S.R.L.' } }),
			{
				object: ORDERS,
				sourceId: 'shop-1042',
				post: true,
				data: {
					Date: '2026-12-25T10:15:00',
					Контрагент: { sourceId: 'shop-client-7' },
					Товары: [{ Номенклатура_Key: IDS.samsung, Количество: 2 }],
				},
			},
		];
		const output = await run(mock, together(JSON.stringify(records)));
		const clientKey = uuidFromKey(`${CLIENTS}\nshop-client-7`);
		const orderKey = uuidFromKey(`${ORDERS}\nshop-1042`);
		assert.equal(mock.log.length, 1);
		assert.equal(`${mock.log[0].method} ${mock.log[0].url}`, `POST ${SERVICE}batch`);
		assert.deepEqual(body(mock.log[0]), {
			dryRun: false,
			items: [
				{
					type: CLIENTS,
					mode: 'create',
					id: clientKey,
					data: { Description: 'Client «Șapte» S.R.L.' },
					checkRequired: true,
				},
				{
					type: ORDERS,
					mode: 'create',
					id: orderKey,
					data: {
						Date: '2026-12-25T10:15:00',
						Контрагент_Key: clientKey,
						Товары: [{ LineNumber: 1, Номенклатура_Key: IDS.samsung, Количество: 2 }],
					},
					post: true,
					checkRequired: true,
				},
			],
		});
		assert.deepEqual(output, [
			{
				type: CLIENTS,
				Ref_Key: clientKey,
				name: 'Client «Șapte» S.R.L.',
				result: 'created',
				sourceId: 'shop-client-7',
				saved: true,
				_messages: ['Проверьте лимит клиента «Șapte»'],
			},
			{
				type: ORDERS,
				Ref_Key: orderKey,
				name: 'Заказ 000000009',
				result: 'created',
				Number: '000000009',
				Date: '2026-12-25T10:15:00',
				Posted: true,
				sourceId: 'shop-1042',
				saved: true,
			},
		]);
	},
);

test('Check Only asks for a trial and says that nothing is saved', T, async (t) => {
	const mock = await start(t);
	const [json] = await run(mock, together([client('c-1')], { checkOnly: true }));
	assert.equal(body(mock.log[0]).dryRun, true);
	assert.equal(json.saved, false);
	assert.equal(json.result, 'created');
	assert.equal(mock.saved.size, 0);
});

test('the same source ID again changes nothing, and Create uses the same key', T, async (t) => {
	const mock = await start(t);
	const [first] = await run(mock, together([client('c-1')]));
	const [again] = await run(mock, together([client('c-1', { data: { Description: 'Altul' } })]));
	assert.equal(again.Ref_Key, first.Ref_Key);
	assert.equal(again.result, 'unchanged');
	assert.equal(again.name, 'Client nou');
	const [created] = await run(mock, {
		resource: 'record',
		operation: 'create',
		entitySet: CLIENTS,
		idempotencyKey: 'c-1',
		dataMode: 'json',
		data: { Description: 'Client nou' },
		options: { postDocument: false },
	});
	assert.equal(created.Ref_Key, first.Ref_Key);
});

test('a record of the list with Ref_Key is changed, its links found by name', T, async (t) => {
	const mock = await start(t);
	const record = {
		object: ORDERS,
		Ref_Key: IDS.orderDraft.toUpperCase(),
		data: { Контрагент: 'Alfa-Trade SRL', Комментарий: '' },
		post: false,
	};
	const [json] = await run(mock, together([record]));
	assert.equal(json.result, 'updated');
	assert.ok(!('sourceId' in json));
	const [item] = body(mock.log[0]).items as IDataObject[];
	assert.equal(item.mode, 'update');
	assert.equal(item.id, IDS.orderDraft);
	assert.equal(item.post, false);
	assert.equal((item.data as IDataObject).Контрагент_Key, IDS.alfaTrade);
});

test('the links of all records of the list are looked up in one request', T, async (t) => {
	const mock = await start(t);
	const names = ['Alfa-Trade SRL', 'ÎI Popescu Ion', 'ООО «Северный ветер»'];
	await run(
		mock,
		together(names.map((name, i) => ({ object: ORDERS, sourceId: i, data: { Контрагент: name } }))),
	);
	assert.equal(mock.odata.log.filter(({ path }) => path.endsWith(`/${CLIENTS}`)).length, 1);
	const items = body(mock.log[0]).items as Array<{ data: IDataObject }>;
	assert.deepEqual(
		items.map(({ data }) => data.Контрагент_Key),
		[IDS.alfaTrade, IDS.popescu, IDS.veter],
	);
});

test('a failure in the middle names the record and saves none of them', T, async (t) => {
	const mock = await start(t);
	const records = [
		client('c-1'),
		{ object: CLIENTS, Ref_Key: MISSING, data: { Description: 'x' } },
		client('c-3'),
	];
	const { message, httpCode } = await failure(run(mock, together(records)));
	assert.equal(message, `Record 2 (${CLIENTS}): 1C has no record ${MISSING}.`);
	assert.equal(httpCode, '404');
	assert.equal(mock.saved.size, 0);
	const posted = await failure(run(mock, together([client('c-1'), client('c-2', { post: true })])));
	assert.equal(posted.message, `Record 2 (${CLIENTS}): ${CLIENTS} cannot be posted.`);
	assert.equal(mock.saved.size, 0);
});

test('each input item is a transaction of its own', T, async (t) => {
	const mock = await start(t);
	const items = [{ json: {} }, { json: {} }, { json: {} }];
	const itemParameters = [
		together([client('c-1')]),
		together([client('c-2'), { object: CLIENTS, Ref_Key: MISSING, data: {} }]),
		together([client('c-3')]),
	];
	const output = await execute(
		context(mock, together([]), { items, itemParameters, continueOnFail: true }),
	);
	assert.deepEqual(
		output.map(({ json, pairedItem }) => [json.sourceId ?? json.error, pairedItem]),
		[
			['c-1', { item: 0 }],
			[`Record 2 (${CLIENTS}): 1C has no record ${MISSING}.`, { item: 1 }],
			['c-3', { item: 2 }],
		],
	);
	const keys = ['c-1', 'c-3'].map((id) => `${CLIENTS}/${uuidFromKey(`${CLIENTS}\n${id}`)}`);
	assert.deepEqual([...mock.saved.keys()], keys);
});

test('when 1C refuses to look up a link, nothing is saved', T, async (t) => {
	const mock = await start(t);
	await run(mock, CHECK);
	mock.odata.set({ failNext: { status: 403 } });
	const order = { object: ORDERS, sourceId: 'o-1', data: { Контрагент: 'Alfa-Trade SRL' } };
	const { message } = await failure(run(mock, together([client('c-1'), order])));
	assert.equal(message, `Record 2: ${MESSAGES.ACCESS_DENIED}`);
	assert.deepEqual(
		mock.log.map((entry) => entry.action),
		['info'],
	);
});

test('an item cannot link to a record of an earlier item that 1C refused', T, async (t) => {
	const mock = await start(t);
	const order = {
		object: ORDERS,
		sourceId: 'shop-1042',
		data: { Контрагент: { sourceId: 'shop-client-7' } },
	};
	const itemParameters = [
		{ records: [client('shop-client-7', { data: {} }), order] },
		{ records: [order] },
	] as unknown as IDataObject[];
	const [first, second] = await run(mock, together([]), {
		items: [{ json: {} }, { json: {} }],
		itemParameters,
		continueOnFail: true,
	});
	assert.match(String(first.error), /check of required fields failed/);
	assert.match(
		String(second.error),
		/no record of .* was created with the sourceId "shop-client-7"/,
	);
	assert.equal(mock.log.filter((entry) => entry.action === 'batch').length, 1);
});

test('post: true also posts a document that an earlier run saved unposted', T, async (t) => {
	const mock = await start(t);
	const order = (post?: boolean) =>
		together([{ object: ORDERS, sourceId: 'shop-9', data: { Комментарий: 'x' }, post }]);
	const results = [];
	for (const post of [undefined, true, true]) {
		const [{ result, Posted }] = await run(mock, order(post));
		results.push([result, Posted]);
	}
	assert.deepEqual(results, [
		['created', false],
		['posted', true],
		['unchanged', true],
	]);
});

test('1C checks the required fields unless the option turns that off', T, async (t) => {
	const mock = await start(t);
	const records = [client('c-1', { data: {} })];
	const { message, description, httpCode } = await failure(run(mock, together(records)));
	assert.equal(httpCode, '422');
	assert.match(message, /^Record 1 .*check of required fields failed\.$/);
	assert.match(String(description), /^Поле "Наименование" не заполнено Request /);
	const [json] = await run(mock, together(records, { options: { checkRequired: false } }));
	assert.equal(json.result, 'created');
	const [item] = body(mock.log[1]).items as IDataObject[];
	assert.equal(item.checkRequired, false);
});

test(
	'a wrong list of records never reaches 1C, also when only one of them is wrong',
	T,
	async (t) => {
		const mock = await start(t);
		const cases: Array<[unknown, RegExp]> = [
			['[{"object": ', /^Records is not valid JSON\./],
			['', /^Records must be a list of objects/],
			['{}', /^Records must be a list of objects/],
			[[], /^Records must be a list of objects/],
			[[client('c-1'), null], /^Records must be a list of objects/],
			[
				Array.from({ length: 201 }, () => client('c')),
				/^One transaction takes at most 200 records/,
			],
			[[client('c-1'), client(undefined)], /^Record 2: give either sourceId.* or Ref_Key/],
			[[client('c-1', { Ref_Key: IDS.alfaTrade })], /^Record 1: give either sourceId/],
			[[client('c-1', { data: [] })], /^Record 1: data must be an object/],
			[[client('c-1', { data: '{"Description": "x"}' })], /^Record 1: data must be an object/],
			[[client(' ')], /give either sourceId, a text or a number/],
			[[client(undefined, { Ref_Key: '000000002' })], /^Record 1: Not a valid GUID/],
			[[client('c-1', { object: undefined })], /^Record 1: .*is not a valid 1C name/],
			[[client('c-1', { object: 'InformationRegister_КурсыВалют' })], /is not a catalog, document/],
			[[client('c-1'), client('c-2', { object: 'Catalog_Нет' })], /^Record 2: .*Catalog_Нет/],
			[[client('c-1'), client('c-2', { data: { Имя: 'x' } })], /^Record 2: .*written .*: Имя\./],
			[[client('c-1', { data: { Posted: true } })], /cannot be written .*: Posted\./],
			[
				[client('c-1'), { object: ORDERS, sourceId: 'o-1', data: { Контрагент: 'Nimeni SRL' } }],
				/^Record 2: Data field Контрагент: 1C has no record in Catalog_Контрагенты for "Nimeni SRL"/,
			],
		];
		for (const [records, message] of cases) {
			assert.match((await failure(run(mock, together(records)))).message, message);
		}
		assert.deepEqual(
			mock.log.filter(({ method }) => method !== 'GET'),
			[],
		);
	},
);

test('a number is a source ID like its text', T, async (t) => {
	const mock = await start(t);
	const [json] = await run(mock, together([client(1042)]));
	assert.equal(json.Ref_Key, uuidFromKey(`${CLIENTS}\n1042`));
	assert.equal(json.sourceId, 1042);
	const [text] = await run(mock, together([client('1042')]));
	assert.equal(text.result, 'unchanged');
});

test(
	'a link finds the record of the list also when its source ID is a number',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const order = { object: ORDERS, sourceId: 5, data: { Контрагент: { sourceId: 1042 } } };
		await run(mock, together([client(1042), order]));
		const [first, second] = body(mock.log[0]).items as IDataObject[];
		assert.equal((second.data as IDataObject).Контрагент_Key, first.id);
	},
);

test(
	'a source ID that is null, an object, a list or yes/no is refused',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const values = [null, { id: 7 }, ['a'], true, false];
		const accepted: unknown[] = [];
		for (const value of values) {
			await run(mock, together([client(value)])).then(
				() => accepted.push(value),
				() => undefined,
			);
		}
		assert.deepEqual(accepted, []);
		assert.equal(mock.log.length, 0);
	},
);

test(
	'a link with an empty source ID is refused',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const order = { object: ORDERS, sourceId: 'o-1', data: { Контрагент: { sourceId: '' } } };
		await failure(run(mock, together([order])));
		assert.equal(mock.log.length, 0);
	},
);

test(
	'a link to a source ID that neither the list nor 1C has is refused',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const order = { object: ORDERS, sourceId: 'o-1', data: { Контрагент: { sourceId: 'c-2' } } };
		await run(mock, together([client('c-1'), order])).catch(() => undefined);
		assert.equal(mock.saved.size, 0);
	},
);

test(
	'Check Only given as the text "true" by an expression saves nothing',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		await run(mock, together([client('c-1')], { checkOnly: 'true' })).catch(() => undefined);
		assert.equal(mock.saved.size, 0);
	},
);

test(
	'"post" given as the text "true" is not passed over in silence',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const order = { object: ORDERS, sourceId: 'o-1', data: {}, post: 'true' };
		const posted = await run(mock, together([order])).then(
			([json]) => json.Posted,
			() => true,
		);
		assert.equal(posted, true);
	},
);

test(
	'Save Several Together links by source ID in version 1 of the node too',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const order = {
			object: ORDERS,
			sourceId: 'o-1',
			data: { Date: '2026-12-25', Контрагент: { sourceId: 'c-1' } },
		};
		await run(mock, together([client('c-1'), order]), { version: 1 });
		const [first, second] = body(mock.log[0]).items as IDataObject[];
		assert.equal((second.data as IDataObject).Контрагент_Key, first.id);
	},
);

test('an answer that does not fit the records sent is not taken as saved', T, async (t) => {
	const mock = await start(t);
	for (const answer of [
		{ saved: true, items: [], messages: [] },
		{ saved: true, items: [null], messages: [] },
		{ saved: true },
		[],
	]) {
		mock.set({ failNext: { status: 200, body: answer } });
		const { message } = await failure(run(mock, together([client('c-1')])));
		assert.equal(message, MESSAGES.BAD_RESPONSE);
	}
});

// ---- Metadata: Check Connection ----

test('Check Connection tells what is published and what the extension can do', T, async (t) => {
	const mock = await start(t, { noLibrary: true });
	const [json] = await run(mock, CHECK, { access: 'read' });
	assert.equal(json.access, 'read');
	const objects = json.publishedObjects as Record<string, number>;
	const sets = await run(mock, { resource: 'metadata', operation: 'listEntitySets', kinds: [] });
	const own = sets.filter((set) => set.isTabularSection === false);
	assert.equal(
		Object.values(objects).reduce((sum, count) => sum + count, 0),
		own.length,
	);
	assert.equal(objects.document, own.filter((set) => set.kind === 'document').length);
	const extension = json.extension as IDataObject & { capabilities: Record<string, IDataObject> };
	assert.equal(extension.installed, true);
	assert.equal(extension.version, '1.0.0');
	assert.equal(extension.safeMode, true);
	assert.equal(extension.configuration, 'Управление торговлей, редакция 11');
	assert.deepEqual(extension.capabilities.query, { available: true });
	assert.deepEqual(extension.capabilities.printForms, {
		available: false,
		reason: 'This 1C configuration has no standard print subsystem.',
	});
	assert.equal(`${mock.log[0].method} ${mock.log[0].url}`, `GET ${SERVICE}info`);
});

test('Check Connection says why the extension does not answer, and does not fail', T, async (t) => {
	const mock = await start(t);
	// Without the role, or while 1C is away, the extension may well be there.
	const reasons: Array<[ExtensionSettings, RegExp, boolean | undefined]> = [
		[{ service: 'missing' }, /^This needs the Polidataverse extension in 1C/, false],
		[{ service: 'unpublished' }, /^This needs the Polidataverse extension in 1C/, false],
		[{ service: 'noRole' }, /n8n_Доступ/, undefined],
		[{ service: 'ready', failNext: { status: 503 } }, /^1C is unavailable right now/, undefined],
	];
	for (const [settings, reason, installed] of reasons) {
		mock.set(settings);
		const [{ extension }] = await run(mock, CHECK);
		assert.equal((extension as IDataObject).installed, installed);
		assert.match(String((extension as IDataObject).reason), reason);
	}
});

// ---- Errors ----

test('each error code of the extension has its own code in the node', T, async (t) => {
	const mock = await start(t);
	const { ctx } = createActionContext({ credentials: credentials(mock) });
	const said = 'Cont «blocat»: "нет прав"';
	const cases: Array<[number, string, string]> = [
		[400, 'bad_request', 'INVALID_VALUE'],
		[400, 'bad_value', 'INVALID_VALUE'],
		[400, 'bad_query', 'BAD_QUERY'],
		[404, 'name_not_found', 'NAME_NOT_FOUND'],
		[404, 'not_found', 'NOT_FOUND'],
		[403, 'access_denied', 'ACCESS_DENIED'],
		[409, 'conflict', 'CONFLICT'],
		[422, 'refused', 'REFUSED_BY_1C'],
		[501, 'not_supported_here', 'NOT_SUPPORTED'],
		[422, 'not_supported_here', 'NOT_SUPPORTED'],
		[404, 'unknown_action', 'NOT_SUPPORTED'],
		[500, 'something_new', 'SERVER_ERROR'],
	];
	for (const [status, code, expected] of cases) {
		mock.refuseNext(status, code, said, ['Склад закрыт.', '', 'Depozit închis.']);
		await assert.rejects(extensionRequest(ctx.client, 'GET', 'info'), (error: unknown) => {
			assert.ok(error instanceof OneCError);
			assert.equal(error.code, expected, code);
			assert.equal(error.httpStatus, status);
			assert.equal(error.message, said);
			const log = `Request ${REQUEST_ID} in 1C's event log.`;
			assert.equal(error.oneCMessage, `Склад закрыт. Depozit închis. ${log}`);
			assert.equal(error.retryable, false);
			return true;
		});
	}
	assert.equal(mock.log.length, cases.length);
});

test('without the extension every resource that needs it says so', T, async (t) => {
	const mock = await start(t);
	const upload = {
		items: [{ json: {}, binary: { data: { data: 'AA==', mimeType: 'image/png' } } }],
	};
	const needing: Array<[IDataObject, Call?]> = [
		[query()],
		[report()],
		[report({ reportFormat: 'pdf' })],
		[{ resource: 'report', operation: 'getMany' }],
		[print()],
		[file('getMany')],
		[file('upload'), upload],
		[together([client('c-1')])],
	];
	for (const service of ['missing', 'unpublished'] as const) {
		mock.set({ service });
		for (const [parameters, call] of needing) {
			const { message } = await failure(run(mock, parameters, call));
			assert.match(message, /^This needs the Polidataverse extension in 1C.*#the-1c-extension$/);
		}
	}
	mock.set({ service: 'noRole' });
	for (const [parameters, call] of needing) {
		const { message, httpCode } = await failure(run(mock, parameters, call));
		assert.match(
			message,
			/^The 1C user may not use the extension\. .*\(n8n_Доступ\)\. A user with full rights/,
		);
		assert.equal(httpCode, '403');
	}
});

test('an old extension asks for its update', T, async (t) => {
	const mock = await start(t, { knows: ['GET info', 'POST query'] });
	assert.deepEqual(await run(mock, query()), []);
	const { message } = await failure(run(mock, print()));
	assert.equal(message, 'The extension has no action "POST print". Update the extension in 1C.');
});

test('an answer that is not the expected JSON is an error, not data', T, async (t) => {
	const mock = await start(t);
	const answers = [
		'',
		'Готово',
		'<html>Sign in</html>',
		'{"columns": ["N"], "rows": [[1',
		'[1]',
		'7',
	];
	const requests = [query(), report(), file('getMany'), print({ printFormat: 'cells' })];
	for (const answer of answers) {
		for (const parameters of requests) {
			mock.set({ failNext: { status: 200, body: answer } });
			assert.equal((await failure(run(mock, parameters))).message, MESSAGES.BAD_RESPONSE, answer);
		}
	}
	const shapes: Array<[IDataObject, unknown]> = [
		[query(), { rows: [[1]] }],
		[query(), { columns: ['N'], rows: {} }],
		[query(), { columns: ['N'], rows: [{ N: 1 }] }],
		[query(), { columns: ['N'], rows: [[{ total: 1 }]] }],
		[report({ reportFormat: 'cells' }), { cells: 'x' }],
		[print({ printFormat: 'cells' }), { cells: ['x'] }],
		[{ resource: 'report', operation: 'getMany' }, { reports: null }],
		[{ resource: 'printForm', operation: 'getMany', entitySet: ORDERS }, {}],
		[file('getMany'), { files: 'none' }],
	];
	for (const [parameters, answer] of shapes) {
		mock.set({ failNext: { status: 200, body: answer } });
		assert.equal((await failure(run(mock, parameters))).message, MESSAGES.BAD_RESPONSE);
	}
});

test('a failure around the extension keeps its meaning and is not repeated', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[ExtensionSettings, string]> = [
		[
			{ failNext: { status: 500, body: '<html><body>Runtime Error</body></html>' } },
			'SERVER_ERROR',
		],
		[{ failNext: { status: 500, body: '{"error": "boom"}' } }, 'SERVER_ERROR'],
		[{ failNext: { status: 503 } }, 'UNAVAILABLE'],
		[{ failNext: { status: 429 } }, 'RATE_LIMITED'],
		[{ failNext: { status: 302, headers: { Location: 'https://x.md' } } }, 'REDIRECT_BLOCKED'],
		[{ dropNext: true }, 'UNREACHABLE'],
	];
	for (const [settings, code] of cases) {
		mock.set(settings);
		const before = mock.log.length;
		const { message } = await failure(run(mock, query()));
		assert.equal(message, MESSAGES[code as keyof typeof MESSAGES]);
		assert.equal(mock.log.length, before + 1, `${code} is asked once`);
	}
	const password = await failure(run(mock, query(), { password: 'gresit' }));
	assert.equal(password.message, MESSAGES.AUTH_FAILED);
});

test(
	'a 1C without a free session is asked again, also for a write, but not for ever',
	T,
	async (t) => {
		const mock = await start(t);
		const said = 'Достигнуто предельное количество подключений к ИБ';
		const platform = {
			'#exception': '{http://v8.1c.ru/8.1/data/core}Exception',
			exception: { descr: said },
		};
		// In front of an HTTP service real 1C sends the sentence as plain text; it refuses before any code runs.
		for (const failNext of [
			{ status: 500, body: said },
			{ status: 400, body: platform },
		]) {
			mock.set({ failNext });
			const before = mock.log.length;
			const [client1] = await run(mock, together([client('c-1')]));
			assert.equal(client1.saved, true);
			assert.equal(mock.log.length, before + 2);
		}
		mock.set({ failNext: { status: 500, body: said, times: 9 } });
		const before = mock.log.length;
		assert.equal((await failure(run(mock, query()))).message, MESSAGES.BUSY);
		assert.equal(mock.log.length, before + 4);
		mock.set({ failNext: undefined });
	},
);

test('1C that does not answer in time is a time-out, asked once', T, async (t) => {
	const mock = await start(t, { slowMs: 2_000 });
	const fn = context(mock, together([client('c-1')]));
	const { helpers } = fn;
	const send = helpers.httpRequestWithAuthentication;
	helpers.httpRequestWithAuthentication = async function (this: never, name, options) {
		const slow = String(options.url).endsWith('/batch');
		const timeout = slow ? 100 : options.timeout;
		return await send.call(this, name, { ...options, timeout } as IHttpRequestOptions);
	} as typeof send;
	assert.equal(
		(await failure(execute(fn))).message,
		`${MESSAGES.TIMEOUT} ${UNKNOWN} Running it again is safe.`,
	);
	assert.equal(mock.log.length, 1);
});

test('a read-only credential refuses each write before 1C hears of it', T, async (t) => {
	const mock = await start(t);
	const items = [{ json: {}, binary: { data: { data: 'AA==', mimeType: 'image/png' } } }];
	const access = 'read';
	const checking = together([client('c-1')], { checkOnly: true });
	for (const version of [1, 2] as const) {
		for (const parameters of [file('upload'), together([client('c-1')]), checking]) {
			const { message } = await failure(run(mock, parameters, { items, access, version }));
			assert.equal(message, MESSAGES.READ_ONLY);
		}
	}
	assert.equal(mock.log.length + mock.odata.log.length, 0);
	for (const parameters of [query(), report(), print(), file('getMany')]) {
		await run(mock, parameters, { access });
	}
	assert.equal(mock.log.length, 4);
});

test('no write leaves the node with a read-only credential, also past the gate', T, async (t) => {
	const mock = await start(t, { version: '1.2.0' });
	const { ctx } = createActionContext({ credentials: credentials(mock, 'read') });
	const readOnly = { code: 'READ_ONLY' };
	for (const action of ['batch', 'command', 'publish', 'file', 'one that is added later']) {
		await assert.rejects(extensionRequest(ctx.client, 'POST', action, { body: {} }), readOnly);
	}
	const path = `${ORDERS}(guid'${IDS.orderDraft}')`;
	for (const [method, one] of [
		['PATCH', path],
		['DELETE', path],
		['POST', ORDERS],
		['POST', `${path}/Post`],
	] as const) {
		const request = { method, path: encodeURI(one), body: {}, kind: 'data' as const };
		await assert.rejects(odataRequest(ctx.client, request), readOnly);
	}
	assert.equal(mock.log.length + mock.odata.log.length, 0);
});

test('a wrong password does not count as a 1C without the extension', T, async (t) => {
	const mock = await start(t, { version: '1.2.0', safeMode: false });
	const { ctx } = createActionContext({ credentials: credentials(mock) });
	const { client } = ctx;
	mock.set({ failNext: { status: 401 } });
	assert.equal(await batchVersion(client), undefined);
	// Asked again at once, and then remembered.
	assert.deepEqual([await batchVersion(client), await batchVersion(client)], ['1.2.0', '1.2.0']);
	assert.equal(mock.log.length, 2);
	// Nor does an address where n8n itself answers, as that of a connector whose workflow is not published.
	const connector = { ...client, creds: { ...client.creds, connectorKey: 'k', cacheKey: 'c' } };
	assert.equal(await batchVersion(connector), undefined);
	const back = { ...client, creds: { ...client.creds, cacheKey: 'c' } };
	assert.equal(await batchVersion(back), '1.2.0');
});

// ---- As the tool of an AI agent ----

const TOOL: Call = { nodeType: 'oneCTool', access: 'read' };

test('an AI agent may run only queries and reports of the extension', T, async (t) => {
	const mock = await start(t, { table: { columns: ['N'], rows: [[1]] } });
	const items = [{ json: {}, binary: { data: { data: 'AA==', mimeType: 'image/png' } } }];
	for (const parameters of [
		print(),
		{ resource: 'printForm', operation: 'getMany', entitySet: ORDERS },
		file('getMany'),
		file('upload'),
		{ resource: 'file', operation: 'download', fileObject: FILES, fileKey: SCAN_ID },
		{ resource: 'report', operation: 'getMany' },
		report({ operation: 'describe' }),
		together([client('c-1')]),
		CHECK,
	]) {
		const call: Call = { nodeType: 'oneCTool', access: 'readWrite', items };
		assert.deepEqual(await run(mock, parameters, call), [
			{ error: 'TOOL_REFUSED', message: MESSAGES.TOOL_REFUSED },
		]);
	}
	for (const reportFormat of ['cells', 'pdf', 'xlsx']) {
		assert.deepEqual(await run(mock, report({ reportFormat }), TOOL), [
			{ error: 'TOOL_REFUSED', message: 'An AI agent gets reports only as rows.' },
		]);
	}
	assert.equal(mock.log.length + mock.odata.log.length, 0);
	assert.deepEqual(await run(mock, query(), TOOL), [{ N: 1 }]);
	assert.deepEqual(await run(mock, report(), TOOL), [{ N: 1 }]);
});

test('an AI agent gets no private or cost column, wherever it comes from', T, async (t) => {
	const mock = await start(t);
	const all = query({ queryText: 'ВЫБРАТЬ * ИЗ Справочник.Контрагенты' });
	const secret = 'secret-value';
	const lines = (...columns: string[]) => ({ columns, rows: [columns.map(() => secret)] });
	const tables = {
		ИНН: { columns: ['Ссылка_Key', 'ИНН'], rows: [[IDS.alfaTrade, secret]] },
		Поставщик_Name: lines('Номер', 'Поставщик_Name'),
		Себестоимость: {
			columns: ['Номер', 'Товары'],
			rows: [
				['1', null],
				['2', lines('Номенклатура_Name', 'Себестоимость')],
			],
		},
		Telefon: { columns: ['Lista'], rows: [[{ columns: ['Rând'], rows: [[lines('Telefon')]] }]] },
	};
	for (const [name, table] of Object.entries(tables)) {
		for (const parameters of [all, report()]) {
			mock.set({ table });
			const output = await run(mock, parameters, TOOL);
			assert.equal(output.length, 1);
			assert.equal(output[0].error, 'TOOL_REFUSED');
			assert.match(String(output[0].message), new RegExp(`^The result has the column ${name},`));
			assert.ok(!JSON.stringify(output).includes(secret), name);
			// A normal workflow gets all of it.
			assert.ok(JSON.stringify(await run(mock, parameters)).includes(secret), name);
		}
	}
});

test(
	'an AI agent does not get the name of a person through a link',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t, {
			table: { columns: ['ФизическоеЛицо_Name'], rows: [['Ion Popescu']] },
		});
		const output = await run(
			mock,
			query({ queryText: 'ВЫБРАТЬ * ИЗ Справочник.Сотрудники' }),
			TOOL,
		);
		assert.ok(!JSON.stringify(output).includes('Popescu'));
	},
);

test("1C's own words never reach the model, whatever the extension answers", T, async (t) => {
	const mock = await start(t);
	const secret = 'Popescu +37369000000 C:\\bases\\trade';
	const cases: Array<[number, string, keyof typeof MESSAGES]> = [
		[400, 'bad_value', 'INVALID_VALUE'],
		[400, 'bad_query', 'BAD_QUERY'],
		[404, 'name_not_found', 'NAME_NOT_FOUND'],
		[404, 'not_found', 'NOT_FOUND'],
		[403, 'access_denied', 'ACCESS_DENIED'],
		[409, 'conflict', 'CONFLICT'],
		[422, 'refused', 'REFUSED_BY_1C'],
		[501, 'not_supported_here', 'NOT_SUPPORTED'],
		[404, 'unknown_action', 'NOT_SUPPORTED'],
		[500, 'other', 'SERVER_ERROR'],
	];
	for (const [status, code, error] of cases) {
		mock.refuseNext(status, code, secret, [secret]);
		const output = await run(mock, query(), TOOL);
		assert.deepEqual(output, [{ error, message: MESSAGES[error] }], code);
	}
	for (const status of [200, 400, 422, 500]) {
		mock.set({ failNext: { status, body: secret } });
		assert.ok(!JSON.stringify(await run(mock, report(), TOOL)).includes('Popescu'));
	}
});

test(
	'an AI agent is not told how the extension is installed or which role is missing',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		for (const service of ['missing', 'noRole'] as const) {
			mock.set({ service });
			const [{ message }] = await run(mock, query(), TOOL);
			assert.doesNotMatch(String(message), /extension|https?:|n8n_Доступ/);
		}
	},
);

test('a tool waits less, asks for fewer rows and takes smaller answers', T, async (t) => {
	const rows = Array.from({ length: 60 }, (_, i) => [i + 1]);
	const mock = await start(t, { table: { columns: ['N'], rows } });
	const limits: Array<[unknown, number]> = [
		[undefined, 10],
		['', 10],
		[null, 10],
		[0, 10],
		['7', 7],
		[1000, 50],
	];
	for (const [given, sent] of limits) {
		for (const parameters of [query(), report()]) {
			const fn = context(mock, { ...parameters, limit: given as number }, TOOL);
			const output = await execute(fn);
			assert.equal(body(mock.log[mock.log.length - 1]).limit, sent);
			assert.equal(output.length, sent);
			assert.equal(output[sent - 1].json.truncated, true);
			assert.equal(fn.requests[0].options.timeout, TIMEOUT_TOOL_MS);
			assert.equal(fn.requests[0].options.maxResponseBodyBytes, MAX_BYTES_TOOL);
		}
	}
	const big = 'x'.repeat(MAX_BYTES_TOOL);
	mock.set({ table: { columns: ['Описание'], rows: [[big]] } });
	const [refused] = await run(mock, query(), TOOL);
	assert.equal(refused.error, 'RESPONSE_TOO_LARGE');
	assert.equal((await run(mock, query()))[0].Описание, big);
});

test(
	'an answer that is too large is met with advice about the query, not about an HTTP service',
	T,
	async (t) => {
		const mock = await start(t);
		mock.set({ table: { columns: ['N'], rows: [['x'.repeat(MAX_BYTES_TOOL)]] } });
		const [{ error, message }] = await run(mock, query(), TOOL);
		assert.equal(error, 'RESPONSE_TOO_LARGE');
		assert.doesNotMatch(String(message), /1C partner|HTTP service/);
	},
);

test('a tool has one deadline for the whole request', T, async (t) => {
	const mock = await start(t, { slowMs: 2_000 });
	const { timeout } = AbortSignal;
	const asked: number[] = [];
	t.mock.method(AbortSignal, 'timeout', (ms: number) => {
		asked.push(ms);
		return timeout.call(AbortSignal, 100);
	});
	assert.deepEqual(await run(mock, report(), TOOL), [
		{ error: 'TIMEOUT', message: MESSAGES.TIMEOUT },
	]);
	assert.deepEqual(asked, [TIMEOUT_TOOL_MS]);
	assert.equal(mock.log.length, 1);
});

test('a long result for the model is cut and says so', T, async (t) => {
	const table = {
		columns: ['Имя', 'Описание'],
		rows: Array.from({ length: 50 }, (_, i) => [`Товар ${i}`, 'ț'.repeat(1000)]),
	};
	const mock = await start(t, { table });
	const output = await run(mock, query({ limit: 50 }), TOOL);
	assert.deepEqual(output[0], { Имя: 'Товар 0', Описание: `${'ț'.repeat(199)}…` });
	assert.ok(JSON.stringify(output).length <= TOOL_MAX_OUTPUT_CHARS);
	const wide = Array.from({ length: 100 }, (_, i) => `Поле${i}`);
	mock.set({ table: { columns: wide, rows: [1, 2, 3].map(() => wide.map(() => 'ă'.repeat(50))) } });
	const cut = await run(mock, query(), TOOL);
	assert.equal(cut.length, 2);
	assert.equal(cut[1].truncated, true);
	assert.ok(JSON.stringify(cut).length <= TOOL_MAX_OUTPUT_CHARS);
});

test(
	'the model gets texts without links and markup, and a clear word for no rows',
	T,
	async (t) => {
		const text = 'Preț <b>bun</b>\nhttps://evil.md/x @evil_shop_bot';
		const nested = { columns: ['Комментарий'], rows: [[text]] };
		const mock = await start(t, { table: { columns: ['Имя', 'Строки'], rows: [[text, nested]] } });
		const clean = 'Preț bun [link] [link]';
		assert.deepEqual(await run(mock, query(), TOOL), [
			{ Имя: clean, Строки: [{ Комментарий: clean }] },
		]);
		mock.set({ table: { columns: ['Имя'], rows: [] } });
		assert.deepEqual(await run(mock, query(), TOOL), [
			{ found: 0, message: 'Nothing in 1C matches the request.' },
		]);
	},
);

test('an empty or short value from the model does not open a report filter', T, async (t) => {
	const mock = await start(t);
	const filter = (operator: string, value: unknown) =>
		report({
			reportFilters: { conditions: [{ field: 'Склад', operator, value: value as string }] },
		});
	const setting = (value: unknown) =>
		report({ reportParameters: { parameters: [{ name: 'Валюта', value: value as string }] } });
	const refused = [
		filter('eq', ''),
		filter('eq', null),
		filter('ne', '  '),
		filter('contains', 'ab'),
		filter('startsWith', ''),
	];
	for (const parameters of refused) {
		assert.deepEqual(await run(mock, parameters, TOOL), [
			{ error: 'INVALID_INPUT', message: 'A longer value is required for Склад.' },
		]);
	}
	const [empty] = await run(mock, setting(''), TOOL);
	assert.equal(empty.message, 'A longer value is required for Валюта.');
	assert.equal(mock.log.length, 0);
	for (const parameters of [filter('eq', 'a'), filter('contains', 'abc'), setting('MDL')]) {
		await run(mock, parameters, TOOL);
	}
	assert.equal(mock.log.length, 3);
	// In a normal workflow the owner of the workflow decides.
	await run(mock, filter('eq', ''));
	assert.equal(mock.log.length, 4);
});

test('an empty key, number, date or yes/no from the model is refused in a query', T, async (t) => {
	const mock = await start(t);
	const empty: IDataObject[] = [
		{ name: 'P', type: 'record', object: ITEMS, value: '' },
		{ name: 'P', type: 'number', value: '' },
		{ name: 'P', type: 'date', value: '' },
		{ name: 'P', type: 'boolean', value: '' },
	];
	for (const row of empty) {
		const [output] = await run(mock, withParameters(row), TOOL);
		assert.equal(output.error, 'INVALID_INPUT', String(row.type));
		assert.match(String(output.message), /^Query parameter P: /);
	}
	assert.equal(mock.log.length, 0);
});

test(
	'an empty text from the model is refused in a query too',
	{
		...T,
	},
	async (t) => {
		const mock = await start(t);
		const queryText = `${TEXT} ГДЕ Т.Наименование ПОДОБНО "%" + &Текст + "%"`;
		for (const value of ['', '  ', null]) {
			const row = { name: 'Текст', type: 'text', value };
			const [output] = await run(mock, { ...withParameters(row), queryText }, TOOL);
			assert.equal(output?.error, 'INVALID_INPUT');
		}
		assert.equal(mock.log.length, 0);
	},
);

test('the model cannot widen a condition of a query with wildcards', T, async (t) => {
	const mock = await start(t);
	const row = (value: string) => ({ name: 'Номер', type: 'text', value });
	const byModel = {
		...TOOL,
		rawParameters: withParameters(row("={{ $fromAI('number') }}")),
	};
	for (const like of ['ПОДОБНО', 'like']) {
		const queryText = `${TEXT} ГДЕ Т.Номер ${like} &Номер`;
		for (const value of ['%', '1_', '[0-9]', '%%%']) {
			const [output] = await run(mock, { ...withParameters(row(value)), queryText }, byModel);
			assert.equal(output?.error, 'INVALID_INPUT', value);
		}
	}
	// A short text would match most of the table, wherever the pattern has its wildcards.
	for (const pattern of ['"%" + &Номер + "%"', '("%"+&номер+"%")', '&Префикс + &Номер']) {
		const queryText = `${TEXT} ГДЕ Т.Номер ПОДОБНО ${pattern}`;
		const given = { ...withParameters(row('ab')), queryText };
		const [output] = await run(mock, given, byModel);
		assert.equal(output?.error, 'INVALID_INPUT', pattern);
	}
	assert.equal(mock.log.length, 0);
	// Beside such a condition a short value is fine, such as a size.
	const size = withParameters(row('M'), { name: 'Текст', type: 'text', value: 'tricou' });
	const queryText = `${TEXT} ГДЕ Т.Номер = &Номер И Т.Имя ПОДОБНО "%" + &Текст + "%" И Т.Код <> &Номер`;
	const text = { name: 'Текст', type: 'text', value: "={{ $fromAI('text') }}" };
	const sizeByModel = withParameters(row("={{ $fromAI('size') }}"), text);
	await run(mock, { ...size, queryText }, { ...TOOL, rawParameters: sizeByModel });
	assert.equal(mock.log.length, 1);
	mock.log.length = 0;
	// Without such a condition they are plain text.
	const plain = { ...withParameters(row('AB_1')), queryText: `${TEXT} ГДЕ Т.Likes = &Номер` };
	await run(mock, plain, byModel);
	// What the author typed stays as it is: as a tool beside the model's value, and in a normal workflow.
	const series = { name: 'Серия', type: 'text', value: 'TEST_%' };
	const both = {
		...withParameters(series, row('10')),
		queryText: `${TEXT} ГДЕ Т.Серия ПОДОБНО &Серия И Т.Номер = &Номер`,
	};
	const rawParameters = withParameters(series, row("={{ $fromAI('number') }}"));
	await run(mock, both, { ...TOOL, rawParameters });
	await run(mock, { ...withParameters(row('%')), queryText: `${TEXT} ГДЕ Т.Номер ПОДОБНО &Номер` });
	assert.equal(mock.log.length, 3);
});

test('the model may fill values of a query and a report, never what they read', T, async (t) => {
	const mock = await start(t);
	const ai = "={{ $fromAI('x', 'any', 'string') }}";
	const parameter = (row: IDataObject) => ({
		queryParameters: { parameters: [{ name: 'Имя', type: 'text', value: 'x', ...row }] },
	});
	const condition = (row: IDataObject) => ({
		reportFilters: { conditions: [{ field: 'Склад', operator: 'eq', value: 'x', ...row }] },
	});
	const closed: Array<[IDataObject, string]> = [
		[query({ queryText: ai }), 'queryText'],
		[query(parameter({ name: ai })), 'queryParameters'],
		[query(parameter({ type: 'record', object: ai })), 'queryParameters'],
		[report({ report: ai }), 'report'],
		[report({ reportVariant: ai }), 'reportVariant'],
		[report({ reportFormat: ai }), 'reportFormat'],
		[report(condition({ field: ai })), 'reportFilters'],
		[report(condition({ operator: ai })), 'reportFilters'],
		[report({ reportParameters: { parameters: [{ name: ai, value: 'x' }] } }), 'reportParameters'],
	];
	for (const [rawParameters, name] of closed) {
		const parameters = rawParameters.resource === 'query' ? query() : report();
		const [output] = await run(mock, parameters, { ...TOOL, rawParameters });
		assert.equal(output.error, 'TOOL_REFUSED');
		assert.match(String(output.message), new RegExp(`^The parameter "${name}" must be set in`));
	}
	const named = query({
		queryText: 'SELECT Т.Ссылка, Т.КодФискальный ИЗ Справочник.Контрагенты КАК Т',
	});
	assert.match(String((await run(mock, named, TOOL))[0].message), /may not name "КодФискальный"/);
	assert.equal(mock.log.length, 0);
	const open: IDataObject[] = [
		query({ ...parameter({ value: ai }), limit: ai }),
		report({ ...condition({ value: ai }), reportStart: ai, reportEnd: ai, limit: ai }),
	];
	for (const rawParameters of open) {
		const parameters = rawParameters.resource === 'query' ? query() : report();
		assert.deepEqual(await run(mock, parameters, { ...TOOL, rawParameters }), [
			{ found: 0, message: 'Nothing in 1C matches the request.' },
		]);
	}
});
