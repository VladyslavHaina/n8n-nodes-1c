import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runRecord } from '../../nodes/OneC/actions/record';
import { OneCError } from '../../nodes/shared/odata/errors';
import {
	findLinks,
	fromLink,
	linkedRecord,
	linkKey,
	recordKey,
} from '../../nodes/shared/odata/links';
import { fieldTypes } from '../../nodes/shared/odata/metadata';
import { fieldPath } from '../../nodes/shared/odata/path';
import type { ODataModel } from '../../nodes/shared/types';
import { uuidFromKey } from '../../nodes/shared/uuid';
import type { ActionContextOptions } from '../helpers/action-context.cjs';
import { createActionContext } from '../helpers/action-context.cjs';
import { AxiosError } from '../helpers/fake-context.cjs';
import { oneCV2 } from '../helpers/one-c.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import type { MockOData, MockODataOptions, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const EMPTY = '00000000-0000-0000-0000-000000000000';
const DATE = '2026-11-24T10:15:00';

async function start(t: TestContext, options: MockODataOptions = {}): Promise<MockOData> {
	const mock = await startMockOData(options);
	t.after(() => mock.close());
	return mock;
}

type Setup = ActionContextOptions & { version?: 1 | 2 | 3 };

function context(mock: MockOData, { version = 2, ...opts }: Setup) {
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access: 'readWrite',
	};
	const { ctx, fn } = createActionContext({ credentials: { oneCODataApi }, ...opts });
	const node = fn.getNode();
	fn.getNode = () => ({ ...node, typeVersion: version });
	return { ctx, fn };
}

let keys = 0;

/** What Create gets for `data` as JSON, with an Idempotency Key of its own. */
function creating(data: IDataObject, entitySet = ORDERS): IDataObject {
	const dated = entitySet === ORDERS ? { Date: DATE, ...data } : data;
	return { entitySet, idempotencyKey: `links-${++keys}`, dataMode: 'json', data: dated };
}

async function create(
	mock: MockOData,
	data: IDataObject,
	entitySet = ORDERS,
	version: 1 | 2 = 2,
): Promise<IDataObject> {
	const { ctx } = context(mock, { version, parameters: creating(data, entitySet) });
	const [item] = await runRecord(ctx, 'create');
	return item.json;
}

function fails(code: string, message?: RegExp) {
	return (err: unknown) => {
		assert.ok(err instanceof OneCError, String(err));
		assert.equal(err.code, code);
		if (message) assert.match(err.message, message);
		return true;
	};
}

function param(entry: RequestLog | undefined, name: string): string | undefined {
	return entry?.params.find(([key]) => key === name)?.[1];
}

/** The reads of a list, which only a lookup makes here. */
function lookups(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => param(entry, '$filter') !== undefined);
}

function writes(mock: MockOData): RequestLog[] {
	return mock.log.filter((entry) => entry.method !== 'GET');
}

function lastBody(mock: MockOData): IDataObject {
	const [last] = writes(mock).slice(-1);
	return JSON.parse(last.body) as IDataObject;
}

test(
	'a link takes the exact name, the code or the fields of its record, or its key',
	T,
	async (t) => {
		const mock = await start(t);
		const cases: Array<[unknown, string, string]> = [
			[
				'Alfa-Trade SRL',
				IDS.alfaTrade,
				"Code eq 'Alfa-Trade SRL' or Description eq 'Alfa-Trade SRL'",
			],
			['000000002', IDS.popescu, "Code eq '000000002' or Description eq '000000002'"],
			[
				'  Ştefan şi Fiii SRL ',
				IDS.stefan,
				"Code eq 'Ştefan şi Fiii SRL' or Description eq 'Ştefan şi Fiii SRL'",
			],
			[{ КодФискальный: '1004600078901' }, IDS.veter, "(КодФискальный eq '1004600078901')"],
			[
				{ Code: '000000002', Description: 'ÎI Popescu Ion' },
				IDS.popescu,
				"(Code eq '000000002') and (Description eq 'ÎI Popescu Ion')",
			],
		];
		for (const [value, key, condition] of cases) {
			mock.log.length = 0;
			const order = await create(mock, { Контрагент: value as string });
			assert.equal(lastBody(mock).Контрагент_Key, key);
			assert.equal('Контрагент' in lastBody(mock), false);
			assert.deepEqual([order.Контрагент_Key, order._warnings], [key, undefined]);
			const [lookup, ...rest] = lookups(mock);
			assert.deepEqual(rest, []);
			assert.ok(lookup.path.endsWith(`/${CLIENTS}`));
			assert.equal(param(lookup, '$filter'), `(${condition}) and (DeletionMark eq false)`);
			assert.equal(param(lookup, '$select'), 'Ref_Key,Description,Code');
			// One more than the five that an error names.
			assert.equal(param(lookup, '$top'), '6');
		}
	},
);

test('a key and an empty link need no lookup, with or without _Key in the name', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[IDataObject, string]> = [
		[{ Контрагент: ` ${IDS.alfaTrade.toUpperCase()} ` }, IDS.alfaTrade],
		[{ Контрагент_Key: IDS.popescu }, IDS.popescu],
		[{ Контрагент: '' }, EMPTY],
		[{ Контрагент_Key: null as unknown as string }, EMPTY],
	];
	for (const [data, key] of cases) {
		await create(mock, data);
		assert.equal(lastBody(mock).Контрагент_Key, key);
	}
	assert.equal(lookups(mock).length, 0);
	// The name also works under the field's full name.
	await create(mock, { Контрагент_Key: 'ООО «Северный ветер»' });
	assert.equal(lastBody(mock).Контрагент_Key, IDS.veter);
});

test('links in table rows are looked up too, whatever quotes their names have', T, async (t) => {
	const mock = await start(t);
	const order = await create(mock, {
		Товары: [
			{ Номенклатура: "Geacă O'Neill Hybrid", Количество: 1, Цена: '2499' },
			{ LineNumber: 9, Номенклатура_Key: { Артикул: 'SM-A155F' }, Количество: 2 },
			{ Номенклатура: IDS.delivery, Количество: 1 },
			{ Номенклатура: null, Количество: 0 },
		],
	});
	assert.deepEqual(lastBody(mock).Товары, [
		{ LineNumber: 1, Номенклатура_Key: IDS.oneill, Количество: 1, Цена: 2499 },
		{ LineNumber: 2, Номенклатура_Key: IDS.samsung, Количество: 2 },
		{ LineNumber: 3, Номенклатура_Key: IDS.delivery, Количество: 1 },
		{ LineNumber: 4, Номенклатура_Key: EMPTY, Количество: 0 },
	]);
	assert.equal(order._warnings, undefined);
	assert.deepEqual(
		lookups(mock).map((entry) => param(entry, '$filter')),
		[
			"(Code eq 'Geacă O''Neill Hybrid' or Description eq 'Geacă O''Neill Hybrid') and (DeletionMark eq false) and (IsFolder eq false)",
			"((Артикул eq 'SM-A155F')) and (DeletionMark eq false) and (IsFolder eq false)",
		],
	);
});

test('a name cannot change the query it is looked up with', T, async (t) => {
	const mock = await start(t);
	const name = "x' or Code eq '000000001";
	await assert.rejects(
		create(mock, { Контрагент: name }),
		fails('INVALID_INPUT', /1C has no record in Catalog_Контрагенты/),
	);
	const doubled = "x'' or Code eq ''000000001";
	assert.equal(
		param(lookups(mock)[0], '$filter'),
		`(Code eq '${doubled}' or Description eq '${doubled}') and (DeletionMark eq false)`,
	);
});

test('a link to nothing says where and what, and nothing is written', T, async (t) => {
	const mock = await start(t);
	// Romanian letters with a comma below are not the ones with a cedilla that this name has in 1C.
	await assert.rejects(
		create(mock, { Контрагент: 'Ștefan și Fiii SRL' }),
		fails(
			'INVALID_INPUT',
			/^Data field Контрагент: 1C has no record in Catalog_Контрагенты for "Ștefan și Fiii SRL" by name or code\. Create it first, give its key, or say which field has this value, such as \{"Field name":"Ștefan și Fiii SRL"\}\. Close to it: Ştefan şi Fiii SRL, code \d+ \([0-9a-f-]{36}\)\.$/,
		),
	);
	const rows = [{ Номенклатура: 'Tricou din bumbac' }, { Номенклатура: { Артикул: 'НЕТ-1' } }];
	await assert.rejects(
		create(mock, { Товары: rows }),
		fails(
			'INVALID_INPUT',
			/^Товары\.Номенклатура, row 2: 1C has no record in Catalog_Номенклатура for \{"Артикул":"НЕТ-1"\}/,
		),
	);
	assert.equal(writes(mock).length, 0);
});

test('a link that fits two records is refused until it names one', T, async (t) => {
	const mock = await start(t);
	const twin = mock.addRow(CLIENTS, {
		Description: 'Alfa-Trade SRL',
		КодФискальный: '1019600099999',
	});
	// The code of one client is the name of another.
	mock.addRow(CLIENTS, { Description: '000000002' });
	const refused = /^Data field Контрагент: more than one record in Catalog_Контрагенты matches /;
	await assert.rejects(
		create(mock, { Контрагент: 'Alfa-Trade SRL' }),
		fails('INVALID_INPUT', refused),
	);
	await assert.rejects(create(mock, { Контрагент: '000000002' }), fails('INVALID_INPUT', refused));
	assert.equal(writes(mock).length, 0);
	const fields = { Description: 'Alfa-Trade SRL', КодФискальный: '1019600099999' };
	assert.equal((await create(mock, { Контрагент: fields })).Контрагент_Key, twin.Ref_Key);
	const { Контрагент_Key: byCode } = await create(mock, { Контрагент: { Code: '000000002' } });
	assert.equal(byCode, IDS.popescu);
});

test('only a folder can be a Parent, and a folder cannot be anything else', T, async (t) => {
	const mock = await start(t);
	const phone = mock.addRow(ITEMS, { Description: 'Телефоны', Артикул: 'TEL-1' });
	// Both links have the same text in one execution, and each finds its own record.
	const { ctx, fn } = context(mock, {
		items: [{ json: {} }, { json: {} }],
		itemParameters: [
			creating({ Description: 'Husă', Parent: 'Телефоны' }, ITEMS),
			creating({ Товары: [{ Номенклатура: 'Телефоны', Количество: 1 }] }),
		],
	});
	const [[item], [order]] = [
		await runRecord(ctx, 'create'),
		await runRecord({ ...ctx, fn, itemIndex: 1 }, 'create'),
	];
	assert.equal(item.json.Parent_Key, IDS.folderPhones);
	assert.equal((order.json.Товары as IDataObject[])[0].Номенклатура_Key, phone.Ref_Key);
	assert.deepEqual(
		lookups(mock).map((entry) => /IsFolder eq \w+/.exec(entry.query)?.[0]),
		['IsFolder eq true', 'IsFolder eq false'],
	);

	const none = fails('INVALID_INPUT', /1C has no record in Catalog_Номенклатура/);
	await assert.rejects(
		create(mock, { Description: 'Husă', Parent: 'Tricou din bumbac' }, ITEMS),
		none,
	);
	await assert.rejects(create(mock, { Товары: [{ Номенклатура: 'Electrocasnice' }] }), none);
});

test('a record marked for deletion is not found by its name, and its twin is', T, async (t) => {
	const mock = await start(t);
	const data = { Товары: [{ Номенклатура: 'Чайник электрический Tefal', Количество: 1 }] };
	const only =
		/^Товары\.Номенклатура, row 1: the only match in Catalog_Номенклатура for "Чайник электрический Tefal" is marked for deletion: Чайник электрический Tefal, code 000000019, marked for deletion \([0-9a-f-]{36}\)\. Clear the mark, or give another record\.$/;
	await assert.rejects(create(mock, data), fails('INVALID_INPUT', only));
	const { Ref_Key: twin } = mock.addRow(ITEMS, { Description: 'Чайник электрический Tefal' });
	const order = await create(mock, data);
	assert.equal((order.Товары as IDataObject[])[0].Номенклатура_Key, twin);
	// Its key still works, as it does in 1C.
	await create(mock, { Товары: [{ Номенклатура: IDS.kettle }] });
	assert.equal((lastBody(mock).Товары as IDataObject[])[0].Номенклатура_Key, IDS.kettle);
});

test('a sourceId is the key of the record created with that Idempotency Key', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {
		parameters: {
			entitySet: CLIENTS,
			idempotencyKey: 'shop-client-7',
			dataMode: 'json',
			data: { Description: 'Client nou SRL' },
		},
	});
	const [client] = await runRecord(ctx, 'create');
	const item = context(mock, {
		parameters: {
			entitySet: ITEMS,
			idempotencyKey: 'șurub-1',
			dataMode: 'json',
			data: { Description: 'Șurub' },
		},
	});
	await runRecord(item.ctx, 'create');
	const goods = [{ Номенклатура: { sourceId: 'șurub-1' }, Количество: 1 }];
	const order = await create(mock, { Контрагент: { sourceId: 'shop-client-7' }, Товары: goods });
	assert.equal(order.Контрагент_Key, client.json.Ref_Key);
	assert.equal(
		(order.Товары as IDataObject[])[0].Номенклатура_Key,
		uuidFromKey(`${ITEMS}\nșurub-1`),
	);
	await assert.rejects(
		create(mock, { Контрагент: { sourceId: 'shop-client-8' } }),
		/no record of Catalog_Контрагенты was created with the sourceId "shop-client-8"/,
	);
});

test(
	'a sourceId that is a number links like its text, as a numeric Idempotency Key does',
	T,
	async (t) => {
		const mock = await start(t);
		const { ctx } = context(mock, {
			parameters: {
				entitySet: CLIENTS,
				idempotencyKey: 1042,
				dataMode: 'json',
				data: { Description: 'Client 1042' },
			},
		});
		const [client] = await runRecord(ctx, 'create');
		const order = await create(mock, { Контрагент: { sourceId: 1042 } });
		assert.equal(order.Контрагент_Key, client.json.Ref_Key);
	},
);

test('an empty sourceId is refused, as an empty Idempotency Key is', T, async (t) => {
	const mock = await start(t);
	await assert.rejects(create(mock, { Контрагент: { sourceId: '' } }), fails('INVALID_INPUT'));
	assert.equal(writes(mock).length, 0);
});

test(
	'an empty field value does not link to the one record that has no value there',
	T,
	async (t) => {
		const mock = await start(t);
		// A shop product without an article; in 1C only the delivery service has none.
		const data = { Товары: [{ Номенклатура: { Артикул: '' }, Количество: 1 }] };
		await assert.rejects(create(mock, data), fails('INVALID_INPUT'));
		assert.equal(writes(mock).length, 0);
	},
);

test('a value that cannot mean a record is refused before any lookup', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[unknown, string, RegExp]> = [
		[true, 'INVALID_INPUT', /^Data field Контрагент: give the key, the exact code or name/],
		[['Alfa-Trade SRL'], 'INVALID_INPUT', /give the key, the exact code or name/],
		[{}, 'INVALID_INPUT', /^Data field Контрагент: the object that describes the record is empty/],
		[
			{ Телефон: '022' },
			'NAME_NOT_FOUND',
			/^Data field Контрагент: Телефон: Catalog_Контрагенты has no field Телефон\. It has .*КодФискальный/,
		],
		[{ Description: null }, 'INVALID_INPUT', /value|empty/],
		[{ "Code eq '1' or Code": 'x' }, 'INVALID_INPUT', /not a valid 1C name/],
		['Alfa\nTrade', 'INVALID_INPUT', /control characters/],
		['x'.repeat(1001), 'INVALID_INPUT', /at most 1000 characters/],
	];
	for (const [value, code, message] of cases) {
		await assert.rejects(create(mock, { Контрагент: value as string }), fails(code, message));
	}
	assert.equal(lookups(mock).length, 0);
	assert.equal(writes(mock).length, 0);
});

test('a link given twice under its two names is refused', T, async (t) => {
	const mock = await start(t);
	const twice = { Контрагент_Key: IDS.alfaTrade, Контрагент: 'ÎI Popescu Ion' };
	await assert.rejects(create(mock, twice), fails('INVALID_INPUT', /ЗаказКлиента: Контрагент\./));
	assert.equal(lookups(mock).length + writes(mock).length, 0);
});

test('a link given twice in a table row is refused too', T, async (t) => {
	const mock = await start(t);
	const row = { Номенклатура_Key: IDS.samsung, Номенклатура: 'Tricou din bumbac' };
	await assert.rejects(
		create(mock, { Товары: [{ ...row, Количество: 1 }] }),
		fails('INVALID_INPUT', /Товары\.Номенклатура/),
	);
});

test(
	'a link that can point to several kinds takes a key and its type, and is not looked up',
	T,
	async (t) => {
		const mock = await start(t);
		const base = {
			ДокументОснование: IDS.orderDraft,
			ДокументОснование_Type: 'StandardODATA.Document_ЗаказКлиента',
		};
		const order = await create(mock, base);
		assert.deepEqual(
			[order.ДокументОснование, order.ДокументОснование_Type, order._warnings],
			[IDS.orderDraft, base.ДокументОснование_Type, undefined],
		);
		const { Date: sentDate, Ref_Key: sentKey, ...sent } = lastBody(mock);
		assert.deepEqual([sentDate, typeof sentKey, sent], [DATE, 'string', base]);
		// Without a type 1C cannot tell which kind is meant, so an object with fields is refused.
		await assert.rejects(
			create(mock, { ДокументОснование: { Number: 'ЗК00-000001' } }),
			fails(
				'INVALID_INPUT',
				/^Data field ДокументОснование: Expected text\. The value is \{"Number":"ЗК00-000001"\}\.$/,
			),
		);
		assert.equal(lookups(mock).length, 0);
	},
);

/** The model of the base, with the link Склад of an order pointing to `target`, or to nothing published. */
function pointing(model: ODataModel, target?: string): ODataModel {
	const order = model.entityTypes.get(ORDERS);
	const nav = order?.navigation.find(({ name }) => name === 'Склад');
	assert.ok(nav);
	const ends = new Map(model.associationEnds);
	ends.set(nav.relationship, new Map([[nav.toRole, target ?? 'Catalog_НеОпубликован']]));
	return { ...model, associationEnds: ends };
}

test('a link whose object is not published takes only a key', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, { parameters: creating({ Склад: 'Magazinul Bălți' }) });
	const model = pointing(await ctx.model());
	await assert.rejects(
		runRecord({ ...ctx, model: async () => model }, 'create'),
		fails(
			'INVALID_INPUT',
			/^Data field Склад: give the key \(Ref_Key\) of the record, a GUID\. .* not published .* Ask your 1C partner to add them to the standard OData interface content\.$/,
		),
	);
	// Publish Objects is an operation of version 3.
	const form = context(mock, { version: 3 }).ctx;
	await assert.rejects(
		linkKey(form, model, ORDERS, 'Склад', 'Magazinul Bălți', 'Склад'),
		fails('INVALID_INPUT', /cannot be found by name\. Publish them with Publish Objects\.$/),
	);
	const types = fieldTypes(model, ORDERS);
	const [old, now] = [ctx, form].map((one) =>
		fieldPath(one, model, ORDERS, types, 'Склад.Code', 'Склад.Code'),
	);
	await assert.rejects(old, fails('NAME_NOT_FOUND', /OData\. Ask your 1C partner to add them/));
	await assert.rejects(now, fails('NAME_NOT_FOUND', /OData\. Publish them with Publish Objects/));
	assert.equal(lookups(mock).length + writes(mock).length, 0);
	const key = await linkKey(ctx, model, ORDERS, 'Склад', IDS.warehouseBalti, 'Склад');
	assert.equal(key, IDS.warehouseBalti);
});

test('a GUID field that is no link takes only a GUID', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {
		items: [{ json: {} }, { json: {} }],
		itemParameters: [
			creating({ ИдентификаторСайта: 'Alfa-Trade SRL' }),
			creating({ ИдентификаторСайта: IDS.eur.toUpperCase() }),
		],
	});
	const model = await ctx.model();
	const type = model.entityTypes.get(ORDERS);
	assert.ok(type);
	const own = { name: 'ИдентификаторСайта', type: 'Edm.Guid', nullable: true };
	const entityTypes = new Map(model.entityTypes);
	entityTypes.set(ORDERS, { ...type, properties: [...type.properties, own] });
	const changed = { ...ctx, model: async () => ({ ...model, entityTypes }) };
	await assert.rejects(
		runRecord(changed, 'create'),
		fails('INVALID_INPUT', /^Data field ИдентификаторСайта: Not a valid GUID/),
	);
	await runRecord({ ...changed, itemIndex: 1 }, 'create');
	assert.equal(lastBody(mock).ИдентификаторСайта, IDS.eur);
	assert.equal(lookups(mock).length, 0);
});

test('a link to a document takes its number, or its number and date', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, { timezone: 'Europe/Chisinau' });
	const model = pointing(await ctx.model(), ORDERS);
	const find = (value: unknown) => linkKey(ctx, model, ORDERS, 'Склад', value, 'Data field Склад');
	assert.equal(await find('ЗК00-000001'), IDS.orderDraft);
	// 1C starts the numbers again each year.
	mock.addRow(ORDERS, { Number: 'ЗК00-000002', Date: '2025-01-09T09:00:00' });
	await assert.rejects(find('ЗК00-000002'), fails('INVALID_INPUT', /more than one record/));
	const Date = '2026-11-21T12:30:00.000Z';
	assert.equal(await find({ Number: 'ЗК00-000002', Date }), IDS.orderPosted);
	assert.deepEqual(
		lookups(mock).map((entry) => param(entry, '$filter')),
		[
			"(Number eq 'ЗК00-000001') and (DeletionMark eq false)",
			"(Number eq 'ЗК00-000002') and (DeletionMark eq false)",
			"((Number eq 'ЗК00-000002') and (Date eq datetime'2026-11-21T14:30:00')) and (DeletionMark eq false)",
		],
	);
});

test('the same link is looked up once in an execution, for all rows and items', T, async (t) => {
	const mock = await start(t);
	const row = { Номенклатура: 'Tricou din bumbac', Количество: 1 };
	const data = { Контрагент: 'Alfa-Trade SRL', Товары: [row, row] };
	const items = [{ json: {} }, { json: {} }];
	const itemParameters = [creating(data), creating(data)];
	const { ctx } = context(mock, { items, itemParameters });
	for (const itemIndex of [0, 1]) await runRecord({ ...ctx, itemIndex }, 'create');
	assert.equal(writes(mock).length, 2);
	assert.equal(lookups(mock).length, 2);
	assert.equal(lastBody(mock).Контрагент_Key, IDS.alfaTrade);
	// Another execution asks again: the record may have another name by then.
	await create(mock, data);
	assert.equal(lookups(mock).length, 4);
});

test('the links of many records are found ten at a time', T, async (t) => {
	const mock = await start(t);
	const goods = Array.from({ length: 20 }, (_, i) =>
		mock.addRow(ITEMS, { Code: `V${i}`, Description: `Marfă ${i}`, Артикул: `ART-${i}` }),
	);
	mock.addRow(ITEMS, { Code: 'W', Description: 'V7' });
	const { ctx } = context(mock, {});
	const model = await ctx.model();
	const byCode = goods.map(({ Code }) => ({ Номенклатура: Code }));
	const byArticle = goods.map((row) => ({ Номенклатура_Key: { Артикул: row.Артикул } }));
	const wrong = [{ Номенклатура: 'V99' }, { Номенклатура: goods[0].Ref_Key }, { Количество: 1 }];
	const rows = [...byCode, ...byCode, ...byArticle, ...wrong];
	const records = [
		{ set: ORDERS, data: { Контрагент: 'Alfa-Trade SRL', Товары: rows.slice(0, 30) } },
		{ set: ORDERS, data: { Контрагент: 'Alfa-Trade SRL', Товары: rows.slice(30) } },
	];
	await findLinks(ctx, model, records);
	// Twenty-one codes with two conditions each, and twenty articles. One client alone is not worth a request here.
	assert.equal(lookups(mock).length, 5 + 2);
	mock.log.length = 0;

	const find = async (value: unknown) =>
		await linkKey(ctx, model, `${ORDERS}_Товары`, 'Номенклатура', value, 'Marfa');
	for (const [i, { Ref_Key: key }] of goods.entries()) {
		assert.equal(await find({ Артикул: `ART-${i}` }), key);
		if (i !== 7) assert.equal(await find(`V${i}`), key);
	}
	assert.equal(lookups(mock).length, 0);
	// One name is the code of another record, and one record does not exist: the messages stay as they were.
	await assert.rejects(find('V7'), fails('INVALID_INPUT', /^Marfa: more than one record/));
	await assert.rejects(find('V99'), fails('INVALID_INPUT', /^Marfa: 1C has no record/));
});

test('Create looks up the links of its rows in one request', T, async (t) => {
	const mock = await start(t);
	const goods = Array.from({ length: 5 }, (_, i) =>
		mock.addRow(ITEMS, { Code: `V${i}`, Description: `Marfă ${i}` }),
	);
	await create(mock, { Товары: goods.map(({ Code }) => ({ Номенклатура: Code })) });
	assert.equal(lookups(mock).length, 1);
	const rows = lastBody(mock).Товары as IDataObject[];
	assert.deepEqual(
		rows.map((row) => row.Номенклатура_Key),
		goods.map((row) => row.Ref_Key),
	);
});

test('a failed lookup is not remembered for the next item', T, async (t) => {
	const mock = await start(t);
	const data = { Контрагент: 'Client nou SRL' };
	const { ctx } = context(mock, {
		items: [{ json: {} }, { json: {} }],
		itemParameters: [creating(data), creating(data)],
	});
	await assert.rejects(runRecord(ctx, 'create'), fails('INVALID_INPUT', /no record/));
	const { Ref_Key: key } = mock.addRow(CLIENTS, { Description: 'Client nou SRL' });
	const [order] = await runRecord({ ...ctx, itemIndex: 1 }, 'create');
	assert.equal(order.json.Контрагент_Key, key);
	// One for the name, one for it on a marked record and two for what comes close, then again one for the name.
	assert.equal(lookups(mock).length, 5);
});

type Answer = { status: number; body?: unknown } | Error;

/** Creates an order for Alfa-Trade SRL while `answer` replies to the lookup in place of 1C. */
async function createWithLookup(mock: MockOData, answer: (attempt: number) => Answer | undefined) {
	const { ctx, fn } = context(mock, { parameters: creating({ Контрагент: 'Alfa-Trade SRL' }) });
	const send = fn.helpers.httpRequestWithAuthentication;
	let attempts = 0;
	fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
		const lookup = String(args[1].url).includes('$filter');
		const reply = lookup ? answer(++attempts) : undefined;
		if (reply instanceof Error) throw reply;
		if (reply === undefined) return (await send.apply(fn, args)) as unknown;
		const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? '');
		return { statusCode: reply.status, headers: {}, body: Buffer.from(text) };
	}) as typeof send;
	const [order] = await runRecord(ctx, 'create');
	return { order: order.json, attempts };
}

test(
	'when 1C cannot answer a lookup, its error is reported and nothing is written',
	T,
	async (t) => {
		const mock = await start(t);
		const said = (code: string, value: string) => ({
			'odata.error': { code, message: { lang: 'ru', value } },
		});
		const answers: Array<[Answer, string]> = [
			[{ status: 400, body: said('14', 'Ошибка разбора') }, 'BAD_QUERY'],
			[{ status: 401, body: '' }, 'AUTH_FAILED'],
			[{ status: 403, body: '' }, 'ACCESS_DENIED'],
			[{ status: 500, body: said('-1', 'Нарушение прав доступа!') }, 'ACCESS_DENIED'],
			[{ status: 404, body: said('8', 'Не найден') }, 'NAME_NOT_FOUND'],
			[{ status: 409, body: '' }, 'CONFLICT'],
			[{ status: 422, body: '' }, 'BAD_QUERY'],
			[{ status: 500, body: '' }, 'SERVER_ERROR'],
			[{ status: 501, body: said('0', 'Не поддерживается') }, 'NOT_SUPPORTED'],
			[{ status: 200, body: '<html><body>Login</body></html>' }, 'UNEXPECTED_HTML'],
			[{ status: 200, body: '{"value": [{"Ref_Key":' }, 'BAD_RESPONSE'],
			[{ status: 200, body: { 'odata.metadata': 'x' } }, 'BAD_RESPONSE'],
		];
		for (const [answer, code] of answers) {
			await assert.rejects(
				createWithLookup(mock, () => answer),
				fails(code),
			);
		}
		assert.equal(writes(mock).length, 0);
	},
);

test('a lookup that times out is asked again before the record is written', T, async (t) => {
	const mock = await start(t);
	t.mock.method(Math, 'random', () => 0);
	const config = { method: 'GET', url: mock.url, headers: {} };
	const timeout = new AxiosError('timeout of 60000ms exceeded', 'ECONNABORTED', config);
	const { order, attempts } = await createWithLookup(mock, (n) => (n === 1 ? timeout : undefined));
	assert.equal(attempts, 2);
	assert.equal(order.Контрагент_Key, IDS.alfaTrade);
	assert.equal(writes(mock).length, 1);
});

test('Update looks links up too, and changes nothing when one is not found', T, async (t) => {
	const mock = await start(t);
	const update = async (data: IDataObject) => {
		const parameters = { entitySet: ORDERS, key: IDS.orderDraft, dataMode: 'json', data };
		const [item] = await runRecord(context(mock, { parameters }).ctx, 'update');
		return item.json;
	};
	const order = await update({ Контрагент: '000000004', Склад: 'Magazinul Bălți' });
	assert.deepEqual([order.Контрагент_Key, order.Склад_Key], [IDS.veter, IDS.warehouseBalti]);
	assert.deepEqual(lastBody(mock), {
		Контрагент_Key: IDS.veter,
		Склад_Key: IDS.warehouseBalti,
	});
	await assert.rejects(
		update({ Контрагент: 'Alfa-Trade SRL', Склад: 'Depozitul din Orhei' }),
		fails('INVALID_INPUT', /^Data field Склад: 1C has no record in Catalog_Склады/),
	);
	assert.equal(writes(mock).length, 1);
});

test('one item with a bad link does not stop the others, and says why', T, async (t) => {
	const mock = await start(t);
	mock.addRow(CLIENTS, { Description: 'ÎI Popescu Ion' });
	const names = ['Client necunoscut', 'ÎI Popescu Ion', 'Alfa-Trade SRL'];
	const { fn } = context(mock, {
		continueOnFail: true,
		items: names.map(() => ({ json: {} })),
		parameters: { resource: 'record', operation: 'create' },
		itemParameters: names.map((name) => creating({ Контрагент: name })),
	});
	const [[unknown, two, order, ...rest]] = await oneCV2.execute.call(fn);
	assert.deepEqual(rest, []);
	assert.deepEqual(unknown.json, {
		error:
			'Data field Контрагент: 1C has no record in Catalog_Контрагенты for "Client necunoscut" by name or code. Create it first, give its key, or say which field has this value, such as {"Field name":"Client necunoscut"}.',
	});
	assert.match(String(two.json.error), /more than one record in Catalog_Контрагенты matches/);
	assert.deepEqual([order.json.Контрагент_Key, order.pairedItem], [IDS.alfaTrade, { item: 2 }]);
	assert.equal(writes(mock).length, 1);
});

test('version 1 takes only keys and never looks a link up', T, async (t) => {
	const mock = await start(t);
	const v1 = (data: IDataObject) => create(mock, data, ORDERS, 1);
	const unknown = (names: RegExp) => fails('INVALID_INPUT', names);
	await assert.rejects(
		v1({ Контрагент: 'Alfa-Trade SRL', Товары: [{ Номенклатура: IDS.samsung }] }),
		fails(
			'NAME_NOT_FOUND',
			/cannot be written to Document_ЗаказКлиента: Контрагент, Товары\.Номенклатура\./,
		),
	);
	const notKey = /^Data field Контрагент_Key: Not a valid GUID/;
	await assert.rejects(v1({ Контрагент_Key: 'Alfa-Trade SRL' }), unknown(notKey));
	await assert.rejects(v1({ Контрагент_Key: { Code: '000000001' } }), unknown(notKey));
	await assert.rejects(v1({ Контрагент_Key: { sourceId: 'x' } }), unknown(notKey));
	await assert.rejects(
		v1({ Товары: [{ Номенклатура_Key: '000000011' }] }),
		unknown(/^Товары\.Номенклатура_Key, row 1: Not a valid GUID.* The value is "000000011"\.$/),
	);
	const requests = () => mock.log.filter((entry) => !entry.path.endsWith('$metadata'));
	assert.equal(requests().length, 0);

	await v1({ Контрагент_Key: IDS.alfaTrade.toUpperCase(), Склад_Key: '' });
	const { Контрагент_Key: client, Склад_Key: warehouse } = lastBody(mock);
	assert.deepEqual([client, warehouse], [IDS.alfaTrade, EMPTY]);
	assert.deepEqual(
		requests().map((entry) => entry.method),
		['GET', 'POST'],
	);
	assert.equal(lookups(mock).length, 0);
});

test('a link copied in 1C holds the kind and the key of the record', () => {
	const ref = 'e1cib/data/Документ.ЗаказКлиента?ref=80c400155d0a0b0011ef1c4a00000901';
	const order = { set: ORDERS, key: '00000901-1c4a-11ef-80c4-00155d0a0b00' };
	const web = 'https://firma.md/base/ru_RU/#';
	for (const text of [
		ref,
		` ${ref} `,
		`${web}${ref}`,
		web + encodeURI(ref),
		web + encodeURIComponent(ref),
		ref.replace('Документ', 'Document').replace(/[0-9a-f]{32}$/, (key) => key.toUpperCase()),
	]) {
		assert.deepEqual(fromLink(text), order, text);
	}
	const kinds: Array<[string, string]> = [
		['Справочник', 'Catalog'],
		['ПланВидовХарактеристик', 'ChartOfCharacteristicTypes'],
		['БизнесПроцесс', 'BusinessProcess'],
		['Task', 'Task'],
	];
	for (const [given, kind] of kinds) {
		assert.equal(fromLink(ref.replace('Документ', given))?.set, `${kind}_ЗаказКлиента`);
	}
	for (const text of [
		'ЗК00-000001',
		'100% Bumbac',
		'e1cib/data/Документ.ЗаказКлиента',
		ref.replace('Документ', 'Отчет'),
		`100% ${ref.slice(0, -1)}`,
	]) {
		assert.equal(fromLink(text), undefined, text);
	}
});

test('a record is given by its key, a 1C link, number, code, name or fields', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, { timezone: 'Europe/Chisinau' });
	const key = async (set: string, value: unknown) => await recordKey(ctx, set, value, 'Record');
	const noModel = { ...ctx, model: () => Promise.reject(new Error('not needed')) };
	const link = 'e1cib/data/Документ.ЗаказКлиента?ref=80c400155d0a0b0011e61c4a00000901';
	for (const value of [` ${IDS.orderDraft.toUpperCase()} `, link, { object: ORDERS, name: link }]) {
		const own = await recordKey(noModel, ORDERS, value, 'Record');
		assert.match(own, /^00000901-1c4a-/);
	}
	assert.equal(mock.log.length, 0);

	const cases: Array<[string, unknown, string]> = [
		[ORDERS, 'ЗК00-000002', IDS.orderPosted],
		[CLIENTS, 'Alfa-Trade SRL', IDS.alfaTrade],
		[CLIENTS, '000000002', IDS.popescu],
		[CLIENTS, { КодФискальный: '1003600012345' }, IDS.alfaTrade],
		[CLIENTS, ' {"КодФискальный": "1003600012345"} ', IDS.alfaTrade],
		[CLIENTS, { object: CLIENTS, name: 'Alfa-Trade SRL' }, IDS.alfaTrade],
		// A document has a time, and people know only its day.
		[ORDERS, { Number: 'ЗК00-000002', Date: '2026-11-21' }, IDS.orderPosted],
		[ORDERS, { Number: 'ЗК00-000001', Контрагент: 'Alfa-Trade SRL' }, IDS.orderDraft],
		// A folder is a record too.
		[ITEMS, 'Телефоны', IDS.folderPhones],
	];
	for (const [set, value, expected] of cases) {
		assert.equal(await key(set, value), expected, JSON.stringify(value));
	}
	const before = lookups(mock).length;
	await key(CLIENTS, 'Alfa-Trade SRL');
	assert.equal(lookups(mock).length, before);
	assert.ok(
		lookups(mock).some((entry) =>
			param(entry, '$filter')?.includes(
				"(Date ge datetime'2026-11-21T00:00:00' and Date le datetime'2026-11-21T23:59:59')",
			),
		),
	);
});

test('a record that is not clear says which ones come close', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {});
	const cases: Array<[string, unknown, RegExp]> = [
		[
			CLIENTS,
			'Alfa Trade SRL',
			/^Record: 1C has no record in Catalog_Контрагенты for "Alfa Trade SRL" by name or code\. .* Close to it: Alfa-Trade SRL, code 000000001 \(00000801-[^;]*\)\.$/,
		],
		// People say the end of a number.
		[
			ORDERS,
			2,
			/^Record: 1C has no record in Document_ЗаказКлиента for 2 by number\. .* Close to it: ЗК00-000002, 2026-11-21 \(00000902-/,
		],
		[ITEMS, 'Чайник Tefal', /Close to it: Чайник .*, marked for deletion \(/],
		// The number that a firm knows it by, where neither 1C nor the node looks for it.
		[ITEMS, 'KI700830', /say which field has this value, such as \{"Артикул":"KI700830"\}\.$/],
		[ORDERS, 'KI700830', /by number\. .*, such as \{"Field name":"KI700830"\}\.$/],
		// All the words are better than any of them.
		[ITEMS, 'Смартфон A15', /Close to it: Смартфон Samsung Galaxy A15, code \d+ \([^;]*\)\.$/],
		[CLIENTS, 'Zzzz', /\{"Field name":"Zzzz"\}\.$/],
		[
			ORDERS,
			{ Контрагент: 'Nimeni' },
			/^Record: Контрагент: 1C has no record in Catalog_Контрагенты for "Nimeni"/,
		],
		[CLIENTS, '  ', /^Record is empty\. Give a key, a number, a code or a name\.$/],
		[
			CLIENTS,
			{ object: ORDERS, name: 'x' },
			/^Record: this is a record of Document_ЗаказКлиента, and Catalog_Контрагенты is expected\.$/,
		],
		[ORDERS, { 'Товары.Количество': 1 }, /^Record: only fields of the record itself/],
	];
	for (const [set, value, message] of cases) {
		await assert.rejects(recordKey(ctx, set, value, 'Record'), fails('INVALID_INPUT', message));
	}
	mock.addRow(ORDERS, { Number: 'ЗК00-000002', Date: '2025-01-09T09:00:00' });
	await assert.rejects(
		recordKey(ctx, ORDERS, 'ЗК00-000002', 'Record'),
		fails(
			'INVALID_INPUT',
			/^Record: more than one record in Document_ЗаказКлиента matches "ЗК00-000002": ЗК00-000002, 2026-11-21 \([^;]*\); ЗК00-000002, 2025-01-09 \([^;]*\)\. Give its key, or fields that only one has, such as \{"Number": "\.\.\.", "Date": "\.\.\."\}\.$/,
		),
	);
	assert.equal(writes(mock).length, 0);
});

test('with the extension a record is also found by what 1C itself searches', T, async (t) => {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false });
	t.after(() => mock.close());
	const at = { ...mock.odata, url: mock.url };
	const normal = context(at, {}).ctx;
	assert.equal(await recordKey(normal, ITEMS, 'SM-A155F', 'Record'), IDS.samsung);
	assert.equal(await recordKey(normal, CLIENTS, '1003600012345', 'Record'), IDS.alfaTrade);
	// The fiscal code is not for an agent, not even as a question.
	const agent = context(at, { toolMode: true }).ctx;
	assert.equal(await recordKey(agent, ITEMS, 'SM-A155F', 'Record'), IDS.samsung);
	await assert.rejects(
		recordKey(agent, CLIENTS, '1003600012345', 'Record'),
		fails('INVALID_INPUT', /^Record: 1C has no record in Catalog_Контрагенты for this value\.$/),
	);
});

test('an AI agent learns no names of records and gives no objects', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, { toolMode: true });
	mock.addRow(CLIENTS, { Description: 'ÎI Popescu Ion' });
	assert.equal(await recordKey(ctx, CLIENTS, 'Alfa-Trade SRL', 'Record'), IDS.alfaTrade);
	const cases: Array<[unknown, string, RegExp]> = [
		['Alfa', 'INVALID_INPUT', /^Record: 1C has no record in Catalog_Контрагенты for this value\.$/],
		[
			'ÎI Popescu Ion',
			'INVALID_INPUT',
			/^Record: more than one record in Catalog_Контрагенты matches this value\. Give its key\.$/,
		],
		[{ Code: '000000001' }, 'TOOL_REFUSED', /not an object\.$/],
		['{"Code": "000000001"}', 'TOOL_REFUSED', /not an object\.$/],
		['x'.repeat(201), 'INVALID_INPUT', /at most 200 characters/],
	];
	for (const [value, code, message] of cases) {
		await assert.rejects(recordKey(ctx, CLIENTS, value, 'Record'), fails(code, message));
	}
});

test('a link of several kinds is looked for in each of them', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {});
	const linked = async (kinds: string[] | undefined, value: unknown) =>
		await linkedRecord(ctx, kinds, value, 'Basis');
	const kinds = [ORDERS, CLIENTS, 'Document_НеОпубликован'];
	const order = { set: ORDERS, key: IDS.orderPosted };
	const cases: Array<[string[] | undefined, unknown, unknown]> = [
		[kinds, 'ЗК00-000002', order],
		[kinds, IDS.orderPosted, order],
		[kinds, 'Alfa-Trade SRL', { set: CLIENTS, key: IDS.alfaTrade }],
		[kinds, { object: ORDERS, name: 'ЗК00-000002' }, order],
		[kinds, { object: ORDERS, Number: 'ЗК00-000002' }, order],
		[[ORDERS], 'ЗК00-000002', order],
		[undefined, { object: ORDERS, name: IDS.orderPosted }, order],
		[kinds, '', undefined],
		[undefined, null, undefined],
	];
	for (const [allowed, value, expected] of cases) {
		assert.deepEqual(await linked(allowed, value), expected, JSON.stringify(value));
	}
	mock.addRow(CLIENTS, { Description: 'ЗК00-000001' });
	const how = /Give the kind too, as \{"object": "Catalog_Name", "name": "\.\.\."\}\./;
	const failures: Array<[string[] | undefined, unknown, RegExp]> = [
		[
			kinds,
			{ object: ITEMS, name: 'x' },
			/^Basis: cannot link to Catalog_Номенклатура\. It takes Document_ЗаказКлиента, Catalog_Контрагенты, /,
		],
		[
			kinds,
			'ЗК00-000001',
			/matches "ЗК00-000001": .* in Document_\S+; .* in Catalog_Контрагенты\./,
		],
		[kinds, 'x', /^Basis: 1C has no record in Document_ЗаказКлиента, Catalog_Контрагенты for "x"/],
		[kinds, IDS.samsung, /^Basis: no record in .* has this key\.$/],
		[kinds, { Number: 'x' }, how],
		[undefined, 'x', how],
		[Array.from({ length: 6 }, () => ORDERS), 'x', how],
	];
	for (const [allowed, value, message] of failures) {
		await assert.rejects(linked(allowed, value), fails('INVALID_INPUT', message));
	}
});

test('what is found stays with the execution, whatever context a runner gets', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {});
	// Version 3 gives each runner a derived `fn`.
	for (let i = 0; i < 2; i++) {
		const fn = Object.create(ctx.fn) as typeof ctx.fn;
		await recordKey({ ...ctx, fn }, CLIENTS, 'Alfa-Trade SRL', 'Record');
	}
	assert.equal(lookups(mock).length, 1);
	await recordKey({ ...ctx, root: {} }, CLIENTS, 'Alfa-Trade SRL', 'Record');
	assert.equal(lookups(mock).length, 2);
});

test('a field of accounting totals takes the link of its debit side', T, async (t) => {
	const mock = await start(t);
	const { ctx } = context(mock, {});
	const model = await ctx.model();
	const ledger = 'AccountingRegister_Хозрасчетный';
	const key = await linkKey(ctx, model, ledger, 'AccountDr', '216', 'Account');
	for (const link of ['Account', 'AccountBalanced']) {
		assert.equal(await linkKey(ctx, model, ledger, link, '216', link), key);
	}
	await assert.rejects(
		linkKey(ctx, model, ledger, 'Валюта', 'EUR', 'Валюта'),
		fails('INVALID_INPUT', /^Валюта: give the key .* not published for OData/),
	);
});
