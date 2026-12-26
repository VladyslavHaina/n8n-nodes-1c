import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { OneC } from '../../nodes/OneC/OneC.node';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import { METADATA_TTL_MS } from '../../nodes/shared/constants';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { createLoadOptionsContext } from '../helpers/fake-context.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import type { MockType } from '../mock/odata-model.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import type { MockOData, MockSettings } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const PRICE_TYPES = [
	{ name: 'Оптовая', value: IDS.priceWholesale, description: IDS.priceWholesale },
	{ name: 'Розничная', value: IDS.priceRetail, description: IDS.priceRetail },
];
const LINKED = 'Name of the linked record';

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

function context(mock: MockOData, rawParameters: IDataObject) {
	return createLoadOptionsContext({
		rawParameters,
		credentials: {
			oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
	});
}

async function list(
	mock: MockOData,
	method: keyof typeof loadOptions,
	rawParameters: IDataObject = {},
): Promise<INodePropertyOptions[]> {
	return await loadOptions[method].call(context(mock, rawParameters));
}

async function form(mock: MockOData, entitySet: string, operation = 'create') {
	const { getRecordColumns } = new OneC().methods.resourceMapping;
	return await getRecordColumns.call(
		context(mock, { resource: 'record', operation, entitySet, dataMode: 'form' }),
	);
}

function names(options: INodePropertyOptions[]): string[] {
	return options.map((option) => option.name);
}

/** The names of the links among the options. */
function linked(options: INodePropertyOptions[]): string[] {
	return options.filter((option) => option.description === LINKED).map((option) => option.name);
}

/** Publishes a catalog with these fields, which the simulator does not have. */
function publish(mock: MockOData, name: string, fields: Record<string, string>): void {
	const added: MockType = {
		name,
		keys: ['Ref_Key'],
		properties: Object.entries({ Ref_Key: 'Edm.Guid', ...fields }).map(([field, type]) => ({
			name: field,
			type,
			nullable: true,
		})),
		openType: false,
		complex: false,
	};
	const body = edmx({
		...MODEL,
		types: new Map([...MODEL.types, [name, added]]),
		sets: new Map([...MODEL.sets, [name, { name, kind: 'catalog' }]]),
	});
	mock.set({ failNext: { status: 200, body, headers: { 'Content-Type': 'application/xml' } } });
}

test(
	'the price types come from the usual dimension while no option names another',
	T,
	async (t) => {
		const mock = await start(t);
		const product = { resource: 'product', operation: 'checkAvailability', priceRegister: PRICES };
		for (const parameters of [product, { ...product, options: {} }]) {
			assert.deepEqual(await list(mock, 'getPriceTypes', parameters), PRICE_TYPES);
		}
		const read = mock.log.find((r) => r.path.endsWith('/Catalog_ВидыЦен'));
		assert.deepEqual(read?.params.slice(0, 2), [
			['$select', 'Ref_Key,Description'],
			['$filter', 'DeletionMark eq false'],
		]);
	},
);

test('the price types come from the dimension that the options name', T, async (t) => {
	const options = await list(await start(t), 'getPriceTypes', {
		priceRegister: PRICES,
		options: { priceTypeDimension: 'Характеристика' },
	});
	assert.deepEqual(names(options), ['Mărimea M', 'Mărimea XL']);
});

test(
	'the warehouses come from the usual dimension, or from the one in the options',
	T,
	async (t) => {
		const mock = await start(t);
		const usual = await list(mock, 'getWarehouses', { stockRegister: STOCK, options: {} });
		assert.deepEqual(usual, [
			{
				name: 'Depozitul central Chișinău',
				value: IDS.warehouseCentral,
				description: IDS.warehouseCentral,
			},
			{ name: 'Magazinul Bălți', value: IDS.warehouseBalti, description: IDS.warehouseBalti },
		]);
		const clients = await list(mock, 'getWarehouses', {
			stockRegister: 'AccumulationRegister_Продажи',
			options: { stockWarehouseDimension: 'Контрагент' },
		});
		assert.deepEqual(
			new Set(clients.map((option) => option.value)),
			new Set([IDS.alfaTrade, IDS.popescu, IDS.stefan, IDS.veter]),
		);
	},
);

test('a register without the usual dimension says what is missing', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[keyof typeof loadOptions, IDataObject, string]> = [
		[
			'getWarehouses',
			{ stockRegister: 'AccumulationRegister_Продажи' },
			'AccumulationRegister_Продажи has no dimension Склад that refers to a catalog in the 1C metadata.',
		],
		[
			'getPriceTypes',
			{ priceRegister: PRICES, options: { priceTypeDimension: 'Соглашение' } },
			`${PRICES} has no dimension Соглашение that refers to a catalog in the 1C metadata.`,
		],
	];
	for (const [method, parameters, message] of cases) {
		await assert.rejects(list(mock, method, parameters), { message });
	}
});

test('a row without a name is listed by its key', T, async (t) => {
	const mock = await start(t);
	const { Ref_Key: key } = mock.addRow('Catalog_ВидыЦен', { Description: '' });
	const options = await list(mock, 'getPriceTypes', { priceRegister: PRICES });
	assert.deepEqual(
		options.find((option) => option.value === key),
		{ name: key, value: key, description: key },
	);
});

test(
	'the search fields are those of the items catalog, usual or named in the options',
	T,
	async (t) => {
		const mock = await start(t);
		const product = { resource: 'product', operation: 'checkAvailability' };
		const usual = await list(mock, 'getStringFields', { ...product, options: {} });
		assert.deepEqual(names(usual), [
			'Description',
			'Code',
			'Артикул',
			'DataVersion',
			'PredefinedDataName',
			'ВидНоменклатуры',
			'Комментарий',
		]);
		assert.deepEqual(await list(mock, 'getStringFields', product), usual);
		const other = await list(mock, 'getStringFields', {
			...product,
			options: { itemsCatalog: CLIENTS },
		});
		assert.ok(names(other).includes('КодФискальный'));
		assert.ok(!names(other).includes('Артикул'));
		// The same list for Record takes the chosen object.
		const record = { resource: 'record', operation: 'search', entitySet: CLIENTS, options: {} };
		assert.deepEqual(await list(mock, 'getStringFields', record), other);
	},
);

test('the fields searched by default are in the list for them', T, async (t) => {
	const usual = names(await list(await start(t), 'getStringFields', { resource: 'product' }));
	const defaults = new OneC().description.properties
		.flatMap((property) => [property, ...((property.options ?? []) as INodeProperties[])])
		.filter((property) => property.name === 'searchFields' && Array.isArray(property.default))
		.map((property) => property.default as string[]);
	assert.ok(defaults.some((fields) => fields.length === 3));
	for (const field of defaults.flat()) assert.ok(usual.includes(field), field);
});

test('an expression in the options lists nothing and asks 1C for nothing', T, async (t) => {
	const mock = await start(t);
	const expression = '={{ $json.name }}';
	const cases: Array<[keyof typeof loadOptions, IDataObject]> = [
		['getPriceTypes', { priceRegister: PRICES, options: { priceTypeDimension: expression } }],
		['getPriceTypes', { priceRegister: expression, options: {} }],
		['getWarehouses', { stockRegister: STOCK, options: { stockWarehouseDimension: expression } }],
		['getStringFields', { resource: 'product', options: { itemsCatalog: expression } }],
		['getReadableFields', { entitySet: expression }],
		['getReadableRegisterFields', { register: expression, operation: 'balance' }],
		['getReadableFields', {}],
		['getReadableRegisterFields', { register: '' }],
	];
	for (const [method, parameters] of cases) {
		assert.deepEqual(await list(mock, method, parameters), [], JSON.stringify(parameters));
	}
	for (const entitySet of [expression, '']) {
		assert.deepEqual(await form(mock, entitySet), { fields: [] });
	}
	assert.equal(mock.log.length, 0);
});

test('a list in the options loads again when the option it depends on changes', T, () => {
	const shown = new OneC().description.properties.filter((property) => {
		const version = property.displayOptions?.show?.['@version'];
		return version === undefined || version.includes(2);
	});
	const lists = shown.filter((property) => property.name === 'options');
	const inOptions = new Set(
		lists.flatMap((property) => (property.options as INodeProperties[]).map(({ name }) => name)),
	);
	const onForm = new Set(shown.map(({ name }) => name));
	const lost = [...shown, ...lists.flatMap((property) => property.options as INodeProperties[])]
		.flatMap((property) =>
			(property.typeOptions?.loadOptionsDependsOn ?? []).map((on, _i, all) => ({
				name: property.name,
				on,
				// n8n looks a plain name up on the form, so an option needs its place too.
				placed: all.includes(`options.${on}`),
			})),
		)
		.filter(({ on, placed }) => inOptions.has(on) && !onForm.has(on) && !placed);
	assert.deepEqual(lost, []);
});

test('the fields to read have the names of the links, those to filter by do not', T, async (t) => {
	const mock = await start(t);
	const readable = await list(mock, 'getReadableFields', { entitySet: ORDERS });
	assert.deepEqual(linked(readable).sort(), [
		'ДокументОснование_Name',
		'Контрагент_Name',
		'Склад_Name',
	]);
	assert.deepEqual(
		readable.find((option) => option.name === 'Контрагент_Name'),
		{ name: 'Контрагент_Name', value: 'Контрагент_Name', description: LINKED },
	);
	// The record's own key is no link, and a table is read through its own option.
	assert.ok(!names(readable).includes('Ref_Name') && !names(readable).includes('Товары'));
	const filterable = await list(mock, 'getFields', { entitySet: ORDERS });
	assert.deepEqual(linked(filterable), []);
	assert.deepEqual(
		names(readable).filter((name) => !linked(readable).includes(name)),
		names(filterable),
	);
	const items = await list(mock, 'getReadableFields', { entitySet: ITEMS });
	assert.deepEqual(linked(items).sort(), ['ЕдиницаИзмерения_Name', 'Parent_Name'].sort());
});

test('a real field called like the name of a link is listed once, as what it is', T, async (t) => {
	const mock = await start(t);
	publish(mock, 'Catalog_Договоры', { Банк_Key: 'Edm.Guid', Банк_Name: 'Edm.String' });
	const options = await list(mock, 'getReadableFields', { entitySet: 'Catalog_Договоры' });
	assert.deepEqual(options, [
		{ name: 'Ref_Key', value: 'Ref_Key', description: 'Edm.Guid' },
		{ name: 'Банк_Key', value: 'Банк_Key', description: 'Edm.Guid' },
		{ name: 'Банк_Name', value: 'Банк_Name', description: 'Edm.String' },
	]);
});

test('the names of links in a register follow the operation', T, async (t) => {
	const mock = await start(t);
	const cases: Array<[string, string, string[]]> = [
		[STOCK, 'getRecords', ['Recorder_Name', 'Номенклатура_Name', 'Склад_Name']],
		[STOCK, 'balance', ['Номенклатура_Name', 'Склад_Name']],
		[
			PRICES,
			'sliceLast',
			['Recorder_Name', 'ВидЦены_Name', 'Номенклатура_Name', 'Характеристика_Name'],
		],
		[LEDGER, 'balance', ['Account_Name', 'ExtDimension1_Name', 'ExtDimension2_Name']],
		['InformationRegister_пр_Очередь_11_0', 'getRecords', []],
	];
	for (const [register, operation, expected] of cases) {
		const parameters = { register, operation, options: {} };
		const readable = await list(mock, 'getReadableRegisterFields', parameters);
		assert.deepEqual(linked(readable).sort(), expected.sort(), `${register} ${operation}`);
		assert.deepEqual(linked(await list(mock, 'getRegisterFields', parameters)), []);
	}
});

test('a register list refuses an operation the register has no table for', T, async (t) => {
	const parameters = { register: 'AccumulationRegister_Продажи', operation: 'balance' };
	await assert.rejects(list(await start(t), 'getReadableRegisterFields', parameters), {
		message: 'This register has no Balance table.',
	});
});

test('the form of Create has the fields a user fills, with the kind of each', T, async (t) => {
	const result = await form(await start(t), ITEMS);
	assert.equal(result.emptyFieldsNotice, 'This object has no fields that can be written.');
	assert.deepEqual(
		result.fields.map(({ id, displayName, type, removed }) => [id, displayName, type, removed]),
		[
			['Description', 'Description', 'string', false],
			['Code', 'Code', 'string', true],
			['Артикул', 'Артикул', 'string', false],
			['Parent_Key', 'Parent (name or code)', 'string', false],
			['ЕдиницаИзмерения_Key', 'ЕдиницаИзмерения (name or code)', 'string', false],
			['ВидНоменклатуры', 'ВидНоменклатуры', 'string', false],
			['Комментарий', 'Комментарий', 'string', false],
		],
	);
	for (const field of result.fields) {
		assert.deepEqual(
			[field.required, field.defaultMatch, field.display],
			[false, false, true],
			field.id,
		);
	}
});

test('the form of a document has its table, its date and a link of several kinds', T, async (t) => {
	const { fields } = await form(await start(t), ORDERS);
	assert.deepEqual(
		fields.map(({ id, displayName, type, removed }) => [id, displayName, type, removed]),
		[
			['Number', 'Number', 'string', true],
			['Date', 'Date', 'dateTime', false],
			['Контрагент_Key', 'Контрагент (name or code)', 'string', false],
			['Склад_Key', 'Склад (name or code)', 'string', false],
			['СуммаДокумента', 'СуммаДокумента', 'number', false],
			['Комментарий', 'Комментарий', 'string', false],
			['ДокументОснование', 'ДокументОснование (key)', 'string', false],
			['Товары', 'Товары (list of rows: Номенклатура, Количество, Цена, Сумма)', 'array', false],
			[
				'ДокументОснование_Type',
				'ДокументОснование_Type (such as StandardODATA.Document_…)',
				'string',
				false,
			],
		],
	);
});

test('the form of Update opens empty, so that only what is added is changed', T, async (t) => {
	const mock = await start(t);
	const create = await form(mock, ORDERS, 'create');
	const update = await form(mock, ORDERS, 'update');
	assert.ok(update.fields.every((field) => field.removed === true));
	assert.deepEqual(
		update.fields.map((field) => ({ ...field, removed: null })),
		create.fields.map((field) => ({ ...field, removed: null })),
	);
});

test('a long form opens with twelve fields, the usual ones first', T, async (t) => {
	const mock = await start(t);
	publish(mock, 'Catalog_Сотрудники', {
		DataVersion: 'Edm.String',
		DeletionMark: 'Edm.Boolean',
		Predefined: 'Edm.Boolean',
		PredefinedDataName: 'Edm.String',
		IsFolder: 'Edm.Boolean',
		Код2: 'Edm.String',
		ВАрхиве: 'Edm.Boolean',
		Ставка: 'Edm.Double',
		Разряд: 'Edm.Int16',
		Номер: 'Edm.Int64',
		Принят: 'Edm.DateTime',
		Идентификатор: 'Edm.Guid',
		Отдел_Key: 'Edm.Guid',
		Поле_Type: 'Edm.String',
		Funcția: 'Edm.String',
		Поле10: 'Edm.String',
		Поле11: 'Edm.String',
		Поле12: 'Edm.String',
		Code: 'Edm.String',
		Description: 'Edm.String',
	});
	const { fields } = await form(mock, 'Catalog_Сотрудники');
	assert.deepEqual(
		fields.map(({ id, displayName, type, removed }) => [id, displayName, type, removed]),
		[
			['Description', 'Description', 'string', false],
			['Code', 'Code', 'string', true],
			['Код2', 'Код2', 'string', false],
			['ВАрхиве', 'ВАрхиве', 'boolean', false],
			['Ставка', 'Ставка', 'number', false],
			['Разряд', 'Разряд', 'number', false],
			['Номер', 'Номер', 'number', false],
			['Принят', 'Принят', 'dateTime', false],
			['Идентификатор', 'Идентификатор', 'string', false],
			['Отдел_Key', 'Отдел (name or code)', 'string', false],
			// A field of its own whose name ends in _Type is not the kind of a link.
			['Поле_Type', 'Поле_Type', 'string', false],
			['Funcția', 'Funcția', 'string', false],
			['Поле10', 'Поле10', 'string', false],
			['Поле11', 'Поле11', 'string', true],
			['Поле12', 'Поле12', 'string', true],
		],
	);
});

test('a link of several kinds opens together with its kind in a long form too', T, async (t) => {
	const mock = await start(t);
	const more = Array.from({ length: 12 }, (_, i) => [`Поле${i}`, 'Edm.String']);
	publish(mock, 'Catalog_Задачи', {
		Предмет: 'Edm.String',
		...(Object.fromEntries(more) as Record<string, string>),
		Предмет_Type: 'Edm.String',
	});
	const { fields } = await form(mock, 'Catalog_Задачи');
	const removed = (id: string) => fields.find((field) => field.id === id)?.removed;
	assert.equal(removed('Предмет'), false);
	assert.equal(removed('Предмет_Type'), false);
});

test('an object without fields to write gives an empty form with its reason', T, async (t) => {
	const mock = await start(t);
	publish(mock, 'Catalog_Пустой', { DataVersion: 'Edm.String', DeletionMark: 'Edm.Boolean' });
	assert.deepEqual(await form(mock, 'Catalog_Пустой'), {
		fields: [],
		emptyFieldsNotice: 'This object has no fields that can be written.',
	});
});

test('the form names an object that 1C does not publish', T, async (t) => {
	await assert.rejects(form(await start(t), 'Catalog_Нет'), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.match(error.message, /^The entity set Catalog_Нет is not in the 1C metadata\. /);
		return true;
	});
});

test(
	'a failure of 1C is our message in the form and in the lists, without its text',
	T,
	async (t) => {
		const secret = 'Секретный текст 1С';
		const said = { 'odata.error': { code: '-1', message: { lang: 'ru', value: secret } } };
		const failures: Array<[NonNullable<MockSettings['failNext']>, RegExp]> = [
			[{ status: 401, body: secret }, new RegExp(`^${MESSAGES.AUTH_FAILED}$`)],
			[{ status: 403, body: said }, new RegExp(`^${MESSAGES.ACCESS_DENIED}$`)],
			[{ status: 404, body: `<html>${secret}</html>` }, /^No OData service at this address\./],
			[{ status: 500, body: secret }, /^1C reported an internal error\.$/],
			[{ status: 501, body: said }, /^1C does not support this request\.$/],
			[{ status: 200, body: `<!DOCTYPE html><html>${secret}</html>` }, /^1C answered with a web/],
			[
				{ status: 200, body: `<edmx:Edmx><${secret}` },
				/^Could not read the 1C \$metadata document/,
			],
			[{ status: 200, body: '<service/>' }, /it is not an EDMX document\.$/],
			[{ status: 200, body: { value: [] } }, /it is not XML\.$/],
		];
		const mock = await start(t);
		for (const [failNext, message] of failures) {
			for (const load of [
				async () => await form(mock, ITEMS),
				async () => await list(mock, 'getReadableFields', { entitySet: ITEMS }),
				async () => await list(mock, 'getPriceTypes', { priceRegister: PRICES }),
			]) {
				mock.set({ failNext });
				await assert.rejects(load(), (error: unknown) => {
					assert.ok(error instanceof NodeApiError || error instanceof NodeOperationError);
					assert.match(error.message, message);
					const shown = JSON.stringify([error.message, error.description, error.messages]);
					assert.ok(!shown.includes('Секретный'), shown);
					return true;
				});
			}
		}
		// A failure is not kept: the next opening of the form works.
		assert.equal((await form(mock, ITEMS)).fields.length, 7);
	},
);

test('the trigger by the extension offers catalogs and documents only', T, async (t) => {
	const mock = await start(t);
	const { getObjectSets } = new OneCTrigger().methods.loadOptions;
	const offered = async (watch?: string) =>
		names(await getObjectSets.call(context(mock, watch === undefined ? {} : { watch })));
	const extension = await offered('extension');
	assert.deepEqual(
		extension.sort(),
		[
			CLIENTS,
			ITEMS,
			'Catalog_Валюты',
			'Catalog_ВидыЦен',
			'Catalog_ЕдиницыИзмерения',
			'Catalog_Склады',
			'Catalog_ХарактеристикиНоменклатуры',
			ORDERS,
		].sort(),
	);
	const others = [...extension, 'ChartOfAccounts_Хозрасчетный'].sort();
	assert.deepEqual((await offered('compare')).sort(), others);
	assert.deepEqual((await offered()).sort(), others, 'the action node offers them all');
});

test('the form of a task leaves out what 1C sets when the task is completed', T, async (t) => {
	const mock = await start(t);
	publish(mock, 'Task_Поручение', { Description: 'Edm.String', Executed: 'Edm.Boolean' });
	const { fields } = await form(mock, 'Task_Поручение');
	assert.deepEqual(
		fields.map(({ id }) => id),
		['Description'],
	);
});

test('the lists and the form know an object published a minute ago', T, async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const mock = await start(t);
	const old = edmx(MODEL).replace(/Catalog_Контрагенты/g, 'Catalog_Другие');
	const wanted = { entitySet: CLIENTS };
	for (const read of [
		async () => (await list(mock, 'getFields', wanted)).length,
		async () => (await form(mock, CLIENTS)).fields.length,
	]) {
		mock.set({ failNext: { status: 200, body: old } });
		await assert.rejects(read(), /Catalog_Контрагенты is not in the 1C metadata/);
		t.mock.timers.tick(60_000);
		assert.ok((await read()) > 0);
		t.mock.timers.tick(METADATA_TTL_MS);
	}
});
