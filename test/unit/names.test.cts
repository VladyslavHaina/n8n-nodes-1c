import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runRecord } from '../../nodes/OneC/actions/record';
import { OneC } from '../../nodes/OneC/OneC.node';
import { OneCError } from '../../nodes/shared/odata/errors';
import {
	ALL_NAMES,
	linkOfName,
	linksOf,
	nameField,
	withNameFields,
	withNames,
} from '../../nodes/shared/odata/names';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import type { MockOData, MockODataOptions, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
// What 1C 8.3.27 answers when it does not know a name in $select.
const UNKNOWN_NAME = { 'odata.error': { code: '6', message: { lang: 'ru', value: 'Не найден!' } } };

async function start(t: TestContext, options: MockODataOptions = {}): Promise<MockOData> {
	const mock = await startMockOData(options);
	t.after(() => mock.close());
	return mock;
}

type Setup = ExecuteContextOptions & { version?: 1 | 2 };

function context(mock: MockOData, { version = 2, ...opts }: Setup) {
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access: 'read',
	};
	const { ctx, fn } = createActionContext({ credentials: { oneCODataApi }, ...opts });
	const node = fn.getNode();
	fn.getNode = () => ({ ...node, typeVersion: version });
	return { ctx, fn };
}

async function run(
	mock: MockOData,
	operation: string,
	parameters: IDataObject,
	opts: Setup = {},
): Promise<IDataObject[]> {
	const { ctx } = context(mock, { parameters, ...opts });
	return (await runRecord(ctx, operation)).map((item) => item.json);
}

async function runNode(fn: FakeExecuteContext) {
	const [output] = await new OneC().execute.call(fn);
	return output;
}

function fails(code: string, message?: RegExp) {
	return (err: unknown) => {
		assert.ok(err instanceof OneCError, String(err));
		assert.equal(err.code, code);
		if (message) assert.match(err.message, message);
		return true;
	};
}

/** Requests other than $metadata. */
function dataLog(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => !entry.path.endsWith('$metadata'));
}

function param(entry: RequestLog | undefined, name: string): string | undefined {
	return entry?.params.find(([key]) => key === name)?.[1];
}

/** Status and $select of each data request, in order. */
function selects(mock: MockOData): Array<[number, string | undefined]> {
	return dataLog(mock).map((entry) => [entry.status, param(entry, '$select')]);
}

function stored(mock: MockOData, set: string, key: string) {
	return mock.state.rows.get(set)?.find((row) => row.Ref_Key === key);
}

test(
	'Get reads the whole record: every field and table, and the name of each link beside its key',
	T,
	async (t) => {
		const mock = await start(t);
		const [order] = await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderPosted });
		const expected = {
			Ref_Key: IDS.orderPosted,
			DataVersion: stored(mock, ORDERS, IDS.orderPosted)?.DataVersion,
			Number: 'ЗК00-000002',
			Date: '2026-11-21T14:30:00',
			DeletionMark: false,
			Posted: true,
			Контрагент_Key: IDS.popescu,
			Контрагент_Name: 'ÎI Popescu Ion',
			Склад_Key: IDS.warehouseCentral,
			Склад_Name: 'Depozitul central Chișinău',
			СуммаДокумента: 7499,
			Комментарий: '',
			ДокументОснование: IDS.orderDraft,
			ДокументОснование_Type: 'StandardODATA.Document_ЗаказКлиента',
			ДокументОснование_Name: 'ЗК00-000001 (2026-11-20T10:15:00)',
			Товары: [
				{
					Ref_Key: IDS.orderPosted,
					LineNumber: 1,
					Номенклатура_Key: IDS.bosch,
					Номенклатура_Name: 'Mașină de spălat Bosch Serie 4',
					Количество: 1,
					Цена: 7499,
					Сумма: 7499,
				},
			],
		};
		assert.deepEqual(order, expected);
		// The name stands right after its link, as in the README.
		assert.deepEqual(Object.keys(order), Object.keys(expected));
		assert.deepEqual(selects(mock), [
			[200, '**,*____Presentation,Товары/**,Товары/*____Presentation'],
		]);
	},
);

test('an empty link has the name null, and a name keeps its quotes and letters', T, async (t) => {
	const mock = await start(t);
	const read = async (key: string) => (await run(mock, 'get', { entitySet: ITEMS, key }))[0];
	const delivery = await read(IDS.delivery);
	assert.deepEqual([delivery.Parent_Key, delivery.Parent_Name], [null, null]);
	assert.equal(delivery.ЕдиницаИзмерения_Name, 'шт');
	assert.equal((await read(IDS.adidas)).Parent_Name, 'Îmbrăcăminte și încălțăminte');

	const line = (LineNumber: number, Номенклатура_Key?: string) => ({
		LineNumber,
		Номенклатура_Key,
	});
	const added = mock.addRow(ORDERS, {
		Контрагент_Key: IDS.veter,
		Товары: [line(1, IDS.oneill), line(2, IDS.singer), line(3)],
	});
	const [order] = await run(mock, 'get', { entitySet: ORDERS, key: added.Ref_Key as string });
	assert.equal(order.Контрагент_Name, 'ООО «Северный ветер»');
	assert.deepEqual([order.ДокументОснование, order.ДокументОснование_Name], ['', null]);
	assert.deepEqual(
		(order.Товары as IDataObject[]).map((row) => row.Номенклатура_Name),
		["Geacă O'Neill Hybrid", 'Maşină de cusut Singer Tradition', null],
	);
});

test('with Names off, Get reads the same record without any name', T, async (t) => {
	const mock = await start(t);
	const key = IDS.orderPosted;
	const [order] = await run(mock, 'get', { entitySet: ORDERS, key, options: { names: false } });
	assert.deepEqual(selects(mock), [[200, '**,Товары']]);
	const [line] = order.Товары as IDataObject[];
	assert.deepEqual([order.Контрагент_Key, line.Номенклатура_Key], [IDS.popescu, IDS.bosch]);
	const names = [...Object.keys(order), ...Object.keys(line)].filter((name) => /_Name$/.test(name));
	assert.deepEqual(names, []);
});

test('with Include All Tables off, Get reads only the tables that are chosen', T, async (t) => {
	const mock = await start(t);
	const read = async (options: IDataObject) =>
		(await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderPosted, options }))[0];
	const plain = await read({ includeTables: false });
	assert.equal('Товары' in plain, false);
	assert.equal(plain.Склад_Name, 'Depozitul central Chișinău');
	const chosen = await read({ includeTables: false, tabularSections: ['Товары'] });
	assert.equal((chosen.Товары as IDataObject[]).length, 1);
	assert.deepEqual(selects(mock), [
		[200, '**,*____Presentation'],
		[200, '**,*____Presentation,Товары/**,Товары/*____Presentation'],
	]);
});

test(
	'chosen fields come alone: the names of the chosen links, and tables only on request',
	T,
	async (t) => {
		const mock = await start(t);
		const fields = ['Number', 'Контрагент_Key', 'ДокументОснование'];
		const read = async (options: IDataObject) =>
			(await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderPosted, options }))[0];
		const named = {
			Ref_Key: IDS.orderPosted,
			Number: 'ЗК00-000002',
			Контрагент_Key: IDS.popescu,
			Контрагент_Name: 'ÎI Popescu Ion',
			ДокументОснование: IDS.orderDraft,
			ДокументОснование_Name: 'ЗК00-000001 (2026-11-20T10:15:00)',
		};
		assert.deepEqual(await read({ fields }), named);
		const { Товары: lines, ...rest } = await read({ fields, includeTables: true });
		assert.deepEqual(rest, named);
		assert.equal((lines as IDataObject[])[0].Номенклатура_Name, 'Mașină de spălat Bosch Serie 4');
		assert.deepEqual(await read({ fields, names: false }), {
			Ref_Key: IDS.orderPosted,
			Number: 'ЗК00-000002',
			Контрагент_Key: IDS.popescu,
			ДокументОснование: IDS.orderDraft,
		});
		const select =
			'Ref_Key,Number,Контрагент_Key,Контрагент____Presentation,ДокументОснование,ДокументОснование____Presentation';
		assert.deepEqual(selects(mock), [
			[200, select],
			[200, `${select},Товары/**,Товары/*____Presentation`],
			[200, 'Ref_Key,Number,Контрагент_Key,ДокументОснование'],
		]);
	},
);

test('a name chosen as a field comes without its key, also with Names off', T, async (t) => {
	const mock = await start(t);
	const options = { fields: ['Контрагент_Name', 'ДокументОснование_Name'], names: false };
	const [order] = await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderPosted, options });
	assert.deepEqual(order, {
		Ref_Key: IDS.orderPosted,
		Контрагент_Name: 'ÎI Popescu Ion',
		ДокументОснование_Name: 'ЗК00-000001 (2026-11-20T10:15:00)',
	});
	assert.deepEqual(selects(mock), [
		[200, 'Ref_Key,Контрагент____Presentation,ДокументОснование____Presentation'],
	]);
});

test('Get refuses wrong fields, tables and keys before it reads the record', T, async (t) => {
	const mock = await start(t);
	const read = (options: IDataObject, key = IDS.orderPosted) =>
		run(mock, 'get', { entitySet: ORDERS, key, options });
	const cases: Array<[IDataObject, string, RegExp]> = [
		[{ fields: ['Цвет'] }, 'NAME_NOT_FOUND', /has no field or tabular section Цвет /],
		[{ fields: ['Number_Name'] }, 'NAME_NOT_FOUND', /Number_Name/],
		[{ fields: ['Товары'] }, 'INVALID_INPUT', /Choose it under Tabular Sections/],
		[{ fields: 'Number' }, 'INVALID_INPUT', /^Fields must be a list of names\.$/],
		[{ tabularSections: ['Услуги'] }, 'NAME_NOT_FOUND', /tabular section Услуги /],
		[{ tabularSections: ['x,*'] }, 'INVALID_INPUT', /not a valid 1C name/],
	];
	for (const [options, code, message] of cases) {
		await assert.rejects(read(options), fails(code, message));
	}
	await assert.rejects(read({}, ''), fails('INVALID_INPUT', /GUID/));
	assert.equal(dataLog(mock).length, 0);
	await assert.rejects(read({}, IDS.samsung), fails('NOT_FOUND'));
	// A record that is not there is not a matter of names, so 1C is asked once.
	assert.equal(dataLog(mock).length, 1);
});

test('lists have names but no tables; Include All Tables adds them', T, async (t) => {
	const mock = await start(t);
	const names = (rows: IDataObject[]) => rows.map((row) => row.Контрагент_Name);
	const list = async (options: IDataObject) =>
		await run(mock, 'getMany', { entitySet: ORDERS, limit: 10, options });
	const plain = await list({});
	assert.deepEqual(names(plain), ['Alfa-Trade SRL', 'ÎI Popescu Ion']);
	assert.equal('Товары' in plain[0], false);

	const whole = await list({ includeTables: true, includeDeleted: true });
	assert.deepEqual(names(whole), ['Alfa-Trade SRL', 'ÎI Popescu Ion', 'Ştefan şi Fiii SRL']);
	assert.deepEqual(
		whole.map((order) =>
			(order.Товары as IDataObject[]).map((line) => [line.Ref_Key, line.Номенклатура_Name]),
		),
		[
			[[IDS.orderDraft, 'Смартфон Samsung Galaxy A15']],
			[[IDS.orderPosted, 'Mașină de spălat Bosch Serie 4']],
			[[IDS.orderMarked, 'Maşină de cusut Singer Tradition']],
		],
	);

	const chosen = await list({ fields: ['Number'], tabularSections: ['Товары'] });
	assert.deepEqual(Object.keys(chosen[0]), ['Ref_Key', 'Number', 'Товары']);
	assert.deepEqual(selects(mock), [
		[200, '**,*____Presentation'],
		[200, '**,*____Presentation,Товары/**,Товары/*____Presentation'],
		[200, 'Ref_Key,Number,Товары/**,Товары/*____Presentation'],
	]);
});

test('Search has names too, and its options are read from the Options list', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: ORDERS, searchText: 'site 1042' };
	const search = async (options: IDataObject) =>
		await run(mock, 'search', { ...parameters, options });
	const [order, ...rest] = await search({ searchFields: ['Комментарий'], includeTables: true });
	assert.deepEqual(rest, []);
	assert.equal(order.Контрагент_Name, 'Alfa-Trade SRL');
	assert.equal((order.Товары as IDataObject[])[0].Номенклатура_Name, 'Смартфон Samsung Galaxy A15');
	const options = { searchFields: ['Комментарий'], names: false, fields: ['Склад_Key'] };
	assert.deepEqual(await search(options), [
		{ Ref_Key: IDS.orderDraft, Склад_Key: IDS.warehouseCentral },
	]);
});

test(
	'an older 1C without names costs one refused request each time, and then gives the record',
	T,
	async (t) => {
		const mock = await start(t, { noNames: true });
		const parameters = { entitySet: ORDERS, key: IDS.orderPosted };
		const [order] = await run(mock, 'get', parameters);
		const [plain] = await run(mock, 'get', { ...parameters, options: { names: false } });
		assert.deepEqual(order, plain);
		assert.equal(order.Контрагент_Key, IDS.popescu);
		const listed = await run(mock, 'getMany', { entitySet: ORDERS, limit: 1 });
		assert.equal(listed[0].Ref_Key, IDS.orderDraft);
		// Once 1C is updated, names come at once: nothing was remembered.
		mock.set({ noNames: false });
		assert.equal((await run(mock, 'get', parameters))[0].Контрагент_Name, 'ÎI Popescu Ion');
		const withNamesOfTables = '**,*____Presentation,Товары/**,Товары/*____Presentation';
		assert.deepEqual(selects(mock), [
			[400, withNamesOfTables],
			[200, '**,Товары'],
			[200, '**,Товары'],
			[400, '**,*____Presentation'],
			[200, '**'],
			[200, withNamesOfTables],
		]);
	},
);

test('in one execution each item asks an older 1C for names again', T, async (t) => {
	const mock = await start(t, { noNames: true });
	const { fn } = context(mock, {
		items: [{ json: {} }, { json: {} }],
		parameters: { resource: 'record', operation: 'get', entitySet: ITEMS },
		itemParameters: [{ key: IDS.samsung }, { key: IDS.xiaomi }],
	});
	const output = await runNode(fn);
	assert.deepEqual(
		output.map((item) => [item.json.Code, item.json.Parent_Name, item.pairedItem]),
		[
			['000000011', undefined, { item: 0 }],
			['000000012', undefined, { item: 1 }],
		],
	);
	assert.deepEqual(
		dataLog(mock).map((entry) => entry.status),
		[400, 200, 400, 200],
	);
});

test('any answer that says the names cannot be given is followed by a plain read', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: CLIENTS, key: IDS.stefan };
	const error = (code: string) => ({ 'odata.error': { code, message: { lang: 'ru', value: '' } } });
	await run(mock, 'get', parameters);
	const refusals: Array<[number, unknown]> = [
		[400, error('6')],
		[400, error('14')],
		[404, error('8')],
		[414, 'Request-URI Too Long'],
		[500, error('-1')],
		[501, error('0')],
	];
	for (const [status, body] of refusals) {
		mock.log.length = 0;
		mock.set({ failNext: { status, body } });
		const [client] = await run(mock, 'get', parameters);
		assert.equal(client.Description, 'Ştefan şi Fiii SRL', `after ${status}`);
		assert.deepEqual(selects(mock), [
			[status, '**,*____Presentation'],
			[200, '**'],
		]);
	}
});

test('an error that is not about names is reported after one request', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: CLIENTS, key: IDS.stefan };
	await run(mock, 'get', parameters);
	const page = '<html><body>Server Error</body></html>';
	const answers: Array<[number, unknown, string]> = [
		[401, '', 'AUTH_FAILED'],
		[403, '', 'ACCESS_DENIED'],
		[404, page, 'NOT_PUBLISHED'],
		[409, '', 'CONFLICT'],
		[500, '', 'SERVER_ERROR'],
		[200, page, 'UNEXPECTED_HTML'],
		[200, '{"Ref_Key": "', 'BAD_RESPONSE'],
		[200, '', 'BAD_RESPONSE'],
	];
	for (const [status, body, code] of answers) {
		mock.log.length = 0;
		mock.set({ failNext: { status, body } });
		await assert.rejects(run(mock, 'get', parameters), fails(code));
		assert.equal(dataLog(mock).length, 1, `after ${status} ${code}`);
	}
});

test('a busy 1C is asked again for the same names', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: CLIENTS, key: IDS.stefan, options: {} };
	await run(mock, 'get', parameters);
	mock.log.length = 0;
	mock.set({ failNext: { status: 406 } });
	await run(mock, 'get', parameters);
	assert.deepEqual(selects(mock), [
		[406, '**,*____Presentation'],
		[200, '**,*____Presentation'],
	]);
});

test('when the plain read fails too, its error is the one reported', T, async (t) => {
	const mock = await start(t);
	const list = (rawFilter: string) =>
		run(mock, 'getMany', { entitySet: ORDERS, limit: 5, options: { rawFilter } });
	await assert.rejects(list('Цвет eq 1'), (err: unknown) => {
		assert.ok(fails('NAME_NOT_FOUND')(err) && err instanceof OneCError);
		assert.match(err.oneCMessage ?? '', /Цвет/);
		return true;
	});
	await assert.rejects(list("Комментарий eq 'x'"), fails('BAD_QUERY', /cannot compare this field/));
	assert.deepEqual(
		dataLog(mock).map((entry) => param(entry, '$select')),
		['**,*____Presentation', '**', '**,*____Presentation', '**'],
	);

	mock.log.length = 0;
	const { ctx, fn } = context(mock, { parameters: { entitySet: CLIENTS, key: IDS.stefan } });
	const send = fn.helpers.httpRequestWithAuthentication;
	let sent = 0;
	fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
		mock.set({
			failNext: sent++ === 0 ? { status: 400, body: UNKNOWN_NAME } : { status: 403, body: '' },
		});
		return (await send.apply(fn, args)) as unknown;
	}) as typeof send;
	await assert.rejects(runRecord(ctx, 'get'), fails('ACCESS_DENIED'));
	assert.deepEqual(selects(mock), [
		[400, '**,*____Presentation'],
		[403, '**'],
	]);
});

test(
	'a query that only the names make too long for IIS is sent again without them',
	T,
	async (t) => {
		const mock = await start(t, { maxQueryString: 2048 });
		const long = (letters: number) => ({
			entitySet: ORDERS,
			limit: 5,
			options: {
				includeTables: true,
				combine: 'or',
				rawFilter: `Number eq '${'Ж'.repeat(letters)}' or Number eq 'ЗК00-000001'`,
			},
		});
		const [order, ...rest] = await run(mock, 'getMany', long(300));
		assert.deepEqual(rest, []);
		assert.deepEqual([order.Number, order.Контрагент_Name], ['ЗК00-000001', undefined]);
		assert.equal((order.Товары as IDataObject[])[0].Номенклатура_Key, IDS.samsung);
		const lengths = dataLog(mock).map((entry) => entry.url.split('?')[1].length);
		assert.ok(lengths[0] > 2048 && lengths[1] <= 2048, String(lengths));
		assert.deepEqual(selects(mock), [
			[404, '**,*____Presentation,Товары/**,Товары/*____Presentation'],
			[200, '**,Товары'],
		]);

		// Too long without names as well: the error says what to do.
		await assert.rejects(
			run(mock, 'getMany', long(400)),
			fails('REQUEST_TOO_LARGE', /longer than IIS accepts/),
		);
		assert.equal(dataLog(mock).length, 4);
	},
);

test('version 1 sends the same reads as before and gives no names', T, async (t) => {
	const mock = await start(t);
	const v1 = (operation: string, parameters: IDataObject) =>
		run(mock, operation, { entitySet: ORDERS, ...parameters }, { version: 1 });
	const [whole] = await v1('get', { key: IDS.orderPosted });
	const [chosen] = await v1('get', {
		key: IDS.orderPosted,
		fields: ['Контрагент_Key'],
		tabularSections: ['Товары'],
	});
	const [listed] = await v1('getMany', { limit: 1 });
	const [found] = await v1('search', { searchText: 'site', searchFields: ['Комментарий'] });
	assert.deepEqual(selects(mock), [
		[200, '**'],
		[200, 'Ref_Key,Контрагент_Key,Товары'],
		[200, '**'],
		[200, '**'],
	]);
	for (const order of [whole, chosen, listed, found]) {
		const lines = (order.Товары ?? []) as IDataObject[];
		const names = [order, ...lines].flatMap((row) => Object.keys(row));
		assert.deepEqual(
			names.filter((name) => /_Name$|Presentation/.test(name)),
			[],
		);
	}
	assert.equal('Товары' in whole, false);
	// A refused read is not tried in another form.
	mock.log.length = 0;
	mock.set({ failNext: { status: 400, body: UNKNOWN_NAME } });
	await assert.rejects(v1('get', { key: IDS.orderPosted }), fails('NAME_NOT_FOUND'));
	assert.equal(dataLog(mock).length, 1);
});

test('an AI tool gets a name only when it is chosen as a field', T, async (t) => {
	const mock = await start(t);
	const read = (options: IDataObject) =>
		run(
			mock,
			'get',
			{ entitySet: ORDERS, key: IDS.orderPosted, options },
			{ nodeType: 'oneCTool' },
		);
	assert.deepEqual(await read({ includeTables: true, names: true }), [
		{
			Ref_Key: IDS.orderPosted,
			Number: 'ЗК00-000002',
			Date: '2026-11-21T14:30:00',
			Posted: true,
		},
	]);
	assert.deepEqual(await read({ fields: ['Склад_Key', 'Контрагент_Name'] }), [
		{
			Ref_Key: IDS.orderPosted,
			Склад_Key: IDS.warehouseCentral,
			Контрагент_Name: 'ÎI Popescu Ion',
		},
	]);
	assert.deepEqual(selects(mock), [
		[200, 'Ref_Key,Number,Date,Posted'],
		[200, 'Ref_Key,Склад_Key,Контрагент____Presentation'],
	]);
	// It asked for no names, so there is no plainer read to try.
	mock.log.length = 0;
	mock.set({ failNext: { status: 400, body: UNKNOWN_NAME } });
	await assert.rejects(read({}), fails('NAME_NOT_FOUND'));
	assert.equal(dataLog(mock).length, 1);
});

test('a bad key among several items fails alone when the node continues on fail', T, async (t) => {
	const mock = await start(t);
	const { fn } = context(mock, {
		continueOnFail: true,
		items: [{ json: {} }, { json: {} }, { json: {} }],
		parameters: { resource: 'record', operation: 'get', entitySet: ORDERS },
		itemParameters: [{ key: IDS.samsung }, { key: 'nu e cheie' }, { key: IDS.orderDraft }],
	});
	const [missing, wrong, order, ...rest] = await runNode(fn);
	assert.deepEqual(rest, []);
	assert.equal(missing.json.error, 'The record was not found in 1C.');
	assert.match(String(missing.json.details), /^1C error code 9: /);
	assert.match(String(wrong.json.error), /^Not a valid GUID/);
	assert.deepEqual([order.json.Контрагент_Name, order.pairedItem], ['Alfa-Trade SRL', { item: 2 }]);
});

// A configuration with a field of its own that is named like the node's names, and one named Presentation.
const OWN = new Map([
	['Ref_Key', 'Edm.Guid'],
	['Клиент_Key', 'Edm.Guid'],
	['Клиент_Name', 'Edm.String'],
	['Источник', 'Edm.String'],
	['Источник_Type', 'Edm.String'],
	['Presentation', 'Edm.String'],
	['Код_Key', 'Edm.String'],
]);

test('links are GUID fields that end in _Key and fields with a type beside them', () => {
	assert.deepEqual(linksOf(OWN), ['Клиент', 'Источник']);
	assert.equal(linkOfName('Источник_Name', OWN), 'Источник');
	assert.equal(linkOfName('Ref_Key', OWN), undefined);
	assert.equal(linkOfName('Город_Name', OWN), undefined);
	assert.equal(nameField('Клиент'), 'Клиент____Presentation');
	assert.equal(ALL_NAMES, '*____Presentation');
});

test("a field of 1C that is called like a name keeps 1C's value", () => {
	assert.equal(linkOfName('Клиент_Name', OWN), undefined);
	assert.deepEqual(withNameFields(['Клиент_Name', 'Источник_Name'], OWN, false), [
		'Клиент_Name',
		'Источник____Presentation',
	]);
	const row = {
		Клиент_Name: 'Numele din 1C',
		Клиент_Key: IDS.popescu,
		Клиент____Presentation: 'ÎI Popescu Ion',
		Источник____Presentation: '',
		Presentation: 'câmp propriu',
	};
	assert.deepEqual(withNames(row, OWN), {
		Клиент_Key: IDS.popescu,
		Клиент_Name: 'Numele din 1C',
		Presentation: 'câmp propriu',
		Источник_Name: null,
	});
});

test('the texts of plain fields that 1C sends with the names are left out', () => {
	const fields = new Map([
		['Number', 'Edm.String'],
		['Склад_Key', 'Edm.Guid'],
	]);
	const row = {
		Number: '7',
		Number____Presentation: '7',
		Склад____Presentation: 'Magazinul Bălți',
		Presentation: 'Comanda 7',
	};
	assert.deepEqual(withNames(row, fields), { Number: '7', Склад_Name: 'Magazinul Bălți' });
});
