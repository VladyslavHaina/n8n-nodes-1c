import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';
import { runRecord } from '../../nodes/OneC/actions/record';
import {
	MAX_LIMIT,
	MAX_TOTAL_ROWS,
	PAGE_SIZE,
	TOOL_DEFAULT_LIMIT,
	TOOL_MAX_LIMIT,
} from '../../nodes/shared/constants';
import { odataRequest } from '../../nodes/shared/odata/client';
import { OneCError } from '../../nodes/shared/odata/errors';
import { uuidFromKey } from '../../nodes/shared/uuid';
import { createActionContext } from '../helpers/action-context';
import type { MockOData, RequestLog } from '../mock/odata-server';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server';

const T = { timeout: 30_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const CHANGED = 'stored a different value (possibly truncated or ignored)';

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

function context(mock: MockOData, parameters: IDataObject, nodeType: 'oneC' | 'oneCTool' = 'oneC') {
	return createActionContext({
		nodeType,
		parameters,
		credentials: {
			oneCODataApi: {
				baseUrl: `${mock.url}${TRADE_BASE}`,
				username: 'n8n',
				password: 'secret',
				access: 'readWrite',
			},
		},
	});
}

async function run(
	mock: MockOData,
	operation: string,
	parameters: IDataObject,
	nodeType: 'oneC' | 'oneCTool' = 'oneC',
): Promise<IDataObject[]> {
	const { ctx } = context(mock, parameters, nodeType);
	return (await runRecord(ctx, operation)).map((item) => item.json);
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

function writes(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => entry.method !== 'GET');
}

function param(entry: RequestLog | undefined, name: string): string | undefined {
	return entry?.params.find(([key]) => key === name)?.[1];
}

test(
	'get reads the chosen fields and tabular sections, with LineNumber as a number',
	T,
	async (t) => {
		const mock = await start(t);
		const [order] = await run(mock, 'get', {
			entitySet: ORDERS,
			key: IDS.orderDraft.toUpperCase(),
			fields: ['Number', 'СуммаДокумента'],
			tabularSections: ['Товары'],
		});
		assert.deepEqual(Object.keys(order), ['Ref_Key', 'Number', 'СуммаДокумента', 'Товары']);
		assert.equal(order.Ref_Key, IDS.orderDraft);
		const [line] = order.Товары as IDataObject[];
		assert.equal(line.LineNumber, 1);
		assert.equal(line.Номенклатура_Key, IDS.samsung);
		const [read] = dataLog(mock);
		assert.equal(param(read, '$select'), 'Ref_Key,Number,СуммаДокумента,Товары');
		assert.equal(param(read, 'allowedOnly'), undefined);
	},
);

test(
	'get with no fields asks for ** (every field but tables), not a URL-long list',
	T,
	async (t) => {
		const mock = await start(t);
		const [order] = await run(mock, 'get', { entitySet: ORDERS, key: IDS.orderDraft });
		assert.equal(order.Number, 'ЗК00-000001');
		assert.equal(order.Склад_Key, IDS.warehouseCentral);
		assert.equal(order.Комментарий, 'Comanda de pe site nr. 1042');
		assert.equal(order.Товары, undefined);
		assert.equal(param(dataLog(mock)[0], '$select'), '**');
		const [withLines] = await run(mock, 'get', {
			entitySet: ORDERS,
			key: IDS.orderDraft,
			tabularSections: ['Товары'],
		});
		assert.equal(withLines.Number, 'ЗК00-000001');
		assert.equal((withLines.Товары as IDataObject[])[0].Номенклатура_Key, IDS.samsung);
		assert.equal(param(dataLog(mock)[1], '$select'), '**,Товары');
	},
);

test(
	'get refuses a key that is not a GUID before any request; a missing record is NOT_FOUND',
	T,
	async (t) => {
		const mock = await start(t);
		await assert.rejects(
			run(mock, 'get', { entitySet: ITEMS, key: "x') or (1 eq 1" }),
			fails('INVALID_INPUT', /GUID/),
		);
		assert.equal(mock.log.length, 0);
		await assert.rejects(
			run(mock, 'get', { entitySet: ITEMS, key: '0c0ffee0-0000-4000-8000-000000000000' }),
			fails('NOT_FOUND'),
		);
	},
);

test('the object must be a published catalog, document or similar object', T, async (t) => {
	const mock = await start(t);
	const read = (entitySet: string) => run(mock, 'get', { entitySet, key: IDS.samsung });
	await assert.rejects(
		read('AccumulationRegister_ТоварыНаСкладах'),
		fails('INVALID_INPUT', /Register resource/),
	);
	await assert.rejects(read(`${ORDERS}_Товары`), fails('INVALID_INPUT', /tabular section/));
	await assert.rejects(read('Catalog_Склады2'), fails('NAME_NOT_FOUND'));
	await assert.rejects(read('Catalog_X;drop'), fails('INVALID_INPUT', /not a valid 1C name/));
});

test(
	'getMany sends %20-encoded names, the filters, the deletion-mark exclusion and Ref_Key last in the sort',
	T,
	async (t) => {
		const mock = await start(t);
		const { ctx, fn } = context(mock, {
			entitySet: ITEMS,
			fields: ['Description'],
			filters: {
				conditions: [
					{ field: 'Description', operator: 'startsWith', value: 'Смартфон' },
					{ field: 'IsFolder', operator: 'eq', value: 'false' },
				],
			},
			orderBy: { rules: [{ field: 'Code', direction: 'desc' }] },
			limit: 5,
		});
		const rows = (await runRecord(ctx, 'getMany')).map((item) => item.json.Description);
		assert.deepEqual(rows, ['Смартфон Xiaomi Redmi 13C', 'Смартфон Samsung Galaxy A15']);
		const read = dataLog(mock)[0];
		assert.equal(
			param(read, '$filter'),
			"((like(Description, 'Смартфон%')) and (IsFolder eq false)) and (DeletionMark eq false)",
		);
		assert.equal(param(read, '$orderby'), 'Code desc,Ref_Key asc');
		assert.equal(param(read, '$top'), '5');
		const url = fn.requests[fn.requests.length - 1].url;
		assert.ok(url.includes(encodeURIComponent(ITEMS)));
		assert.ok(url.includes('%20'));
		assert.ok(!url.includes('+'));
	},
);

test(
	'getMany combines conditions with or and leaves out records marked for deletion unless asked',
	T,
	async (t) => {
		const mock = await start(t);
		const codes = async (extra: IDataObject) =>
			(
				await run(mock, 'getMany', {
					entitySet: ITEMS,
					filters: {
						conditions: [
							{ field: 'Code', operator: 'eq', value: '000000011' },
							{ field: 'Code', operator: 'eq', value: '000000019' },
						],
					},
					combine: 'or',
					...extra,
				})
			).map((row) => row.Code);
		assert.deepEqual(await codes({}), ['000000011']);
		assert.deepEqual(await codes({ includeDeleted: true }), ['000000011', '000000019']);
	},
);

test('getMany checks the limit and the filter and sort fields', T, async (t) => {
	const mock = await start(t);
	const getMany = (extra: IDataObject) => run(mock, 'getMany', { entitySet: ITEMS, ...extra });
	await assert.rejects(getMany({ limit: 0 }), fails('INVALID_INPUT', /Limit/));
	await assert.rejects(getMany({ limit: MAX_LIMIT + 1 }), fails('INVALID_INPUT', /Limit/));
	await assert.rejects(
		getMany({ filters: { conditions: [{ field: 'Цвет', operator: 'eq', value: 'red' }] } }),
		fails('NAME_NOT_FOUND'),
	);
	await assert.rejects(
		getMany({ orderBy: { rules: [{ field: 'Цвет', direction: 'asc' }] } }),
		fails('NAME_NOT_FOUND'),
	);
	await assert.rejects(
		getMany({ filters: { conditions: 'Code eq 1' } }),
		fails('INVALID_INPUT', /Filters/),
	);
	assert.equal(dataLog(mock).length, 0);
});

test('getMany with Return All pages with $top and $skip until a short page', T, async (t) => {
	const mock = await start(t);
	const seeded = mock.state.rows.get(CLIENTS)?.length ?? 0;
	for (let i = seeded; i < PAGE_SIZE + 3; i++) mock.addRow(CLIENTS, { Description: `Client ${i}` });
	const rows = await run(mock, 'getMany', {
		entitySet: CLIENTS,
		fields: ['Description'],
		returnAll: true,
		limit: 1,
	});
	assert.equal(rows.length, PAGE_SIZE + 3);
	assert.equal(new Set(rows.map((row) => row.Ref_Key)).size, rows.length);
	assert.deepEqual(
		dataLog(mock).map((entry) => [param(entry, '$top'), param(entry, '$skip')]),
		[
			[String(PAGE_SIZE), '0'],
			[String(PAGE_SIZE), String(PAGE_SIZE)],
		],
	);
});

test(
	'getMany with Return All stops past MAX_TOTAL_ROWS and asks for a filter',
	{ timeout: 120_000 },
	async (t) => {
		const mock = await start(t);
		const { ctx } = context(mock, { entitySet: CLIENTS, returnAll: true });
		await ctx.model();
		const pages = MAX_TOTAL_ROWS / PAGE_SIZE + 1;
		const page = { value: Array.from({ length: PAGE_SIZE }, () => ({})) };
		mock.set({ failNext: { status: 200, body: page, times: pages } });
		await assert.rejects(runRecord(ctx, 'getMany'), fails('INVALID_INPUT', /Add a filter/));
		assert.equal(dataLog(mock).length, pages);
	},
);

test('a raw filter is added with and; an AI tool cannot use one', T, async (t) => {
	const mock = await start(t);
	const parameters = {
		entitySet: ITEMS,
		rawFilter: "Code eq '000000011' or Code eq '000000012'",
		filters: { conditions: [{ field: 'Артикул', operator: 'eq', value: 'SM-A155F' }] },
	};
	assert.deepEqual(
		(await run(mock, 'getMany', parameters)).map((row) => row.Code),
		['000000011'],
	);
	mock.log.length = 0;
	await assert.rejects(run(mock, 'getMany', parameters, 'oneCTool'), fails('TOOL_REFUSED'));
	assert.equal(mock.log.length, 0);
});

test('search ignores Romanian diacritics: masina finds Mașină and Maşină', T, async (t) => {
	const mock = await start(t);
	const names = async (extra: IDataObject) =>
		(await run(mock, 'search', { entitySet: ITEMS, searchText: 'masina', ...extra }))
			.map((row) => row.Description)
			.sort();
	assert.deepEqual(await names({}), [
		'Maşină de cusut Singer Tradition',
		'Mașină de spălat Bosch Serie 4',
	]);
	assert.deepEqual(await names({ ignoreDiacritics: false }), []);
});

test('search finds every word in any order', T, async (t) => {
	const mock = await start(t);
	const rows = await run(mock, 'search', { entitySet: ITEMS, searchText: 'a15 samsung' });
	assert.deepEqual(
		rows.map((row) => row.Ref_Key),
		[IDS.samsung],
	);
	assert.equal(param(dataLog(mock)[0], '$orderby'), 'Description asc,Ref_Key asc');
});

test('search fields must be text fields of the object', T, async (t) => {
	const mock = await start(t);
	const search = (searchFields: string[]) =>
		run(mock, 'search', { entitySet: ITEMS, searchText: 'samsung', searchFields });
	await assert.rejects(search(['Описание']), fails('NAME_NOT_FOUND'));
	await assert.rejects(search(['DeletionMark']), fails('INVALID_INPUT', /not a text field/));
	assert.deepEqual(
		(await search(['Артикул', 'Description'])).map((row) => row.Code),
		['000000011'],
	);
});

test('search leaves out folders and records marked for deletion unless asked', T, async (t) => {
	const mock = await start(t);
	const keys = async (searchText: string, extra: IDataObject = {}) =>
		(await run(mock, 'search', { entitySet: ITEMS, searchText, ...extra })).map(
			(row) => row.Ref_Key,
		);
	assert.deepEqual(await keys('Телефон'), []);
	assert.deepEqual(await keys('Телефон', { includeFolders: true }), [IDS.folderPhones]);
	assert.deepEqual(await keys('tefal'), []);
	assert.deepEqual(await keys('tefal', { includeDeleted: true }), [IDS.kettle]);
});

test(
	'an AI tool reads the compact fields with allowedOnly, a capped limit and no tabular sections',
	T,
	async (t) => {
		const mock = await start(t);
		const orders = await run(
			mock,
			'getMany',
			{
				entitySet: ORDERS,
				tabularSections: ['Товары'],
				returnAll: true,
				limit: 500,
				includeDeleted: true,
			},
			'oneCTool',
		);
		assert.equal(orders.length, 3);
		assert.deepEqual(Object.keys(orders[0]), ['Ref_Key', 'Number', 'Date', 'Posted']);
		const read = dataLog(mock)[0];
		assert.equal(param(read, '$select'), 'Ref_Key,Number,Date,Posted');
		assert.equal(param(read, '$top'), String(TOOL_MAX_LIMIT));
		assert.equal(param(read, 'allowedOnly'), 'true');

		mock.log.length = 0;
		const items = await run(
			mock,
			'search',
			{ entitySet: ITEMS, searchText: 'samsung' },
			'oneCTool',
		);
		assert.deepEqual(
			items.map((row) => Object.keys(row)),
			[['Ref_Key', 'Description', 'Code']],
		);
		assert.equal(param(dataLog(mock)[0], '$top'), String(TOOL_DEFAULT_LIMIT));
		assert.equal(param(dataLog(mock)[0], 'allowedOnly'), 'true');
	},
);

test(
	'an AI tool gets only Ref_Key and the selected fields, even when 1C sends more',
	T,
	async (t) => {
		const mock = await start(t);
		// Like a proxy or a 1C extension that answers with fields $select did not ask for.
		const widened = async (operation: string, parameters: IDataObject) => {
			const { ctx, fn } = context(mock, parameters, 'oneCTool');
			const send = fn.helpers.httpRequestWithAuthentication;
			fn.helpers.httpRequestWithAuthentication = (async (
				name: string,
				options: IHttpRequestOptions,
			) => {
				const response = (await send.call(fn, name, options)) as { body: Buffer };
				if (options.url.includes('$metadata')) return response;
				const json = JSON.parse(response.body.toString('utf8')) as IDataObject;
				const extra = { ЦенаЗакупки: 1850.5, КомментарийМенеджера: 'marja 40%' };
				if (Array.isArray(json.value)) {
					json.value = (json.value as IDataObject[]).map((row) => ({ ...row, ...extra }));
				} else Object.assign(json, extra);
				return { ...response, body: Buffer.from(JSON.stringify(json)) };
			}) as typeof send;
			return (await runRecord(ctx, operation)).map((item) => Object.keys(item.json));
		};
		assert.deepEqual(
			await widened('get', { entitySet: ITEMS, key: IDS.samsung, fields: ['Description'] }),
			[['Ref_Key', 'Description']],
		);
		assert.deepEqual(await widened('getMany', { entitySet: ORDERS, limit: 1 }), [
			['Ref_Key', 'Number', 'Date', 'Posted'],
		]);
		assert.deepEqual(
			await widened('search', { entitySet: ITEMS, searchText: 'samsung', fields: ['Code'] }),
			[['Ref_Key', 'Code']],
		);
	},
);

test('create coerces values by their 1C type and numbers tabular rows 1 to n', T, async (t) => {
	const mock = await start(t);
	const data = {
		Date: '2026-11-24T09:30',
		Контрагент_Key: IDS.alfaTrade.toUpperCase(),
		Склад_Key: IDS.warehouseCentral,
		СуммаДокумента: '3049',
		Комментарий: 1042,
		Товары: [
			{ LineNumber: 7, Номенклатура_Key: IDS.samsung, Количество: '1', Цена: 2999, Сумма: 2999 },
			{
				Ref_Key: IDS.orderDraft,
				Номенклатура_Key: IDS.delivery,
				Количество: 1,
				Цена: 50,
				Сумма: 50,
			},
		],
	};
	const key = uuidFromKey(`${ORDERS}\nshop-1042`);
	const [order] = await run(mock, 'create', {
		entitySet: ORDERS,
		idempotencyKey: 'shop-1042',
		data: JSON.stringify(data),
	});
	assert.deepEqual(JSON.parse(writes(mock)[0].body), {
		Ref_Key: key,
		Date: '2026-11-24T09:30:00',
		Контрагент_Key: IDS.alfaTrade,
		Склад_Key: IDS.warehouseCentral,
		СуммаДокумента: 3049,
		Комментарий: '1042',
		Товары: [
			{ LineNumber: 1, Номенклатура_Key: IDS.samsung, Количество: 1, Цена: 2999, Сумма: 2999 },
			{ LineNumber: 2, Номенклатура_Key: IDS.delivery, Количество: 1, Цена: 50, Сумма: 50 },
		],
	});
	assert.equal(order.Ref_Key, key);
	assert.equal(order._warnings, undefined);
	assert.deepEqual(
		(order.Товары as IDataObject[]).map((line) => line.LineNumber),
		[1, 2],
	);
});

test(
	'create refuses unknown fields, fields 1C sets itself and wrong values before sending',
	T,
	async (t) => {
		const mock = await start(t);
		const create = (entitySet: string, data: unknown) =>
			run(mock, 'create', { entitySet, idempotencyKey: 'k-1', data: data as IDataObject });
		await assert.rejects(
			create(ORDERS, { Комментарий: 'x', Цвет: 'red', Товары: [{ Размер: 'M' }] }),
			fails('INVALID_INPUT', /Цвет, Товары\.Размер\./),
		);
		await assert.rejects(
			create(ORDERS, { Posted: true, DeletionMark: false, DataVersion: 'x' }),
			fails('INVALID_INPUT', /Posted, DeletionMark, DataVersion\./),
		);
		await assert.rejects(
			create(ORDERS, { СуммаДокумента: '12,5' }),
			fails('INVALID_INPUT', /СуммаДокумента/),
		);
		await assert.rejects(
			create(ORDERS, { Склад_Key: 'central' }),
			fails('INVALID_INPUT', /Склад_Key: Not a valid GUID/),
		);
		await assert.rejects(
			create(ORDERS, { Товары: { Количество: 1 } }),
			fails('INVALID_INPUT', /list of row objects/),
		);
		await assert.rejects(create(ORDERS, '[1, 2]'), fails('INVALID_INPUT', /JSON object/));
		assert.equal(dataLog(mock).length, 0);

		const [folder] = await create(ITEMS, { Description: 'Accesorii', IsFolder: true });
		assert.equal(folder.IsFolder, true);
	},
);

test(
	'create and update refuse Predefined and PredefinedDataName before any request',
	T,
	async (t) => {
		const mock = await start(t);
		const data = { Predefined: true, PredefinedDataName: 'Услуги' };
		const refused = fails('INVALID_INPUT', /: Predefined, PredefinedDataName\./);
		await assert.rejects(
			run(mock, 'create', { entitySet: ITEMS, idempotencyKey: 'k-2', data }),
			refused,
		);
		await assert.rejects(
			run(mock, 'update', { entitySet: ITEMS, key: IDS.samsung, data }),
			refused,
		);
		assert.equal(dataLog(mock).length, 0);
	},
);

test('create without an idempotency key is refused before any request', T, async (t) => {
	const mock = await start(t);
	const create = (idempotencyKey?: string) =>
		run(mock, 'create', { entitySet: CLIENTS, idempotencyKey, data: '{"Description": "Nou SRL"}' });
	await assert.rejects(create(), fails('INVALID_INPUT', /Idempotency Key/));
	await assert.rejects(create('   '), fails('INVALID_INPUT', /Idempotency Key/));
	await assert.rejects(create('order\n1042'), fails('INVALID_INPUT', /control characters/));
	assert.equal(mock.log.length, 0);
});

test('create run twice with the same key makes one record and replays it', T, async (t) => {
	const mock = await start(t);
	const parameters = {
		entitySet: CLIENTS,
		idempotencyKey: 'shop-1042',
		data: '{"Description": "Nou SRL", "КодФискальный": "1003600099999"}',
	};
	const before = mock.state.rows.get(CLIENTS)?.length ?? 0;
	const [first] = await run(mock, 'create', parameters);
	const [second] = await run(mock, 'create', parameters);
	assert.equal(first._replayed, undefined);
	assert.equal(second._replayed, true);
	assert.equal(second.Ref_Key, first.Ref_Key);
	assert.equal(second.Code, first.Code);
	assert.equal(mock.state.rows.get(CLIENTS)?.length, before + 1);
	assert.equal(writes(mock).length, 1);
});

test(
	'create reads the key back when 1C stores the record and the connection drops',
	T,
	async (t) => {
		const mock = await start(t);
		const { ctx } = context(mock, {
			entitySet: CLIENTS,
			idempotencyKey: 'shop-1043',
			data: { Description: 'Drop SRL' },
		});
		await ctx.model();
		mock.set({ commitThenDrop: true });
		const [client] = (await runRecord(ctx, 'create')).map((item) => item.json);
		assert.equal(client._replayed, true);
		assert.equal(client.Description, 'Drop SRL');
		assert.equal(client._warnings, undefined);
		assert.equal(writes(mock).length, 1);
		const stored = mock.state.rows.get(CLIENTS)?.filter((row) => row.Description === 'Drop SRL');
		assert.equal(stored?.length, 1);
	},
);

test(
	'create replays the stored record when 1C answers that the key already exists',
	T,
	async (t) => {
		const mock = await start(t);
		const parameters = {
			entitySet: CLIENTS,
			idempotencyKey: 'shop-1044',
			data: { Description: 'Paralel SRL' },
		};
		const before = mock.state.rows.get(CLIENTS)?.length ?? 0;
		const [first] = await run(mock, 'create', parameters);
		// Two runs at once: the replay read misses the record, then 1C refuses the POST: 500 with code -1.
		const { ctx } = context(mock, parameters);
		await ctx.model();
		const notFound = { 'odata.error': { code: '9', message: { lang: 'ru', value: 'Не найден' } } };
		mock.set({ failNext: { status: 404, body: notFound } });
		const [second] = (await runRecord(ctx, 'create')).map((item) => item.json);
		assert.equal(second._replayed, true);
		assert.equal(second.Ref_Key, first.Ref_Key);
		assert.deepEqual(
			writes(mock).map((entry) => entry.status),
			[201, 500],
		);
		assert.equal(mock.state.rows.get(CLIENTS)?.length, before + 1);
	},
);

test(
	'create warns when 1C stores the record under its own Ref_Key, since a re-run then duplicates it',
	T,
	async (t) => {
		const mock = await start(t);
		mock.set({ ownRefKey: true });
		const parameters = {
			entitySet: ORDERS,
			idempotencyKey: 'site-order-1042',
			data: { Date: '2026-11-25T10:00:00', Комментарий: 'site order 1042' },
		};
		const before = mock.state.rows.get(ORDERS)?.length ?? 0;
		const [first] = await run(mock, 'create', parameters);
		const [second] = await run(mock, 'create', parameters);
		assert.equal(writes(mock).length, 2);
		assert.equal(mock.state.rows.get(ORDERS)?.length, before + 2);
		const key = uuidFromKey(`${ORDERS}\nsite-order-1042`);
		for (const order of [first, second]) {
			assert.notEqual(order.Ref_Key, key);
			assert.deepEqual(order._warnings, [
				`1C stored the record under Ref_Key ${String(order.Ref_Key)} instead of the key this node sent (${key}). A re-run with the same Idempotency Key can create a duplicate.`,
			]);
		}
	},
);

test('create and update warn when 1C cuts or ignores a value', T, async (t) => {
	const mock = await start(t);
	const long = 'Societate cu un nume foarte lung '.repeat(4);
	const [client] = await run(mock, 'create', {
		entitySet: CLIENTS,
		idempotencyKey: 'long-1',
		data: { Description: long },
	});
	assert.deepEqual(client._warnings, [`Field Description: 1C ${CHANGED}`]);
	assert.equal(client.Description, long.slice(0, 100));
	const [item] = await run(mock, 'update', {
		entitySet: ITEMS,
		key: IDS.samsung,
		data: { Комментарий: 'Nou', IsFolder: true },
	});
	assert.equal(item.Комментарий, 'Nou');
	assert.deepEqual(item._warnings, [`Field IsFolder: 1C ${CHANGED}`]);
});

test(
	'update sends the current DataVersion as If-Match and returns the changed record',
	T,
	async (t) => {
		const mock = await start(t);
		mock.set({ ifMatch: 'enforce' });
		const version = mock.state.rows
			.get(ITEMS)
			?.find((row) => row.Ref_Key === IDS.xiaomi)?.DataVersion;
		const [item] = await run(mock, 'update', {
			entitySet: ITEMS,
			key: IDS.xiaomi,
			expectedDataVersion: version as string,
			data: '{"Артикул": "23100RN82G"}',
		});
		assert.equal(item.Артикул, '23100RN82G');
		assert.notEqual(item.DataVersion, version);
		assert.equal(item._warnings, undefined);
		const [patch] = writes(mock);
		assert.equal(patch.method, 'PATCH');
		assert.equal(patch.headers['if-match'], version);
		assert.deepEqual(JSON.parse(patch.body), { Артикул: '23100RN82G' });
	},
);

test('update with another expected DataVersion is a CONFLICT and changes nothing', T, async (t) => {
	const mock = await start(t);
	await assert.rejects(
		run(mock, 'update', {
			entitySet: ITEMS,
			key: IDS.xiaomi,
			expectedDataVersion: 'AAAAAAAAAAA=',
			data: { Артикул: 'X' },
		}),
		fails('CONFLICT'),
	);
	assert.equal(writes(mock).length, 0);
});

test('update of a posted document is refused before sending', T, async (t) => {
	const mock = await start(t);
	await assert.rejects(
		run(mock, 'update', { entitySet: ORDERS, key: IDS.orderPosted, data: { Комментарий: 'x' } }),
		fails('CONFIGURATION', /Unpost it, update, then post again/),
	);
	assert.equal(writes(mock).length, 0);
});

test(
	'setDeletionMark changes the mark once and refuses to mark a posted document',
	T,
	async (t) => {
		const mock = await start(t);
		const mark = (entitySet: string, key: string, value = true) =>
			run(mock, 'setDeletionMark', { entitySet, key, mark: value });
		const [marked] = await mark(ITEMS, IDS.xiaomi);
		assert.equal(marked.DeletionMark, true);
		assert.equal(marked._changed, undefined);
		const [again] = await mark(ITEMS, IDS.xiaomi);
		assert.equal(again._changed, false);
		assert.equal(writes(mock).length, 1);
		await assert.rejects(
			mark(ORDERS, IDS.orderPosted),
			fails('CONFIGURATION', /Unpost the document first/),
		);
		const [cleared] = await mark(ITEMS, IDS.kettle, false);
		assert.equal(cleared.DeletionMark, false);
	},
);

test('post refuses a document marked for deletion and reports one already posted', T, async (t) => {
	const mock = await start(t);
	await assert.rejects(
		run(mock, 'post', { entitySet: ORDERS, key: IDS.orderMarked }),
		fails('CONFIGURATION', /marked for deletion/),
	);
	const [posted] = await run(mock, 'post', { entitySet: ORDERS, key: IDS.orderPosted });
	assert.deepEqual(posted, {
		Ref_Key: IDS.orderPosted,
		Posted: true,
		DeletionMark: false,
		_changed: false,
	});
	assert.equal(writes(mock).length, 0);
});

test(
	'post calls Post by POST with PostingModeOperational and confirms with a GET',
	T,
	async (t) => {
		const mock = await start(t);
		const [order] = await run(mock, 'post', {
			entitySet: ORDERS,
			key: IDS.orderDraft,
			operational: false,
		});
		assert.equal(order.Posted, true);
		const [state, call, confirm] = dataLog(mock);
		assert.equal(state.method, 'GET');
		assert.equal(call.method, 'POST');
		assert.equal(call.path.endsWith(`${ORDERS}(guid'${IDS.orderDraft}')/Post`), true);
		assert.equal(param(call, 'PostingModeOperational'), 'false');
		assert.equal(confirm.method, 'GET');
		assert.equal(param(confirm, '$select'), 'Ref_Key,Posted,DeletionMark');
	},
);

test('post of goods that are not in stock is REFUSED_BY_1C with the 1C message', T, async (t) => {
	const mock = await start(t);
	const order = mock.addRow(ORDERS, {
		Склад_Key: IDS.warehouseCentral,
		Товары: [
			{ LineNumber: 1, Номенклатура_Key: IDS.xiaomi, Количество: 1, Цена: 1899, Сумма: 1899 },
		],
	});
	await assert.rejects(
		run(mock, 'post', { entitySet: ORDERS, key: String(order.Ref_Key) }),
		(err: unknown) => {
			assert.ok(fails('REFUSED_BY_1C')(err) && err instanceof OneCError);
			assert.match(err.oneCMessage ?? '', /Не хватает товара .* в наличии 0, нужно 1$/);
			return true;
		},
	);
});

test(
	'an action on a key that is gone is NOT_FOUND: 1C answers it with an empty 404',
	T,
	async (t) => {
		const mock = await start(t);
		const { ctx } = context(mock, {});
		const path = `${encodeURIComponent(ORDERS)}(guid'0b2d7a5e-1c4a-41ef-80c4-00155d0a0b99')/Post`;
		await assert.rejects(
			odataRequest(ctx.client, { method: 'POST', path, kind: 'action' }),
			fails('NOT_FOUND', /^The record was not found in 1C\.$/),
		);
		assert.deepEqual([mock.log[0].status, mock.log[0].headers.accept], [404, 'application/json']);
	},
);

test('post is REFUSED_BY_1C when 1C answers but the document stays unposted', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, { entitySet: ORDERS, key: IDS.orderDraft });
	await ctx.model();
	const unposted = { Ref_Key: IDS.orderDraft, Posted: false, DeletionMark: false };
	mock.set({ failNext: { status: 200, body: unposted, times: 3 } });
	await assert.rejects(runRecord(ctx, 'post'), fails('REFUSED_BY_1C', /did not post/));
});

test('unpost unposts a posted document and reports one that is not posted', T, async (t) => {
	const mock = await start(t);
	const [order] = await run(mock, 'unpost', { entitySet: ORDERS, key: IDS.orderPosted });
	assert.equal(order.Posted, false);
	const [call] = writes(mock);
	assert.ok(call.path.endsWith('/Unpost'));
	assert.equal(param(call, 'PostingModeOperational'), undefined);
	const [draft] = await run(mock, 'unpost', { entitySet: ORDERS, key: IDS.orderDraft });
	assert.equal(draft._changed, false);
});

test('post and unpost work only on documents', T, async (t) => {
	const mock = await start(t);
	for (const operation of ['post', 'unpost']) {
		await assert.rejects(
			run(mock, operation, { entitySet: ITEMS, key: IDS.samsung }),
			fails('INVALID_INPUT', /Only documents/),
		);
	}
	assert.equal(dataLog(mock).length, 0);
});
