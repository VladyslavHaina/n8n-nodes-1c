import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, ResourceMapperField } from 'n8n-workflow';
import { listSearch, loadOptions, resourceMapping } from '../../nodes/OneC/v3/lists';
import { createLoadOptionsContext } from '../helpers/fake-context.cjs';
import { CREDIT_DAYS, EMAIL } from '../mock/extension-describe.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { ADDED_REPORT, startMockExtension } from '../mock/extension-server.cjs';
import { edmxWith } from '../mock/odata-edmx.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 20_000 };
const ORDER = 'Document_ЗаказКлиента';
const CLIENTS = 'Catalog_Контрагенты';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const RATES = 'InformationRegister_КурсыВалют';
const last = <E,>(list: E[] = []): E | undefined => list[list.length - 1];
const picked = (value: string) => ({ __rl: true, mode: 'list', value });

async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

const context = (mock: MockExtension, rawParameters: IDataObject = {}) =>
	createLoadOptionsContext({
		typeVersion: 3,
		rawParameters,
		credentials: {
			oneCODataApi: { baseUrl: mock.url + TRADE_BASE, username: 'n8n', password: 'secret' },
		},
	});

async function search(
	mock: MockExtension,
	method: keyof typeof listSearch,
	parameters?: IDataObject,
	filter?: string,
	token?: string,
): Promise<Array<[string, string]>> {
	const { results } = await listSearch[method].call(context(mock, parameters), filter, token);
	return results.map(({ name, value }) => [name, value as string]);
}

async function options(
	mock: MockExtension,
	method: keyof typeof loadOptions,
	parameters?: IDataObject,
): Promise<Array<[string, string]>> {
	const list = await loadOptions[method].call(context(mock, parameters));
	return list.map(({ name, value }) => [name, value as string]);
}

const form = async (
	mock: MockExtension,
	method: keyof typeof resourceMapping,
	parameters: IDataObject,
) => await resourceMapping[method].call(context(mock, parameters));

const open = (fields: ResourceMapperField[]) =>
	fields.filter(({ removed }) => removed !== true).map(({ displayName }) => displayName);
const byId = (fields: ResourceMapperField[], id: string) => fields.find((one) => one.id === id);
const values = (entries: Array<[string, string]>) => entries.map(([, value]) => value);

test("objects show 1C's title and their name, the useful ones first", T, async (t) => {
	const mock = await start(t);
	const objects = await search(mock, 'searchObjects', { resource: 'record', operation: 'getMany' });
	assert.deepEqual(objects[0], ['Валюты (Catalog_Валюты)', 'Catalog_Валюты']);
	// Switched off in 1C.
	assert.deepEqual(last(objects), [
		'Характеристики номенклатуры (Catalog_ХарактеристикиНоменклатуры)',
		'Catalog_ХарактеристикиНоменклатуры',
	]);
	assert.ok(values(objects).every((set) => !set.includes('Register_') && !set.includes('_Товары')));
	for (const typed of ['заказ', 'КЛИЕНТА зак', 'document_']) {
		assert.deepEqual(values(await search(mock, 'searchObjects', {}, typed)), [ORDER], typed);
	}
	// Print and files need no OData, so they reach objects that are not published.
	const printed = await search(mock, 'searchObjects', { operation: 'print' }, 'счет на оплату');
	assert.deepEqual(values(printed), ['Document_СчетНаОплатуПокупателю']);
	assert.deepEqual(await search(mock, 'searchObjects', {}, 'счет на оплату'), []);
	const registers = await search(mock, 'searchRegisters');
	assert.equal(last(registers)?.[0], 'Очередь (InformationRegister_пр_Очередь_11_0)');
	assert.deepEqual(values(await search(mock, 'searchWritableRegisters')), [
		RATES,
		'InformationRegister_Штрихкоды',
	]);
});

test(
	'without the extension names are split into words, and with it but no OData lists stay',
	T,
	async (t) => {
		const bare = await start(t, { service: 'missing' });
		assert.deepEqual(await search(bare, 'searchObjects', {}, 'заказ'), [
			['Заказ клиента (Document_ЗаказКлиента)', ORDER],
		]);
		// Only the extension knows that this user may not write to the queue.
		const queue = 'InformationRegister_пр_Очередь_11_0';
		assert.ok(values(await search(bare, 'searchWritableRegisters')).includes(queue));
		const mock = await start(t);
		const off = '<html><body>Not Found</body></html>';
		mock.odata.set({ failNext: { status: 404, body: off, times: 10 } });
		const objects = await search(mock, 'searchObjects', { resource: 'file', operation: 'getMany' });
		assert.ok(values(objects).includes(ORDER));
		await assert.rejects(search(mock, 'searchRecords', { object: picked(ORDER) }));
	},
);

test('a long list comes in pages of 100, and a page keeps the filter', T, async (t) => {
	const mock = await start(t);
	for (let i = 0; i < 120; i++) mock.odata.addRow(CLIENTS, { Description: `Firma ${1000 + i}` });
	const page = async (token?: string) =>
		await listSearch.searchRecords.call(context(mock, { object: picked(CLIENTS) }), 'firma', token);
	const first = await page();
	assert.deepEqual([first.results.length, first.paginationToken], [100, '100']);
	const second = await page(first.paginationToken);
	assert.deepEqual([second.results.length, second.paginationToken], [20, undefined]);
	assert.match(second.results[19].name, /^Firma 1119 · /);
});

test('records show what people call them by, and are searched as 1C does', T, async (t) => {
	const mock = await start(t);
	const orders = await search(mock, 'searchRecords', { object: picked(ORDER) });
	assert.deepEqual(orders, [
		['ЗК00-000003 · 2026-11-22 · marked for deletion', IDS.orderMarked],
		['ЗК00-000002 · 2026-11-21', IDS.orderPosted],
		['ЗК00-000001 · 2026-11-20', IDS.orderDraft],
	]);
	const byFiscalCode = await search(
		mock,
		'searchRecords',
		{ object: picked(CLIENTS) },
		'1012600034567',
	);
	assert.deepEqual(byFiscalCode, [['ÎI Popescu Ion · 000000002', IDS.popescu]]);
	// One letter is too little to search by.
	assert.equal((await search(mock, 'searchRecords', { object: picked(CLIENTS) }, 'z')).length, 4);
	assert.deepEqual(await search(mock, 'searchRecords', { object: picked('={{ $json.o }}') }), []);
	const from = { object: picked(ORDER), sourceObject: picked(CLIENTS) };
	const sources = async (startFrom: string) =>
		(await search(mock, 'searchSourceRecords', { ...from, startFrom })).length;
	assert.deepEqual([await sources('record'), await sources('copy')], [4, 3]);
	assert.deepEqual(await search(mock, 'searchSources', { object: picked(ORDER) }), [
		['Заказ клиента (Document_ЗаказКлиента)', ORDER],
		['Контрагенты (Catalog_Контрагенты)', CLIENTS],
	]);
});

test(
	'a filter offers the fields of tables and linked records, a sort rule only those it can use',
	T,
	async (t) => {
		const mock = await start(t);
		const object = { object: picked(ORDER) };
		const filters = await search(mock, 'searchFields', object);
		const value = new Map(filters);
		assert.equal(value.get('Клиент'), 'Контрагент');
		assert.equal(value.get('Товары › Номенклатура'), 'Товары.Номенклатура');
		assert.equal(value.get('Клиент › Фискальный код'), 'Контрагент.КодФискальный');
		// The base document may only be an order, so its fields can be used too.
		assert.equal(value.get('Основание › Клиент'), 'ДокументОснование.Контрагент');
		assert.equal(value.get('Posted'), 'Posted');
		assert.ok(!values(filters).some((name) => /Ref_Key|_Type|_Key$/.test(name)));
		// Switched off in 1C, so the last ones.
		assert.match(last(filters)?.[1] ?? '', /^Склад/);
		assert.deepEqual(values(await search(mock, 'searchFields', object, 'фискальный')), [
			'Контрагент.КодФискальный',
		]);
		const sorts = values(await search(mock, 'searchFields', { ...object, '&direction': 'asc' }));
		assert.ok(sorts.includes('Контрагент.КодФискальный'));
		assert.ok(!sorts.some((name) => name.startsWith('Товары.')));
	},
);

test('a total is filtered by what it is grouped by, and sorted by its amounts', T, async (t) => {
	const mock = await start(t);
	const stock = { register: picked(STOCK), view: '' };
	const filters = values(await search(mock, 'searchRegisterFields', stock));
	assert.deepEqual(filters.slice(0, 2), ['Номенклатура', 'Склад']);
	assert.ok(filters.includes('Номенклатура.Артикул'));
	assert.ok(!filters.includes('ВНаличииBalance'));
	assert.deepEqual(await search(mock, 'searchRegisterFields', { ...stock, '&direction': 'asc' }), [
		['В наличии balance', 'ВНаличииBalance'],
		['Номенклатура', 'Номенклатура'],
		['Склад', 'Склад'],
	]);
	const rows = values(await search(mock, 'searchRegisterFields', { ...stock, view: 'records' }));
	assert.ok(rows.includes('Period') && rows.includes('ВНаличии'));
	const ledger = values(await search(mock, 'searchRegisterFields', { register: picked(LEDGER) }));
	assert.deepEqual(ledger, ['Account']);
	assert.deepEqual(await options(mock, 'getDimensions', stock), [
		['Номенклатура', 'Номенклатура'],
		['Склад', 'Склад'],
	]);
	assert.deepEqual(await options(mock, 'getDimensions', { ...stock, view: 'records' }), []);
	assert.deepEqual(await options(mock, 'getReadableRegisterFields', stock), [
		['В наличии balance', 'ВНаличииBalance'],
		['Номенклатура', 'Номенклатура'],
		['Склад', 'Склад'],
	]);
});

test('the views of a register are those it has, with what Automatic means', T, async (t) => {
	const mock = await start(t);
	const views = async (register: string) =>
		await loadOptions.getRegisterTables.call(context(mock, { register: picked(register) }));
	const stock = await views(STOCK);
	assert.deepEqual(stock[0], { name: 'Automatic', value: '', description: 'Here: Balance' });
	assert.deepEqual(
		stock.map(({ value }) => value),
		['', 'balance', 'turnovers', 'balanceAndTurnovers', 'records'],
	);
	const automatic = async (register: string) => (await views(register))[0].description;
	assert.equal(await automatic('AccumulationRegister_Продажи'), 'Here: Turnovers');
	assert.equal(await automatic(RATES), 'Here: Latest Values');
	assert.equal(await automatic('InformationRegister_Штрихкоды'), 'Here: All Rows');
});

test('reports, their settings and fields, print forms, languages and commands', T, async (t) => {
	const mock = await start(t);
	const reports = await search(mock, 'searchReports');
	assert.deepEqual(reports[0], [
		'Balanță de verificare (ОборотнаяВедомость)',
		'ОборотнаяВедомость',
	]);
	// A report that a partner added has only a key.
	assert.ok(
		reports.some(([name, value]) => name === 'Datorii (partener)' && value === ADDED_REPORT),
	);
	const report = { report: picked('ОстаткиТоваров') };
	assert.deepEqual(values(await search(mock, 'searchReportFields', report)), [
		'Склад',
		'Валюта',
		'Номенклатура.Артикул',
		'Дата',
		'ДатаОплаты',
		'Период',
	]);
	assert.deepEqual(values(await options(mock, 'getReportSettings', report)), [
		'',
		'Основной',
		'ПоСкладам',
	]);
	const object = { object: picked(ORDER) };
	assert.equal((await options(mock, 'getPrintForms', object)).length, 3);
	assert.deepEqual(await options(mock, 'getLanguages', object), [
		['As in 1C', ''],
		['Русский', 'ru'],
		['Română', 'ro'],
	]);
	assert.equal((await options(mock, 'getCommands')).length, 1);
	const all = values(await search(mock, 'searchDescribable'));
	assert.ok(all.includes('Report_ОстаткиТоваров') && all.includes(STOCK) && all.includes(ORDER));
});

test(
	'a list without the extension says what to install, or keeps its first entry',
	T,
	async (t) => {
		const mock = await start(t, { service: 'missing' });
		const report = { report: picked('ОстаткиТоваров') };
		await assert.rejects(search(mock, 'searchReports'), /needs the Polidataverse extension in 1C/);
		await assert.rejects(options(mock, 'getPrintForms', { object: picked(ORDER) }), /extension/);
		assert.deepEqual(values(await options(mock, 'getReportSettings', report)), ['']);
		assert.deepEqual(values(await options(mock, 'getLanguages', { object: picked(ORDER) })), ['']);
		assert.ok(values(await search(mock, 'searchDescribable')).includes(ORDER));
	},
);

test('a list that fails says how to load it for another object', T, async (t) => {
	const mock = await start(t);
	const again =
		/\. If you have just chosen another object or credential, close this node and open it again\.$/;
	const missing = { object: picked('Catalog_Нет'), register: picked('InformationRegister_Нет') };
	for (const method of [
		'getPrintForms',
		'getReadableFields',
		'getTables',
		'getRegisterTables',
		'getDimensions',
	] as const) {
		await assert.rejects(options(mock, method, missing), again, method);
	}
});

test('fields to return, text fields and tables of an object', T, async (t) => {
	const mock = await start(t);
	const object = { object: picked(ORDER) };
	const fields = new Map(await options(mock, 'getReadableFields', object));
	assert.equal(fields.get('Клиент'), 'Контрагент');
	assert.equal(fields.get('Основание'), 'ДокументОснование');
	assert.equal(fields.get('Data version'), 'DataVersion');
	assert.ok(![...fields.values()].includes('Ref_Key'));
	assert.deepEqual(await options(mock, 'getStringFields', object), [
		['Number', 'Number'],
		['Комментарий', 'Комментарий'],
	]);
	assert.deepEqual(await options(mock, 'getTables', object), [
		['All Tables', '*'],
		['Товары', 'Товары'],
	]);
	assert.deepEqual(await options(mock, 'getTables', { object: picked(CLIENTS) }), []);
	assert.deepEqual(await options(mock, 'getReadableFields'), []);
});

test('the product lists follow what the node holds', T, async (t) => {
	const mock = await start(t);
	const warehouses = [
		['All Warehouses', 'all'],
		['Depozitul central Chișinău', IDS.warehouseCentral],
		['Magazinul Bălți', IDS.warehouseBalti],
	];
	assert.deepEqual(await options(mock, 'getWarehouses'), warehouses);
	const plan = { set: STOCK, items: 'Catalog_Номенклатура', kind: 'accounts' };
	const settings = { settings: { value: { stock: JSON.stringify(plan) } } };
	assert.deepEqual(await options(mock, 'getWarehouses', settings), [warehouses[0]]);
	const fields = values(await options(mock, 'getProductFields', settings));
	assert.ok(fields.includes('Артикул') && fields.includes('Description'));
	// A list of values is no text to search in.
	assert.ok(!fields.includes('ВидНоменклатуры'));
});

test('what can be published: three groups, then what OData does not show', T, async (t) => {
	const mock = await start(t);
	assert.deepEqual(await options(mock, 'getUnpublished'), [
		['All Catalogs', '*Catalog'],
		['All Documents', '*Document'],
		['All Registers', '*Register'],
		['Договоры контрагентов (Catalog_ДоговорыКонтрагентов)', 'Catalog_ДоговорыКонтрагентов'],
		[
			'Счет на оплату покупателю (Document_СчетНаОплатуПокупателю)',
			'Document_СчетНаОплатуПокупателю',
		],
	]);
});

test('the form of a record opens with what 1C requires, then the first fields', T, async (t) => {
	const mock = await start(t);
	const create = { operation: 'create', startFrom: 'empty', object: picked(ORDER) };
	const { fields } = await form(mock, 'getRecordColumns', create);
	assert.deepEqual(open(fields), [
		'Дата *',
		'Клиент (name or code) *',
		'Сумма документа',
		'Комментарий',
		'Основание (name or code)',
		'Товары › Номенклатура (name or code)',
		'Товары › Количество',
		'Товары › Цена',
		'Товары › Сумма',
	]);
	const ids = fields.map(({ id }) => id);
	assert.ok(ids.includes('Контрагент') && ids.includes('Товары.Количество'));
	assert.ok(!ids.some((id) => /_Type$|_Key$|DataVersion|Posted|DeletionMark/.test(id)));
	// Switched off in 1C.
	assert.equal(last(ids), 'Склад');
	// n8n checks no column without a type, so a column may hold a list; and 1C itself may fill a field.
	assert.equal(byId(fields, 'Товары.Количество')?.type, undefined);
	assert.ok(fields.every(({ required }) => !required));
	for (const parameters of [
		{ ...create, operation: 'update' },
		{ ...create, startFrom: 'copy' },
		{ ...create, startFrom: 'record' },
	]) {
		assert.deepEqual(open((await form(mock, 'getRecordColumns', parameters)).fields), []);
	}
});

test(
	'the form has contacts, added fields, lists of values and the fields to match on',
	T,
	async (t) => {
		const mock = await start(t);
		const upsert = { operation: 'createOrUpdate', startFrom: 'copy', object: picked(CLIENTS) };
		const { fields } = await form(mock, 'getRecordColumns', upsert);
		assert.equal(open(fields)[0], 'Наименование *');
		assert.equal(byId(fields, `added:${EMAIL}`)?.displayName, 'Contact: Email');
		const days = byId(fields, `added:${CREDIT_DAYS}`);
		assert.deepEqual([days?.displayName, days?.type], ['Added: Credit days (Main)', 'number']);
		const match = fields.filter(({ canBeUsedToMatch }) => canBeUsedToMatch).map(({ id }) => id);
		assert.deepEqual(match.sort(), [
			'Code',
			'Description',
			'sourceId',
			'КодФискальный',
			'НаименованиеПолное',
		]);
		const items = { operation: 'create', object: picked('Catalog_Номенклатура') };
		const kind = byId((await form(mock, 'getRecordColumns', items)).fields, 'ВидНоменклатуры');
		assert.equal(kind?.type, 'options');
		assert.deepEqual(
			kind?.options?.map(({ value }) => value),
			['Товар', 'Услуга', 'Работа'],
		);
	},
);

test('the form of a task leaves out what 1C itself links and sets', T, async (t) => {
	const mock = await start(t);
	const link = { BusinessProcess: 'Edm.String', BusinessProcess_Type: 'Edm.String' };
	const task = { Description: 'Edm.String', Executed: 'Edm.Boolean', ...link };
	mock.odata.set({ failNext: { status: 200, body: edmxWith('Task_Поручение', task) } });
	const create = { operation: 'create', startFrom: 'empty', object: picked('Task_Поручение') };
	const { fields } = await form(mock, 'getRecordColumns', create);
	assert.deepEqual(
		fields.map(({ id }) => id),
		['Description'],
	);
	// They stay in filters.
	mock.odata.set({ failNext: { status: 200, body: edmxWith('Task_Поручение', task) } });
	const filter = await search(mock, 'searchFields', { object: picked('Task_Поручение') });
	assert.deepEqual(values(filter).sort(), ['BusinessProcess', 'Description', 'Executed']);
});

test(
	'the form has no columns of the tables of contacts, added fields and translations',
	T,
	async (t) => {
		const mock = await start(t);
		const rows = 'Collection(StandardODATA.Document_ЗаказКлиента_Товары_RowType)';
		const tables = ['ContactInformation', 'ДополнительныеРеквизиты', 'Представления', 'Товары'];
		const catalog = Object.fromEntries(tables.map((table) => [table, rows]));
		for (const operation of ['create', 'update', 'createOrUpdate']) {
			mock.odata.set({ failNext: { status: 200, body: edmxWith('Catalog_Партнеры', catalog) } });
			const { fields } = await form(mock, 'getRecordColumns', {
				operation,
				object: picked('Catalog_Партнеры'),
			});
			const shown = new Set(fields.map(({ id }) => id.split('.')[0]));
			shown.delete('sourceId');
			assert.deepEqual([...shown], ['Товары'], operation);
		}
	},
);

test('the form of a register row requires its keys', T, async (t) => {
	const mock = await start(t);
	const { fields } = await form(mock, 'getRowColumns', { register: picked(RATES) });
	assert.deepEqual(
		fields.map(({ id, required }) => [id, required]),
		[
			['Period', true],
			['Валюта', true],
			['Курс', false],
			['Кратность', false],
		],
	);
	assert.equal((await form(mock, 'getRowKeys', { register: picked(RATES) })).fields.length, 2);
	const stock = await form(mock, 'getRowColumns', { register: picked(STOCK) });
	assert.deepEqual(stock, {
		fields: [],
		emptyFieldsNotice:
			'This register gets its rows from documents, so it cannot be written to. Create the document that fills it.',
	});
});

test('the notice of a form with fields is true for Map Automatically', T, async (t) => {
	const mock = await start(t);
	for (const [method, parameters] of [
		['getRecordColumns', { operation: 'create', object: picked(ORDER) }],
		['getRecordColumns', { operation: 'createOrUpdate', object: picked(ORDER) }],
		['getRecordColumns', { operation: 'update', object: picked(ORDER) }],
		['getRowColumns', { register: picked(RATES) }],
		['getRowKeys', { register: picked(RATES) }],
	] as Array<[keyof typeof resourceMapping, IDataObject]>) {
		const { fields, emptyFieldsNotice } = await form(mock, method, parameters);
		assert.ok(fields.length > 0);
		assert.equal(
			emptyFieldsNotice,
			'Name the input fields as Map Each Column Manually shows them.',
			method,
		);
	}
	const { emptyFieldsNotice } = await form(mock, 'getRecordColumns', { operation: 'create' });
	assert.equal(emptyFieldsNotice, 'Choose the object first.');
});

test('Found in This 1C fills in what is sure and asks the rest', T, async (t) => {
	const mock = await start(t);
	const { fields } = await form(mock, 'getProductSettings', {});
	assert.deepEqual(
		fields.map(({ id, required, defaultValue }) => [id, required, defaultValue !== undefined]),
		[
			['stock', true, true],
			['prices', true, true],
			['priceType', true, false],
			['currency', true, false],
			['service', true, true],
		],
	);
	const stock = byId(fields, 'stock');
	assert.equal(stock?.options?.[0].name, 'Товары на складах: В наличии');
	assert.deepEqual(JSON.parse(String(stock?.defaultValue)), {
		kind: 'register',
		set: STOCK,
		title: 'Товары на складах: В наличии',
		items: 'Catalog_Номенклатура',
		item: 'Номенклатура',
		quantity: 'ВНаличииBalance',
		minus: [],
		warehouse: 'Склад',
		warehouses: 'Catalog_Склады',
	});
	const none = last(stock?.options);
	assert.deepEqual(
		[none?.name, none?.value],
		['Do Not Show Stock', '{"items":"Catalog_Номенклатура"}'],
	);
	assert.deepEqual(
		byId(fields, 'priceType')?.options?.map(({ name }) => name),
		['Оптовая', 'Розничная'],
	);
	const service = byId(fields, 'service');
	assert.equal(service?.options?.[0].name, 'Вид номенклатуры: Услуга, Работа');
	// Only one price type is no question.
	mock.odata.state.rows.get('Catalog_ВидыЦен')?.splice(1);
	const again = await form(mock, 'getProductSettings', {});
	assert.equal(byId(again.fields, 'priceType')?.defaultValue, IDS.priceRetail);
	// Without prices nothing about them is asked.
	const settings = { value: { prices: none?.value } };
	const free = await form(mock, 'getProductSettings', { settings });
	assert.deepEqual(
		free.fields.map(({ id }) => id),
		['stock', 'prices', 'service'],
	);
});

test('a form that cannot load says so in its place', T, async (t) => {
	const mock = await start(t);
	const failing = { failNext: { status: 500, body: 'broken', times: 20 } };
	for (const [method, parameters] of [
		['getProductSettings', {}],
		['getRecordColumns', { operation: 'create', object: picked(ORDER) }],
		['getRowColumns', { register: picked(RATES) }],
	] as Array<[keyof typeof resourceMapping, IDataObject]>) {
		mock.odata.set(failing);
		const { fields, emptyFieldsNotice } = await form(mock, method, parameters);
		assert.deepEqual(fields, [], method);
		assert.match(String(emptyFieldsNotice), /\. Close this window and open the node again\.$/);
	}
});
