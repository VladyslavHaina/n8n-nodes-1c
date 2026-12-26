import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { after, before, test } from 'node:test';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { OneC } from '../../nodes/OneC/OneC.node';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { nowLocal } from '../../nodes/shared/odata/literals';
import { uuidFromKey } from '../../nodes/shared/uuid';
import { pressTest } from '../helpers/credential-test.cjs';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import {
	createExecuteContext,
	createLoadOptionsContext,
	createPollContext,
} from '../helpers/fake-context.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

// The real 1C: Training version 8.3.27 in the container onec-real, base "trade", the simulator's twin.
// It serves one request at a time and every user has an empty password.
const REAL = process.env.ONEC_REAL_URL;
const skip = REAL === undefined ? 'set ONEC_REAL_URL, for example http://127.0.0.1:18080' : false;
const T = { timeout: 120_000, skip };

const ITEMS = 'Catalog_Номенклатура';
const SIZES = 'Catalog_ХарактеристикиНоменклатуры';
const WAREHOUSES = 'Catalog_Склады';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const SALE_DOCS = 'Document_РеализацияТоваровУслуг';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const SALES = 'AccumulationRegister_Продажи';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const RATES = 'InformationRegister_КурсыВалют';
const BARCODES = 'InformationRegister_Штрихкоды';
const ACCOUNTING = 'AccountingRegister_Хозрасчетный';
const MISSING = '11111111-1111-1111-1111-111111111111';
const TOOL = { nodeType: 'oneCTool' as const };
const AI_TEXT = "={{ $fromAI('text', 'Words from the product name', 'string') }}";
const NEWEST_FIRST = { rules: [{ field: 'Date', direction: 'desc' }] };

// The tests write to the base, so it is rebuilt to its clean state before and after (13 seconds each).
const rebuild = () => {
	execFileSync(path.resolve(__dirname, '../../../test/real-1c/trade/build.sh'), { stdio: 'pipe' });
};
if (REAL !== undefined) {
	before(rebuild);
	after(rebuild);
}

interface Call extends ExecuteContextOptions {
	user?: string;
	password?: string;
	access?: 'read' | 'readWrite';
	style?: 'query' | 'path' | 'pathDoubled';
}

interface Failure {
	message: string;
	description?: string | null;
	httpCode?: string | null;
}

type Row = [field: string, operator: string, value: unknown];

function context(baseUrl: string, call: Call): FakeExecuteContext {
	const { user = 'n8n', password = '', access = 'read', style = 'query', ...options } = call;
	const oneCODataApi = { baseUrl, username: user, password, access, virtualTableParameters: style };
	return createExecuteContext({ credentials: { oneCODataApi }, ...options });
}

const real = (call: Call) => context(`${REAL}${TRADE_BASE}`, call);
const sim = (mock: MockOData, call: Call) =>
	context(`${mock.url}${TRADE_BASE}`, { password: 'secret', ...call });

async function items(fn: FakeExecuteContext): Promise<IDataObject[]> {
	const [output] = await new OneC().execute.call(fn);
	return output.map((item) => item.json);
}

const read = (parameters: IDataObject, call: Call = {}) => items(real({ parameters, ...call }));
const write = (parameters: IDataObject, call: Call = {}) =>
	read(parameters, { access: 'readWrite', ...call });

async function failure(run: Promise<unknown>): Promise<Failure> {
	const fail = () => assert.fail('the node did not fail');
	return (await run.then(fail, (error: unknown) => error)) as Failure;
}

async function startSim(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

const record = (operation: string, entitySet: string, extra: IDataObject = {}) => {
	return { resource: 'record', operation, entitySet, ...extra };
};
const register = (operation: string, name: string, extra: IDataObject = {}) => {
	return { resource: 'register', operation, register: name, ...extra };
};
const product = (searchText: string, extra: IDataObject = {}) => {
	const check = { resource: 'product', operation: 'checkAvailability', searchText };
	return { ...check, priceType: IDS.priceRetail, ...extra };
};
const service = (method: string, servicePath: string, extra: IDataObject = {}) => {
	return { resource: 'httpService', operation: 'call', method, path: servicePath, ...extra };
};
/** Rows for Filters and for Conditions. */
const where = (...rows: Row[]) => ({
	conditions: rows.map(([field, operator, value]) => ({ field, operator, value })),
});

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable);
	if (value === null || typeof value !== 'object') return value;
	const entries = Object.entries(value).filter(([key]) => key !== 'DataVersion' && key !== 'asOf');
	entries.sort(([a], [b]) => (a < b ? -1 : 1));
	return Object.fromEntries(entries.map(([key, item]) => [key, stable(item)]));
}

/** Real 1C sends rows and properties in an order of its own, so rows are compared as a sorted list. */
const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(stable(row))).sort();

const rowsOf = (document: IDataObject) => document['Товары'] as IDataObject[];

function orderData(extra: IDataObject = {}): IDataObject {
	return {
		Date: '2026-11-25T10:00:00',
		Контрагент_Key: IDS.alfaTrade,
		Склад_Key: IDS.warehouseCentral,
		СуммаДокумента: 2598,
		Комментарий: 'Din formular. Livrare joi — «срочно»',
		Товары: [{ Номенклатура_Key: IDS.adidas, Количество: 2, Цена: 1299, Сумма: 2598 }],
		...extra,
	};
}

async function newOrder(key: string, extra: IDataObject = {}): Promise<IDataObject> {
	const create = { idempotencyKey: `trade-test:${key}`, data: orderData(extra) };
	const [order] = await write(record('create', ORDERS, create));
	return order;
}

/** An order for more LG televisions than the one in stock. */
const fiveTvs = (key: string) => {
	const row = { Номенклатура_Key: IDS.lgTv, Количество: 5, Цена: 5999, Сумма: 29995 };
	return newOrder(key, { Товары: [row] });
};

/** A sale of LG televisions from the central warehouse, not posted. */
async function newSale(key: string, time: string, quantity: number): Promise<IDataObject> {
	const row = { Номенклатура_Key: IDS.lgTv, Контрагент_Key: IDS.alfaTrade, Количество: quantity };
	const data = { Date: `2026-11-25T${time}`, Склад_Key: IDS.warehouseCentral, Товары: [row] };
	const create = { idempotencyKey: `trade-test:${key}`, data };
	const [sale] = await write(record('create', SALE_DOCS, create));
	return sale;
}

async function poll(staticData: IDataObject, parameters: IDataObject = {}): Promise<IDataObject[]> {
	const oneCODataApi = { baseUrl: `${REAL}${TRADE_BASE}`, username: 'n8n', password: '' };
	const fn = createPollContext({
		credentials: { oneCODataApi },
		parameters: { documentType: ORDERS, event: 'newOrChanged', lookBackHours: 24, ...parameters },
		staticData,
	});
	const output = await new OneCTrigger().poll.call(fn);
	return output === null ? [] : output[0].map((item) => item.json);
}

const credentialTest = (username: string, password = '') => {
	return pressTest({ baseUrl: `${REAL}${TRADE_BASE}`, username, password });
};

// ---- Credential and metadata ----

test('the credential test finds the published objects for each of the four users', T, async () => {
	for (const user of ['n8n', 'Интеграция', 'reader', 'limited']) {
		const { status, text } = await credentialTest(user);
		assert.equal(status, 200, user);
		assert.equal((JSON.parse(text) as { value: unknown[] }).value.length, 30, user);
	}
});

test('the Training version: an unknown user is 401, any password is 400', T, async () => {
	const unknown = await credentialTest('nobody');
	assert.equal(unknown.status, 401);
	assert.match(unknown.shown, /^1C rejected the user name or password\./);
	const refused = await credentialTest('n8n', 'wrong');
	assert.equal(refused.status, 400);
	assert.match(refused.text, /^\{"#exception":.*допустимы только пустые пароли/s);
	assert.match(
		refused.shown,
		/The Training version of 1C answers so when the password is not empty/,
	);
});

test('Test on an address with no OData service says so', T, async () => {
	const shown = async (baseUrl: string) => {
		return (await pressTest({ baseUrl, username: 'n8n', password: '' })).shown;
	};
	// Apache's own 404 page for no publication; 1C's bare 404 for an address inside one that it does not serve.
	assert.match(await shown(`${REAL}/shop`), /^No OData service at this address\./);
	assert.match(await shown(`${REAL}${TRADE_BASE}/x`), /^No OData service at this address\./);
});

test('an address with one part too many is "no OData service", told at once', T, async () => {
	// The web client shows such an address, with its language part. 1C answers 404 in the body of an exception.
	const fn = context(`${REAL}${TRADE_BASE}/ru_RU`, { parameters: record('getMany', WAREHOUSES) });
	const error = await failure(items(fn));
	assert.match(error.message, /OData is off.*check that the address ends with the name/);
	assert.match(String(error.description), /^HTTP: Not found /);
	assert.equal(fn.requests.length, 1);
});

test('Metadata > List Objects and Describe Object read the real $metadata', T, async () => {
	const sets = await read({ resource: 'metadata', operation: 'listEntitySets', kinds: [] });
	assert.equal(sets.length, 30);
	const section = sets.find((set) => set.name === `${ORDERS}_Товары`);
	assert.deepEqual([section?.kind, section?.isTabularSection], ['document', true]);
	const describe = async (entitySet: string) => {
		const parameters = { resource: 'metadata', operation: 'describeEntitySet', entitySet };
		const [described] = await read(parameters);
		const names = (list: unknown) => (list as IDataObject[]).map((entry) => entry.name).sort();
		const { keys, compositeFields, functions, tabularSections } = described;
		return { keys, compositeFields, functions: names(functions), sections: names(tabularSections) };
	};
	assert.deepEqual(await describe(ORDERS), {
		keys: ['Ref_Key'],
		compositeFields: ['ДокументОснование'],
		functions: ['Post', 'Unpost'],
		sections: ['Товары'],
	});
	const tables = ['Balance', 'BalanceAndTurnovers', 'Turnovers'];
	assert.deepEqual((await describe(STOCK)).functions, tables);
	const accounting = (await describe(ACCOUNTING)).functions;
	assert.deepEqual(
		tables.filter((table) => accounting.includes(table)),
		tables,
	);
});

// ---- Record: reads, on the clean base ----

test('Record > Get returns a catalog item, a folder and a document with its rows', T, async () => {
	const fields = ['Code', 'Description', 'Артикул', 'Parent_Key'];
	const [item] = await read(record('get', ITEMS, { key: IDS.samsung, fields }));
	assert.deepEqual(item, {
		Ref_Key: IDS.samsung,
		Code: '000000011',
		Description: 'Смартфон Samsung Galaxy A15',
		Артикул: 'SM-A155F',
		Parent_Key: IDS.folderPhones,
	});
	// A folder has no value at all in the fields that only items have.
	const [folder] = await read(record('get', ITEMS, { key: IDS.folderPhones, fields }));
	assert.deepEqual([folder['Артикул'], folder.Parent_Key], [null, null]);
	const withRows = { key: IDS.orderPosted, tabularSections: ['Товары'] };
	const [order] = await read(record('get', ORDERS, withRows));
	assert.deepEqual(
		[order.Number, order.Posted, order['ДокументОснование'], order['ДокументОснование_Type']],
		['ЗК00-000002', true, IDS.orderDraft, 'StandardODATA.Document_ЗаказКлиента'],
	);
	const [row, ...rest] = rowsOf(order);
	assert.deepEqual(rest, []);
	assert.deepEqual(
		[row.LineNumber, row['Номенклатура_Key'], row['Количество'], row['Сумма']],
		[1, IDS.bosch, 1, 7499],
	);
});

test("Record > Get gives each row its document's Ref_Key", T, async () => {
	const one = { tabularSections: ['Товары'], filters: where(['Number', 'eq', 'ЗК00-000001']) };
	const [listed] = await read(record('getMany', ORDERS, one));
	assert.equal(rowsOf(listed)[0].Ref_Key, IDS.orderDraft);
	const [single] = await read(record('get', ORDERS, { key: IDS.orderDraft, ...one }));
	assert.equal(rowsOf(single)[0].Ref_Key, IDS.orderDraft);
});

test("a key that is not in 1C is NOT_FOUND, with 1C's code 9", T, async () => {
	const error = await failure(read(record('get', ITEMS, { key: MISSING })));
	assert.equal(error.message, MESSAGES.NOT_FOUND);
	assert.equal(error.description, '1C error code 9: Экземпляр сущности не найден');
});

test('Record > Get Many: every filter operator on catalog items and on documents', T, async () => {
	// Each case: field, operator, value, then the last two digits of each Code or Number found.
	const cases: Array<[string, ...Row, string]> = [
		[ITEMS, 'Description', 'eq', "Geacă O'Neill Hybrid", '17'],
		// A folder has no article at all, so "not equal" leaves the three folders out.
		[ITEMS, 'Артикул', 'ne', 'TS-100', '11 12 13 14 15 16 17 18 21'],
		[ITEMS, 'Code', 'gt', '000000018', '20 21'],
		[ITEMS, 'Code', 'ge', '000000018', '18 20 21'],
		[ITEMS, 'Code', 'lt', '000000003', '01 02'],
		[ITEMS, 'Code', 'le', '000000003', '01 02 03'],
		[ITEMS, 'Description', 'contains', 'samsung', '11'],
		[ITEMS, 'Description', 'startsWith', 'смартфон', '11 12'],
		[ITEMS, 'IsFolder', 'eq', true, '01 02 03'],
		[ITEMS, 'Parent', 'eq', IDS.folderPhones, '11 12'],
		[ITEMS, 'Parent_Key', 'eq', '', '01 02 03 21'],
		[ITEMS, 'ВидНоменклатуры', 'eq', 'Услуга', '21'],
		[ORDERS, 'Date', 'ge', '2026-11-21', '02 03'],
		[ORDERS, 'Date', 'gt', '2026-11-21T14:30:00', '03'],
		[ORDERS, 'Date', 'lt', '2026-11-21T14:30', '01'],
		[ORDERS, 'Date', 'le', '2026-11-21T14:30:00', '01 02'],
		[ORDERS, 'Posted', 'eq', true, '02'],
		[ORDERS, 'СуммаДокумента', 'gt', 6000, '02'],
		[ORDERS, 'СуммаДокумента', 'le', '5998', '01 03'],
		[ORDERS, 'СуммаДокумента', 'ne', 7499, '01 03'],
		[ORDERS, 'Контрагент_Key', 'eq', IDS.alfaTrade, '01'],
		// Комментарий is a text of unlimited length: Contains and Starts With work on it.
		[ORDERS, 'Комментарий', 'contains', 'site', '01'],
		[ORDERS, 'Комментарий', 'startsWith', 'Comanda', '01'],
	];
	for (const [set, field, operator, value, expected] of cases) {
		const name = set === ITEMS ? 'Code' : 'Number';
		const filters = where([field, operator, value]);
		const parameters = { fields: [name], filters, includeDeleted: set === ORDERS };
		const rows = await read(record('getMany', set, parameters));
		const found = rows.map((row) => String(row[name]).slice(-2)).sort();
		assert.equal(found.join(' '), expected, `${field} ${operator} ${String(value)}`);
	}
});

test('Record > Get Many: fields, limit, sort, OR, raw filter, rows, marked', T, async () => {
	const many = (set: string, extra: IDataObject) => read(record('getMany', set, extra));
	const [first] = await many(ITEMS, { fields: ['Code'], limit: 1 });
	assert.deepEqual(Object.keys(first).sort(), ['Code', 'Ref_Key']);
	// Without a Sort, 1C orders a catalog by name with its folders first, not by key.
	const names = await many(ITEMS, { fields: ['Description'], limit: 4 });
	assert.deepEqual(
		names.map((row) => row.Description),
		['Electrocasnice', 'Îmbrăcăminte și încălțăminte', 'Телефоны', "Geacă O'Neill Hybrid"],
	);
	assert.equal((await many(ITEMS, { returnAll: true })).length, 13);
	assert.equal((await many(ITEMS, { returnAll: true, includeDeleted: true })).length, 14);
	const numbers = async (extra: IDataObject) => {
		const rows = await many(ORDERS, { fields: ['Number'], ...extra });
		return rows.map((row) => String(row.Number).slice(-1)).join(' ');
	};
	assert.equal(await numbers({ orderBy: NEWEST_FIRST }), '2 1');
	const either = where(['Number', 'eq', 'ЗК00-000001'], ['Number', 'eq', 'ЗК00-000003']);
	assert.equal(await numbers({ filters: either, combine: 'or', includeDeleted: true }), '1 3');
	const rawFilter = "year(Date) eq 2026 and Контрагент/Description eq 'Alfa-Trade SRL'";
	assert.equal(await numbers({ rawFilter }), '1');
	const withRows = await many(ORDERS, { tabularSections: ['Товары'] });
	assert.equal(withRows.map((order) => rowsOf(order).length).join(' '), '1 1');
});

test('Record > Search matches ş and ș, ignores case, skips folders', T, async () => {
	const search = async (searchText: string, extra: IDataObject = {}) => {
		const parameters = { searchText, fields: ['Description'], ...extra };
		const rows = await read(record('search', ITEMS, parameters));
		return rows.map((row) => row.Description).sort();
	};
	const both = ['Maşină de cusut Singer Tradition', 'Mașină de spălat Bosch Serie 4'];
	assert.deepEqual(await search('masina'), both);
	assert.deepEqual(await search('MAŞINĂ'), both);
	assert.deepEqual(await search('masina', { ignoreDiacritics: false }), []);
	assert.deepEqual(await search('mașină', { ignoreDiacritics: false }), [both[1]]);
	assert.equal((await search('СМАРТФОН', { ignoreDiacritics: false })).length, 2);
	assert.deepEqual(await search("o'neill hybrid"), ["Geacă O'Neill Hybrid"]);
	const byArticle = await search('sm-a155f', { searchFields: ['Description', 'Артикул'] });
	assert.deepEqual(byArticle, ['Смартфон Samsung Galaxy A15']);
	assert.deepEqual(await search('телефоны'), []);
	assert.deepEqual(await search('телефоны', { includeFolders: true }), ['Телефоны']);
	assert.deepEqual(await search('tefal'), []);
	assert.deepEqual(await search('tefal', { includeDeleted: true }), ['Чайник электрический Tefal']);
	// % and _ are searched as themselves and never act as wildcards.
	assert.deepEqual(await search('sam%ng'), []);
	assert.deepEqual(await search('sam_ung'), []);
});

test('Record > Search finds text in a field of unlimited length', T, async () => {
	const parameters = { searchText: 'site 1042', searchFields: ['Комментарий'], fields: ['Number'] };
	const rows = await read(record('search', ORDERS, parameters));
	assert.deepEqual(rows, [{ Ref_Key: IDS.orderDraft, Number: 'ЗК00-000001' }]);
});

test('a read that 1C cannot run is a query error that says why, not a refusal', T, async () => {
	// Equals cannot be used on a text of unlimited length: 1C answers 500 with code -1.
	const filters = where(['Комментарий', 'eq', 'Comanda de pe site nr. 1042']);
	const parameters = record('getMany', ORDERS, { fields: ['Number'], filters });
	const error = await failure(read(parameters));
	assert.match(
		error.message,
		/^1C cannot compare this field that way\. .* use Contains or Starts With\./,
	);
	assert.match(
		String(error.description),
		/^1C error code -1: .*Нельзя сравнивать поля неограниченной длины/,
	);
	assert.deepEqual(await read(parameters, TOOL), [{ error: 'BAD_QUERY', message: error.message }]);
	const sorted = {
		fields: ['Number'],
		orderBy: { rules: [{ field: 'Комментарий', direction: 'asc' }] },
	};
	const unsortable = await failure(read(record('getMany', ORDERS, sorted)));
	assert.match(unsortable.message, /^1C cannot sort by this field/);
});

test('an unknown object or field is refused from the metadata, a raw filter by 1C', T, async () => {
	const object = real({ parameters: record('getMany', 'Catalog_Нет') });
	const noObject = /^The entity set Catalog_Нет is not in the 1C metadata\./;
	assert.match((await failure(items(object))).message, noObject);
	const field = real({ parameters: record('getMany', ORDERS, { fields: ['Нет'] }) });
	const noField = /^Document_ЗаказКлиента has no field or tabular section Нет in the 1C metadata\./;
	assert.match((await failure(items(field))).message, noField);
	const requests = [...object.requests, ...field.requests];
	assert.ok(requests.every((request) => request.url.endsWith('$metadata')));
	const raw = await failure(read(record('getMany', ORDERS, { rawFilter: 'Нет eq 1' })));
	assert.equal(raw.message, MESSAGES.NAME_NOT_FOUND);
	assert.equal(raw.description, '1C error code 6: Сегмент пути Нет не найден!');
});

test('as an AI tool, Search, Get Many and Get return only the chosen fields', T, async () => {
	const fields = ['Code', 'Description', 'Артикул'];
	const search = record('search', ITEMS, { searchText: 'masina', fields, limit: 10 });
	const rawParameters = { ...search, searchText: AI_TEXT };
	const found = await read(search, { ...TOOL, rawParameters });
	assert.equal(found.length, 2);
	assert.deepEqual(Object.keys(found[0]).sort(), ['Code', 'Description', 'Ref_Key', 'Артикул']);
	assert.equal((await read({ ...search, searchText: 'lg' }, TOOL))[0].error, 'INVALID_INPUT');
	const nothing = { found: 0, message: 'Nothing in 1C matches the request.' };
	assert.deepEqual(await read({ ...search, searchText: 'zzzzz' }, TOOL), [nothing]);
	const orders = record('getMany', ORDERS, {
		filters: where(['Date', 'ge', '2026-11-01']),
		orderBy: NEWEST_FIRST,
		fields: ['Number', 'Posted', 'СуммаДокумента'],
		limit: 50,
	});
	assert.deepEqual(await read(orders, TOOL), [
		{ Ref_Key: IDS.orderPosted, Number: 'ЗК00-000002', Posted: true, СуммаДокумента: 7499 },
		{ Ref_Key: IDS.orderDraft, Number: 'ЗК00-000001', Posted: false, СуммаДокумента: 5998 },
	]);
	// With no Fields a tool gets the short set, never DataVersion.
	assert.deepEqual(await read(record('get', ORDERS, { key: IDS.orderDraft }), TOOL), [
		{ Ref_Key: IDS.orderDraft, Number: 'ЗК00-000001', Date: '2026-11-20T10:15:00', Posted: false },
	]);
	const refused = { error: 'TOOL_REFUSED', message: MESSAGES.TOOL_REFUSED };
	for (const parameters of [
		record('create', WAREHOUSES, { idempotencyKey: 'trade-test:tool', data: {} }),
		{ resource: 'metadata', operation: 'listEntitySets' },
		service('GET', 'test/echo'),
	]) {
		assert.deepEqual(await read(parameters, { ...TOOL, access: 'readWrite' }), [refused]);
	}
});

test('as an AI tool, a field named for a fiscal code is refused', T, async () => {
	const parameters = record('getMany', CLIENTS, { fields: ['Description', 'КодФискальный'] });
	assert.equal((await read(parameters, TOOL))[0].error, 'TOOL_REFUSED');
});

// ---- Registers ----

test('Register > Get Records: accumulation, information and accounting records', T, async () => {
	const records = (name: string, extra: IDataObject = {}) => {
		return read(register('getRecords', name, extra));
	};
	const expense = await records(STOCK, {
		filters: where(['Номенклатура_Key', 'eq', IDS.samsung], ['RecordType', 'eq', 'Expense']),
		fields: ['Period', 'ВНаличии', 'Recorder', 'Recorder_Type'],
	});
	assert.deepEqual(expense, [
		{
			Period: '2026-11-10T12:00:00',
			ВНаличии: 3,
			Recorder: IDS.saleDoc,
			Recorder_Type: 'StandardODATA.Document_РеализацияТоваровУслуг',
		},
	]);
	assert.equal((await records(STOCK, { returnAll: true })).length, 12);
	const orderBy = { rules: [{ field: 'ВНаличии', direction: 'desc' }] };
	const largest = await records(STOCK, { orderBy, limit: 2, fields: ['ВНаличии'] });
	assert.deepEqual(largest, [{ ВНаличии: 20 }, { ВНаличии: 16 }]);
	const barcode = (value: string) => {
		return records(BARCODES, { filters: where(['Штрихкод', 'eq', value]) });
	};
	const samsung = { Штрихкод: '4840000000017', Номенклатура_Key: IDS.samsung };
	assert.deepEqual(await barcode('4840000000017'), [samsung]);
	// A quote in the value stays inside the value.
	assert.deepEqual(await barcode("4840000000017' or Штрихкод ne '"), []);
	const entries = await records(ACCOUNTING, {
		rawFilter: `AccountDr_Key eq guid'${IDS.accounts['216']}'`,
		fields: ['LineNumber', 'Сумма', 'КоличествоDr'],
	});
	assert.deepEqual(entries, [
		{ LineNumber: 1, Сумма: 37500, КоличествоDr: 15 },
		{ LineNumber: 4, Сумма: 22000, КоличествоDr: 4 },
		{ LineNumber: 6, Сумма: 4500, КоличествоDr: 1 },
	]);
});

test('Register > Get Latest and First Values apply Period and conditions', T, async () => {
	const retail = where(['ВидЦены_Key', 'eq', IDS.priceRetail]);
	const all = register('sliceLast', PRICES, { fields: ['Цена'], conditions: retail });
	assert.equal((await read({ ...all, returnAll: true })).length, 12);
	const cut = await read({ ...all, limit: 2 });
	assert.deepEqual([cut.length, cut[1].truncated], [2, true]);
	const conditions = where(['Номенклатура', 'eq', IDS.samsung], ['ВидЦены', 'eq', IDS.priceRetail]);
	const price = (operation: string, period = '') => {
		return read(register(operation, PRICES, { period, fields: ['Period', 'Цена'], conditions }));
	};
	const old = [{ Period: '2026-09-01T00:00:00', Цена: 3199 }];
	const current = [{ Period: '2026-11-01T00:00:00', Цена: 2999 }];
	assert.deepEqual(await price('sliceLast'), current);
	assert.deepEqual(await price('sliceLast', '2026-10-31'), old);
	assert.deepEqual(await price('sliceFirst'), old);
	assert.deepEqual(await price('sliceFirst', '2026-10-01'), current);
	const rates = register('sliceLast', RATES, { period: '2026-11-10T00:00:00', fields: ['Курс'] });
	assert.deepEqual(sorted(await read(rates)), sorted([{ Курс: 17.8 }, { Курс: 19.35 }]));
});

test('Get Latest Values: a register without periods has none', T, async () => {
	const error = await failure(read(register('sliceLast', BARCODES)));
	assert.match(error.message, /has no SliceLast table/);
});

test('Register > Get Balance: dimensions, the Period to the second, no zero rows', T, async () => {
	const balance = (extra: IDataObject = {}) => read(register('balance', STOCK, extra));
	assert.equal((await balance()).length, 9);
	const byWarehouse = [
		{ Склад_Key: IDS.warehouseCentral, ВНаличииBalance: 60 },
		{ Склад_Key: IDS.warehouseBalti, ВНаличииBalance: 11 },
	];
	assert.deepEqual(sorted(await balance({ dimensions: ['Склад'] })), sorted(byWarehouse));
	const of = async (item: string, period = '') => {
		const conditions = where(['Номенклатура_Key', 'eq', item]);
		const rows = await balance({ period, dimensions: ['Номенклатура'], conditions });
		return rows.map((row) => row['ВНаличииBalance']);
	};
	assert.deepEqual(await of(IDS.samsung), [15]);
	// The sale of 12:00:00 is not yet in the balance at 12:00:00; a date alone means the end of that day.
	assert.deepEqual(await of(IDS.samsung, '2026-11-10T12:00:00'), [18]);
	assert.deepEqual(await of(IDS.samsung, '2026-11-10'), [15]);
	assert.deepEqual(await of(IDS.samsung, '2026-09-30'), []);
	assert.deepEqual(await of(IDS.xiaomi), []);
	const cut = await balance({ dimensions: ['Номенклатура'], limit: 2 });
	assert.deepEqual([cut.length, cut[1].truncated], [2, true]);
});

test('Register > Get Turnovers and Get Balance and Turnovers', T, async () => {
	const turnovers = (startPeriod: string, endPeriod: string) => {
		const period = { startPeriod, endPeriod, dimensions: ['Номенклатура'] };
		return read(register('turnovers', SALES, period));
	};
	const november = [
		{ Номенклатура_Key: IDS.samsung, КоличествоTurnover: 3, СуммаTurnover: 8997 },
		{ Номенклатура_Key: IDS.xiaomi, КоличествоTurnover: 5, СуммаTurnover: 9495 },
	];
	assert.deepEqual(sorted(await turnovers('2026-11-01', '2026-11-30')), sorted(november));
	// The period ends on the 9th at 23:59:59, so the sale of the 10th at 12:00 is outside it.
	assert.deepEqual(await turnovers('2026-10-15', '2026-11-09'), [
		{ Номенклатура_Key: IDS.bosch, КоличествоTurnover: 1, СуммаTurnover: 7499 },
	]);
	assert.deepEqual(await turnovers('2025-01-01', '2025-01-31'), []);
	const xiaomi = {
		startPeriod: '2026-11-01',
		endPeriod: '2026-11-30',
		dimensions: ['Номенклатура'],
		conditions: where(['Номенклатура_Key', 'eq', IDS.xiaomi]),
	};
	assert.deepEqual(await read(register('balanceAndTurnovers', STOCK, xiaomi)), [
		{
			Номенклатура_Key: IDS.xiaomi,
			ВНаличииOpeningBalance: 5,
			ВНаличииReceipt: 0,
			ВНаличииExpense: 5,
			ВНаличииTurnover: -5,
			ВНаличииClosingBalance: 0,
		},
	]);
});

test('Register > the accounting register: account codes, subaccounts, turnovers', T, async () => {
	// Each row: the item or client in ExtDimension1 and one quantity or amount.
	const totals = async (operation: string, accountCodes: string, field: string) => {
		const year =
			operation === 'balance' ? {} : { startPeriod: '2026-01-01', endPeriod: '2026-12-31' };
		const parameters = { accountCodes, fields: ['ExtDimension1', field], ...year };
		const rows = await read(register(operation, ACCOUNTING, parameters));
		return rows.map((row) => `${String(row.ExtDimension1)} ${String(row[field])}`).sort();
	};
	const { samsung, bosch, singer, lgTv, alfaTrade } = IDS;
	assert.deepEqual(await totals('balance', '216', 'КоличествоBalanceDr'), [
		`${samsung} 12`,
		`${bosch} 4`,
		`${lgTv} 1`,
	]);
	// Account 217 holds nothing itself; its subaccount 2171 does.
	const shipped = await totals('balance', '217', 'КоличествоBalanceDr');
	assert.deepEqual(shipped, [`${samsung} 3`, `${singer} 2`]);
	assert.deepEqual(await totals('turnovers', '216', 'КоличествоTurnoverDr'), [
		`${samsung} 15`,
		`${bosch} 4`,
		`${lgTv} 1`,
	]);
	const debt = await totals('balanceAndTurnovers', '221', 'СуммаClosingBalance');
	assert.deepEqual(debt, [`${alfaTrade} 5998`]);
	const none = await failure(totals('balance', '999', 'КоличествоBalanceDr'));
	assert.equal(none.message, 'No account in ChartOfAccounts_Хозрасчетный has the code 999.');
});

test('the Dimensions list of accounting turnovers is empty', T, async () => {
	const oneCODataApi = { baseUrl: `${REAL}${TRADE_BASE}`, username: 'n8n', password: '' };
	const rawParameters = { register: ACCOUNTING, operation: 'turnovers' };
	const fn = createLoadOptionsContext({ credentials: { oneCODataApi }, rawParameters });
	// This register has accounts and their analytics, and no dimension of its own.
	assert.deepEqual(await loadOptions.getDimensions.call(fn), []);
});

test('as an AI tool, a register read needs Fields and returns only them', T, async () => {
	const balance = register('balance', STOCK, { dimensions: ['Номенклатура'], limit: 2 });
	const needsFields = { error: 'INVALID_INPUT', message: 'Choose the fields the AI may see.' };
	assert.deepEqual(await read(balance, TOOL), [needsFields]);
	const rows = await read({ ...balance, fields: ['ВНаличииBalance'], returnAll: true }, TOOL);
	assert.deepEqual(Object.keys(rows[0]).sort(), ['ВНаличииBalance', 'Номенклатура_Key']);
	assert.deepEqual([rows.length, rows[1].truncated], [2, true]);
	const records = register('getRecords', STOCK, { fields: ['ВНаличии'], limit: 2 });
	assert.deepEqual(
		(await read(records, TOOL)).map((row) => row.truncated),
		[undefined, true],
	);
	const conditions = where(
		['Номенклатура_Key', 'eq', IDS.samsung],
		['ВидЦены_Key', 'eq', IDS.priceRetail],
	);
	const price = register('sliceLast', PRICES, { fields: ['Цена'], conditions });
	assert.deepEqual(await read(price, TOOL), [{ Цена: 2999 }]);
});

// ---- Product ----

async function check(searchText: string, extra: IDataObject = {}, call: Call = {}) {
	const [result] = await read(product(searchText, extra), call);
	return result.items as IDataObject[];
}

const TV = {
	id: IDS.lgTv,
	name: 'Телевизор LG 43UR78006LK',
	code: '000000018',
	article: '43UR78006LK',
	available: true,
	price: 5999,
	currency: 'MDL',
	pricesIncludeVat: true,
};

test('Product > Check Availability: accumulation stock in each display', T, async () => {
	assert.deepEqual(await check('телевизор'), [{ ...TV, stock: 'in stock' }]);
	const quantity = async (text: string, extra: IDataObject = {}) => {
		return (await check(text, { stockDisplay: 'exact', ...extra }))[0].quantity;
	};
	assert.equal(await quantity('samsung'), 15);
	assert.equal(await quantity('samsung', { warehouses: [IDS.warehouseCentral] }), 12);
	assert.equal(await quantity('samsung', { warehouses: [IDS.warehouseBalti] }), 3);
	assert.equal(await quantity('xiaomi'), 0);
	// Four long words and three search fields fit Apache's request line.
	assert.equal(await quantity('încălțăminte sport adidas runfalcon'), 20);
	const band = async (text: string) => {
		return (await check(text, { stockDisplay: 'bands', lowStockThreshold: 3 }))[0].stock;
	};
	assert.deepEqual(
		[await band('samsung'), await band('телевизор'), await band('xiaomi')],
		['in stock', 'low', 'out of stock'],
	);
});

test('Product > Check Availability: price types, a price per size, a service', T, async () => {
	assert.equal((await check('samsung', { priceType: IDS.priceWholesale }))[0].price, 2700);
	assert.equal((await check('bosch', { priceType: IDS.priceWholesale }))[0].price, null);
	const [shirt] = await check('tricou');
	assert.deepEqual([shirt.price, shirt.priceVaries], [null, true]);
	const [delivery] = await check('livrare', { stockItemTypeField: 'ВидНоменклатуры' });
	assert.deepEqual([delivery.available, delivery.stock, delivery.price], [null, 'not tracked', 50]);
	// An item marked for deletion is not found, by name or by code.
	assert.deepEqual(await check('tefal'), []);
	assert.deepEqual(await check('000000019'), []);
	assert.equal((await check('000000018'))[0].article, '43UR78006LK');
	assert.equal((await check('WAN28263BY'))[0].code, '000000013');
});

test('the product check warns when its Item Type Field is not in the catalog', T, async () => {
	// The default field is ТипНоменклатуры and this catalog has ВидНоменклатуры: the delivery looks sold out.
	const [byDefault] = await read(product('livrare'));
	const [delivery] = byDefault.items as IDataObject[];
	assert.deepEqual([delivery.available, delivery.stock], [false, 'out of stock']);
	assert.match(
		String(byDefault._warnings),
		/^Item Type Field: Catalog_Номенклатура has no field Тип/,
	);
	const [byType] = await read(product('livrare', { stockItemTypeField: 'ВидНоменклатуры' }));
	assert.equal(byType._warnings, undefined);
});

test('Product > Check Availability: stock from the accounting register', T, async () => {
	const quantity = async (text: string, stockAccounts: string) => {
		const settings = { stockSource: 'accounting', stockAccounts, stockDisplay: 'exact' };
		return (await check(text, settings))[0].quantity;
	};
	assert.equal(await quantity('samsung', '216, 217'), 15);
	assert.equal(await quantity('samsung', '216'), 12);
	assert.equal(await quantity('samsung', '211, 216, 217'), 15);
	assert.equal(await quantity('телевизор', '216, 217'), 1);
	assert.equal(await quantity('xiaomi', '216, 217'), 0);
});

test('the three virtual-table parameter styles give the same stock and price', T, async () => {
	const accounting = { stockSource: 'accounting', stockAccounts: '216, 217' };
	for (const style of ['query', 'path', 'pathDoubled'] as const) {
		for (const source of [{}, accounting]) {
			const [item] = await check('samsung', { stockDisplay: 'exact', ...source }, { style });
			assert.deepEqual([item.quantity, item.price], [15, 2999], style);
		}
	}
});

test('as an AI tool, the product check gives a stock band and no quantity', T, async () => {
	const settings = {
		stockItemTypeField: 'ВидНоменклатуры',
		stockDisplay: 'bands',
		lowStockThreshold: 3,
	};
	const tool = { ...TOOL, rawParameters: product(AI_TEXT, settings) };
	assert.deepEqual(await check('телевизор LG', settings, tool), [{ ...TV, stock: 'low' }]);
	assert.equal((await read(product('lg', settings), tool))[0].error, 'INVALID_INPUT');
});

test('a tool search too long for Apache asks for fewer words', T, async () => {
	// Four words of 24 letters that all have diacritic forms make a request line of 9 KB; Apache takes 8190 bytes.
	const long = ['s', 't', 'a', 'i'].map((letter) => letter.repeat(24)).join(' ');
	const [answer] = await read(product(long), TOOL);
	assert.equal(answer.message, 'The search is too long. Search again with fewer words.');
});

// ---- HTTP Service ----

test('HTTP Service > Call sends and returns Romanian and Russian text unchanged', T, async () => {
	const text = 'Șurub și «пример» — Ştefan';
	const queryParameters = { parameters: [{ name: 'q', value: text }] };
	const [get] = await write(service('GET', 'test/echo', { queryParameters }));
	const echo = { method: 'GET', path: '/trade/hs/test/echo', query: { q: text }, body: null };
	assert.deepEqual(get, echo);
	const body = JSON.stringify({ t: text, n: 1.5 });
	const [post] = await write(service('POST', 'test/echo', { body }));
	assert.deepEqual(post.body, { t: text, n: 1.5 });
});

test('HTTP Service > Call reads JSON that the handler sent with no content type', T, async () => {
	// The handler sets only the body, so 1C sends no Content-Type header at all.
	const [plain] = await write(service('GET', 'test/plain'));
	assert.deepEqual(plain, { ok: true, name: 'Șurub «пример»' });
	const [asText] = await write(service('GET', 'test/plain', { responseFormat: 'text' }));
	assert.equal(asText.data, '{"ok": true, "name": "Șurub «пример»"}');
});

test('HTTP Service > Call returns the PDF as a file and refuses the 33 MB answer', T, async () => {
	const fn = real({ access: 'readWrite', parameters: service('GET', 'test/invoice.pdf') });
	const [[item]] = await new OneC().execute.call(fn);
	const file = item.binary?.data;
	assert.deepEqual([file?.mimeType, file?.fileName], ['application/pdf', 'invoice.pdf']);
	const bytes = Buffer.from(file?.data ?? '', 'base64');
	assert.deepEqual([bytes.length, bytes.subarray(0, 8).toString('latin1')], [199, '%PDF-1.4']);
	const big = await failure(write(service('GET', 'test/big')));
	assert.match(
		big.message,
		/^The 1C answer is larger than this node accepts\. Ask your 1C partner/,
	);
});

test('HTTP Service > Call: a wrong path, no handler, a handler that fails', T, async () => {
	const wrong = await failure(write(service('GET', 'test/none')));
	assert.match(wrong.message, /^No HTTP service at this path\./);
	const method = await failure(write(service('DELETE', 'test/invoice.pdf')));
	assert.equal(method.message, 'The HTTP service answered 405.');
	// The set-up handler fails on its second call: 1C answers 500 with its text and the module line.
	const failed = await failure(write(service('POST', 'setup/run')));
	assert.equal(failed.message, MESSAGES.SERVER_ERROR);
	assert.match(
		String(failed.description),
		/^\{ОбщийМодуль\.НастройкаБазы\.Модуль\(\d+\)\}: Ошибка/,
	);
});

// ---- Rights ----

test('the user limited reads the items catalog only, and an AI agent is told so', T, async () => {
	const limited = { user: 'limited' };
	const search = record('search', ITEMS, { searchText: 'samsung', fields: ['Description'] });
	assert.equal((await read(search, limited)).length, 1);
	const denied = await failure(read(record('getMany', WAREHOUSES), limited));
	assert.match(
		denied.message,
		/^The 1C user has no right to this data, or only to some of its records\./,
	);
	assert.equal(denied.description, '1C error code 20: Доступ запрещен');
	// The product check finds the item, then stops at the stock register.
	assert.equal((await failure(read(product('samsung'), limited))).message, MESSAGES.ACCESS_DENIED);
	const balance = register('balance', STOCK, { fields: ['ВНаличииBalance'] });
	const told = { error: 'ACCESS_DENIED', message: MESSAGES.ACCESS_DENIED };
	assert.deepEqual(await read(balance, { ...limited, ...TOOL }), [told]);
	const echo = await failure(write(service('GET', 'test/echo'), limited));
	assert.equal(echo.message, MESSAGES.ACCESS_DENIED);
});

test('1C refuses every write of the read-only user reader, and nothing changes', T, async () => {
	const reader = { user: 'reader', access: 'readWrite' as const };
	const data = { Description: 'x' };
	for (const parameters of [
		record('create', WAREHOUSES, { idempotencyKey: 'trade-test:reader', data }),
		record('update', WAREHOUSES, { key: IDS.warehouseCentral, data }),
		record('setDeletionMark', WAREHOUSES, { key: IDS.warehouseCentral, mark: true }),
		record('post', ORDERS, { key: IDS.orderDraft }),
		record('unpost', ORDERS, { key: IDS.orderPosted }),
	]) {
		const { description } = await failure(read(parameters, reader));
		assert.equal(description, '1C error code -1: Нарушение прав доступа!', parameters.operation);
	}
	const post = await failure(read(service('POST', 'test/echo', { body: '{}' }), reader));
	assert.equal(post.message, MESSAGES.ACCESS_DENIED);
	const noRight = 'Недостаточно прав для использования ресурса с данным HTTP методом';
	assert.equal(post.description, noRight);
	assert.equal((await read(service('GET', 'test/echo'), reader))[0].method, 'GET');
	const fields = ['Description', 'DeletionMark'];
	const [warehouse] = await read(record('get', WAREHOUSES, { key: IDS.warehouseCentral, fields }));
	assert.deepEqual(
		[warehouse.Description, warehouse.DeletionMark],
		['Depozitul central Chișinău', false],
	);
	const posted = { fields: ['Posted'], filters: where(['Posted', 'eq', true]) };
	assert.deepEqual(await read(record('getMany', ORDERS, posted)), [
		{ Ref_Key: IDS.orderPosted, Posted: true },
	]);
});

test('a missing 1C right is ACCESS_DENIED on a write and a Get', T, async () => {
	const create = { idempotencyKey: 'trade-test:denied', data: { Description: 'x' } };
	const written = await failure(write(record('create', WAREHOUSES, create), { user: 'reader' }));
	assert.equal(written.message, MESSAGES.ACCESS_DENIED);
	const order = record('get', ORDERS, { key: IDS.orderDraft });
	assert.equal((await failure(read(order, { user: 'limited' }))).message, MESSAGES.ACCESS_DENIED);
});

test('a read-only credential refuses a write before any request', T, async () => {
	const fn = real({ parameters: record('post', ORDERS, { key: IDS.orderDraft }) });
	assert.equal((await failure(items(fn))).message, MESSAGES.READ_ONLY);
	assert.deepEqual(fn.requests, []);
});

// ---- One session ----

test('two executions at the same moment both get their rows', T, async () => {
	const balance = () => read(register('balance', ACCOUNTING));
	await balance();
	// 1C refuses the second session for only about one pair in three, so many pairs are sent.
	for (let pair = 0; pair < 30; pair++) {
		const results = await Promise.allSettled([balance(), balance()]);
		const rows = results.map((result) => (result.status === 'fulfilled' ? result.value : []));
		assert.deepEqual([rows[0].length, rows[1].length], [6, 6], `pair ${pair}`);
	}
});

test("a sign-in that 1C refuses shows 1C's own reason", T, async () => {
	const error = await failure(read(record('getMany', WAREHOUSES), { password: 'wrong' }));
	assert.match(String(error.description), /допустимы только пустые пароли/);
});

// ---- The demo workflows, before the tests below change the base ----

const CHECK_STOCK = { stockSource: 'accumulation', stockItemTypeField: 'ВидНоменклатуры' };
const BANDS = { ...CHECK_STOCK, limit: 5, stockDisplay: 'bands', lowStockThreshold: 3 };
const NAME = { fields: ['Description'] };
const NAME_AND_ARTICLE = { fields: ['Description', 'Артикул'] };
const NOT_FOLDER = { filters: where(['IsFolder', 'eq', 'false']), ...NAME_AND_ARTICLE };
const SAMSUNG: Row = ['Номенклатура_Key', 'eq', IDS.samsung];
const RETAIL: Row = ['ВидЦены_Key', 'eq', IDS.priceRetail];
const PER_ITEM = { dimensions: ['Номенклатура'], returnAll: true };

// Each read node of local-demos/automation/k8s/workflows/1c-*.json in the Polidataverse repository, with its
// parameters; what an expression gives in n8n is typed here. "Citește comanda cu rândurile" is in TRADE-3.
const DEMO_NODES: Array<[string, IDataObject, Call?]> = [
	['aprobare, anunt: Citește clientul', record('get', CLIENTS, { key: IDS.alfaTrade, ...NAME })],
	[
		'catalog, mcp: cauta_produse',
		record('search', ITEMS, {
			searchText: 'masina',
			searchFields: ['Description', 'Артикул'],
			ignoreDiacritics: true,
			fields: ['Code', 'Description', 'Артикул'],
			limit: 10,
		}),
		TOOL,
	],
	[
		'catalog: verifica_stoc_si_pret',
		product('samsung', { ...CHECK_STOCK, stockDisplay: 'yesNo' }),
		TOOL,
	],
	[
		'mcp: verifica_stoc_si_pret',
		product('samsung', { ...CHECK_STOCK, stockDisplay: 'exact' }),
		TOOL,
	],
	['chat, telegram, whatsapp: check_stock', product('телевизор LG', BANDS), TOOL],
	[
		'mcp: comenzi_recente',
		record('getMany', ORDERS, {
			filters: where(['Date', 'ge', '2026-11-01']),
			orderBy: NEWEST_FIRST,
			fields: ['Number', 'Date', 'Posted', 'СуммаДокумента'],
			limit: 50,
		}),
		TOOL,
	],
	[
		'cod-de-bare: Caută codul de bare',
		register('getRecords', BARCODES, { filters: where(['Штрихкод', 'eq', '4840000000017']) }),
	],
	[
		'cod-de-bare: Citește produsul',
		record('get', ITEMS, {
			key: IDS.samsung,
			fields: ['Description', 'Артикул', 'Комментарий', 'DeletionMark'],
		}),
	],
	[
		'cod-de-bare: Citește prețul cu amănuntul',
		register('sliceLast', PRICES, { fields: ['Цена'], conditions: where(SAMSUNG, RETAIL) }),
	],
	[
		'cod-de-bare: Citește stocul pe depozite',
		register('balance', STOCK, { conditions: where(SAMSUNG) }),
	],
	['cod-de-bare: Citește numele depozitelor', record('getMany', WAREHOUSES, NAME)],
	[
		'formular: Caută clientul în 1C',
		record('getMany', CLIENTS, {
			filters: where(['Description', 'eq', 'Ştefan şi Fiii SRL']),
			...NAME,
			limit: 1,
		}),
	],
	[
		'formular: Caută produsul în 1C',
		product('adidas', {
			warehouses: [IDS.warehouseCentral],
			stockItemTypeField: 'ВидНоменклатуры',
			stockDisplay: 'exact',
		}),
	],
	['anunt: Citește produsul', record('get', ITEMS, { key: IDS.samsung, ...NAME_AND_ARTICLE })],
	[
		'preturi: Citește prețurile cu amănuntul',
		register('sliceLast', PRICES, {
			fields: ['Номенклатура_Key', 'Цена'],
			conditions: where(RETAIL),
			returnAll: true,
		}),
	],
	[
		'preturi: Citește produsele',
		record('getMany', ITEMS, {
			filters: where(['IsFolder', 'eq', 'false'], ['DeletionMark', 'eq', 'false']),
			fields: ['Code', 'Артикул', 'Description', 'ВидНоменклатуры'],
			returnAll: true,
		}),
	],
	['preturi: Citește stocurile', register('balance', STOCK, PER_ITEM)],
	[
		'raport: Citește vânzările din 1C',
		register('turnovers', SALES, {
			startPeriod: '2026-10-28',
			endPeriod: '2026-11-26',
			...PER_ITEM,
		}),
	],
	[
		'raport: Citește produsele',
		record('getMany', ITEMS, { ...NOT_FOLDER, includeDeleted: true, returnAll: true }),
	],
	[
		'stocuri: Citește stocurile din 1C',
		register('balanceAndTurnovers', STOCK, {
			startPeriod: '2026-08-29',
			endPeriod: '2026-11-27T03:30:00',
			fields: ['ВНаличииClosingBalance'],
			dimensions: ['Номенклатура', 'Склад'],
			returnAll: true,
		}),
	],
	['stocuri: Citește produsele', record('getMany', ITEMS, { ...NOT_FOLDER, returnAll: true })],
	['stocuri: Citește depozitele', record('getMany', WAREHOUSES, { ...NAME, returnAll: true })],
];

test('the demo read nodes give the same rows on the simulator and on real 1C', T, async (t) => {
	const mock = await startSim(t);
	for (const [name, parameters, call] of DEMO_NODES) {
		// In the workflows the model fills the search text.
		const ai = call !== undefined && 'searchText' in parameters;
		const rawParameters = ai ? { ...parameters, searchText: AI_TEXT } : parameters;
		const options = { parameters, rawParameters, ...call };
		const rows = await items(real(options));
		assert.ok(rows.length > 0 && rows[0].error === undefined, name);
		assert.deepEqual(sorted(rows), sorted(await items(sim(mock, options))), name);
	}
});

// ---- Record: writes ----

test('Record > Create needs an Idempotency Key and sends nothing without one', T, async () => {
	const parameters = record('create', WAREHOUSES, { idempotencyKey: ' ', data: {} });
	const fn = real({ access: 'readWrite', parameters });
	assert.match((await failure(items(fn))).message, /^Enter an Idempotency Key/);
	assert.deepEqual(fn.requests, []);
});

test('Record > Create: 1C keeps the key, so a second run returns the first record', T, async () => {
	const data = { Description: 'Depozit de probă Bălți' };
	const idempotencyKey = 'trade-test:warehouse';
	const parameters = record('create', WAREHOUSES, { idempotencyKey, data });
	const [created] = await write(parameters);
	assert.equal(created.Ref_Key, uuidFromKey(`${WAREHOUSES}\n${idempotencyKey}`));
	assert.deepEqual([created.Description, created._warnings], [data.Description, undefined]);
	const again = real({ access: 'readWrite', parameters });
	const [replayed] = await items(again);
	assert.deepEqual([replayed.Ref_Key, replayed._replayed], [created.Ref_Key, true]);
	assert.equal(again.requests.map((request) => request.method).join(' '), 'GET');
	const filters = where(['Description', 'eq', data.Description]);
	assert.equal((await read(record('getMany', WAREHOUSES, { filters }))).length, 1);
});

test('Create returns the record another run has just stored', T, async () => {
	const data = { Description: 'Depozit creat de două ori' };
	const parameters = record('create', WAREHOUSES, { idempotencyKey: 'trade-test:race', data });
	await write(parameters);
	const fn = real({ access: 'readWrite', parameters });
	const send = fn.helpers.httpRequestWithAuthentication;
	let checked = false;
	// The second run's own check is answered "not found", as it was a moment before the first run's POST.
	const raced = async function (this: unknown, name: string, options: IHttpRequestOptions) {
		if (!checked && options.url.includes('(guid')) {
			checked = true;
			const body = Buffer.from('{"odata.error":{"code":"9","message":{"value":"not found"}}}');
			return { statusCode: 404, headers: {}, body };
		}
		return (await send.call(this as never, name, options)) as unknown;
	};
	fn.helpers.httpRequestWithAuthentication = raced as typeof send;
	const [again] = await items(fn);
	assert.equal(again._replayed, true);
});

test('Record > Create stores a document with its rows, and 1C numbers it', T, async () => {
	const order = await newOrder('order');
	assert.match(String(order.Number), /^ЗК00-\d{6}$/);
	const data = orderData();
	assert.deepEqual(
		[order.Date, order.Posted, order['Комментарий'], order['СуммаДокумента'], order._warnings],
		[data.Date, false, data['Комментарий'], 2598, undefined],
	);
	const [row] = rowsOf(order);
	assert.deepEqual(
		[row.LineNumber, row['Номенклатура_Key'], row['Количество']],
		[1, IDS.adidas, 2],
	);
});

test('Record > Create says that a document needs a Date, and stores nothing', T, async () => {
	const data = orderData({ Комментарий: 'fără dată' });
	delete data.Date;
	const create = record('create', ORDERS, { idempotencyKey: 'trade-test:no-date', data });
	// 1C dates no document itself: it answers 500 with code -1 to one without a date.
	assert.match((await failure(write(create))).message, /^Data needs a Date for a new document/);
	const filters = where(['Комментарий', 'contains', 'fără dată']);
	assert.deepEqual(await read(record('getMany', ORDERS, { filters })), []);
});

test('a name longer than the field is cut by 1C and reported in _warnings', T, async () => {
	const create = { idempotencyKey: 'trade-test:long', data: { Description: 'Д'.repeat(120) } };
	const [cut] = await write(record('create', WAREHOUSES, create));
	assert.equal(cut.Description, 'Д'.repeat(100));
	const warning = 'Field Description: 1C stored a different value (possibly truncated or ignored)';
	assert.deepEqual(cut._warnings, [warning]);
});

test('a number that 1C rounds in a row is reported in _warnings too', T, async () => {
	const row = { Номенклатура_Key: IDS.adidas, Количество: 2.5555, Цена: 1299, Сумма: 3320 };
	const order = await newOrder('rounded', { СуммаДокумента: 1.239, Товары: [row] });
	assert.deepEqual([order['СуммаДокумента'], rowsOf(order)[0]['Количество']], [1.24, 2.556]);
	const warnings = (order._warnings as string[]).join('; ');
	assert.match(warnings, /СуммаДокумента/);
	assert.match(warnings, /Товары/);
});

test('Record > Update: a stale Expected Data Version is CONFLICT', T, async () => {
	const order = await newOrder('update');
	const update = (comment: string) => {
		const version = { key: order.Ref_Key, expectedDataVersion: order.DataVersion };
		return write(record('update', ORDERS, { ...version, data: { Комментарий: comment } }));
	};
	const [updated] = await update('schimbat');
	assert.equal(updated['Комментарий'], 'schimbat');
	assert.notEqual(updated.DataVersion, order.DataVersion);
	assert.equal((await failure(update('schimbat din nou'))).message, MESSAGES.CONFLICT);
	const fields = ['Комментарий'];
	const [stored] = await read(record('get', ORDERS, { key: order.Ref_Key, fields }));
	assert.equal(stored['Комментарий'], 'schimbat');
});

test('Record > Update refuses a posted document before any write', T, async () => {
	const parameters = record('update', ORDERS, { key: IDS.orderPosted, data: {} });
	const fn = real({ access: 'readWrite', parameters });
	const posted = 'The document is posted. Unpost it, update, then post again.';
	assert.equal((await failure(items(fn))).message, posted);
	assert.ok(fn.requests.every((request) => request.method === 'GET'));
});

test('Record > Set Deletion Mark sets and clears; a marked document is not posted', T, async () => {
	const { Ref_Key: key } = await newOrder('mark');
	const mark = (value: boolean) => write(record('setDeletionMark', ORDERS, { key, mark: value }));
	assert.equal((await mark(true))[0].DeletionMark, true);
	assert.equal((await mark(true))[0]._changed, false);
	const marked = 'The document is marked for deletion. Clear the mark before posting it.';
	assert.equal((await failure(write(record('post', ORDERS, { key })))).message, marked);
	assert.equal((await mark(false))[0].DeletionMark, false);
	const posted = record('setDeletionMark', ORDERS, { key: IDS.orderPosted, mark: true });
	assert.equal((await failure(write(posted))).message, 'Unpost the document first.');
});

test('Record > Post and Unpost move the stock; a second call changes nothing', T, async () => {
	const conditions = where(['Номенклатура_Key', 'eq', IDS.lgTv]);
	const stock = register('balance', STOCK, { dimensions: ['Номенклатура'], conditions });
	const sale = await newSale('sale', '12:00:00', 1);
	const act = async (operation: string) => {
		const [answer] = await write(record(operation, SALE_DOCS, { key: sale.Ref_Key }));
		return [answer.Posted, answer._changed];
	};
	assert.deepEqual(await act('post'), [true, undefined]);
	assert.deepEqual(await read(stock), []);
	assert.deepEqual(await act('post'), [true, false]);
	assert.deepEqual(await act('unpost'), [false, undefined]);
	assert.deepEqual(await read(stock), [{ Номенклатура_Key: IDS.lgTv, ВНаличииBalance: 1 }]);
	assert.deepEqual(await act('unpost'), [false, false]);
});

test('Record > Post with Operational Posting is refused for a past-dated document', T, async () => {
	const { Ref_Key: key } = await newOrder('operational');
	const error = await failure(write(record('post', ORDERS, { key, operational: true })));
	assert.equal(error.message, MESSAGES.REFUSED_BY_1C);
	assert.match(String(error.description), /Документ не может быть проведен оперативно\.$/);
});

test("a sale above stock: the order's reason arrives, the sale's does not", T, async () => {
	const order = await fiveTvs('five-tvs');
	const refused = await failure(write(record('post', ORDERS, { key: order.Ref_Key })));
	assert.equal(refused.message, MESSAGES.REFUSED_BY_1C);
	// The order's 1C code raises an exception, so its text arrives after the handler's name and line.
	const reason = /Не хватает товара "Телевизор LG 43UR78006LK" на складе: в наличии 1, нужно 5$/;
	assert.match(String(refused.description), reason);
	// The sale's 1C code sets Cancel and shows a message, as most configurations do: no reason arrives.
	const sale = await newSale('two-tvs', '13:00:00', 2);
	const silent = await failure(write(record('post', SALE_DOCS, { key: sale.Ref_Key })));
	const noReason =
		/^1C error code -1: Не удалось провести "РеализацияТоваровУслуг \d+ от 25\.11\.2026 13:00:00"!$/;
	assert.match(String(silent.description), noReason);
	const fields = ['Posted'];
	const [storedOrder] = await read(record('get', ORDERS, { key: order.Ref_Key, fields }));
	const [storedSale] = await read(record('get', SALE_DOCS, { key: sale.Ref_Key, fields }));
	assert.deepEqual([storedOrder.Posted, storedSale.Posted], [false, false]);
});

test("with On Error set to continue, the item keeps 1C's reason", T, async () => {
	const order = await fiveTvs('five-tvs-continue');
	const post = record('post', ORDERS, { key: order.Ref_Key });
	const [item] = await write(post, { continueOnFail: true });
	assert.match(JSON.stringify(item), /Не хватает товара/);
});

test('the demo write nodes: the form creates an order and the approval posts it', T, async () => {
	const idempotencyKey = `formular-comanda:2026-11-27T03:30:00.000+02:00:${IDS.stefan}`;
	const data = orderData({ Date: '2026-11-25T15:00:00', Контрагент_Key: IDS.stefan });
	const [order] = await write(record('create', ORDERS, { idempotencyKey, data }));
	assert.match(String(order.Number), /^ЗК00-\d{6}$/);
	const posted = { Ref_Key: order.Ref_Key, Posted: true, DeletionMark: false };
	assert.deepEqual(await write(record('post', ORDERS, { key: order.Ref_Key })), [posted]);
});

// ---- Trigger ----

test('Trigger: nothing on the first poll, then a new and a changed document once', T, async () => {
	const fields = { fields: ['СуммаДокумента', 'Контрагент_Key', 'Комментарий'] };
	const state: IDataObject = {};
	assert.deepEqual(await poll(state, fields), []);
	const now = nowLocal('Europe/Chisinau');
	const order = await newOrder('trigger', { Date: now });
	assert.deepEqual(await poll(state, fields), [
		{
			Ref_Key: order.Ref_Key,
			DataVersion: order.DataVersion,
			Number: order.Number,
			Date: now,
			Posted: false,
			DeletionMark: false,
			СуммаДокумента: 2598,
			Контрагент_Key: IDS.alfaTrade,
			Комментарий: order['Комментарий'],
			_event: 'new',
		},
	]);
	assert.deepEqual(await poll(state, fields), []);
	const key = order.Ref_Key;
	await write(record('update', ORDERS, { key, data: { Комментарий: 'schimbat' } }));
	const [changed, ...rest] = await poll(state, fields);
	assert.deepEqual(rest, []);
	assert.deepEqual(
		[changed.Ref_Key, changed['Комментарий'], changed._event],
		[key, 'schimbat', 'changed'],
	);
	assert.deepEqual(await poll(state, fields), []);
	// With New Document only, a change is not emitted.
	const onlyNew: IDataObject = {};
	assert.deepEqual(await poll(onlyNew, { event: 'new' }), []);
	await write(record('post', ORDERS, { key }));
	assert.deepEqual(await poll(onlyNew, { event: 'new' }), []);
});

// ---- The simulator in test/mock answers these as real 1C does ----

test('simulator: rows read by key carry no Ref_Key', T, async (t) => {
	const mock = await startSim(t);
	const parameters = record('get', ORDERS, { key: IDS.orderPosted, tabularSections: ['Товары'] });
	assert.deepEqual(sorted(await items(sim(mock, { parameters }))), sorted(await read(parameters)));
});

test('simulator: a folder has no value in item-only fields', T, async (t) => {
	const mock = await startSim(t);
	const parameters = record('get', ITEMS, { key: IDS.folderPhones });
	assert.deepEqual(sorted(await items(sim(mock, { parameters }))), sorted(await read(parameters)));
});

test('simulator: a write without the right is HTTP 500 with code -1', T, async (t) => {
	const mock = await startSim(t);
	const create = { idempotencyKey: 'trade-test:sim-reader', data: { Description: 'x' } };
	const parameters = record('create', WAREHOUSES, create);
	const reader = { user: 'reader', access: 'readWrite' as const, parameters };
	// The description starts with "1C error code -1:".
	const answer = ({ httpCode, description }: Failure) => [
		httpCode,
		String(description).slice(0, 17),
	];
	const expected = answer(await failure(items(real(reader))));
	assert.deepEqual(answer(await failure(items(sim(mock, reader)))), expected);
});

test('simulator: Equals on a text of unlimited length is refused', T, async (t) => {
	const mock = await startSim(t);
	const filters = where(['Комментарий', 'eq', 'Comanda de pe site nr. 1042']);
	await assert.rejects(items(sim(mock, { parameters: record('getMany', ORDERS, { filters }) })));
});

// ---- Paging, last: it fills a catalog ----

test('Record > Get Many with Return All pages past 500 rows and repeats none', T, async () => {
	// Every row has the same name. 1C sorts Ref_Key by name first, so only the key itself orders them.
	const data = { Description: 'Mărime de probă' };
	for (let i = 0; i < 510; i++) {
		await write(record('create', SIZES, { idempotencyKey: `trade-test:size:${i}`, data }));
	}
	const rows = await read(record('getMany', SIZES, { returnAll: true, fields: ['Description'] }));
	assert.equal(rows.length, 512);
	assert.equal(new Set(rows.map((row) => row.Ref_Key)).size, 512);
});
