import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { before, test } from 'node:test';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { nowLocal } from '../../nodes/shared/odata/literals';
import { uuidFromKey } from '../../nodes/shared/uuid';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import {
	createExecuteContext,
	createLoadOptionsContext,
	createPollContext,
} from '../helpers/fake-context.cjs';
import { oneCTriggerV1, oneCV2 } from '../helpers/one-c.cjs';
import { IS_ONEC_REAL } from '../helpers/onec-real.cjs';

// The real base "sales" of test/real-1c/sales: 1C's own English example. It allows one request at a time, and this
// file rebuilds it first and last, so nothing else may use the base while the file runs.
const ROOT = process.env.ONEC_REAL_URL;
const BASE = `${ROOT}/sales`;
const ODATA = `${BASE}/odata/standard.odata/`;
const BUILD = 'test/real-1c/sales/build.sh';
const T = { skip: ROOT === undefined ? 'set ONEC_REAL_URL to run' : false, timeout: 120_000 };
const SLOW = { ...T, timeout: 300_000 };

// seed.py gives every record a fixed key.
const HAMMER = '37edfeb7-9ef8-5591-b4a5-fd0032532295';
const TUICA = '8bd7f439-2417-5b9e-b523-f7d8b4ec9da3';
const CENTRAL = 'c78e938f-ae59-5157-952c-f65f17b865ac';
const DEPOT = 'b96d79f4-8e1e-5ee7-bc0e-967937a7e003';
// Sells 3 hammers, 6 drills and 5 flour from the depot at 2026-11-06T12:00:00.
const DEPOT_SALE = '7f2f1ac0-9c51-501f-9322-2028a5c1cbc4';
// 4 Țuică from Central on 2026-11-07, left unposted.
const UNPOSTED_SALE = 'cd7d4074-e648-52b1-b80e-dadeb7a4bbfd';
const NO_SUCH_KEY = '11111111-2222-4333-8444-555555555555';

const STOCK = 'AccumulationRegister_ProductsInWarehouses';
const PRICES = 'InformationRegister_Prices';
const PRODUCTS = { resource: 'record', entitySet: 'Catalog_Products' };
const MANUFACTURERS = { resource: 'record', entitySet: 'Catalog_Manufacturers' };
const WAREHOUSES = { resource: 'record', entitySet: 'Catalog_Warehouses' };
const SALES = { resource: 'record', entitySet: 'Document_SalesInvoice' };
const SUPPLIES = { resource: 'record', entitySet: 'Document_SupplierInvoice' };
const SERVICE = { resource: 'httpService', operation: 'call', path: 'setup/run' };
const READ = { ...PRODUCTS, operation: 'getMany', limit: 1, fields: ['Description'] };
const HAMMER_ONLY = { conditions: [{ field: 'Product', operator: 'eq', value: HAMMER }] };
const ABOVE_STOCK = {
	Date: '2026-11-20T10:00:00',
	Warehouse_Key: DEPOT,
	Products: [{ Product_Key: HAMMER, Quantity: 100, Price: 190, Amount: 19000 }],
};
// The product check for this base: no article, no price type, the item type in Kind.
const PRODUCT = {
	resource: 'product',
	operation: 'checkAvailability',
	itemsCatalog: 'Catalog_Products',
	searchFields: ['Description', 'Code'],
	stockSource: 'accumulation',
	stockRegister: STOCK,
	stockItemDimension: 'Product',
	stockWarehouseDimension: 'Warehouse',
	stockQuantityField: 'QuantityBalance',
	stockItemTypeField: 'Kind',
	stockDisplay: 'exact',
	priceSource: 'sliceLast',
	priceRegister: PRICES,
	priceItemDimension: 'Product',
	priceTypeDimension: '',
	priceField: 'Price',
	currency: 'MDL',
};
const NAMES_ONLY = { stockSource: 'none', priceSource: 'none' };

type Options = ExecuteContextOptions & { user?: string; credential?: IDataObject };

interface Attempt {
	items?: IDataObject[];
	error?: unknown;
	/** Each request as "GET Catalog_Products?$top=1", decoded, without the OData root. */
	sent: string[];
}

interface Failure {
	code?: string;
	status?: string | null;
	message: string;
	description: string;
	sent: string[];
}

interface Product {
	name: string;
	available?: boolean | null;
	quantity?: number;
	stock?: string;
	price?: number | null;
}

// The bot of the README: an AI tool on a read-only credential of a read-only 1C user.
const TOOL: Options = { nodeType: 'oneCTool', user: 'reader', credential: { access: 'read' } };

function credentials(user = 'n8n', extra: IDataObject = {}) {
	// The Training version allows only empty passwords.
	return {
		oneCODataApi: { baseUrl: BASE, username: user, password: '', access: 'readWrite', ...extra },
	};
}

function context(parameters: IDataObject, { user, credential, ...opts }: Options = {}) {
	return createExecuteContext({
		credentials: credentials(user, credential),
		// The 1C server in the container is on UTC, and "now" must be its now.
		timezone: 'UTC',
		parameters,
		...opts,
	});
}

async function attempt(parameters: IDataObject, opts?: Options): Promise<Attempt> {
	const fn = context(parameters, opts);
	const outcome = await oneCV2.execute.call(fn).then(
		([items]) => ({ items: items.map((item) => item.json) }),
		(error: unknown) => ({ error }),
	);
	const sent = fn.requests.map(
		(request) => `${request.method} ${decodeURIComponent(request.url).replace(ODATA, '')}`,
	);
	return { ...outcome, sent };
}

async function run(parameters: IDataObject, opts?: Options): Promise<IDataObject[]> {
	const { items, error } = await attempt(parameters, opts);
	if (items === undefined) throw error;
	return items;
}

async function failure(parameters: IDataObject, opts?: Options): Promise<Failure> {
	const { items, error, sent } = await attempt(parameters, opts);
	assert.equal(items, undefined, 'the node did not fail');
	assert.ok(error instanceof NodeApiError || error instanceof NodeOperationError, String(error));
	return {
		code: (error.cause as { code?: string } | undefined)?.code,
		status: error instanceof NodeApiError ? error.httpCode : undefined,
		message: error.message,
		description: error.description ?? '',
		sent,
	};
}

/** One read of the catalog by a person's node and by an agent's tool: "ok", or the code and text each gets. */
async function readAsBoth(): Promise<{ person: string; agent: string; rows: number }> {
	const { items, error } = await attempt(READ);
	const cause = (error as { cause?: { code?: string; message?: string } } | undefined)?.cause;
	const [answer] = await run(READ, TOOL);
	return {
		person: items ? 'ok' : `${cause?.code}: ${cause?.message}`,
		agent: answer.error === undefined ? 'ok' : `${answer.error}: ${answer.message}`,
		rows: items?.length ?? 0,
	};
}

async function check(searchText: string, extra: IDataObject = {}, opts?: Options) {
	const [result] = await run({ ...PRODUCT, searchText, ...extra }, opts);
	return result as unknown as { found: number; more: boolean; items: Product[] };
}

/** A plain request as the user n8n, for what the node does not do: another writer, a count, bulk filling. */
async function raw(method: string, path: string, body?: unknown): Promise<unknown> {
	const response = await fetch(ODATA + path, {
		method,
		headers: {
			Authorization: `Basic ${Buffer.from('n8n:').toString('base64')}`,
			Accept: 'application/json',
			'Content-Type': 'application/json',
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
	return text === '' ? undefined : JSON.parse(text);
}

async function count(set: string, filter?: string): Promise<unknown> {
	return await raw('GET', `${set}/$count${filter ? `?$filter=${encodeURIComponent(filter)}` : ''}`);
}

/** Creates a record, or finds the one an earlier call made, and returns its key. */
async function created(target: IDataObject, idempotencyKey: string, data: IDataObject) {
	const [record] = await run({ ...target, operation: 'create', idempotencyKey, data });
	return record.Ref_Key as string;
}

function column(rows: unknown, name: string): unknown[] {
	return (rows as IDataObject[]).map((row) => row[name]);
}

async function poll(staticData: IDataObject, parameters: IDataObject = {}): Promise<IDataObject[]> {
	const fn = createPollContext({
		credentials: credentials(),
		timezone: 'UTC',
		staticData,
		parameters: {
			documentType: 'Document_SalesInvoice',
			event: 'newOrChanged',
			onlyPosted: false,
			fields: [],
			lookBackHours: 1,
			...parameters,
		},
	});
	const result = await oneCTriggerV1.poll.call(fn);
	return result === null ? [] : result[0].map((item) => item.json);
}

if (IS_ONEC_REAL) before(() => void execFileSync(BUILD, { stdio: 'ignore' }));

test('T1: the credential test passes for each user, not for an unknown one', T, async () => {
	const { request } = new OneCODataApi().test;
	const status = async (user: string) => {
		const fn = context({}, { user });
		const response = (await fn.helpers.httpRequestWithAuthentication.call(fn, 'oneCODataApi', {
			...request,
			baseURL: BASE,
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		} as IHttpRequestOptions)) as { statusCode: number; body?: { value?: unknown[] } };
		return [response.statusCode, response.body?.value?.length];
	};
	// The list of objects is the same for every user, also for one who may read a single catalog.
	for (const user of ['n8n', 'reader', 'limited']) assert.deepEqual(await status(user), [200, 11]);
	assert.deepEqual(await status('nobody'), [401, undefined]);
});

test('T1: Metadata reads the real $metadata', T, async () => {
	const sets = await run({ resource: 'metadata', operation: 'listEntitySets', kinds: [] });
	assert.equal(sets.length, 11);
	const tables = sets.filter((set) => set.isTabularSection);
	assert.deepEqual(column(tables, 'name').sort(), [
		'Document_SalesInvoice_Products',
		'Document_SupplierInvoice_Products',
	]);
	const describe = { resource: 'metadata', operation: 'describeEntitySet' };
	const [register] = await run({ ...describe, entitySet: STOCK });
	const virtualTables = ['Balance', 'Turnovers', 'BalanceAndTurnovers'];
	assert.deepEqual(column(register.functions, 'name'), virtualTables);
	const [invoice] = await run({ ...describe, entitySet: 'Document_SalesInvoice' });
	assert.deepEqual(column(invoice.functions, 'name'), ['Post', 'Unpost']);
	const [products] = invoice.tabularSections as IDataObject[];
	const cells = ['Ref_Key', 'LineNumber', 'Product_Key', 'Quantity', 'Price', 'Amount'];
	assert.equal(products.name, 'Products');
	assert.deepEqual(column(products.fields, 'name'), cells);
});

test('T1: the lists of the node fill from the real base', T, async () => {
	const names = async (list: keyof typeof loadOptions, rawParameters: IDataObject) => {
		const fn = createLoadOptionsContext({ credentials: credentials(), rawParameters });
		return column(await loadOptions[list].call(fn), 'name');
	};
	const documents = ['Document_SalesInvoice', 'Document_SupplierInvoice'];
	assert.deepEqual(await names('getDocumentSets', {}), documents);
	assert.deepEqual(await names('getRegisterSets', {}), [STOCK, 'Constant_PriceCurrency', PRICES]);
	const stock = { stockRegister: STOCK, stockWarehouseDimension: 'Warehouse' };
	const warehouses = ['Bălți Depot', 'Chișinău Central', 'Warehouse_1', 'Warehouse_2'];
	assert.deepEqual(await names('getWarehouses', stock), warehouses);
	const balanceFields = ['Product_Key', 'QuantityBalance', 'Warehouse_Key'];
	assert.deepEqual(await names('getBalanceFields', stock), balanceFields);
	const balance = { register: STOCK, operation: 'balance' };
	assert.deepEqual(await names('getDimensions', balance), ['Product', 'Warehouse']);
});

test('T7: the product check answers stock and price as of now, as numbers', T, async () => {
	const answer = async (search: string) => {
		const { items } = await check(search);
		return items.map((item) => [item.name, item.available, item.quantity, item.price]);
	};
	assert.deepEqual(await answer('hammer'), [['Hammer 16 oz "Pro"', true, 17, 189.99]]);
	// 540 or 21 would mean that the invoice and the price dated 2027 leaked in.
	assert.deepEqual(await answer('lapte'), [['Lapte 2,5% 1 L', true, 40, 19]]);
	assert.deepEqual(await answer('servetele'), [['Șervețele umede 72 buc', true, 36, null]]);
	assert.deepEqual(await answer('paine'), [['Pâine albă feliată 500 g', false, 0, 13.5]]);
	// Marked for deletion.
	assert.deepEqual(await answer('kettle'), []);
	const central = await check('hammer', { warehouses: [CENTRAL], stockDisplay: 'bands' });
	assert.equal(central.items[0].stock, 'low');
});

test('T7: search finds diacritics, quotes, &, % and a name 1C cut', T, async () => {
	const cases = [
		['branza', 'Brânză de vaci 9% 500 g'],
		// Stored with the old cedilla letter ş.
		['cascaval', 'Caşcaval 45% 300 g'],
		['tuica', 'Țuică de prune 0,5 L'],
		['SERVETELE umede', 'Șervețele umede 72 buc'],
		["baker's", "Baker's yeast 100 g"],
		['"Pro"', 'Hammer 16 oz "Pro"'],
		['nuts & bolts', 'Nuts & bolts set M8'],
		['2,5%', 'Lapte 2,5% 1 L'],
		// 1C keeps 25 characters of the 100 that seed.py sends.
		['thermos', 'Stainless steel thermos f'],
		['000000015', 'Hammer 16 oz "Pro"'],
	];
	for (const [search, name] of cases) {
		const { items } = await check(search, NAMES_ONLY);
		assert.deepEqual(column(items, 'name'), [name], search);
	}
});

test('G5: a service shows as not tracked, with its price', T, async () => {
	for (const [search, price] of [
		['delivery', 75],
		['tool sharpening', 40],
	] as const) {
		const [item] = (await check(search)).items;
		assert.deepEqual([item.available, item.stock, item.price], [null, 'not tracked', price]);
	}
});

test('RS1: text with _ or % inside is found by search and by contains', T, async () => {
	assert.deepEqual(column((await check('Product_1', NAMES_ONLY)).items, 'name'), ['Product_1']);
	const filters = { conditions: [{ field: 'Description', operator: 'contains', value: '5% 1' }] };
	const rows = await run({ ...PRODUCTS, operation: 'getMany', filters, fields: ['Description'] });
	assert.deepEqual(column(rows, 'Description'), ['Lapte 2,5% 1 L']);
});

test('T7: Get Many returns a document with its rows, the numbers as numbers', T, async () => {
	const filters = { conditions: [{ field: 'Date', operator: 'eq', value: '2026-11-05T09:00:00' }] };
	const tabularSections = ['Products'];
	const invoices = await run({ ...SUPPLIES, operation: 'getMany', filters, tabularSections });
	assert.deepEqual(column(invoices, 'Warehouse_Key'), [CENTRAL]);
	const rows = invoices[0].Products as IDataObject[];
	assert.deepEqual(
		rows.map((row) => [row.LineNumber, row.Quantity, row.Price, row.Amount]),
		[
			[1, 24, 95, 2280],
			[2, 36, 18, 648],
			[3, 5, 120, 600],
		],
	);
});

test('a filter row on the enumeration field finds the two services', T, async () => {
	const filters = { conditions: [{ field: 'Kind', operator: 'eq', value: 'Service' }] };
	const orderBy = { rules: [{ field: 'Description', direction: 'asc' }] };
	const fields = ['Description'];
	const rows = await run({ ...PRODUCTS, operation: 'getMany', filters, orderBy, fields });
	assert.deepEqual(column(rows, 'Description'), ['Delivery in Chișinău', 'Tool sharpening']);
});

test('balances, turnovers and slices match the seeded documents and prices', T, async () => {
	const read = async (operation: string, parameters: IDataObject, register = STOCK) =>
		await run({
			resource: 'register',
			operation,
			register,
			conditions: HAMMER_ONLY,
			...parameters,
		});
	const dimensions = ['Product'];
	assert.deepEqual(await read('balance', { period: '2026-12-01T00:00:00', dimensions }), [
		{ QuantityBalance: 17, Product_Key: HAMMER },
	]);
	// A balance leaves out the movement of its own second: the sale of 3 at 12:00:00.
	const depot = async (period: string) =>
		(await read('balance', { period }))
			.filter((row) => row.Warehouse_Key === DEPOT)
			.map((row) => row.QuantityBalance);
	assert.deepEqual(await depot('2026-11-06T12:00:00'), [15]);
	assert.deepEqual(await depot('2026-11-06T12:00:01'), [12]);
	const november = { startPeriod: '2026-11-01', endPeriod: '2026-11-30', dimensions };
	assert.deepEqual(await read('turnovers', november), [
		{ QuantityTurnover: 17, QuantityReceipt: 20, QuantityExpense: 3, Product_Key: HAMMER },
	]);
	const [moves] = await read('balanceAndTurnovers', { ...november, startPeriod: '2026-11-04' });
	assert.deepEqual([moves.QuantityOpeningBalance, moves.QuantityClosingBalance], [15, 17]);
	// A slice includes its own moment: the price of 2026-11-10T00:00:00.
	const price = async (operation: string, period: string) =>
		column(await read(operation, { period }, PRICES), 'Price');
	assert.deepEqual(await price('sliceLast', '2026-11-09'), [180]);
	assert.deepEqual(await price('sliceLast', '2026-11-10T00:00:00'), [189.99]);
	assert.deepEqual(await price('sliceLast', ''), [189.99]);
	assert.deepEqual(await price('sliceFirst', ''), [180]);
});

test('register records of one document need cast(), and a filter row says so', T, async () => {
	const records = { resource: 'register', operation: 'getRecords', register: STOCK };
	const rawFilter = `Recorder eq cast(guid'${DEPOT_SALE}', 'Document_SalesInvoice')`;
	const rows = await run({ ...records, rawFilter, fields: ['Quantity'] });
	assert.deepEqual(column(rows, 'Quantity'), [3, 6, 5]);
	const filters = { conditions: [{ field: 'Recorder', operator: 'eq', value: DEPOT_SALE }] };
	const refused = await failure({ ...records, filters });
	assert.equal(refused.code, 'INVALID_INPUT');
	assert.match(refused.message, /cast\(\)/);
	assert.deepEqual(refused.sent, []);
});

test('G8: a filter 1C cannot compare is a query error with its text', T, async () => {
	const records = { resource: 'register', operation: 'getRecords', register: STOCK };
	const refused = await failure({ ...records, rawFilter: `Recorder eq guid'${DEPOT_SALE}'` });
	assert.match(refused.description, /Нельзя сравнивать поля/);
	assert.equal(refused.code, 'BAD_QUERY');
});

test('G6: a link can be read by the name of its record', T, async () => {
	const fields = ['Description', 'Manufacturer_Name'];
	const [hammer] = await run({ ...PRODUCTS, operation: 'get', key: HAMMER, fields });
	assert.equal(hammer.Manufacturer_Name, 'Northfield Tools');
});

test('T6: both path styles give the same balance and product answer', T, async () => {
	const balance = {
		resource: 'register',
		operation: 'balance',
		register: STOCK,
		period: '2026-12-01T00:00:00',
		dimensions: ['Product'],
		conditions: HAMMER_ONLY,
	};
	for (const virtualTableParameters of ['path', 'pathDoubled']) {
		const opts = { credential: { virtualTableParameters } };
		const { items, sent } = await attempt(balance, opts);
		assert.deepEqual(items, [{ QuantityBalance: 17, Product_Key: HAMMER }]);
		assert.match(sent[sent.length - 1], /\/Balance\(Period=datetime'/);
		const [hammer] = (await check('hammer', {}, opts)).items;
		assert.deepEqual([hammer.quantity, hammer.price], [17, 189.99], virtualTableParameters);
	}
});

test('T5: a create repeated with its key returns the first record, no POST', T, async () => {
	const create = {
		...MANUFACTURERS,
		operation: 'create',
		idempotencyKey: 'real:t5',
		data: { Description: 'T5' },
	};
	const first = await attempt(create);
	assert.equal(first.sent[first.sent.length - 1], 'POST Catalog_Manufacturers?$format=json');
	assert.equal(first.items?.[0]._warnings, undefined);
	const second = await attempt(create);
	assert.equal(second.items?.[0]._replayed, true);
	assert.equal(second.items?.[0].Ref_Key, first.items?.[0].Ref_Key);
	assert.ok(second.sent.every((request) => request.startsWith('GET ')));
	assert.equal(await count('Catalog_Manufacturers', "Description eq 'T5'"), 1);
});

test('G3: a create that loses a race for its key returns the record', T, async () => {
	const key = uuidFromKey('Catalog_Manufacturers\nreal:g3');
	const fn = context({
		...MANUFACTURERS,
		operation: 'create',
		idempotencyKey: 'real:g3',
		data: { Description: 'G3' },
	});
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: FakeExecuteContext,
		name: string,
		options: IHttpRequestOptions,
	) {
		// Another run creates the record after this run looked for it and before this run writes it.
		if (options.method === 'POST') {
			await raw('POST', 'Catalog_Manufacturers', { Ref_Key: key, Description: 'G3' });
		}
		return await send.call(this, name, options);
	} as typeof send;
	const [[record]] = await oneCV2.execute.call(fn);
	assert.equal(record.json.Ref_Key, key);
	assert.equal(record.json._replayed, true);
});

test('T8: a stale Expected Data Version is a conflict and writes nothing', T, async () => {
	const key = await created(MANUFACTURERS, 'real:t8', { Description: 'T8' });
	const [original] = await run({ ...MANUFACTURERS, operation: 'get', key });
	await raw('PATCH', `Catalog_Manufacturers(guid'${key}')`, { Description: 'T8 changed' });
	const update = { ...MANUFACTURERS, operation: 'update', key, data: { Description: 'T8 node' } };
	const stale = await failure({ ...update, expectedDataVersion: original.DataVersion });
	assert.equal(stale.code, 'CONFLICT');
	assert.ok(stale.sent.every((request) => request.startsWith('GET ')));
	const [after] = await run({ ...MANUFACTURERS, operation: 'get', key });
	assert.equal(after.Description, 'T8 changed');
	const [written] = await run({ ...update, expectedDataVersion: after.DataVersion });
	assert.equal(written.Description, 'T8 node');
});

test('the node refuses unknown and misspelled fields and a fraction itself', T, async () => {
	const create = { ...SUPPLIES, operation: 'create', idempotencyKey: 'real:refused' };
	const row = { Product_Key: HAMMER, Quantity: 1, Price: 1, Amount: 1 };
	const cases: Array<[IDataObject, RegExp, string?]> = [
		[{ Date: '2026-11-20', Nope: 1 }, /cannot be written to Document_SupplierInvoice: Nope\./],
		[{ Date: '2026-11-20', Warehous: CENTRAL }, /: Warehous\./],
		[{ Date: '2026-11-20', Products: [{ ...row, Qty: 1 }] }, /: Products\.Qty\./],
		[
			{ Date: '2026-11-20', Products: [{ ...row, Quantity: 2.5 }] },
			/Expected a whole number/,
			'INVALID_INPUT',
		],
	];
	for (const [data, message, code = 'NAME_NOT_FOUND'] of cases) {
		const refused = await failure({ ...create, data });
		assert.equal(refused.code, code);
		assert.match(refused.message, message);
		assert.ok(refused.sent.every((request) => request === 'GET $metadata'));
	}
});

test('a cut name gets a warning; a dangling key and a negative number do not', T, async () => {
	const [cut] = await run({
		...PRODUCTS,
		operation: 'create',
		idempotencyKey: 'real:long',
		data: { Description: 'A product name of more than twenty-five characters', Kind: 'Goods' },
	});
	assert.equal(cut.Description, 'A product name of more th');
	assert.deepEqual(cut._warnings, [
		'Field Description: 1C stored a different value (possibly truncated or ignored)',
	]);
	// 1C accepts a reference to nothing and a negative quantity as they are.
	const row = { Product_Key: NO_SUCH_KEY, Quantity: -5, Price: 10, Amount: -50 };
	const [invoice] = await run({
		...SUPPLIES,
		operation: 'create',
		idempotencyKey: 'real:dangling',
		data: { Date: '2026-11-20', Warehouse_Key: NO_SUCH_KEY, Products: [row] },
	});
	assert.equal(invoice.Warehouse_Key, NO_SUCH_KEY);
	assert.deepEqual(invoice.Products, [{ Ref_Key: invoice.Ref_Key, LineNumber: 1, ...row }]);
	assert.equal(invoice._warnings, undefined);
});

test('1C refuses an unknown enumeration value; the node a document with no date', T, async () => {
	const kind = await failure({
		...PRODUCTS,
		operation: 'create',
		idempotencyKey: 'real:kind',
		data: { Description: 'Bad kind', Kind: 'Nope' },
	});
	assert.equal(kind.code, 'INVALID_VALUE');
	assert.match(kind.description, /^1C error code 4: .*ProductKinds/);
	const undated = await failure({
		...SUPPLIES,
		operation: 'create',
		idempotencyKey: 'real:undated',
		data: { Warehouse_Key: CENTRAL },
	});
	// 1C would answer 500 with code -1 and 'Значение поля "Дата" не может быть пустой датой'.
	assert.equal(undated.code, 'INVALID_INPUT');
	assert.match(undated.message, /^Data needs a Date for a new document/);
	assert.ok(undated.sent.every((request) => request === 'GET $metadata'));
});

test('G11: a number 1C cuts in a table row gets a warning', T, async () => {
	const row = { Product_Key: HAMMER, Quantity: 1, Price: 12345678901, Amount: 1 };
	const [invoice] = await run({
		...SUPPLIES,
		operation: 'create',
		idempotencyKey: 'real:g11',
		data: { Date: '2026-11-20', Warehouse_Key: CENTRAL, Products: [row] },
	});
	// The field holds 10 digits, so 1C stores 9999999999.
	assert.equal((invoice.Products as IDataObject[])[0].Price, 9999999999);
	assert.match(String(invoice._warnings), /Products/);
});

test('T11: a sale above stock is saved, and Post is refused with its reason', T, async () => {
	const key = await created(SALES, 'real:above', ABOVE_STOCK);
	const refused = await failure({ ...SALES, operation: 'post', key, operational: false });
	assert.deepEqual([refused.code, refused.status], ['REFUSED_BY_1C', '500']);
	// 1C sends this line only; the configuration's own message about the product is lost.
	assert.match(
		refused.description,
		/^1C error code -1: Не удалось провести "Sales invoice \d+ от /,
	);
	const [invoice] = await run({ ...SALES, operation: 'get', key, fields: ['Posted'] });
	assert.equal(invoice.Posted, false);
});

test('RS3: with On Error = continue the item keeps the reason of 1C', T, async () => {
	const key = await created(SALES, 'real:above', ABOVE_STOCK);
	const [item] = await run({ ...SALES, operation: 'post', key }, { continueOnFail: true });
	assert.equal(item.error, MESSAGES.REFUSED_BY_1C);
	assert.match(JSON.stringify(item), /Не удалось провести/);
});

test('T11: operational posting works for a document dated now, not an old one', T, async () => {
	const post = { ...SALES, operation: 'post', operational: true };
	const old = { Date: '2026-11-20T11:00:00', Warehouse_Key: DEPOT };
	const refused = await failure({ ...post, key: await created(SALES, 'real:old', old) });
	assert.equal(refused.code, 'REFUSED_BY_1C');
	assert.match(refused.description, /Документ не может быть проведен оперативно/);
	assert.match(refused.sent[refused.sent.length - 1], /\/Post\?PostingModeOperational=true&/);
	const key = await created(SALES, 'real:now', { Date: nowLocal('UTC'), Warehouse_Key: DEPOT });
	const posted = { Ref_Key: key, Posted: true, DeletionMark: false };
	assert.deepEqual(await run({ ...post, key }), [posted]);
	assert.deepEqual(await run({ ...post, key }), [{ ...posted, _changed: false }]);
});

test('a posted document is not updated or marked until it is unposted', T, async () => {
	const dated = { Date: '2026-11-21T10:00:00', Warehouse_Key: DEPOT };
	const key = await created(SALES, 'real:posted', dated);
	await run({ ...SALES, operation: 'post', key });
	const update = { ...SALES, operation: 'update', key, data: { Warehouse_Key: CENTRAL } };
	const mark = { ...SALES, operation: 'setDeletionMark', key, mark: true };
	for (const [parameters, message] of [
		[update, 'The document is posted. Unpost it, update, then post again.'],
		[mark, 'Unpost the document first.'],
	] as const) {
		const refused = await failure(parameters);
		assert.deepEqual([refused.code, refused.message], ['CONFIGURATION', message]);
		assert.ok(refused.sent.every((request) => request.startsWith('GET ')));
	}
	const [unposted] = await run({ ...SALES, operation: 'unpost', key });
	assert.equal(unposted.Posted, false);
	const [updated] = await run(update);
	assert.equal(updated.Warehouse_Key, CENTRAL);
	const [marked] = await run(mark);
	assert.equal(marked.DeletionMark, true);
	const refused = await failure({ ...SALES, operation: 'post', key });
	assert.equal(refused.code, 'CONFIGURATION');
	assert.match(refused.message, /marked for deletion/);
});

test('Post of a key that does not exist is NOT_FOUND, and no action is sent', T, async () => {
	const missing = await failure({ ...SALES, operation: 'post', key: NO_SUCH_KEY });
	assert.deepEqual([missing.code, missing.status], ['NOT_FOUND', '404']);
	assert.equal(missing.description, '1C error code 9: Экземпляр сущности не найден');
	assert.ok(missing.sent.every((request) => request.startsWith('GET ')));
});

test('a balance below zero shows as it is, and as not available', T, async () => {
	const key = await created(SALES, 'real:all-tuica', {
		Date: '2026-11-20T12:00:00',
		Warehouse_Key: CENTRAL,
		Products: [{ Product_Key: TUICA, Quantity: 24, Price: 140, Amount: 3360 }],
	});
	await run({ ...SALES, operation: 'post', key });
	// 1C checks stock only at the document's own moment, so the earlier sale of 4 still posts.
	await run({ ...SALES, operation: 'post', key: UNPOSTED_SALE });
	const [exact] = (await check('tuica')).items;
	assert.deepEqual([exact.available, exact.quantity], [false, -4]);
	const [yesNo] = (await check('tuica', { stockDisplay: 'yesNo' })).items;
	assert.deepEqual([yesNo.available, yesNo.stock], [false, 'out of stock']);
});

test('T9: without the read right ACCESS_DENIED, and the product check stops', T, async () => {
	const limited = { user: 'limited' };
	const denied = await failure({ ...WAREHOUSES, operation: 'getMany' }, limited);
	assert.deepEqual(
		[denied.code, denied.status, denied.description],
		['ACCESS_DENIED', '401', '1C error code 20: Доступ запрещен'],
	);
	assert.match(denied.message, /, or only to some of its records\. .* add a filter/);
	// The user may read the catalog, but not the stock register.
	const stopped = await failure({ ...PRODUCT, searchText: 'hammer' }, limited);
	assert.equal(stopped.code, 'ACCESS_DENIED');
	assert.match(stopped.sent[stopped.sent.length - 1], /^GET AccumulationRegister_\w+\/Balance\?/);
	const { items } = await check('hammer', NAMES_ONLY, limited);
	assert.deepEqual(column(items, 'name'), ['Hammer 16 oz "Pro"']);
});

const READER_WRITES: IDataObject[] = [
	{ ...WAREHOUSES, operation: 'create', idempotencyKey: 'real:t9', data: { Description: 'T9' } },
	{ ...PRODUCTS, operation: 'update', key: HAMMER, data: { Description: 'T9' } },
	{ ...PRODUCTS, operation: 'setDeletionMark', key: HAMMER, mark: true },
	{ ...SALES, operation: 'unpost', key: DEPOT_SALE },
];

test('T9: 1C refuses each write of a read-only user, and nothing changes', T, async () => {
	for (const parameters of READER_WRITES) {
		const refused = await failure(parameters, { user: 'reader' });
		assert.equal(refused.description, '1C error code -1: Нарушение прав доступа!');
	}
	assert.equal(await count('Catalog_Warehouses'), 4);
	const [hammer] = await run({ ...PRODUCTS, operation: 'get', key: HAMMER });
	assert.deepEqual([hammer.Description, hammer.DeletionMark], ['Hammer 16 oz "Pro"', false]);
	const [sale] = await run({ ...SALES, operation: 'get', key: DEPOT_SALE, fields: ['Posted'] });
	assert.equal(sale.Posted, true);
});

test('RS2: a write without the right is ACCESS_DENIED, like a read', T, async () => {
	for (const parameters of READER_WRITES) {
		const refused = await failure(parameters, { user: 'reader' });
		assert.equal(refused.code, 'ACCESS_DENIED');
	}
});

test('T19: as an AI tool the product check answers in bands, 10 items at most', T, async () => {
	const parameters = { ...PRODUCT, stockDisplay: 'bands', searchText: 'hammer' };
	const rawParameters = { ...parameters, searchText: "={{ $fromAI('search') }}" };
	const [answer] = await run(parameters, { ...TOOL, rawParameters });
	assert.deepEqual(answer.items, [
		{
			id: HAMMER,
			name: 'Hammer 16 oz "Pro"',
			code: '000000015',
			available: true,
			stock: 'in stock',
			price: 189.99,
			currency: 'MDL',
			pricesIncludeVat: true,
		},
	]);
	// Every code holds these digits.
	const many = await check('0000000', { maxProducts: 50 }, TOOL);
	assert.deepEqual([many.found, many.more], [10, true]);
});

test('T19: as an AI tool Get Many and Search return only the chosen fields', T, async () => {
	const filters = { conditions: [{ field: 'Kind', operator: 'eq', value: 'Service' }] };
	const read = { ...PRODUCTS, operation: 'getMany', filters, fields: ['Description'] };
	const { items = [], sent } = await attempt(read, TOOL);
	assert.equal(items.length, 2);
	for (const item of items) assert.deepEqual(Object.keys(item).sort(), ['Description', 'Ref_Key']);
	assert.match(sent[sent.length - 1], /&allowedOnly=true&/);
	const search = { ...read, operation: 'search', searchText: 'nuts & bolts', filters: {} };
	assert.deepEqual(column(await run(search, TOOL), 'Description'), ['Nuts & bolts set M8']);
});

test('T19: an agent gets our text for a rights error, "unavailable" for a login', T, async () => {
	const read = { ...WAREHOUSES, operation: 'getMany', fields: ['Description'] };
	assert.deepEqual(await run(read, { ...TOOL, user: 'limited' }), [
		{ error: 'ACCESS_DENIED', message: MESSAGES.ACCESS_DENIED },
	]);
	assert.deepEqual(await run(read, { ...TOOL, user: 'nobody' }), [
		{ error: 'AUTH_FAILED', message: MESSAGES.UNAVAILABLE },
	]);
});

test('G1: a platform refusal is no query error and keeps its text', T, async () => {
	// The Training version answers any password with HTTP 400 and {"#exception": ..., "exception": {"descr": ...}}.
	const wrong = { credential: { password: 'secret' } };
	const refused = await failure(READ, wrong);
	assert.notEqual(refused.code, 'BAD_QUERY');
	assert.match(refused.description, /допустимы только пустые пароли/);
	const [agent] = await run(READ, { ...TOOL, ...wrong });
	assert.equal(agent.message, MESSAGES.UNAVAILABLE);
});

test('G1: two reads at the same moment both succeed', T, async () => {
	// The base has one session: 1C refuses one or both of two reads that meet, with the same kind of body.
	for (let pair = 0; pair < 20; pair++) {
		const rows = await Promise.all([
			run({ ...PRODUCTS, operation: 'getMany', limit: 5 }),
			run({ ...WAREHOUSES, operation: 'getMany', limit: 5 }),
		]);
		assert.deepEqual([rows[0].length, rows[1].length], [5, 4]);
	}
});

test('T16: Return All reads all 2,000 records of the Training limit, none twice', T, async () => {
	for (let n = (await count('Catalog_Manufacturers')) as number; n < 2000; n++) {
		await raw('POST', 'Catalog_Manufacturers', { Description: `Filler ${n}` });
	}
	const all = { ...MANUFACTURERS, operation: 'getMany', returnAll: true, fields: ['Code'] };
	const { items = [], sent } = await attempt(all);
	assert.equal(items.length, 2000);
	assert.equal(new Set(column(items, 'Ref_Key')).size, 2000);
	// A page of 500, the keys of the whole list, and the rest in larger pages.
	const [first, keys, ...rest] = sent.filter((request) => request.includes('Manufacturers'));
	assert.match(first, /\$top=500&\$skip=0&/);
	assert.match(keys, /\$select=Ref_Key&\$top=100001&/);
	assert.ok(rest.length >= 1 && rest.length <= 2, rest.join('\n'));
	const full = await failure({
		...MANUFACTURERS,
		operation: 'create',
		idempotencyKey: 'real:2001',
		data: { Description: 'One too many' },
	});
	assert.equal(full.code, 'REFUSED_BY_1C');
	assert.match(full.description, /Достигнуто ограничение учебной версии - 'Manufacturers'/);
});

test('RS4: as an AI tool Get Many says when it returns only a part', T, async () => {
	const rows = await run({ ...MANUFACTURERS, operation: 'getMany', fields: ['Description'] }, TOOL);
	assert.ok(rows.length <= 50);
	assert.ok(rows.some((row) => row.truncated === true || row.more === true));
});

test('T15: the trigger emits a new document once, then its change, nothing else', T, async () => {
	const state: IDataObject = {};
	const events = async () => (await poll(state)).map((item) => [item.Ref_Key, item._event]);
	assert.deepEqual(await events(), []);
	const now = nowLocal('UTC');
	const key = await created(SALES, `real:t15 ${now}`, { Date: now, Warehouse_Key: DEPOT });
	assert.deepEqual(await events(), [[key, 'new']]);
	assert.deepEqual(await events(), []);
	await raw('PATCH', `Document_SalesInvoice(guid'${key}')`, { Warehouse_Key: CENTRAL });
	assert.deepEqual(await events(), [[key, 'changed']]);
	// Dated before the look-back hour.
	const old = new Date(Date.parse(`${now}Z`) - 3 * 3_600_000).toISOString().slice(0, 19);
	await created(SALES, `real:t15 old ${now}`, { Date: old, Warehouse_Key: DEPOT });
	assert.deepEqual(await events(), []);
	await run({ ...SALES, operation: 'setDeletionMark', key, mark: true });
	assert.deepEqual(await events(), []);
});

test('T15: with Only Posted the trigger emits a document when it is posted', T, async () => {
	const state: IDataObject = {};
	const onlyPosted = { onlyPosted: true };
	assert.deepEqual(await poll(state, onlyPosted), []);
	const now = nowLocal('UTC');
	const key = await created(SALES, `real:t15 posted ${now}`, { Date: now, Warehouse_Key: DEPOT });
	assert.deepEqual(await poll(state, onlyPosted), []);
	await run({ ...SALES, operation: 'post', key });
	const emitted = await poll(state, onlyPosted);
	assert.deepEqual(
		emitted.map((item) => [item.Ref_Key, item.Posted, item.Date, item._event]),
		[[key, true, now, 'new']],
	);
});

test('RS5: the trigger returns the numbers of a table row as numbers', T, async () => {
	const state: IDataObject = {};
	const withRows = { fields: ['Products'] };
	await poll(state, withRows);
	const now = nowLocal('UTC');
	await created(SALES, `real:rs5 ${now}`, {
		Date: now,
		Warehouse_Key: DEPOT,
		Products: [{ Product_Key: HAMMER, Quantity: 2, Price: 190, Amount: 380 }],
	});
	const [invoice] = await poll(state, withRows);
	const [row] = invoice.Products as IDataObject[];
	assert.deepEqual([row.LineNumber, row.Quantity, row.Price, row.Amount], [1, 2, 190, 380]);
});

test('the HTTP service: each refusal has its code and text; OData answers after', T, async () => {
	const refusal = async (parameters: IDataObject, opts?: Options) => {
		const refused = await failure({ ...SERVICE, ...parameters }, opts);
		return [refused.code, refused.status, refused.message, refused.description];
	};
	const noGet = ['NOT_SUPPORTED', '405', 'The HTTP service answered 405.', ''];
	assert.deepEqual(await refusal({ method: 'GET' }), noGet);
	// The path is case-sensitive.
	const [code, status, message] = await refusal({ method: 'POST', path: 'Setup/Run' });
	assert.deepEqual([code, status], ['NOT_PUBLISHED', '404']);
	assert.match(String(message), /^No HTTP service at this path\./);
	assert.deepEqual(await refusal({ method: 'POST' }, { user: 'reader' }), [
		'ACCESS_DENIED',
		'403',
		MESSAGES.ACCESS_DENIED,
		'Недостаточно прав для использования ресурса с данным HTTP методом',
	]);
	// The users exist already, so the handler fails; 1C sends only the first line of its error.
	assert.deepEqual(await refusal({ method: 'POST' }), [
		'SERVER_ERROR',
		'500',
		MESSAGES.SERVER_ERROR,
		'{CommonModule.Setup.Module(20)}: Ошибка при вызове метода контекста (Write)',
	]);
	assert.equal((await run({ ...WAREHOUSES, operation: 'getMany', fields: ['Code'] })).length, 4);
});

test('Apache takes the longest search and answers 414 to a 4,000-letter filter', T, async () => {
	const words = ['я'.repeat(25), 'ё'.repeat(25), 'е'.repeat(25), 'ш'.repeat(22)].join(' ');
	assert.equal((await check(words, NAMES_ONLY)).found, 0);
	const name = `Description eq '${'я'.repeat(950)}'`;
	const rawFilter = [name, name, name, name].join(' or ');
	const long = await failure({ ...PRODUCTS, operation: 'getMany', rawFilter });
	assert.deepEqual(
		[long.code, long.status, long.message],
		['REQUEST_TOO_LARGE', '414', MESSAGES.REQUEST_TOO_LARGE],
	);
});

test('T13: an address with no publication, and a server that is down', T, async () => {
	const missing = { credential: { baseUrl: `${ROOT}/nosuch` } };
	const person = await failure(READ, missing);
	assert.deepEqual(
		[person.code, person.status, person.message],
		['NOT_PUBLISHED', '404', MESSAGES.NOT_PUBLISHED],
	);
	assert.deepEqual(await run(READ, { ...TOOL, ...missing }), [
		{ error: 'NOT_PUBLISHED', message: MESSAGES.UNAVAILABLE },
	]);
	const down = await failure(READ, { credential: { baseUrl: 'http://127.0.0.1:9/sales' } });
	assert.deepEqual([down.code, down.message], ['UNREACHABLE', MESSAGES.UNREACHABLE]);
	// A read is tried three times.
	assert.equal(down.sent.length, 3);
});

const REBUILD = { ...SLOW, skip: IS_ONEC_REAL ? false : 'only the container onec-real is rebuilt' };

test('T13: during a rebuild a read gives rows or AUTH_FAILED', REBUILD, async (t) => {
	// Loads the object list for both users; the node keeps it for an hour.
	assert.deepEqual(await readAsBoth(), { person: 'ok', agent: 'ok', rows: 1 });
	const build = spawn(BUILD, { stdio: 'ignore' });
	const exit = new Promise<number | null>((resolve) => build.once('exit', resolve));
	let building = true;
	void exit.then(() => {
		building = false;
	});
	// Until Apache restarts, the answers come from the old base. Then the new base has no users for a moment.
	const noUsers = {
		person: `AUTH_FAILED: ${MESSAGES.AUTH_FAILED}`,
		agent: `AUTH_FAILED: ${MESSAGES.UNAVAILABLE}`,
	};
	let refused: { person: string; agent: string } | undefined;
	// The reads stop at the first refusal or empty catalog: a later read could meet the build's own requests, and 1C
	// then refuses one of the two.
	while (building && refused === undefined) {
		const answer = await readAsBoth();
		if (answer.person !== 'ok' || answer.agent !== 'ok') refused = answer;
		else if (answer.rows === 0) break;
		else await sleep(100);
	}
	// A read that met the build's own request breaks the build, so the build then runs once more, alone.
	if ((await exit) !== 0) execFileSync(BUILD, { stdio: 'ignore' });
	t.diagnostic(`seen during the rebuild: ${JSON.stringify(refused ?? 'no refusal')}`);
	for (const side of ['person', 'agent'] as const) {
		if (refused && refused[side] !== 'ok') assert.equal(refused[side], noUsers[side]);
	}
	assert.equal((await check('hammer')).items[0].quantity, 17);
});
