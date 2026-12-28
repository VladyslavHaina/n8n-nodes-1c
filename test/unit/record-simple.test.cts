import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { runRecord } from '../../nodes/OneC/actions/record';
import { PAGE_SIZE } from '../../nodes/shared/constants';
import { MESSAGES, OneCError } from '../../nodes/shared/odata/errors';
import type { ActionContext, EdmProperty } from '../../nodes/shared/types';
import { uuidFromKey } from '../../nodes/shared/uuid';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import { AxiosError } from '../helpers/fake-context.cjs';
import { oneCV2 } from '../helpers/one-c.cjs';
import type { MockOData, MockODataOptions, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах_RecordType';
const DATE = '2026-11-24T10:15:00';
const NOT_POSTED = /The document is saved in 1C but not posted\./;
const UNKNOWN = 'It is not known whether 1C did this. Running it again is safe.';
const UNPOSTED = /is now unposted/;

async function start(t: TestContext, options: MockODataOptions = {}): Promise<MockOData> {
	const mock = await startMockOData(options);
	t.after(() => mock.close());
	return mock;
}

type Setup = ExecuteContextOptions & { version?: 1 | 2; timeZone?: string; access?: string };

function context(
	mock: MockOData,
	{ version = 2, timeZone = '', access = 'readWrite', ...opts }: Setup,
) {
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access,
		timeZone,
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
): Promise<IDataObject> {
	const { ctx } = context(mock, { parameters, ...opts });
	const [item, ...rest] = await runRecord(ctx, operation);
	assert.deepEqual(rest, []);
	return item.json;
}

async function runNode(fn: FakeExecuteContext): Promise<INodeExecutionData[]> {
	const [output] = await oneCV2.execute.call(fn);
	return output;
}

/** The form with fields filled in; `hidden` are fields that were taken off it. */
function form(value: IDataObject | null, hidden: string[] = []): IDataObject {
	const ids = [...Object.keys(value ?? {}), 'Комментарий'];
	const schema = ids.map((id) => ({ id, displayName: id, removed: hidden.includes(id) }));
	return { mappingMode: 'defineBelow', value, schema };
}

const AUTOMATIC = { mappingMode: 'autoMapInputData', value: null };

function json(data: unknown): IDataObject {
	return { dataMode: 'json', data: data as IDataObject };
}

function fails(code: string, message?: RegExp) {
	return (err: unknown) => {
		assert.ok(err instanceof OneCError, String(err));
		assert.equal(err.code, code);
		if (message) assert.match(err.message, message);
		return true;
	};
}

// This 1C has no extension, and answers the question for it with 404.
const NOT_DATA = /\$metadata|\/hs\//;

/** Requests to OData other than $metadata. */
function dataLog(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => !NOT_DATA.test(entry.path));
}

function writes(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => entry.method !== 'GET');
}

function lastBody(mock: MockOData): IDataObject {
	const [last] = writes(mock).slice(-1);
	return JSON.parse(last.body) as IDataObject;
}

function param(entry: RequestLog | undefined, name: string): string | undefined {
	return entry?.params.find(([key]) => key === name)?.[1];
}

/** Each data request as its method and the action or object it is about. */
function steps(mock: MockOData): string[] {
	return dataLog(mock).map((entry) => {
		const action = /\/(Post|Unpost)$/.exec(entry.path)?.[1];
		return `${entry.method} ${action ?? /([^/(]+)[^/]*$/.exec(entry.path)?.[1]}`;
	});
}

function stored(mock: MockOData, set: string, key: unknown): IDataObject {
	const row = mock.state.rows.get(set)?.find((candidate) => candidate.Ref_Key === key);
	assert.ok(row, `${set} has no record ${String(key)}`);
	return row as IDataObject;
}

type Answer = { status: number; body?: unknown } | Error;

/** Lets `answer` reply in place of 1C to the request number n (from 1) of dataLog. */
function intercept(
	fn: FakeExecuteContext,
	answer: (n: number, method: string, url: string) => Answer | undefined,
): void {
	const send = fn.helpers.httpRequestWithAuthentication;
	let n = 0;
	fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
		const url = decodeURIComponent(String(args[1].url));
		const reply = NOT_DATA.test(url) ? undefined : answer(++n, args[1].method ?? 'GET', url);
		if (reply instanceof Error) throw reply;
		if (reply === undefined) return (await send.apply(fn, args)) as unknown;
		const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? '');
		return { statusCode: reply.status, headers: {}, body: Buffer.from(text) };
	}) as typeof send;
}

function said(code: string, value: string) {
	return { 'odata.error': { code, message: { lang: 'ru', value } } };
}

// ---- Create and Update: the form ----

test('the form sends only the filled fields that are on it, a table as JSON text', T, async (t) => {
	const mock = await start(t);
	const value = {
		Date: DATE,
		Контрагент_Key: 'ÎI Popescu Ion',
		Склад_Key: '',
		СуммаДокумента: 298.5,
		ДокументОснование: null,
		Number: 'WEB-1',
		Комментарий: 'rămas din alt câmp',
		Товары: '[{"Номенклатура": "Tricou din bumbac", "Количество": "2", "Цена": 149.25}]',
	};
	const columns = form(value, ['Number', 'Комментарий']);
	const order = await run(mock, 'create', { entitySet: ORDERS, idempotencyKey: 'web-1', columns });
	const key = uuidFromKey(`${ORDERS}\nweb-1`);
	assert.deepEqual(lastBody(mock), {
		Ref_Key: key,
		Date: DATE,
		Контрагент_Key: IDS.popescu,
		СуммаДокумента: 298.5,
		Товары: [{ LineNumber: 1, Номенклатура_Key: IDS.tshirt, Количество: 2, Цена: 149.25 }],
	});
	assert.deepEqual([order.Ref_Key, order._warnings, order._replayed], [key, undefined, undefined]);
	assert.equal(writes(mock).length, 1);
});

test('a zero and a No on the form are values and are sent', T, async (t) => {
	const mock = await start(t);
	const columns = form({ СуммаДокумента: 0, Комментарий: ' ' });
	await run(mock, 'update', { entitySet: ORDERS, key: IDS.orderDraft, columns });
	assert.deepEqual(lastBody(mock), { СуммаДокумента: 0, Комментарий: ' ' });
	const parameters = { entitySet: ITEMS, idempotencyKey: 'no', columns: form({ IsFolder: false }) };
	await run(mock, 'create', parameters);
	assert.equal(lastBody(mock).IsFolder, false);
});

test('a wrong table or field on the form is refused and nothing is written', T, async (t) => {
	const mock = await start(t);
	const create = (columns: unknown) =>
		run(mock, 'create', {
			entitySet: ORDERS,
			idempotencyKey: 'web-2',
			columns: columns as IDataObject,
		});
	const cases: Array<[unknown, RegExp, string?]> = [
		[form({ Товары: '[{"Количество": 1' }), /^Data field Товары is a tabular section: give it as/],
		[form({ Товары: '{"Количество": 1}' }), /give it as a list of row objects/],
		[form({ Товары: ['Tricou'] }), /give it as a list of row objects/],
		[
			form({ Товары: [{ Количество: 1 }, { Количество: 'două' }] }),
			/^Товары\.Количество, row 2: "două" is not a number\. Write it with a point, such as 12\.50\.$/,
		],
		[form({ Товары: [{ Cantitate: 1 }] }), /Товары\.Cantitate\. Use field names/, 'NAME_NOT_FOUND'],
		[
			form({ Цвет: 'roșu' }),
			/cannot be written to Document_ЗаказКлиента: Цвет\./,
			'NAME_NOT_FOUND',
		],
		[form({ Posted: true }), /: Posted\. .*Posting a document .* operations of their own/],
		[form({ СуммаДокумента: '12,5' }), /^Data field СуммаДокумента: "12,5" is not a number\./],
		[
			form({ СуммаДокумента: Number.NaN }),
			/^Data field СуммаДокумента: the expression counts with something that is not a number\./,
		],
		[
			form({ Date: 46392 }),
			/The value is 46392\. Write \{\{ .*\$json\.Date \}\)\.toISODate\(\) \}\}/,
		],
		[form({ Date: 46392.4375 }), /Write \{\{ .*\.toISO\(\{ includeOffset: false \}\) \}\}/],
		['Description', /^Fields must be filled in the form\.$/],
	];
	for (const [columns, message, code = 'INVALID_INPUT'] of cases) {
		await assert.rejects(create(columns), fails(code, message));
	}
	assert.equal(writes(mock).length, 0);
});

test('the error for a wrong name lists the right ones, at most 30', T, async (t) => {
	const mock = await start(t);
	const create = (data: IDataObject) => {
		return run(mock, 'create', { entitySet: ORDERS, idempotencyKey: 'names', ...json(data) });
	};
	const columns = 'Товары takes Номенклатура_Key, Количество, Цена, Сумма.';
	await assert.rejects(create({ Date: DATE, Товары: [{ Товар: 'Tricou' }] }), (err: unknown) => {
		const { message } = err as OneCError;
		assert.ok(message.includes(`${ORDERS}: Товары.Товар. `), message);
		assert.ok(message.includes(columns), message);
		assert.doesNotMatch(message, /ЗаказКлиента takes/);
		return true;
	});
	await assert.rejects(
		create({ Сума: 1 }),
		fails('NAME_NOT_FOUND', /ЗаказКлиента takes Number, Date, .*СуммаДокумента, .*Товары\. /),
	);
	const { ctx } = context(mock, {
		parameters: { entitySet: CLIENTS, idempotencyKey: 'n', ...json({ X: 1 }) },
	});
	const properties = Array.from({ length: 35 }, (_, i) => field(`Поле${i + 1}`, 'Edm.String'));
	await withType(ctx, CLIENTS, properties);
	await assert.rejects(
		runRecord(ctx, 'create'),
		fails(
			'NAME_NOT_FOUND',
			/takes Поле1, .*Поле30 and 5 more\. Describe the object to see them all\./,
		),
	);
});

const field = (name: string, type: string) => ({ name, type, nullable: false });

/** Gives the 1C base one more object, or another set of fields. */
async function withType(ctx: ActionContext, set: string, properties: EdmProperty[]) {
	const model = await ctx.model();
	const type = { name: set, keys: ['Ref_Key'], properties, navigation: [] };
	const changed = {
		...model,
		entitySets: new Map([...model.entitySets, [set, set]]),
		entityTypes: new Map([...model.entityTypes, [set, type]]),
	};
	ctx.model = async () => changed;
}

test('the state of a process or a task cannot be written, a field so named can', T, async (t) => {
	const mock = await start(t);
	const key = IDS.alfaTrade;
	for (const [entitySet, name, refused] of [
		['BusinessProcess_Задание', 'Started', true],
		['BusinessProcess_Задание', 'Completed', true],
		['Task_ЗадачаИсполнителя', 'Executed', true],
		[CLIENTS, 'Completed', false],
	] as Array<[string, string, boolean]>) {
		const parameters = { entitySet, key, ...json({ [name]: true }) };
		const { ctx } = context(mock, { parameters });
		await withType(ctx, entitySet, [field('Ref_Key', 'Edm.Guid'), field(name, 'Edm.Boolean')]);
		const written = writes(mock).length;
		const result = runRecord(ctx, 'update');
		if (refused) {
			const message = /Started, Completed and Executed change when a user starts the process/;
			await assert.rejects(result, fails('INVALID_INPUT', message));
		} else await result;
		assert.equal(writes(mock).length, written + (refused ? 0 : 1), name);
	}
});

test('rows read by this node can be put into the table of a form', T, async (t) => {
	const mock = await start(t);
	const order = await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderPosted });
	// The field holds the expression {{ $json.Товары }}.
	const columns = form({ Date: DATE, Товары: order.Товары });
	await run(mock, 'create', { entitySet: ORDERS, idempotencyKey: 'copy-1', columns });
	const [line] = lastBody(mock).Товары as IDataObject[];
	assert.deepEqual([line.Номенклатура_Key, line.Количество], [IDS.bosch, 1]);
});

// ---- Create and Update: Map Automatically ----

test('Map Automatically writes back what Get read, with its table', T, async (t) => {
	const mock = await start(t);
	const key = IDS.orderDraft;
	const order = await run(mock, 'get', { entitySet: ORDERS, key });
	const [line] = order.Товары as IDataObject[];
	const item = {
		...order,
		Комментарий: 'Livrare după ora 18',
		Товары: [{ ...line, Количество: 3, Сумма: 8997 }],
		email: 'ion@example.md',
	};
	mock.log.length = 0;
	const updated = await run(
		mock,
		'update',
		{ entitySet: ORDERS, key, columns: AUTOMATIC },
		{ items: [{ json: item }] },
	);
	assert.deepEqual(lastBody(mock), {
		Number: 'ЗК00-000001',
		Date: '2026-11-20T10:15:00',
		Контрагент_Key: IDS.alfaTrade,
		Склад_Key: IDS.warehouseCentral,
		СуммаДокумента: 5998,
		Комментарий: 'Livrare după ora 18',
		ДокументОснование_Type: 'StandardODATA.Undefined',
		Товары: [
			{ LineNumber: 1, Номенклатура_Key: IDS.samsung, Количество: 3, Цена: 2999, Сумма: 8997 },
		],
	});
	assert.deepEqual(steps(mock), [`GET ${ORDERS}`, `PATCH ${ORDERS}`]);
	assert.equal(updated._warnings, undefined);
	assert.equal(updated.Комментарий, 'Livrare după ora 18');
	assert.equal((updated.Товары as IDataObject[])[0].Количество, 3);
});

test('Map Automatically writes back a catalog item and a folder that Get read', T, async (t) => {
	const mock = await start(t);
	for (const key of [IDS.adidas, IDS.folderPhones, IDS.delivery]) {
		const before = { ...stored(mock, ITEMS, key), DataVersion: '' };
		const item = await run(mock, 'get', { entitySet: ITEMS, key });
		const parameters = { entitySet: ITEMS, key, columns: AUTOMATIC };
		const updated = await run(mock, 'update', parameters, { items: [{ json: item }] });
		assert.equal(updated._warnings, undefined);
		assert.deepEqual({ ...stored(mock, ITEMS, key), DataVersion: '' }, before);
	}
});

test(
	'Map Automatically refuses a misspelt column in a row, and leaves out other fields',
	T,
	async (t) => {
		const mock = await start(t);
		const update = (item: IDataObject) =>
			run(
				mock,
				'update',
				{ entitySet: ORDERS, key: IDS.orderDraft, columns: AUTOMATIC },
				{ items: [{ json: item }] },
			);
		const row = { Номенклатура_Key: IDS.samsung, Количество: 1 };
		await assert.rejects(
			update({ Комментарий: 'x', Товары: [row, { ...row, Колличество: 5 }] }),
			fails('NAME_NOT_FOUND', /cannot be written to Document_ЗаказКлиента: Товары\.Колличество\./),
		);
		// A name that belongs to no link of the row is a mistake too, not a name this node added.
		await assert.rejects(
			update({ Товары: [{ ...row, Размер_Name: 'M' }] }),
			fails('NAME_NOT_FOUND', /Товары\.Размер_Name\./),
		);
		assert.equal(writes(mock).length, 0);
		const extra = { Posted: true, DeletionMark: true, DataVersion: 'x', phone: '022', tags: ['a'] };
		await update({ ...extra, Комментарий: 'Sună înainte', Контрагент: 'Alfa-Trade SRL' });
		assert.deepEqual(lastBody(mock), {
			Комментарий: 'Sună înainte',
			Контрагент_Key: IDS.alfaTrade,
		});
	},
);

test('Map Automatically takes the fields of each input item', T, async (t) => {
	const mock = await start(t);
	const names = ['Moară de cafea', 'Кофемолка «Zorile»'];
	const { fn } = context(mock, {
		parameters: { resource: 'record', operation: 'create', entitySet: ITEMS, columns: AUTOMATIC },
		itemParameters: [{ idempotencyKey: 'mill-1' }, { idempotencyKey: 'mill-2' }],
		items: names.map((Description) => ({ json: { Description, Parent: 'Electrocasnice' } })),
	});
	const output = await runNode(fn);
	assert.deepEqual(
		output.map(({ json: item, pairedItem }) => [item.Description, item.Parent_Key, pairedItem]),
		names.map((name, item) => [name, IDS.folderAppliances, { item }]),
	);
});

test('Map Automatically refuses an item that has no field of the object', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: ORDERS, idempotencyKey: 'other-1', columns: AUTOMATIC };
	const items = [{ json: { customer: 'Alfa-Trade SRL', total: 100 } }];
	await assert.rejects(run(mock, 'create', parameters, { items }), fails('INVALID_INPUT'));
	assert.equal(writes(mock).length, 0);
});

// ---- Create and Update: JSON ----

test('JSON is taken as text or as an object, and an empty value empties a field', T, async (t) => {
	const mock = await start(t);
	const update = (data: unknown) =>
		run(mock, 'update', { entitySet: ORDERS, key: IDS.orderDraft, ...json(data) });
	const order = await update('{"Комментарий": "", "Склад": null, "СуммаДокумента": "10.50"}');
	assert.deepEqual(lastBody(mock), {
		Комментарий: '',
		Склад_Key: '00000000-0000-0000-0000-000000000000',
		СуммаДокумента: 10.5,
	});
	assert.deepEqual([order.Комментарий, order.Склад_Key, order._warnings], ['', null, undefined]);
	await update({ Товары: [] });
	assert.deepEqual(lastBody(mock), { Товары: [] });
	assert.deepEqual(stored(mock, ORDERS, IDS.orderDraft).Товары, []);
});

test('broken or wrong JSON is refused before any request for data', T, async (t) => {
	const mock = await start(t);
	const update = (data: unknown) =>
		run(mock, 'update', { entitySet: ORDERS, key: IDS.orderDraft, ...json(data) });
	for (const data of ['{"Комментарий": ', '[{"Комментарий": "x"}]', '"text"', 'null', '']) {
		await assert.rejects(update(data), fails('INVALID_INPUT', /^Data must be a JSON object/));
	}
	await assert.rejects(
		update({ Ref_Key: IDS.samsung, Контрагент_Name: 'x', IsFolder: true }),
		fails('NAME_NOT_FOUND', /: Ref_Key, Контрагент_Name, IsFolder\. Use field names/),
	);
	await assert.rejects(
		update({ Комментарий: { text: 'x' } }),
		fails(
			'INVALID_INPUT',
			/^Data field Комментарий: Expected text\. The value is \{"text":"x"\}\.$/,
		),
	);
	assert.equal(dataLog(mock).length, 0);
});

// ---- Dates ----

test(
	"a date with a zone becomes 1C's local time, any other date stays as written",
	T,
	async (t) => {
		const mock = await start(t);
		const cases: Array<[string, string, Setup]> = [
			// The workflow's zone counts when the credential has none.
			['2026-11-24T08:15:00Z', '2026-11-24T10:15:00', {}],
			['2026-07-01T08:15:00.000Z', '2026-07-01T11:15:00', {}],
			['2026-11-24T08:15:00Z', '2026-11-24T03:15:00', { timezone: 'America/New_York' }],
			[
				'2026-11-24T08:15:00Z',
				'2026-11-24T13:15:00',
				{ timezone: 'America/New_York', timeZone: 'Asia/Almaty' },
			],
			['2026-12-31T23:30:00+01:00', '2027-01-01T00:30:00', { timeZone: 'Europe/Chisinau' }],
			['2026-11-24T10:15', '2026-11-24T10:15:00', { timeZone: 'Asia/Almaty' }],
			['2026-11-24', '2026-11-24T00:00:00', { timeZone: 'Asia/Almaty' }],
		];
		for (const [given, expected, opts] of cases) {
			for (const data of [json({ Date: given }), { columns: form({ Date: given }) }]) {
				const parameters = { entitySet: ORDERS, key: IDS.orderDraft, ...data };
				const order = await run(mock, 'update', parameters, opts);
				assert.deepEqual(lastBody(mock), { Date: expected }, given);
				assert.deepEqual([order.Date, order._warnings], [expected, undefined]);
			}
		}
	},
);

test('a date object from the input is written in the zone of the credential', T, async (t) => {
	const mock = await start(t);
	const instant = '2026-11-24T08:15:00.000Z';
	// $now of an expression is a Luxon date.
	const luxon = { toISO: () => '2026-11-24T10:15:00.000+02:00' };
	for (const date of [new Date(instant), luxon]) {
		const items = [{ json: { Date: date } as unknown as IDataObject }];
		const parameters = { entitySet: ORDERS, key: IDS.orderDraft, columns: AUTOMATIC };
		await run(mock, 'update', parameters, { items, timeZone: 'Asia/Almaty' });
		assert.deepEqual(lastBody(mock), { Date: '2026-11-24T13:15:00' });
	}
});

test('a date that is none is refused in both versions, a zone only in version 1', T, async (t) => {
	const mock = await start(t);
	const create = (date: string, version: 1 | 2) =>
		run(
			mock,
			'create',
			{ entitySet: ORDERS, idempotencyKey: 'date-1', ...json({ Date: date }) },
			{ version },
		);
	const refused = fails('INVALID_INPUT', /^Data field Date: Dates must look like 2026-11-24/);
	for (const date of ['24.11.2026', '2026-02-30', '2026-13-01T10:00:00Z', 'ieri']) {
		await assert.rejects(create(date, 1), refused);
		await assert.rejects(create(date, 2), refused);
	}
	await assert.rejects(create('2026-11-24T08:15:00Z', 1), refused);
	assert.equal(writes(mock).length, 0);
});

test(
	'a new document without a Date gets the time of now in the zone of the credential',
	T,
	async (t) => {
		const mock = await start(t);
		t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T22:30:15Z') });
		let n = 0;
		const dated = async (data: IDataObject, opts: Setup = {}) => {
			await run(mock, 'create', { entitySet: ORDERS, idempotencyKey: `now-${++n}`, ...data }, opts);
			return lastBody(mock).Date;
		};
		assert.equal(await dated(json({ Комментарий: 'fără dată' })), '2027-01-01T00:30:15');
		assert.equal(await dated(json({ Date: '' })), '2027-01-01T00:30:15');
		assert.equal(await dated(json({ Date: null })), '2027-01-01T00:30:15');
		assert.equal(await dated({ columns: form({ Date: null }) }), '2027-01-01T00:30:15');
		const zones = { timezone: 'America/New_York', timeZone: 'Asia/Almaty' };
		assert.equal(await dated(json({}), zones), '2027-01-01T03:30:15');
		assert.equal(await dated(json({}), { timezone: 'America/New_York' }), '2026-12-31T17:30:15');
		assert.equal(await dated(json({ Date: '2026-11-24' })), '2026-11-24T00:00:00');

		// A catalog item has no Date, and an update leaves the one of the document.
		await run(mock, 'create', { entitySet: CLIENTS, idempotencyKey: 'c', ...json({ Code: 'N' }) });
		assert.equal('Date' in lastBody(mock), false);
		const parameters = { entitySet: ORDERS, key: IDS.orderDraft, ...json({ Комментарий: 'x' }) };
		await run(mock, 'update', parameters);
		assert.deepEqual(lastBody(mock), { Комментарий: 'x' });
	},
);

// ---- Create: the same key again ----

test(
	'a linked record renamed before the second run does not matter: the first record comes back',
	T,
	async (t) => {
		const mock = await start(t);
		const parameters = {
			entitySet: ORDERS,
			idempotencyKey: 'shop-1042',
			...json({ Контрагент: 'Alfa-Trade SRL', Комментарий: 'nr. 1042' }),
		};
		const first = await run(mock, 'create', parameters);
		stored(mock, CLIENTS, IDS.alfaTrade).Description = 'Alfa-Trade Grup SRL';
		mock.log.length = 0;
		const second = await run(mock, 'create', parameters);
		assert.deepEqual([first._replayed, second._replayed], [undefined, true]);
		assert.deepEqual(second, { ...first, _replayed: true });
		assert.deepEqual(steps(mock), [`GET ${ORDERS}`]);
		// Another order needs the name of now.
		await assert.rejects(
			run(mock, 'create', { ...parameters, idempotencyKey: 'shop-1043' }),
			fails('INVALID_INPUT', /no record in Catalog_Контрагенты for "Alfa-Trade SRL"/),
		);
	},
);

test('Create asks 1C once whether the record exists', T, async (t) => {
	const mock = await start(t);
	const parameters = { entitySet: CLIENTS, idempotencyKey: 'once', ...json({ Code: 'N-1' }) };
	await run(mock, 'create', parameters);
	assert.deepEqual(steps(mock), [`GET ${CLIENTS}`, `POST ${CLIENTS}`]);
});

test('both versions make the same key, so one replays what the other created', T, async (t) => {
	const mock = await start(t);
	const create = (idempotencyKey: string, version: 1 | 2) =>
		run(
			mock,
			'create',
			{ entitySet: CLIENTS, idempotencyKey, ...json({ Description: 'Comun SRL' }) },
			{ version },
		);
	for (const [key, first, second] of [
		['both-1', 1, 2],
		['both-2', 2, 1],
	] as Array<[string, 1 | 2, 1 | 2]>) {
		const { Ref_Key: created } = await create(key, first);
		const again = await create(key, second);
		assert.deepEqual([again.Ref_Key, again._replayed], [created, true]);
	}
	assert.equal(writes(mock).length, 2);
});

test('Create writes nothing when it cannot learn whether the record exists', T, async (t) => {
	const mock = await start(t);
	const answers: Array<[Answer, string]> = [
		[{ status: 401 }, 'AUTH_FAILED'],
		[{ status: 403 }, 'ACCESS_DENIED'],
		[{ status: 404, body: '<html><body>404</body></html>' }, 'NOT_PUBLISHED'],
		[{ status: 500, body: said('-1', 'Нарушение прав доступа!') }, 'ACCESS_DENIED'],
		[{ status: 200, body: '<!DOCTYPE html><html></html>' }, 'UNEXPECTED_HTML'],
		[{ status: 200, body: '{"Ref_Key": ' }, 'BAD_RESPONSE'],
	];
	const parameters = { entitySet: CLIENTS, idempotencyKey: 'x', ...json({ Description: 'X' }) };
	for (const [answer, code] of answers) {
		const { ctx, fn } = context(mock, { parameters });
		intercept(fn, (n) => (n === 1 ? answer : undefined));
		await assert.rejects(runRecord(ctx, 'create'), fails(code));
	}
	assert.equal(writes(mock).length, 0);
});

test('a create that 1C refuses is sent once and says what 1C said', T, async (t) => {
	const mock = await start(t);
	const answers: Array<[Answer, string]> = [
		[{ status: 400, body: said('1', 'Неверное значение') }, 'INVALID_VALUE'],
		[{ status: 403, body: '' }, 'ACCESS_DENIED'],
		[{ status: 409, body: said('-1', 'Блокировка данных') }, 'CONFLICT'],
		[{ status: 422, body: said('-1', 'Не заполнено') }, 'BAD_QUERY'],
		[{ status: 500, body: said('-1', 'Код не уникален') }, 'REFUSED_BY_1C'],
		[{ status: 501, body: said('0', 'Не поддерживается') }, 'NOT_SUPPORTED'],
		[{ status: 503, body: '' }, 'UNAVAILABLE'],
		[{ status: 201, body: '{"Ref_Key": "' }, 'BAD_RESPONSE'],
		[{ status: 200, body: '<html><body>Login</body></html>' }, 'UNEXPECTED_HTML'],
		[
			new AxiosError('timeout of 60000ms exceeded', 'ECONNABORTED', {
				method: 'POST',
				url: mock.url,
				headers: {},
			}),
			'TIMEOUT',
		],
	];
	const data = json({ Контрагент: 'Alfa-Trade SRL' });
	for (const [answer, code] of answers) {
		const parameters = { entitySet: ORDERS, idempotencyKey: `refused-${code}`, ...data };
		const { ctx, fn } = context(mock, { parameters });
		let posts = 0;
		intercept(fn, (_n, method) => (method === 'POST' && ++posts ? answer : undefined));
		await assert.rejects(runRecord(ctx, 'create'), (err: unknown) => {
			assert.ok(fails(code)(err) && err instanceof OneCError);
			const body = answer instanceof Error ? undefined : answer.body;
			const text = (body as ReturnType<typeof said> | undefined)?.['odata.error']?.message.value;
			assert.equal(err.oneCMessage, text);
			return true;
		});
		assert.equal(posts, 1, code);
	}
	assert.equal(mock.state.rows.get(ORDERS)?.length, 3);
});

// ---- Create with Post the Document ----

function sale(idempotencyKey: string, Номенклатура: string, Количество = 1): IDataObject {
	const data = { Date: DATE, Склад: '000000001', Товары: [{ Номенклатура, Количество }] };
	return {
		entitySet: ORDERS,
		idempotencyKey,
		...json(data),
		options: { postDocument: true },
	};
}

test('Post the Document posts the new document and returns it as posted', T, async (t) => {
	const mock = await start(t);
	const order = await run(mock, 'create', sale('sale-1', 'Tricou din bumbac'));
	const { Posted, DataVersion } = stored(mock, ORDERS, order.Ref_Key);
	assert.deepEqual([order.Posted, order.DataVersion], [true, DataVersion]);
	assert.equal(Posted, true);
	assert.deepEqual([order.Date, order._replayed, order._changed], [DATE, undefined, undefined]);
	assert.deepEqual(steps(mock).slice(-4), [
		`POST ${ORDERS}`,
		`GET ${ORDERS}`,
		'POST Post',
		`GET ${ORDERS}`,
	]);
	assert.equal(param(writes(mock)[1], 'PostingModeOperational'), 'false');

	mock.log.length = 0;
	const again = await run(mock, 'create', sale('sale-1', 'Tricou din bumbac'));
	assert.deepEqual([again._replayed, again.Posted], [true, true]);
	assert.equal(writes(mock).length, 0);

	const { options: _options, ...unposted } = sale('sale-2', 'Tricou din bumbac');
	assert.equal((await run(mock, 'create', unposted)).Posted, false);
});

test(
	'a refused posting keeps the document, says so, and the same key posts it later',
	T,
	async (t) => {
		const mock = await start(t);
		const parameters = sale('sale-3', 'Смартфон Xiaomi Redmi 13C', 2);
		const key = uuidFromKey(`${ORDERS}\nsale-3`);
		const refused = '1C refused the operation. The document is saved in 1C but not posted.';
		const again = `${refused} An earlier run saved this record, and the data of this run was not used. Change it with Update, then post it.`;
		for (const message of [refused, again]) {
			await assert.rejects(run(mock, 'create', parameters), (err: unknown) => {
				assert.ok(fails('REFUSED_BY_1C', NOT_POSTED)(err) && err instanceof OneCError);
				assert.equal(err.message, message);
				assert.match(err.oneCMessage ?? '', /Не хватает товара .* в наличии 0, нужно 2$/);
				return true;
			});
			assert.equal(stored(mock, ORDERS, key).Posted, false);
		}
		assert.equal(mock.state.rows.get(ORDERS)?.length, 4);

		mock.addRow(STOCK, {
			Period: '2026-11-23T00:00:00',
			RecordType: 'Receipt',
			Номенклатура_Key: IDS.xiaomi,
			Склад_Key: IDS.warehouseCentral,
			ВНаличии: 2,
		});
		const order = await run(mock, 'create', parameters);
		assert.deepEqual([order.Ref_Key, order._replayed, order.Posted], [key, true, true]);
		assert.equal(mock.state.rows.get(ORDERS)?.length, 4);
	},
);

test(
	'a document that was marked for deletion since is not posted by a second run',
	T,
	async (t) => {
		const mock = await start(t);
		const { options: _options, ...unposted } = sale('sale-4', 'Tricou din bumbac');
		const { Ref_Key: key } = await run(mock, 'create', unposted);
		stored(mock, ORDERS, key).DeletionMark = true;
		await assert.rejects(
			run(mock, 'create', sale('sale-4', 'Tricou din bumbac')),
			fails(
				'CONFIGURATION',
				/marked for deletion\. .*The document is saved in 1C but not posted\. An earlier run saved/,
			),
		);
		assert.equal(stored(mock, ORDERS, key).Posted, false);
	},
);

test('Post the Document on a catalog is refused before any request for data', T, async (t) => {
	const mock = await start(t);
	const options = { postDocument: true };
	const parameters = { entitySet: CLIENTS, idempotencyKey: 'c-1', ...json({}), options };
	await assert.rejects(
		run(mock, 'create', parameters),
		fails(
			'INVALID_INPUT',
			/^Only documents can be posted .* Catalog_Контрагенты is not a document/,
		),
	);
	assert.equal(dataLog(mock).length, 0);
});

test('a document whose create lost its answer is still posted', T, async (t) => {
	const mock = await start(t);
	const { ctx, fn } = context(mock, { parameters: sale('sale-5', 'Tricou din bumbac') });
	// 1C stores the document and the connection breaks; the posting then works.
	intercept(fn, (_n, method, url) => {
		mock.set({ commitThenDrop: method === 'POST' && !url.includes('/Post') });
		return undefined;
	});
	const [item] = await runRecord(ctx, 'create');
	assert.deepEqual([item.json._replayed, item.json.Posted], [true, true]);
	assert.equal(mock.state.rows.get(ORDERS)?.length, 4);
	assert.equal(stored(mock, ORDERS, item.json.Ref_Key).Posted, true);
});

test('a posting that lost its answer is not reported as "not posted"', T, async (t) => {
	const mock = await start(t);
	const { ctx, fn } = context(mock, { parameters: sale('sale-6', 'Tricou din bumbac') });
	intercept(fn, (_n, _method, url) => {
		mock.set({ commitThenDrop: url.includes('/Post') });
		return undefined;
	});
	const message = await runRecord(ctx, 'create').then(
		() => '',
		(err: Error) => err.message,
	);
	assert.equal(stored(mock, ORDERS, uuidFromKey(`${ORDERS}\nsale-6`)).Posted, true);
	assert.doesNotMatch(message, NOT_POSTED);
});

const broken = (message: string, code: string) => {
	return new AxiosError(message, code, { method: 'POST', url: '', headers: {} });
};

test('a write whose answer is lost says so, and that a second run is safe', T, async (t) => {
	const change = { entitySet: CLIENTS, key: IDS.alfaTrade, ...json({ Description: 'Alfa' }) };
	const draft = { entitySet: ORDERS, key: IDS.orderDraft };
	const cases: Array<[string, IDataObject]> = [
		['update', change],
		['setDeletionMark', { ...change, mark: true }],
		['post', draft],
		['unpost', { entitySet: ORDERS, key: IDS.orderPosted }],
	];
	const answers: Array<[Answer, string]> = [
		[broken('socket hang up', 'ECONNRESET'), 'The connection to 1C broke.'],
		[broken('timeout of 60000ms exceeded', 'ECONNABORTED'), MESSAGES.TIMEOUT],
		[{ status: 504, body: '<html>Gateway</html>' }, MESSAGES.UNAVAILABLE],
	];
	const mock = await start(t);
	for (const [operation, parameters] of cases) {
		for (const [answer, reason] of answers) {
			const { ctx, fn } = context(mock, { parameters });
			intercept(fn, (_n, method) => (method === 'GET' ? undefined : answer));
			await assert.rejects(runRecord(ctx, operation), (err: unknown) => {
				assert.ok(err instanceof OneCError);
				assert.equal(err.message, `${reason} ${UNKNOWN}`, operation);
				return true;
			});
		}
	}
	// Before the write nothing can have changed, so the error is the usual one.
	const { ctx, fn } = context(mock, { parameters: change });
	intercept(fn, () => broken('no route', 'EHOSTUNREACH'));
	await assert.rejects(runRecord(ctx, 'update'), (err: unknown) => {
		assert.equal((err as OneCError).message, MESSAGES.UNREACHABLE);
		return true;
	});
});

test('Create finds its record after a proxy gave up, or says that it is unknown', T, async (t) => {
	const mock = await start(t);
	for (const saved of [true, false]) {
		const parameters = {
			entitySet: CLIENTS,
			idempotencyKey: `gateway-${saved}`,
			...json({ Description: 'Gateway SRL' }),
		};
		const { ctx, fn } = context(mock, { parameters });
		const send = fn.helpers.httpRequestWithAuthentication;
		fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
			if (args[1].method !== 'POST') return (await send.apply(fn, args)) as unknown;
			if (saved) await send.apply(fn, args);
			return { statusCode: 504, headers: {}, body: Buffer.from('Gateway Timeout') };
		}) as typeof send;
		if (saved) {
			const [{ json: client }] = await runRecord(ctx, 'create');
			assert.deepEqual([client.Description, client._replayed], ['Gateway SRL', true]);
		} else {
			const { UNAVAILABLE } = MESSAGES;
			await assert.rejects(runRecord(ctx, 'create'), (err: unknown) => {
				assert.equal((err as OneCError).message, `${UNAVAILABLE} ${UNKNOWN}`);
				return true;
			});
		}
	}
});

// ---- Update with Post Again ----

const POSTED = { entitySet: ORDERS, key: IDS.orderPosted };

test(
	'Post Again unposts the document, changes it with its new version and posts it',
	T,
	async (t) => {
		const mock = await start(t, { ifMatch: 'enforce' });
		const parameters = {
			...POSTED,
			...json({ Комментарий: 'Ridicare din magazin' }),
			options: {
				repost: true,
				expectedDataVersion: stored(mock, ORDERS, IDS.orderPosted).DataVersion,
			},
		};
		const order = await run(mock, 'update', parameters);
		const row = stored(mock, ORDERS, IDS.orderPosted);
		assert.deepEqual([row.Posted, row.Комментарий], [true, 'Ridicare din magazin']);
		assert.deepEqual(
			[order.Posted, order.DataVersion, order.Комментарий, order._warnings],
			[true, row.DataVersion, 'Ridicare din magazin', undefined],
		);
		assert.deepEqual(steps(mock), [
			`GET ${ORDERS}`,
			`GET ${ORDERS}`,
			'POST Unpost',
			`GET ${ORDERS}`,
			`PATCH ${ORDERS}`,
			`GET ${ORDERS}`,
			'POST Post',
			`GET ${ORDERS}`,
		]);
		assert.deepEqual(lastBodyOfPatch(mock), { Комментарий: 'Ridicare din magazin' });
	},
);

function lastBodyOfPatch(mock: MockOData): IDataObject {
	const [patch] = writes(mock).filter((entry) => entry.method === 'PATCH');
	return JSON.parse(patch.body) as IDataObject;
}

test('a posted document is refused without Post Again, and with an old version', T, async (t) => {
	const mock = await start(t);
	const data = json({ Комментарий: 'x' });
	await assert.rejects(
		run(mock, 'update', { ...POSTED, ...data }),
		fails('CONFIGURATION', /^The document is posted\. Turn on the option Post Again /),
	);
	const options = { repost: true, expectedDataVersion: 'AAAAAAAAAAA=' };
	await assert.rejects(run(mock, 'update', { ...POSTED, ...data, options }), fails('CONFLICT'));
	// Version 1 has no such option, and names its own way.
	await assert.rejects(
		run(mock, 'update', { ...POSTED, ...data }, { version: 1 }),
		fails('CONFIGURATION', /^The document is posted\. Unpost it, update, then post again\.$/),
	);
	assert.equal(writes(mock).length, 0);
});

test('Post Again leaves a document that was not posted unposted, and says so', T, async (t) => {
	const mock = await start(t);
	const options = { repost: true };
	const change = { ...json({ Комментарий: 'y'.repeat(5) }), options };
	const order = await run(mock, 'update', { entitySet: ORDERS, key: IDS.orderDraft, ...change });
	assert.deepEqual(order._warnings, [
		'The document was not posted before, so it was not posted now.',
	]);
	assert.equal(stored(mock, ORDERS, IDS.orderDraft).Posted, false);
	const item = await run(mock, 'update', { entitySet: ITEMS, key: IDS.tshirt, ...change });
	assert.equal(item._warnings, undefined);
	assert.deepEqual(steps(mock), [
		`GET ${ORDERS}`,
		`PATCH ${ORDERS}`,
		`GET ${ITEMS}`,
		`PATCH ${ITEMS}`,
	]);
});

const REFUSAL = { status: 500, body: said('-1', 'Документ заблокирован') };
const FORBIDDEN = { status: 403, body: '' };

/** Updates the posted order with Post Again; `answer` can stand in for 1C at a step (see the 8 steps above). */
async function repost(mock: MockOData, answer: (step: number) => Answer | undefined) {
	const parameters = { ...POSTED, ...json({ Комментарий: 'nou' }), options: { repost: true } };
	const { ctx, fn } = context(mock, { parameters });
	intercept(fn, answer);
	const error = await runRecord(ctx, 'update').then(
		() => undefined,
		(err: unknown) => err,
	);
	assert.ok(error instanceof OneCError, 'the update did not fail');
	const { Posted, Комментарий: comment } = stored(mock, ORDERS, IDS.orderPosted);
	return { code: error.code, message: error.message, state: [Posted, comment] };
}

test('when a step before the change fails, Post Again leaves the document posted', T, async (t) => {
	const cases: Array<[number, Answer, string]> = [
		// The first read, the read before Unpost, Unpost itself, and the read after it.
		[1, FORBIDDEN, 'ACCESS_DENIED'],
		[2, FORBIDDEN, 'ACCESS_DENIED'],
		[3, REFUSAL, 'REFUSED_BY_1C'],
		[4, FORBIDDEN, 'ACCESS_DENIED'],
		// The change.
		[5, { status: 400, body: said('1', 'Неверное значение') }, 'INVALID_VALUE'],
		[5, { status: 409, body: '' }, 'CONFLICT'],
		[5, { status: 422, body: '' }, 'BAD_QUERY'],
		[5, REFUSAL, 'REFUSED_BY_1C'],
		[5, { status: 200, body: '<html><body>Login</body></html>' }, 'UNEXPECTED_HTML'],
	];
	for (const [step, answer, code] of cases) {
		const mock = await start(t);
		const result = await repost(mock, (n) => (n === step ? answer : undefined));
		assert.equal(result.code, code, `step ${step}`);
		assert.deepEqual(result.state, [true, ''], `step ${step} ${code}`);
		// It is posted as before, so the message is only about the step.
		assert.doesNotMatch(result.message, /posted/);
	}
});

test(
	'a document changed by another user meanwhile is posted again, not overwritten',
	T,
	async (t) => {
		const mock = await start(t, { ifMatch: 'enforce' });
		const result = await repost(mock, (step) => {
			if (step === 5) stored(mock, ORDERS, IDS.orderPosted).DataVersion = 'AAAAAAAAAP8=';
			return undefined;
		});
		assert.deepEqual(result, { code: 'CONFLICT', message: MESSAGES.CONFLICT, state: [true, ''] });
	},
);

test(
	'a lost answer in the middle of Post Again does not leave the document unposted',
	T,
	async (t) => {
		// The connection breaks after 1C did the step: 3 is Unpost, 5 the change, which is then in 1C.
		for (const [step, comment] of [
			[3, ''],
			[5, 'nou'],
		] as Array<[number, string]>) {
			const mock = await start(t);
			const result = await repost(mock, (n) => {
				mock.set({ commitThenDrop: n === step });
				return undefined;
			});
			assert.deepEqual(result, {
				code: 'UNREACHABLE',
				message: `The connection to 1C broke. ${UNKNOWN}`,
				state: [true, comment],
			});
		}
	},
);

test(
	'when 1C may still be unposting, Post Again does not call the document posted',
	T,
	async (t) => {
		const mock = await start(t);
		// Step 3 is Unpost: the node hears nothing, and 1C still shows the document as posted.
		const result = await repost(mock, (n) => (n === 3 ? { status: 503, body: '' } : undefined));
		assert.equal(
			result.message,
			`${MESSAGES.UNAVAILABLE} It is not known whether 1C did this. The document may now be unposted in 1C. Check it. Post it yourself before you run this again.`,
		);
	},
);

/** Runs the update while a colleague posts the document just before the change reaches 1C. */
async function postedMeanwhile(mock: MockOData, key: string, options: IDataObject) {
	const parameters = { entitySet: ORDERS, key, ...json({ Комментарий: 'nou' }), options };
	const { ctx, fn } = context(mock, { parameters });
	intercept(fn, (_n, method) => {
		if (method === 'PATCH') stored(mock, ORDERS, key).Posted = true;
		return undefined;
	});
	return (await runRecord(ctx, 'update'))[0].json;
}

test(
	'Post Again posts once more when a colleague posted the document before the change',
	T,
	async (t) => {
		for (const key of [IDS.orderPosted, IDS.orderDraft]) {
			const mock = await start(t);
			const order = await postedMeanwhile(mock, key, { repost: true });
			assert.deepEqual([order.Posted, order._warnings], [true, undefined]);
			assert.deepEqual(
				steps(mock).filter((step) => step.startsWith('P')),
				[
					...(key === IDS.orderPosted ? ['POST Unpost'] : []),
					`PATCH ${ORDERS}`,
					'POST Unpost',
					'POST Post',
				],
			);
		}
	},
);

test('an Update that another save overtakes is sent again, but not for ever', T, async (t) => {
	for (const [times, patches] of [
		[2, 3],
		[9, 4],
	]) {
		const mock = await start(t, { ifMatch: 'enforce' });
		const parameters = { entitySet: ITEMS, key: IDS.xiaomi, ...json({ Артикул: 'nou' }) };
		const { ctx, fn } = context(mock, { parameters });
		let sent = 0;
		intercept(fn, (_n, method) => {
			if (method === 'PATCH' && ++sent <= times) {
				stored(mock, ITEMS, IDS.xiaomi).DataVersion = `AAAAAAAAA${sent}8=`;
			}
			return undefined;
		});
		const update = runRecord(ctx, 'update');
		if (times < 4) await update;
		else await assert.rejects(update, fails('CONFLICT'));
		assert.equal(sent, patches);
		assert.equal(stored(mock, ITEMS, IDS.xiaomi).Артикул === 'nou', times < 4);
	}
});

test('after a lock an Update looks at the record again before it changes it', T, async (t) => {
	const LOCK = { status: 500, body: said('-1', 'Конфликт блокировок при выполнении транзакции:') };
	const overtaken = async (
		step: RegExp,
		key: string,
		theirs: IDataObject,
		options: IDataObject,
	) => {
		const mock = await start(t);
		const row = stored(mock, ORDERS, key);
		const expectedDataVersion = options.expectedDataVersion === true ? row.DataVersion : '';
		const parameters = { entitySet: ORDERS, key, ...json({ Комментарий: 'n8n' }) };
		const { ctx, fn } = context(mock, {
			parameters: { ...parameters, options: { ...options, expectedDataVersion } },
		});
		let met = 0;
		intercept(fn, (_n, method, url) => {
			if (!step.test(`${method} ${url}`) || ++met > 1) return undefined;
			// The save of a colleague, which our request waited for.
			Object.assign(row, { DataVersion: 'AAAAAAAAACA=', ...theirs });
			return LOCK;
		});
		const error = await runRecord(ctx, 'update').then(
			() => undefined,
			(e: unknown) => e as OneCError,
		);
		return [error?.message, met, stored(mock, ORDERS, key).Комментарий];
	};
	const expected = { expectedDataVersion: true };
	const theirs = { Комментарий: 'colleague' };
	assert.deepEqual(await overtaken(/^PATCH/, IDS.orderDraft, theirs, expected), [
		MESSAGES.CONFLICT,
		1,
		'colleague',
	]);
	assert.deepEqual(
		await overtaken(/\/Unpost\?/, IDS.orderPosted, theirs, { ...expected, repost: true }),
		['Another user or job holds this record. Nothing was saved. Run it again.', 1, 'colleague'],
	);
	const [message, patches, comment] = await overtaken(
		/^PATCH/,
		IDS.orderDraft,
		{ Posted: true, ...theirs },
		{},
	);
	assert.match(String(message), /^The document is posted\. Turn on the option Post Again/);
	assert.deepEqual([patches, comment], [1, 'colleague']);
	assert.deepEqual(await overtaken(/^PATCH/, IDS.orderDraft, theirs, {}), [undefined, 2, 'n8n']);
});

test(
	'a document changed between the save and the posting is not posted for the expected version',
	T,
	async (t) => {
		for (const [oneStepOnly, isAnswered] of [
			[true, true],
			[true, false],
			[false, true],
		]) {
			const mock = await start(t);
			const row = () => stored(mock, ORDERS, IDS.orderDraft);
			const { ctx, fn } = context(mock, {
				parameters: {
					...{ entitySet: ORDERS, key: IDS.orderDraft, ...json({ Комментарий: 'n8n' }) },
					options: { expectedDataVersion: row().DataVersion, postDocument: true, oneStepOnly },
				},
			});
			let isSaved = false;
			intercept(fn, (_n, method) => {
				if (isSaved && isAnswered) {
					Object.assign(row(), { DataVersion: 'AAAAAAAAACA=', СуммаДокумента: 140000 });
				}
				isSaved = method === 'PATCH';
				// 1C that does not send the record back leaves nothing to compare.
				return isSaved && !isAnswered ? { status: 200, body: '' } : undefined;
			});
			const error = await runRecord(ctx, 'update').then(
				() => undefined,
				(e: unknown) => e as OneCError,
			);
			// Versions 1 and 2 compare it only before the save, as before.
			const message = oneStepOnly
				? `${MESSAGES.CONFLICT} The document is saved in 1C but not posted.`
				: undefined;
			assert.deepEqual([error?.message, row().Posted], [message, !oneStepOnly]);
		}
	},
);

test('a posting whose confirmation meets a lock is not called unsaved', T, async (t) => {
	const LOCK = { status: 500, body: said('-1', 'Конфликт блокировок при выполнении транзакции:') };
	const mock = await start(t);
	const { ctx, fn } = context(mock, { parameters: { entitySet: ORDERS, key: IDS.orderDraft } });
	let posted = false;
	intercept(fn, (_n, _method, url) => {
		if (posted) return LOCK;
		posted = /\/Post\?/.test(url);
		return undefined;
	});
	await assert.rejects(runRecord(ctx, 'post'), {
		message:
			'1C has posted the document, but another user or job holds it, so it could not be read afterwards. Running it again is safe.',
	});
	assert.equal(stored(mock, ORDERS, IDS.orderDraft).Posted, true);
});

test('an Update that met a posting says that the registers show the old data', T, async (t) => {
	const mock = await start(t);
	const said =
		/^The change is saved, but somebody posted .* Unpost the document and post it again\.$/;
	await assert.rejects(postedMeanwhile(mock, IDS.orderDraft, {}), fails('CONFLICT', said));
	assert.equal(stored(mock, ORDERS, IDS.orderDraft).Комментарий, 'nou');
});

test('when 1C refuses to post again, the error says that the change is saved', T, async (t) => {
	for (const step of [6, 7]) {
		const mock = await start(t);
		const result = await repost(mock, (n) => (n === step ? REFUSAL : undefined));
		assert.match(result.message, NOT_POSTED);
		// A second run would find the document unposted and leave it so.
		assert.match(result.message, /Post it yourself before you run this again\.$/);
		assert.deepEqual(result.state, [false, 'nou'], `step ${step}`);
	}
	// The same from 1C itself: more goods than the warehouse has.
	const mock = await start(t);
	const Товары = [{ Номенклатура: { Артикул: 'WAN28263BY' }, Количество: 100 }];
	const parameters = { ...POSTED, ...json({ Товары }), options: { repost: true } };
	await assert.rejects(run(mock, 'update', parameters), (err: unknown) => {
		assert.ok(fails('REFUSED_BY_1C', NOT_POSTED)(err) && err instanceof OneCError);
		assert.match(err.oneCMessage ?? '', /в наличии 4, нужно 100$/);
		return true;
	});
	const row = stored(mock, ORDERS, IDS.orderPosted);
	assert.deepEqual([row.Posted, (row.Товары as IDataObject[])[0].Количество], [false, 100]);
});

test(
	'a lock met by a later step does not say that nothing was saved',
	{ timeout: 90_000 },
	async (t) => {
		const LOCK = {
			status: 500,
			body: said('-1', 'Конфликт блокировок при выполнении транзакции:'),
		};
		const HOLDS = 'Another user or job holds this record.';
		// Steps 7 to 10 are Post, sent four times. 1C holds the change then, and a second run would leave the document unposted.
		const mock = await start(t);
		const last = await repost(mock, (n) => (n >= 7 && n <= 10 ? LOCK : undefined));
		assert.equal(
			last.message,
			`${HOLDS} The document is saved in 1C but not posted. Post it yourself before you run this again.`,
		);
		// The change and the posting after it both fail.
		const both = await repost(await start(t), (n) => (n >= 5 ? LOCK : undefined));
		assert.equal(
			both.message,
			`${HOLDS} The document may now be unposted in 1C. Check it. Post it yourself before you run this again.`,
		);
		// The change alone, which is sent once while the document is unposted: it is as it was before.
		const change = await repost(await start(t), (n) => (n === 5 ? LOCK : undefined));
		assert.equal(change.message, `${HOLDS} Nothing was saved. Run it again.`);
		assert.deepEqual(change.state, [true, '']);

		const parameters = {
			entitySet: ORDERS,
			idempotencyKey: 'locked',
			...json({ Date: DATE }),
			options: { postDocument: true },
		};
		const { ctx, fn } = context(mock, { parameters });
		intercept(fn, (_n, _method, url) => (/\/Post\?/.test(url) ? LOCK : undefined));
		await assert.rejects(runRecord(ctx, 'create'), {
			// Here a second run posts the document that it finds.
			message: `${HOLDS} Run it again. The document is saved in 1C but not posted.`,
		});
	},
);

test(
	'when neither the change nor the posting after it works, the error says that it is unposted',
	T,
	async (t) => {
		const mock = await start(t);
		// Step 5 is the change; 6 and 7 are the read and the posting that should put things back.
		const result = await repost(mock, (n) => (n === 5 || n === 7 ? REFUSAL : undefined));
		assert.equal(result.code, 'REFUSED_BY_1C');
		assert.match(result.message, /^1C refused the operation\. .*unposted in 1C/);
		assert.deepEqual(result.state, [false, '']);
	},
);

test(
	'when 1C goes away before Unpost, the error does not say that the document is unposted',
	T,
	async (t) => {
		const mock = await start(t);
		const result = await repost(mock, (n) => (n >= 2 ? FORBIDDEN : undefined));
		assert.deepEqual(result.state, [true, '']);
		assert.equal(writes(mock).length, 0);
		assert.doesNotMatch(result.message, UNPOSTED);
	},
);

// ---- Lists: Skip ----

test('Skip leaves out the first results, also with Return All', T, async (t) => {
	const mock = await start(t);
	const list = async (parameters: IDataObject, opts: Setup = {}) => {
		const { ctx } = context(mock, { parameters: { entitySet: ITEMS, ...parameters }, ...opts });
		return (await runRecord(ctx, 'getMany')).map((item) => String(item.json.Code).slice(-2));
	};
	const orderBy = { rules: [{ field: 'Code', direction: 'asc' }] };
	assert.deepEqual(await list({ limit: 2, options: { orderBy, skip: 3 } }), ['11', '12']);
	assert.deepEqual(await list({ limit: 2, options: { orderBy, skip: 5 } }), ['13', '14']);
	assert.deepEqual(await list({ returnAll: true, options: { orderBy, skip: 11 } }), ['20', '21']);
	assert.deepEqual(await list({ limit: 5, options: { orderBy, skip: 500 } }), []);
	assert.deepEqual(
		dataLog(mock).map((entry) => [param(entry, '$top'), param(entry, '$skip')]),
		[
			['2', '3'],
			['2', '5'],
			[String(PAGE_SIZE), '11'],
			['5', '500'],
		],
	);
	mock.log.length = 0;
	assert.deepEqual(await list({ limit: 1, orderBy }, { version: 1 }), ['01']);
	assert.equal(param(dataLog(mock)[0], '$skip'), '0');
});

test('Return All after Skip goes on from the row it stopped at', T, async (t) => {
	const mock = await start(t);
	const seeded = mock.state.rows.get(CLIENTS)?.length ?? 0;
	for (let i = seeded; i < PAGE_SIZE + 12; i++) mock.addRow(CLIENTS, { Description: `C ${i}` });
	const { ctx } = context(mock, {
		parameters: { entitySet: CLIENTS, returnAll: true, options: { skip: 5, names: false } },
	});
	const rows = await runRecord(ctx, 'getMany');
	assert.equal(new Set(rows.map((item) => item.json.Ref_Key)).size, PAGE_SIZE + 7);
	assert.deepEqual(
		dataLog(mock).map((entry) => param(entry, '$skip')),
		['5', '5', String(PAGE_SIZE - 95)],
	);
});

test('a Skip that is not a whole number of 0 or more is refused', T, async (t) => {
	const mock = await start(t);
	for (const skip of [-1, 1.5, 'zece', '2; drop']) {
		for (const operation of ['getMany', 'search']) {
			const parameters = { entitySet: ITEMS, limit: 1, searchText: 'bosch', options: { skip } };
			await assert.rejects(
				run(mock, operation, parameters),
				fails('INVALID_INPUT', /^Skip must be a whole number of 0 or more\.$/),
			);
		}
	}
	assert.equal(dataLog(mock).length, 0);
});

// ---- Several items, and version 1 ----

test('with several items each one is saved, posted or refused on its own', T, async (t) => {
	const mock = await start(t);
	const each = [
		sale('many-1', 'Смартфон Xiaomi Redmi 13C'),
		sale('', 'Tricou din bumbac'),
		sale('many-3', 'Tricou din bumbac'),
		{ ...sale('many-4', ''), columns: form({ Комментарий: 'gol' }), dataMode: 'form' },
	];
	const { fn } = context(mock, {
		continueOnFail: true,
		items: each.map(() => ({ json: {} })),
		parameters: { resource: 'record', operation: 'create' },
		itemParameters: each,
	});
	const [refused, noKey, posted, blank, ...rest] = await runNode(fn);
	assert.deepEqual(rest, []);
	assert.deepEqual(Object.keys(refused.json), ['error', 'details']);
	assert.match(String(refused.json.error), NOT_POSTED);
	assert.match(String(refused.json.details), /^1C error code -1: .*Не хватает товара/);
	assert.match(String(noKey.json.error), /^Enter an Idempotency Key/);
	assert.deepEqual([posted.json.Posted, posted.pairedItem], [true, { item: 2 }]);
	assert.deepEqual([blank.json.Posted, blank.json.Комментарий], [true, 'gol']);
	assert.equal(mock.state.rows.get(ORDERS)?.length, 6);
});

test('a read-only credential refuses Create and Update of version 2 too', T, async (t) => {
	const mock = await start(t);
	for (const operation of ['create', 'update']) {
		const parameters = { resource: 'record', operation, ...POSTED, ...json({}) };
		const { fn } = context(mock, { access: 'read', parameters });
		await assert.rejects(runNode(fn), (err: unknown) => {
			assert.ok(err instanceof NodeOperationError);
			assert.equal(err.message, MESSAGES.READ_ONLY);
			return true;
		});
	}
	assert.equal(mock.log.length, 0);
});

test(
	'version 1 reads only Data, needs a date and sends the same requests as before',
	T,
	async (t) => {
		const mock = await start(t);
		const v1 = (operation: string, parameters: IDataObject) =>
			run(mock, operation, { entitySet: ORDERS, ...parameters }, { version: 1 });
		// What only version 2 has is not looked at, even when it is there.
		const newer = { dataMode: 'form', columns: form({ Комментарий: 'din formular' }) };
		const data = { Комментарий: 'din Data' };
		await assert.rejects(
			v1('create', { idempotencyKey: 'v1-1', data, ...newer }),
			fails('INVALID_INPUT', /^Data needs a Date for a new document/),
		);
		assert.equal(dataLog(mock).length, 0);
		const order = await v1('create', {
			idempotencyKey: 'v1-1',
			data: { ...data, Date: DATE },
			...newer,
		});
		assert.deepEqual(lastBody(mock), {
			Ref_Key: uuidFromKey(`${ORDERS}\nv1-1`),
			Date: DATE,
			Комментарий: 'din Data',
		});
		assert.equal(order.Posted, false);
		await v1('update', { key: IDS.orderDraft, data, ...newer });
		assert.deepEqual(lastBody(mock), data);
		assert.deepEqual(steps(mock), [
			`GET ${ORDERS}`,
			`POST ${ORDERS}`,
			`GET ${ORDERS}`,
			`PATCH ${ORDERS}`,
		]);
		const posted = await v1('post', { key: IDS.orderDraft });
		assert.deepEqual(posted, { Ref_Key: IDS.orderDraft, Posted: true, DeletionMark: false });
	},
);
