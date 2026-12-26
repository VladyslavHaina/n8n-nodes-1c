import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { loadOptions } from '../../nodes/OneC/loadOptions';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { uuidFromKey } from '../../nodes/shared/uuid';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import {
	createExecuteContext,
	createLoadOptionsContext,
	createPollContext,
} from '../helpers/fake-context.cjs';
import { oneCTriggerV1, oneCV2 } from '../helpers/one-c.cjs';
import { IS_ONEC_REAL } from '../helpers/onec-real.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// Version 2 of the node, our 1C extension and the trigger against the real 1C: Training version 8.3.27 in the
// container onec-real, base "trade". It serves one request at a time and every user has an empty password.
const REAL = process.env.ONEC_REAL_URL;
const BASE = `${REAL}${TRADE_BASE}`;
const skip = REAL === undefined ? 'set ONEC_REAL_URL, for example http://127.0.0.1:18080' : false;
const T = { timeout: 60_000, skip };

const ITEMS = 'Catalog_Номенклатура';
const WAREHOUSES = 'Catalog_Склады';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const SALES = 'Document_РеализацияТоваровУслуг';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const RATES = 'InformationRegister_КурсыВалют';
const BARCODES = 'InformationRegister_Штрихкоды';
const ACCOUNTS = 'ChartOfAccounts_Хозрасчетный';
const MISSING = '11111111-1111-1111-1111-111111111111';
const TOOL = { nodeType: 'oneCTool' as const };

const NOT_INSTALLED = /^This needs the Polidataverse extension in 1C, and 1C did not answer/;
const NO_ROLE =
	'The 1C user may not use the extension. Give the user the role "Access to the n8n service" (n8n_Доступ). A user with full rights needs it too.';
const SAFE_MODE =
	'The extension runs in safe mode. An administrator can clear Safe mode for it in Configuration extensions.';
const NO_COMMANDS =
	'This 1C configuration has no standard additional reports and data processors subsystem.';
const PARTLY = / Until then 1C may refuse /;
const LOGGED = /(?:^| )Request [0-9a-f-]{36} in 1C's event log\.$/;

// The tests write to the base and load the extension, so the base is rebuilt before and after (12 seconds each).
const SCRIPTS = path.resolve(__dirname, '../../../test/real-1c/trade');
const rebuild = () => {
	execFileSync(`${SCRIPTS}/build.sh`, { stdio: 'pipe' });
};
if (IS_ONEC_REAL) {
	before(rebuild);
	after(rebuild);
}

/** extension.sh without its last step: 1C as it is just after the extension was added, in Safe mode and with no roles. */
function install(): void {
	// On another address the extension must be there already.
	if (!IS_ONEC_REAL) return;
	const script = `${SCRIPTS}/extension.sh`;
	const steps = readFileSync(script, 'utf8').replace(/\ncurl .*\n$/, '\n');
	execFileSync('bash', ['-c', steps, script], { stdio: 'pipe' });
}

const headers = (user: string) => ({
	Authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}`,
	'Content-Type': 'application/json',
	Accept: 'application/json',
});

/** The last step of extension.sh: the role for all five users, and Safe mode on or off. */
async function setSafeMode(mode: 'safe' | 'unsafe'): Promise<void> {
	const request = { method: 'POST', headers: headers('n8n'), body: mode };
	assert.equal((await fetch(`${BASE}/hs/setup/extension`, request)).status, 204);
}

interface Call extends ExecuteContextOptions {
	user?: string;
	access?: 'read' | 'readWrite';
}

interface Failure {
	message: string;
	description?: string | null;
}

type Row = [field: string, operator: string, value: unknown];

const credentials = (user = 'n8n', access = 'readWrite') => ({
	oneCODataApi: { baseUrl: BASE, username: user, password: '', access },
});

/** The node in version 2. */
function context({ user, access, ...options }: Call): FakeExecuteContext {
	const fn = createExecuteContext({ credentials: credentials(user, access), ...options });
	const node = fn.getNode();
	fn.getNode = () => ({ ...node, typeVersion: 2 });
	return fn;
}

async function output(fn: FakeExecuteContext): Promise<INodeExecutionData[]> {
	return (await oneCV2.execute.call(fn))[0];
}

async function run(parameters: IDataObject, call: Call = {}): Promise<IDataObject[]> {
	return (await output(context({ parameters, ...call }))).map((item) => item.json);
}

async function failure(attempt: Promise<unknown>): Promise<Failure> {
	const fail = () => assert.fail('the node did not fail');
	return (await attempt.then(fail, (error: unknown) => error)) as Failure;
}

const record = (operation: string, entitySet: string, extra: IDataObject = {}) => {
	return { resource: 'record', operation, entitySet, ...extra };
};
const register = (operation: string, name: string, extra: IDataObject = {}) => {
	return { resource: 'register', operation, register: name, ...extra };
};
const query = (queryText: string, values: IDataObject[] = [], limit = 50) => {
	const queryParameters = { parameters: values };
	return { resource: 'query', operation: 'run', queryText, limit, queryParameters };
};
const together = (records: IDataObject[], extra: IDataObject = {}) => {
	return { resource: 'record', operation: 'saveTogether', records, ...extra };
};
const CHECK = { resource: 'metadata', operation: 'checkConnection' };
const where = (...rows: Row[]) => ({
	conditions: rows.map(([field, operator, value]) => ({ field, operator, value })),
});
const create = (entitySet: string, idempotencyKey: string, data: IDataObject, options = {}) => {
	return record('create', entitySet, { idempotencyKey, dataMode: 'json', data, options });
};
const form = (value: IDataObject) => ({
	dataMode: 'form',
	columns: { mappingMode: 'defineBelow', value },
});

/** The key and version of each client, item and order: a refused save must leave all of them as they were. */
const snapshot = () => {
	const parts = ['Справочник.Контрагенты', 'Справочник.Номенклатура', 'Документ.ЗаказКлиента'].map(
		(table) => `ВЫБРАТЬ Т.Ссылка КАК Record, Т.ВерсияДанных КАК Version ИЗ ${table} КАК Т`,
	);
	return run(query(`${parts.join(' ОБЪЕДИНИТЬ ВСЕ ')} УПОРЯДОЧИТЬ ПО Record`, [], 1000));
};

/** A change that another program makes in 1C, as the user Интеграция. */
async function other(method: string, address: string, body?: IDataObject): Promise<IDataObject> {
	const url = `${BASE}/odata/standard.odata/${encodeURI(address)}?$format=json`;
	const request = { method, headers: headers('Интеграция'), body: JSON.stringify(body) };
	const response = await fetch(url, request);
	const text = await response.text();
	assert.ok(response.ok, `${method} ${address}: ${response.status} ${text}`);
	return (text === '' ? {} : JSON.parse(text)) as IDataObject;
}
/** A call of the extension without the node, which may not know a new field yet. Without a body it is a GET. */
async function extension(action: string, body?: IDataObject, user = 'n8n') {
	const method = body === undefined ? 'GET' : 'POST';
	const request = { method, headers: headers(user), body: body && JSON.stringify(body) };
	const response = await fetch(`${BASE}/hs/n8n-polidataverse/v1/${encodeURI(action)}`, request);
	return { status: response.status, json: (await response.json()) as IDataObject };
}
/** Status, code and message of a refusal. */
async function refusal(...call: Parameters<typeof extension>) {
	const { status, json } = await extension(...call);
	const { code, message } = json.error as IDataObject;
	return [status, code, message];
}
const at = (set: string, key: unknown) => `${set}(guid'${String(key)}')`;

const ALL_EVENTS = ['created', 'saved', 'posted', 'unposted', 'marked', 'deleted'];
const EVENTS = {
	watch: 'extension',
	extensionSets: [ORDERS, CLIENTS],
	extensionEvents: ALL_EVENTS,
	ignoreOwn: false,
	includeRecord: true,
};
const COMPARE = {
	watch: 'compare',
	compareSet: CLIENTS,
	compareEvents: ['new', 'changed', 'deleted'],
};

interface Poll {
	user?: string;
	mode?: 'manual';
	/** Collects the failed executions that a poll reports while it goes on. */
	gaps?: string[];
}

async function poll(state: IDataObject, parameters: IDataObject, { user, mode, gaps }: Poll = {}) {
	const options = { credentials: credentials(user), parameters, staticData: state, mode };
	const fn = createPollContext(options);
	fn.__emitError = (error) => {
		if (gaps === undefined) throw error;
		gaps.push(error.message);
	};
	const items = await oneCTriggerV1.poll.call(fn);
	return items === null ? [] : items[0].map((item) => item.json);
}

/** Each event as its name, with "new" for a new record. */
const events = (items: IDataObject[]) =>
	items.map((item) => `${String(item._event)}${item._isNew === true ? ' new' : ''}`);

// ---- 1C without the extension ----

test('without the extension, all that needs it says how to get it', T, async () => {
	const print = { resource: 'printForm', entitySet: ORDERS };
	const file = { resource: 'file', entitySet: ORDERS, key: IDS.orderDraft };
	for (const parameters of [
		query('ВЫБРАТЬ 1 КАК A'),
		together([{ object: CLIENTS, sourceId: 'ext-none', data: { Description: 'x' } }]),
		{ resource: 'report', operation: 'getMany' },
		{ resource: 'report', operation: 'run', report: 'Продажи', reportFormat: 'rows' },
		{ ...print, operation: 'getMany' },
		{ ...print, operation: 'print', printKeys: IDS.orderDraft, printForm: 'Счет' },
		{ ...file, operation: 'getMany' },
	]) {
		const label = `${parameters.resource}.${parameters.operation}`;
		assert.match((await failure(run(parameters))).message, NOT_INSTALLED, label);
	}
	assert.match((await failure(poll({}, EVENTS))).message, NOT_INSTALLED);
	const lists = createLoadOptionsContext({ credentials: credentials() });
	assert.match((await failure(loadOptions.getReports.call(lists))).message, NOT_INSTALLED);
	const [told] = await run(query('ВЫБРАТЬ 1 КАК A'), TOOL);
	// An AI agent cannot install anything, so it is told only that 1C does not answer.
	assert.deepEqual(told, { error: 'NOT_PUBLISHED', message: MESSAGES.UNAVAILABLE });
	assert.deepEqual(
		await run(record('getMany', CLIENTS, { filters: where(['Code', 'eq', 'x']) })),
		[],
	);
});

test('Check Connection counts the published objects, and says why the rest is off', T, async () => {
	const [{ extension, problems, nodeVersion, ...checked }] = await run(CHECK, { access: 'read' });
	assert.match(String(nodeVersion), /^\d+\.\d+\.\d+$/);
	assert.match((problems as string[])[0], /^Queries, reports, .* do not work\./);
	assert.deepEqual(checked, {
		access: 'read',
		connection: 'direct',
		publishedObjects: {
			accumulationRegister: 4,
			accountingRegister: 2,
			informationRegister: 5,
			chartOfAccounts: 1,
			document: 5,
			catalog: 7,
			chartOfCharacteristicTypes: 1,
		},
	});
	const { installed, reason } = extension as IDataObject;
	assert.equal(installed, false);
	assert.match(String(reason), NOT_INSTALLED);
});

// ---- Version 2 reads, on the clean base ----

test('Record > Get gives the names of links, also in table rows', T, async () => {
	const [order] = await run(record('get', ORDERS, { key: IDS.orderPosted }));
	assert.deepEqual(
		[order['Контрагент_Name'], order['Склад_Name'], order['ДокументОснование_Name']],
		[
			'ÎI Popescu Ion',
			'Depozitul central Chișinău',
			'ЗаказКлиента ЗК00-000001 от 20.11.2026 10:15:00',
		],
	);
	const row = { Номенклатура_Key: IDS.bosch, Номенклатура_Name: 'Mașină de spălat Bosch Serie 4' };
	const numbers = { LineNumber: 1, Количество: 1, Цена: 7499, Сумма: 7499 };
	assert.deepEqual(order['Товары'], [{ Ref_Key: IDS.orderPosted, ...row, ...numbers }]);
	assert.equal(Object.keys(order).filter((name) => name.includes('Presentation')).length, 0);
	const plain = { key: IDS.orderPosted, options: { names: false, includeTables: false } };
	const [bare] = await run(record('get', ORDERS, plain));
	assert.deepEqual([bare['Контрагент_Name'], bare['Товары']], [undefined, undefined]);
	// An empty link has a key and a name, both null.
	const [folder] = await run(record('get', ITEMS, { key: IDS.folderPhones }));
	assert.deepEqual([folder.Parent_Key, folder.Parent_Name], [null, null]);
});

test('Record > Get Many and Search give a name chosen without its key', T, async () => {
	const options = {
		fields: ['Number', 'Контрагент_Name'],
		orderBy: { rules: [{ field: 'Date', direction: 'desc' }] },
	};
	const orders = record('getMany', ORDERS, { limit: 5, options });
	const expected = [
		{ Ref_Key: IDS.orderPosted, Number: 'ЗК00-000002', Контрагент_Name: 'ÎI Popescu Ion' },
		{ Ref_Key: IDS.orderDraft, Number: 'ЗК00-000001', Контрагент_Name: 'Alfa-Trade SRL' },
	];
	assert.deepEqual(await run(orders), expected);
	assert.deepEqual(await run(orders, TOOL), expected);
	const chosen = { searchText: 'masina', limit: 5, options: { fields: ['Code', 'Parent_Name'] } };
	const found = await run(record('search', ITEMS, chosen));
	assert.deepEqual(
		found.map((item) => item.Parent_Name),
		['Electrocasnice', 'Electrocasnice'],
	);
});

test('Register > balances and turnovers grouped by a dimension have its names', T, async () => {
	const grouped = register('balance', STOCK, { dimensions: ['Склад'] });
	const fn = context({ parameters: grouped });
	const byWarehouse = (await output(fn)).map((item) => item.json);
	assert.deepEqual(byWarehouse, [
		{
			Склад_Key: IDS.warehouseCentral,
			Склад_Name: 'Depozitul central Chișinău',
			ВНаличииBalance: 60,
		},
		{ Склад_Key: IDS.warehouseBalti, Склад_Name: 'Magazinul Bălți', ВНаличииBalance: 11 },
	]);
	// The names came with the first read, not after a refusal.
	assert.equal(fn.requests.filter(({ url }) => !url.endsWith('$metadata')).length, 1);
	const year = { startPeriod: '2026-10-01', endPeriod: '2026-12-31' };
	const options = { fields: ['КоличествоTurnover'] };
	const turnovers = { ...year, dimensions: ['Контрагент'], options };
	const sold = await run(register('turnovers', 'AccumulationRegister_Продажи', turnovers));
	const lines = sold.map(
		(row) => `${String(row['Контрагент_Name'])} ${Number(row['КоличествоTurnover'])}`,
	);
	assert.deepEqual(lines.sort(), ['Alfa-Trade SRL 3', 'ÎI Popescu Ion 5', 'Ştefan şi Fiii SRL 1']);
	const [whole] = await run(register('balance', STOCK, { limit: 1 }));
	assert.deepEqual(Object.keys(whole).sort(), [
		'truncated',
		'ВНаличииBalance',
		'Номенклатура_Key',
		'Номенклатура_Name',
		'Склад_Key',
		'Склад_Name',
	]);
});

test('a link to a record that the user may not read has a key and no name', T, async () => {
	const get = record('get', ITEMS, { key: IDS.samsung });
	const [item] = await run(get, { user: 'limited' });
	assert.equal(item.Parent_Name, 'Телефоны');
	assert.equal(item['ЕдиницаИзмерения_Key'], IDS.unitPiece);
	assert.equal(item['ЕдиницаИзмерения_Name'], null);
});

// ---- The extension, just added ----

test(
	'a new extension: users need the role, and Safe mode is on',
	{ ...T, timeout: 120_000 },
	async () => {
		install();
		// Also a user with full rights: the extension runs in the mode of old configurations, 8.3.11.
		for (const user of ['reader', 'limited', 'bigorders', 'n8n']) {
			assert.equal((await failure(run(query('ВЫБРАТЬ 1 КАК A'), { user }))).message, NO_ROLE, user);
		}
		const [{ extension }] = await run(CHECK, { user: 'reader' });
		assert.equal((extension as IDataObject).reason, NO_ROLE);
		assert.equal((await failure(poll({}, EVENTS, { user: 'reader' }))).message, NO_ROLE);
		await setSafeMode('safe');
		assert.equal((await failure(poll({}, EVENTS))).message, SAFE_MODE);
		assert.deepEqual(await run(query('ВЫБРАТЬ 1 КАК A')), [{ A: 1 }]);
		await setSafeMode('unsafe');
		assert.deepEqual(await run(query('ВЫБРАТЬ 1 КАК A'), { user: 'reader' }), [{ A: 1 }]);
	},
);

test('Check Connection says what works in this base, and why the rest does not', T, async () => {
	const [{ extension }] = await run(CHECK, { user: 'Интеграция' });
	const { time, platform, capabilities, ...rest } = extension as IDataObject;
	assert.deepEqual(rest, {
		installed: true,
		api: 1,
		version: '1.2.0',
		safeMode: false,
		configuration: 'Торговля',
		configurationVersion: '',
		compatibilityMode: 'none',
		library: null,
		user: 'Интеграция',
		userInList: null,
		objects: { published: 21, readable: 21, writable: 21 },
		distributed: { extensionsInExchange: false, usedInDistributed: false },
	});
	assert.match(String(time), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
	assert.match(String(platform), /^8\.3\.27\./);
	const { pdf, ...others } = capabilities as Record<string, IDataObject>;
	assert.deepEqual(others, {
		query: { available: true },
		batch: { available: true },
		events: { available: true },
		reports: { available: false, reason: 'This 1C configuration has no reports.' },
		printForms: {
			available: false,
			reason: 'This 1C configuration has no standard print subsystem.',
		},
		files: { available: false, reason: 'This 1C configuration has no standard file subsystem.' },
		describe: { available: true },
		publish: { available: true },
		commands: { available: false, reason: NO_COMMANDS },
		eventLog: { available: true },
	});
	// The full platform saves PDF files, the Training version refuses.
	if (pdf.available !== true) assert.match(String(pdf.reason), /в учебной версии недоступны/);
});

test(
	'Check Connection says what this user may read and change, and which right is missing',
	T,
	async () => {
		const [{ extension: info }] = await run(CHECK, { user: 'limited' });
		const { objects, capabilities } = info as IDataObject;
		assert.deepEqual(objects, { published: 21, readable: 1, writable: 0 });
		const { pdf } = capabilities as Record<string, IDataObject>;
		assert.match(String(pdf.reason), /^The 1C user lacks the right Output \(Вывод\)/);
	},
);

test('reports, print forms and files say what this base does not have', T, async () => {
	assert.deepEqual(await run({ resource: 'report', operation: 'getMany' }), []);
	const report = { resource: 'report', report: 'Продажи' };
	const print = { resource: 'printForm', entitySet: ORDERS };
	const file = { resource: 'file', entitySet: ORDERS, key: IDS.orderDraft };
	const noReport = '1C has no report Продажи.';
	const noPrint = 'This 1C configuration has no standard print subsystem.';
	const noFiles = 'This 1C configuration has no standard file subsystem.';
	const cases: Array<[IDataObject, string]> = [
		[{ ...report, operation: 'describe' }, noReport],
		[{ ...report, operation: 'run', reportFormat: 'rows' }, noReport],
		[{ ...report, operation: 'run', reportFormat: 'pdf' }, noReport],
		[{ ...print, operation: 'getMany' }, noPrint],
		[{ ...print, operation: 'print', printKeys: IDS.orderDraft, printForm: 'Счет' }, noPrint],
		[{ ...file, operation: 'getMany' }, noFiles],
		[{ ...file, operation: 'download', fileObject: CLIENTS, fileKey: IDS.stefan }, noFiles],
		[{ ...file, operation: 'upload', fileName: 'Contract și Договор.txt' }, noFiles],
	];
	const binary = { data: { data: 'c2FsdXQ=', mimeType: 'text/plain' } };
	for (const [parameters, message] of cases) {
		const error = await failure(run(parameters, { items: [{ json: {}, binary }] }));
		assert.equal(error.message, message);
		assert.match(String(error.description), LOGGED);
	}
});

// ---- Version 1.2.0 of the extension, called without the node ----

test(
	'describe lists what the user may read, and gives fields, kinds and rights of one object',
	T,
	async () => {
		const list = async (user?: string) => {
			const { json } = await extension('describe', undefined, user);
			return json.objects as IDataObject[];
		};
		const all = await list();
		assert.equal(all.length, 21);
		assert.deepEqual(
			all.find(({ name }) => name === CLIENTS),
			{ name: CLIENTS, title: 'Контрагенты', create: true, update: true },
		);
		assert.ok(all.every(({ name }) => !String(name).includes('n8n_')));
		// Of the registers only those that take rows from outside, and only from who may write them.
		const writable = (objects: IDataObject[]) =>
			objects
				.filter(({ name, update }) => String(name).includes('Register_') && update === true)
				.map(({ name }) => name);
		assert.deepEqual(writable(all), [BARCODES, RATES, 'InformationRegister_пр_Очередь_11_0']);
		assert.deepEqual(writable(await list('reader')), []);
		assert.deepEqual(
			(await list('limited')).map(({ name }) => name),
			[ITEMS],
		);

		const { fields, tables, ...order } = (await extension(`describe?name=${ORDERS}`)).json;
		assert.deepEqual(order, {
			name: ORDERS,
			title: 'ЗаказКлиента',
			create: true,
			update: true,
			post: true,
			search: ['Number'],
			basedOn: [],
			added: [],
		});
		const field = (name: string) => (fields as IDataObject[]).find((one) => one.name === name);
		// Its role has the right Read without the right View, as that of a technical user often has.
		const read = (await extension(`describe?name=${ORDERS}`, undefined, 'reader')).json;
		assert.deepEqual([read.create, read.fields, read.tables], [undefined, fields, tables]);
		assert.deepEqual(field('Контрагент')?.types, [CLIENTS]);
		assert.deepEqual(field('ДокументОснование')?.types, [ORDERS, SALES]);
		assert.deepEqual([field('Date')?.types, field('Комментарий')?.length], [['dateTime'], 0]);
		assert.equal((tables as IDataObject[])[0].name, 'Товары');
		const item = (await extension(`describe?name=${ITEMS}`)).json.fields as IDataObject[];
		const { values } = item.find(({ name }) => name === 'ВидНоменклатуры') as IDataObject;
		assert.deepEqual((values as IDataObject[])[0], { value: 'Товар', title: 'Товар' });

		// OData gives an entry two accounts, and the amounts that are not of the balance once for each.
		const entries = 'AccountingRegister_Хозрасчетный';
		const names = ((await extension(`describe?name=${entries}`)).json.fields as IDataObject[]).map(
			({ name }) => name,
		);
		for (const name of ['Account', 'AccountDr', 'AccountCr', 'КоличествоDr', 'КоличествоCr']) {
			assert.ok(names.includes(name), name);
		}
		const unknown = (name: string) => [
			404,
			'name_not_found',
			`1C has no object ${name} that this user may read.`,
		];
		for (const name of ['Catalog_Нет', 'InformationRegister_n8n_Очередь']) {
			assert.deepEqual(await refusal(`describe?name=${name}`), unknown(name));
		}
		const hidden = `describe?name=${CLIENTS}`;
		assert.deepEqual(await refusal(hidden, undefined, 'limited'), unknown(CLIENTS));
	},
);

test('publish is for administrators, and one unknown name stops all of it', T, async () => {
	const { json } = await extension('publish', { objects: [ORDERS] });
	assert.deepEqual(json, {
		saved: false,
		added: [],
		already: [{ name: ORDERS, title: 'ЗаказКлиента' }],
		linkedNotPublished: [],
		publishedTotal: 21,
	});
	const denied = await refusal('publish', { objects: [ORDERS] }, 'reader');
	assert.deepEqual(denied.slice(0, 2), [403, 'access_denied']);
	const wrong = { objects: [ORDERS, 'InformationRegister_n8n_Очередь'], dryRun: false };
	assert.deepEqual((await refusal('publish', wrong)).slice(0, 2), [404, 'name_not_found']);
});

test('a query parameter without a type takes the one that 1C sees in the query', T, async () => {
	const numbers = async (condition: string, value: unknown, user?: string) => {
		const text = `ВЫБРАТЬ Т.Номер КАК N ИЗ Документ.ЗаказКлиента КАК Т ГДЕ ${condition} УПОРЯДОЧИТЬ ПО N`;
		const body = { text, parameters: [{ name: 'P', value }], limit: 10 } as IDataObject;
		const { status, json } = await extension('query', body, user);
		return status === 200 ? String(json.rows) : (json.error as IDataObject).message;
	};
	for (const client of ['ÎI Popescu Ion', IDS.popescu]) {
		assert.equal(await numbers('Т.Контрагент = &P', client), 'ЗК00-000002');
	}
	assert.equal(await numbers('Т.Контрагент В (&P)', ['ÎI Popescu Ion']), 'ЗК00-000002');
	assert.equal(await numbers('Т.Дата >= &P И Т.Проведен', '2026-11-21'), 'ЗК00-000002');
	assert.equal(await numbers('Т.СуммаДокумента = &P И Т.Проведен', '7499'), 'ЗК00-000002');
	const base = `${ORDERS}/ЗК00-000001`;
	assert.equal(await numbers('Т.ДокументОснование = &P', base), 'ЗК00-000002');
	assert.equal(
		await numbers('Т.Контрагент = &P', 'Popescu'),
		`1C has no record of ${CLIENTS} with the number, code or name "Popescu". Give its key.`,
	);
	const alone = { text: 'ВЫБРАТЬ &P КАК A', parameters: [{ name: 'P', value: 5 }], limit: 1 };
	assert.deepEqual((await extension('query', alone)).json.rows, [[5]]);
	// 1C itself reads a number up to the first sign that it does not know: 7 from "7 499".
	for (const value of ['7 499', '7499,00', '7,499.00', '7499 lei', '7e3', '+7499', '7499.', '-']) {
		const said = `P: "${value}" is not a number. Write numbers as 12.5.`;
		assert.equal(await numbers('Т.СуммаДокумента = &P', value), said);
	}
	assert.equal(await numbers('Т.СуммаДокумента = &P И Т.Проведен', '7499.00'), 'ЗК00-000002');
	assert.equal(await numbers('Т.СуммаДокумента = &P', '-7499.5'), '');
	// From a sheet or a chat a value comes with spaces and line breaks around it.
	for (const [condition, value] of [
		['Т.СуммаДокумента = &P И Т.Проведен', '\u00a07499 '],
		['Т.СуммаДокумента = &P И Т.Проведен', '7499\n'],
		['Т.Дата >= &P И Т.Проведен', ' 2026-11-21\n'],
		['Т.Контрагент = &P', `${IDS.popescu} `],
		['Т.Проведен = &P И Т.Номер = "ЗК00-000002"', 'true '],
	]) {
		assert.equal(await numbers(condition, value), 'ЗК00-000002', JSON.stringify(value));
	}
	assert.equal(
		await numbers('Т.ДокументОснование = &P', 'ЗК00-000001'),
		'P can link to several kinds of records. Give its kind too, such as Document_Name/number, Catalog_Name/name or Catalog_Name/key.',
	);
});

test(
	'1C sends a number that JavaScript cannot hold as text, an average stays a number',
	T,
	async () => {
		const text = `ВЫБРАТЬ 123456789012345679 КАК A, -12345678901234.56 КАК B, 10.0 / 3 КАК C,
		123456789012345 КАК D, 100000000000000000000 КАК E, 0.000001 КАК F`;
		const { json } = await extension('query', { text, limit: 1 });
		assert.deepEqual(json.rows, [
			['123456789012345679', '-12345678901234.56', 10 / 3, 123456789012345, 1e20, 0.000001],
		]);
	},
);

test('the connector finds its mark only in its own base', T, async () => {
	assert.deepEqual(await refusal(`mark?id=${MISSING}`), [
		404,
		'not_found',
		'This is not the base of the connector.',
	]);
});

test('a date is taken only as it is written, and no limit is below zero', T, async () => {
	const ask = async (value: string) => {
		const parameters = [{ name: 'P', value, type: 'date' }];
		return await extension('query', { text: 'ВЫБРАТЬ &P КАК A', parameters, limit: 1 });
	};
	for (const [value, date] of [
		['2026-01-02', '2026-01-02T00:00:00'],
		['2026-01-02T10:15', '2026-01-02T10:15:00'],
		['20260102101500', '2026-01-02T10:15:00'],
		['0001-01-01T00:00:00', null],
	] as const) {
		assert.deepEqual((await ask(value)).json.rows, [[date]], value);
	}
	// Without the signs this would be the tenth of December.
	for (const value of ['2026-1-2T10:00:00', '2026-13-01', '02.01.2026']) {
		assert.equal((await ask(value)).status, 400, value);
	}
	const text = 'ВЫБРАТЬ 1 КАК A ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 2';
	for (const [limit, rows] of [
		[-1, []],
		[0, []],
		[1.5, [[1]]],
	] as const) {
		const { json } = await extension('query', { text, limit });
		assert.deepEqual([json.rows, json.truncated], [rows, true], String(limit));
	}
});

test('the event log gives the newest entries, and only to users with the right', T, async () => {
	await refusal('describe?name=Catalog_ForTheLog');
	const read = async (filter: string) =>
		(await extension(`eventlog?${filter}`)).json.entries as IDataObject[];
	const [entry] = await read('errors=1&event=n8n&user=n8n&limit=1');
	assert.deepEqual([entry.level, entry.event, entry.user], ['error', 'n8n', 'n8n']);
	assert.match(String(entry.comment), /^describe [\da-f-]{36}\n.*Catalog_ForTheLog/);
	assert.deepEqual(await read('from=2099-01-01'), []);
	assert.deepEqual((await refusal('eventlog', undefined, 'reader')).slice(0, 2), [
		403,
		'access_denied',
	]);
	const times = (await read('limit=1000')).map(({ time }) => String(time));
	assert.ok(times[0] > times[times.length - 1]);
	assert.deepEqual(times, [...times].sort().reverse());
	const tooMany = [400, 'bad_request', 'At most 1000 entries in one request.'];
	assert.deepEqual(await refusal('eventlog?limit=1001'), tooMany);
});

test("a report as a job gives 1C's own refusal, and nobody else gets the job", T, async () => {
	const report = { name: 'Нет', format: 'rows', parameters: [], filters: [], limit: 5 };
	const none = [404, 'name_not_found', '1C has no report Нет.'];
	assert.deepEqual(await refusal('report?wait=1', report), none);
	assert.deepEqual(await refusal('report', report), none);
	const gone = [404, 'not_found', '1C no longer has this job. Run the report again.'];
	assert.deepEqual(await refusal(`result?job=${MISSING}`), gone);
	assert.deepEqual(await refusal('commands'), [501, 'not_supported_here', NO_COMMANDS]);
});

// ---- Query, on the clean base ----

test('Query gives texts, numbers, dates, enumerations, links and empty values', T, async () => {
	const [row] = await run(
		query(`ВЫБРАТЬ Т.Ссылка, Т.Наименование, Т.ВидНоменклатуры, Т.Родитель, Т.ЭтоГруппа,
			2.50 КАК Number, ДАТАВРЕМЯ(2026, 12, 25, 10, 15, 0) КАК Date, ДАТАВРЕМЯ(1, 1, 1) КАК NoDate, NULL КАК Nothing,
			"" КАК NoText, УНИКАЛЬНЫЙИДЕНТИФИКАТОР(Т.Ссылка) КАК Uuid, ТИПЗНАЧЕНИЯ(Т.Ссылка) КАК Type
			ИЗ Справочник.Номенклатура КАК Т ГДЕ Т.Код = "000000011"`),
	);
	const name = 'Смартфон Samsung Galaxy A15';
	assert.deepEqual(row, {
		Ссылка_Key: IDS.samsung,
		Ссылка_Name: name,
		Наименование: name,
		ВидНоменклатуры: 'Товар',
		Родитель_Key: IDS.folderPhones,
		Родитель_Name: 'Телефоны',
		ЭтоГруппа: false,
		Number: 2.5,
		Date: '2026-12-25T10:15:00',
		NoDate: null,
		Nothing: null,
		NoText: '',
		Uuid: IDS.samsung,
		Type: 'Номенклатура',
	});
});

test('Query names the kind of a link that can point to several objects', T, async () => {
	const orders = await run(
		query(
			'ВЫБРАТЬ Т.ДокументОснование КАК Base ИЗ Документ.ЗаказКлиента КАК Т УПОРЯДОЧИТЬ ПО Т.Дата',
			[],
			2,
		),
	);
	assert.deepEqual(orders, [
		{ Base_Key: null, Base_Name: null, Base_Type: null },
		{
			Base_Key: IDS.orderDraft,
			Base_Name: 'ЗаказКлиента ЗК00-000001 от 20.11.2026 10:15:00',
			Base_Type: ORDERS,
			truncated: true,
		},
	]);
	const balance = `ВЫБРАТЬ Т.Субконто1 КАК Sub, Т.СуммаОстаток КАК Sum
		ИЗ РегистрБухгалтерии.Хозрасчетный.Остатки КАК Т УПОРЯДОЧИТЬ ПО Sum УБЫВ`;
	const [largest] = await run(query(balance, [], 1));
	const { Sub_Key, Sub_Type, Sum } = largest;
	assert.deepEqual([Sub_Key, Sub_Type, Sum], [IDS.samsung, ITEMS, 37500]);
});

test('Query in English words, with a date, gives nested tables as lists', T, async () => {
	const text = `SELECT T.Number, T.Товары.(LineNumber, Номенклатура, Количество) FROM Document.ЗаказКлиента AS T
		WHERE T.Date >= &From AND NOT T.DeletionMark`;
	assert.deepEqual(await run(query(text, [{ name: 'From', type: 'date', value: '2026-11-21' }])), [
		{
			Номер: 'ЗК00-000002',
			Товары: [
				{
					НомерСтроки: 1,
					Номенклатура_Key: IDS.bosch,
					Номенклатура_Name: 'Mașină de spălat Bosch Serie 4',
					Количество: 1,
				},
			],
		},
	]);
});

test('Query parameters reach 1C unchanged: texts, numbers, dates, keys and lists', T, async () => {
	const back = async (parameter: IDataObject) => {
		return (await run(query('ВЫБРАТЬ &V КАК V', [{ name: 'V', ...parameter }])))[0].V;
	};
	const text = 'Ștefan "și" «Ёлка» d\'Artagnan \\ n8n|400| &V; //\n1';
	assert.equal(await back({ type: 'text', value: text }), text);
	assert.equal(await back({ value: 7 }), '7');
	assert.equal(await back({ type: 'number', value: '-10.75' }), -10.75);
	assert.equal(await back({ type: 'boolean', value: 'false' }), false);
	// A time with a zone becomes the local time of the workflow, Europe/Chisinau.
	const utc = { type: 'date', value: '2026-12-25T22:30:00.000Z' };
	assert.equal(await back(utc), '2026-12-26T00:30:00');

	const names = async (condition: string, parameter: IDataObject) => {
		const from = 'ИЗ Справочник.Номенклатура КАК Т ГДЕ Т.ЭтоГруппа = ЛОЖЬ И';
		const select = `ВЫБРАТЬ Т.Код КАК Code ${from} ${condition} УПОРЯДОЧИТЬ ПО Т.Код`;
		const rows = await run(query(select, [{ name: '&P', ...parameter }]));
		return rows.map((row) => String(row.Code).slice(-2)).join(' ');
	};
	const key = { type: 'record', object: ITEMS };
	assert.equal(await names('Т.Родитель = &P', { ...key, value: IDS.folderPhones }), '11 12');
	assert.equal(
		await names('Т.Ссылка В (&P)', { ...key, value: [IDS.oneill, IDS.samsung] }),
		'11 17',
	);
	assert.equal(await names('Т.Ссылка В (&P)', { ...key, value: [] }), '');
	assert.equal(await names('Т.Наименование = &P', { value: "Geacă O'Neill Hybrid" }), '17');
	assert.equal(await names('Т.Наименование ПОДОБНО &P', { value: '%ă%Bosch%' }), '13');
	assert.equal(await names('Т.Код В (&P)', { value: ['000000012', '000000018'] }), '12 18');
});

test('Query marks a list that Limit cut, and keeps the limits of the query itself', T, async () => {
	const codes = 'Т.Код КАК Code ИЗ Справочник.Номенклатура КАК Т';
	const sorted = 'УПОРЯДОЧИТЬ ПО Code';
	const read = async (text: string, limit: number) => {
		const rows = await run(query(text, [], limit));
		const cut = rows[rows.length - 1].truncated === true ? ', cut' : '';
		return `${rows.length}${cut}: ${rows
			.map((row) => Number(row.Code))
			.slice(0, 3)
			.join(' ')}`;
	};
	assert.equal(await read(`ВЫБРАТЬ ${codes} ${sorted}`, 2), '2, cut: 1 2');
	assert.equal(await read(`ВЫБРАТЬ ${codes} ${sorted}`, 13), '13, cut: 1 2 3');
	assert.equal(await read(`ВЫБРАТЬ ${codes} ${sorted}`, 14), '14: 1 2 3');
	assert.equal(await read(`ВЫБРАТЬ ПЕРВЫЕ 3 ${codes} ${sorted}`, 5), '3: 1 2 3');
	assert.equal(await read(`ВЫБРАТЬ ПЕРВЫЕ 3 ${codes} ${sorted}`, 2), '2, cut: 1 2');
	// Both parts of the union are read whole before the sort: each catalog has a 000000001.
	const union = `ВЫБРАТЬ ${codes} ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ Т.Код ИЗ Справочник.Склады КАК Т ${sorted}`;
	assert.equal(await read(union, 3), '3, cut: 1 1 2');
	assert.deepEqual(await run(query(`ВЫБРАТЬ ${codes} ГДЕ ЛОЖЬ`)), []);
});

test('Query takes a package with a temporary table, a join and totals', T, async () => {
	const steps = `ВЫБРАТЬ Т.Ссылка КАК Item ПОМЕСТИТЬ Chosen ИЗ Справочник.Номенклатура КАК Т
		ГДЕ Т.Код В ("000000012", "000000018");
		// The phone is sold out.
		ВЫБРАТЬ Chosen.Item.Код КАК Code, Stock.ВНаличииОстаток КАК Left, Stock.Склад КАК Place ИЗ Chosen КАК Chosen
		ЛЕВОЕ СОЕДИНЕНИЕ РегистрНакопления.ТоварыНаСкладах.Остатки КАК Stock ПО Stock.Номенклатура = Chosen.Item
		УПОРЯДОЧИТЬ ПО Code`;
	assert.deepEqual(await run(query(steps)), [
		{ Code: '000000012', Left: null, Place_Key: null, Place_Name: null },
		{
			Code: '000000018',
			Left: 1,
			Place_Key: IDS.warehouseCentral,
			Place_Name: 'Depozitul central Chișinău',
		},
	]);
	const totals = `ВЫБРАТЬ Т.Склад КАК Place, Т.ВНаличииОстаток КАК Left
		ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки КАК Т ИТОГИ СУММА(Left) ПО ОБЩИЕ`;
	const [total] = await run(query(totals, [], 1));
	assert.deepEqual(total, { Place_Key: null, Place_Name: null, Left: 71, truncated: true });
});

test(
	"Query that 1C cannot run fails with 1C's own reason; one that writes or locks is refused",
	T,
	async () => {
		const items = 'ИЗ Справочник.Номенклатура КАК Т';
		const rows = /^The last query of the text must return rows\.$/;
		const lock = /^Queries that lock data \(FOR UPDATE\) are not allowed\.$/;
		const select = /Ожидается выражение "ВЫБРАТЬ"/;
		const cases: Array<[string, RegExp]> = [
			[`ВЫБРАТЬ Т.Нет ${items}`, /Поле не найдено "Т\.Нет"/],
			['ВЫБРАТЬ 1 КАК A ИЗ Справочник.Нет КАК Т', /Таблица не найдена "Справочник\.Нет"/],
			[`ВЫБРАТЬ Т.Код ${items} ГДЕ Т.Ссылка = &A`, /Не задано значение параметра "A"/],
			['ВЫБРАТЬ 1 / 0 КАК A', /Деление на 0/],
			['ОБНОВИТЬ Справочник.Номенклатура', select],
			['DELETE FROM Catalog.Номенклатура', select],
			['УНИЧТОЖИТЬ Т', rows],
			[`ВЫБРАТЬ Т.Код ПОМЕСТИТЬ X ${items}`, rows],
			[`ВЫБРАТЬ Т.Код ${items} ДЛЯ ИЗМЕНЕНИЯ`, lock],
			['SELECT T.Code FROM Catalog.Номенклатура AS T FOR UPDATE', lock],
			[`ВЫБРАТЬ Т.Код КАК K ПОМЕСТИТЬ X ${items} ДЛЯ ИЗМЕНЕНИЯ; ВЫБРАТЬ X.K ИЗ X КАК X`, lock],
		];
		for (const [text, message] of cases) {
			const error = await failure(run(query(text)));
			const own = message === rows || message === lock;
			assert.match(own ? error.message : String(error.description), message, text);
			if (!own) assert.equal(error.message, '1C could not run this query.');
			assert.match(String(error.description), LOGGED, text);
		}
	},
);

test('a wrong query parameter is refused before 1C is asked, a wrong object by 1C', T, async () => {
	const key = { type: 'record', object: ITEMS };
	const cases: Array<[IDataObject, RegExp]> = [
		[{ name: 'V', ...key, value: 'zzz' }, /^Query parameter V: Not a valid GUID/],
		[{ name: 'V', type: 'record', value: IDS.samsung }, /^Query parameter V: choose the object/],
		[{ name: 'V', type: 'date', value: '31.12.2026' }, /^Query parameter V: Dates must look like/],
		[{ name: 'V', type: 'date', value: '' }, /^Query parameter V: Dates must look like/],
		[{ name: 'V', type: 'number', value: '1,5' }, /^Query parameter V: Numbers must be written/],
		[{ name: 'V; W', value: 'x' }, /^Query parameter "V; W": use the name from the query/],
	];
	for (const [parameter, message] of cases) {
		const fn = context({ parameters: query('ВЫБРАТЬ &V КАК V', [parameter]) });
		assert.match((await failure(output(fn))).message, message);
		assert.deepEqual(fn.requests, []);
	}
	const kind = (object: string) => {
		const parameter = { name: 'V', type: 'record', object, value: IDS.samsung };
		return failure(run(query('ВЫБРАТЬ &V КАК V', [parameter])));
	};
	assert.equal((await kind('Catalog_Нет')).message, '1C has no object Catalog_Нет.');
	assert.match((await kind('Enum_ТипыНоменклатуры')).message, /is an enumeration, not a list/);
});

test('Query runs for each item, and a failed one does not stop the others', T, async () => {
	const texts = ['ВЫБРАТЬ 1 КАК A', 'ВЫБРАТЬ Нет', '  ', 'ВЫБРАТЬ 4 КАК A'];
	const itemParameters = texts.map((text) => query(text));
	const items = texts.map(() => ({ json: {} }));
	const results = await output(context({ itemParameters, items, continueOnFail: true }));
	assert.deepEqual(
		results.map(({ pairedItem }) => pairedItem),
		[{ item: 0 }, { item: 1 }, { item: 2 }, { item: 3 }],
	);
	const [first, second, third, fourth] = results.map(({ json }) => json);
	assert.deepEqual([first, fourth], [{ A: 1 }, { A: 4 }]);
	assert.equal(second.error, '1C could not run this query.');
	assert.match(String(second.details), /Поле не найдено "Нет"/);
	assert.deepEqual(third, { error: 'Enter the query.' });
});

test("Query as an AI tool: rows, no private column, and none of 1C's own words", T, async () => {
	const clients = 'ИЗ Справочник.Контрагенты КАК Т УПОРЯДОЧИТЬ ПО Т.Код';
	assert.deepEqual(await run(query(`ВЫБРАТЬ Т.Наименование КАК Name ${clients}`, [], 1), TOOL), [
		{ Name: 'Alfa-Trade SRL', truncated: true },
	]);
	// The text names no private field, but the answer has the column.
	const [all] = await run(query(`ВЫБРАТЬ * ${clients}`, [], 1), TOOL);
	assert.equal(all.error, 'TOOL_REFUSED');
	assert.match(String(all.message), /^The result has the column КодФискальный/);
	assert.deepEqual(await run(query('ВЫБРАТЬ Нет'), TOOL), [
		{ error: 'BAD_QUERY', message: MESSAGES.BAD_QUERY },
	]);
	assert.deepEqual(await run(query('ВЫБРАТЬ 1 КАК A ГДЕ ЛОЖЬ'), TOOL), [
		{ found: 0, message: 'Nothing in 1C matches the request.' },
	]);
});

test(
	'when the only session of 1C is taken, an extension call says that 1C is busy',
	T,
	async () => {
		const refusals: string[] = [];
		// 1C refuses the second session for about every other pair.
		for (let pair = 0; pair < 30; pair++) {
			const twice = [run(query('ВЫБРАТЬ 1 КАК A')), run(query('ВЫБРАТЬ 1 КАК A'))];
			for (const result of await Promise.allSettled(twice)) {
				if (result.status === 'rejected') refusals.push((result.reason as Failure).message);
			}
		}
		assert.deepEqual(
			refusals.filter((message) => message !== MESSAGES.BUSY),
			[],
		);
	},
);

// ---- Rights ----

test('Query shows each user only what the roles allow', T, async () => {
	const item = `ВЫБРАТЬ Т.ЕдиницаИзмерения КАК Unit, Т.Родитель КАК Folder ИЗ Справочник.Номенклатура КАК Т
		ГДЕ Т.Код = "000000011"`;
	const names = async (user: string) => {
		const [row] = await run(query(item), { user });
		return [row.Unit_Key, row.Unit_Name, row.Folder_Name];
	};
	assert.deepEqual(await names('reader'), [IDS.unitPiece, 'шт', 'Телефоны']);
	// The units of measure are closed to this user: the key stays without a name.
	assert.deepEqual(await names('limited'), [IDS.unitPiece, null, 'Телефоны']);

	const orders = 'Т.Номер КАК Number, Т.Контрагент КАК Client ИЗ Документ.ЗаказКлиента КАК Т';
	const denied = async (user: string, text: string) => {
		const { message, description } = await failure(run(query(text), { user }));
		assert.match(message, /^The 1C user has no right to this data\./, `${user}: ${text}`);
		assert.match(String(description), /недостаточно прав/i, `${user}: ${text}`);
		return message;
	};
	await denied('limited', `ВЫБРАТЬ РАЗРЕШЕННЫЕ ${orders}`);
	await denied('limited', 'ВЫБРАТЬ Т.Код ИЗ Справочник.Контрагенты КАК Т');
	await denied('bigorders', 'ВЫБРАТЬ Т.Код ИЗ Справочник.Номенклатура КАК Т');
	// bigorders sees only orders above 5,000: 1C refuses the whole query unless it asks for the allowed ones.
	assert.match(
		await denied('bigorders', `ВЫБРАТЬ ${orders}`),
		/write ВЫБРАТЬ РАЗРЕШЕННЫЕ \(SELECT ALLOWED\)/,
	);
	const allowed = await run(query(`ВЫБРАТЬ РАЗРЕШЕННЫЕ ${orders} УПОРЯДОЧИТЬ ПО Number`), {
		user: 'bigorders',
	});
	assert.deepEqual(allowed, [
		{ Number: 'ЗК00-000001', Client_Key: IDS.alfaTrade, Client_Name: null },
		{ Number: 'ЗК00-000002', Client_Key: IDS.popescu, Client_Name: null },
	]);
	const count = 'SELECT ALLOWED COUNT(*) AS Count FROM Document.ЗаказКлиента AS T';
	assert.deepEqual(await run(query(count), { user: 'bigorders' }), [{ Count: 2 }]);
	assert.deepEqual(await run(query(count), { user: 'reader', access: 'read' }), [{ Count: 3 }]);
	const told = { error: 'ACCESS_DENIED', message: MESSAGES.ACCESS_DENIED };
	assert.deepEqual(await run(query(`ВЫБРАТЬ ${orders}`), { user: 'limited', ...TOOL }), [told]);
});

test(
	'a link to an object that the user may not read is a missing right, not a wrong query',
	T,
	async () => {
		const units = 'ВЫБРАТЬ Т.ЕдиницаИзмерения.Наименование КАК N ИЗ Справочник.Номенклатура КАК Т';
		const { message, description } = await failure(run(query(units), { user: 'limited' }));
		assert.match(message, /^The 1C user has no right to this data\./);
		assert.match(String(description), /"Справочник\.ЕдиницыИзмерения"/);
	},
);

test('the queue of the trigger is closed to users without full rights', T, async () => {
	for (const table of ['n8n_Подписки', 'n8n_Очередь']) {
		const read = query(`ВЫБРАТЬ Т.Подписка ИЗ РегистрСведений.${table} КАК Т`);
		for (const user of ['reader', 'limited', 'bigorders']) {
			const { description } = await failure(run(read, { user }));
			const denied = /^Недостаточно прав для работы с таблицей/;
			assert.match(String(description), denied, `${user}: ${table}`);
		}
	}
});

test('1C refuses to save for users who may only read, also with Check Only', T, async () => {
	const before = await snapshot();
	const item = [{ object: ITEMS, sourceId: 'ext-reader', data: { Description: 'x' } }];
	const order = [{ object: ORDERS, Ref_Key: IDS.orderPosted, data: { Комментарий: 'x' } }];
	for (const user of ['reader', 'limited', 'bigorders']) {
		for (const records of [item, order]) {
			for (const checkOnly of [false, true]) {
				const error = await failure(run(together(records, { checkOnly }), { user }));
				const denied = /^Record 1 \([^)]+\): The 1C user has no right to this data\.$/;
				assert.match(error.message, denied, `${user}: ${records[0].object}`);
				assert.match(String(error.description), /Нарушение прав доступа!|Недостаточно прав/);
			}
		}
	}
	const fn = context({ parameters: together(item), access: 'read' });
	assert.equal((await failure(output(fn))).message, MESSAGES.READ_ONLY);
	assert.deepEqual(fn.requests, []);
	const refused = { error: 'TOOL_REFUSED', message: MESSAGES.TOOL_REFUSED };
	assert.deepEqual(await run(together(item), TOOL), [refused]);
	assert.deepEqual(await snapshot(), before);
});

// ---- Save Several Together ----

const COMMENT = 'Comandă „ș” Заказ "1" d\'Artagnan';
const CLIENT_AND_ORDER = [
	{
		object: CLIENTS,
		sourceId: 'ext-client',
		data: { Description: 'Ștefan & «Сыновья» SRL', КодФискальный: '1002600012345' },
	},
	{
		object: ORDERS,
		sourceId: 'ext-order',
		post: true,
		data: {
			Date: '2026-12-25T12:00:00',
			Контрагент: { sourceId: 'ext-client' },
			Склад: 'Depozitul central Chișinău',
			СуммаДокумента: 2598.5,
			Комментарий: COMMENT,
			Товары: [
				{ Номенклатура: { Артикул: 'SM-A155F' }, Количество: 2, Цена: 1299.25, Сумма: 2598.5 },
			],
		},
	},
];

test(
	'Save Several Together: Check Only saves nothing, a save saves all, a repeat nothing new',
	T,
	async () => {
		const before = await snapshot();
		const client = uuidFromKey(`${CLIENTS}\next-client`);
		const order = uuidFromKey(`${ORDERS}\next-order`);
		const expected = (result: string, saved: boolean) => [
			{
				type: CLIENTS,
				Ref_Key: client,
				name: 'Ștefan & «Сыновья» SRL',
				result,
				sourceId: 'ext-client',
				saved,
			},
			{
				type: ORDERS,
				Ref_Key: order,
				name: 'ЗаказКлиента ЗК00-000004 от 25.12.2026 12:00:00',
				result,
				Number: 'ЗК00-000004',
				Date: '2026-12-25T12:00:00',
				Posted: true,
				sourceId: 'ext-order',
				saved,
			},
		];
		assert.deepEqual(
			await run(together(CLIENT_AND_ORDER, { checkOnly: true })),
			expected('created', false),
		);
		assert.deepEqual(await snapshot(), before);

		assert.deepEqual(await run(together(CLIENT_AND_ORDER)), expected('created', true));
		const [stored] = await run(record('get', ORDERS, { key: order }));
		assert.deepEqual(
			[stored.Posted, stored['Контрагент_Name'], stored['Склад_Key'], stored['Комментарий']],
			[true, 'Ștefan & «Сыновья» SRL', IDS.warehouseCentral, COMMENT],
		);
		const [{ Ref_Key: owner, Номенклатура_Name: name, ...row }] = stored['Товары'] as IDataObject[];
		assert.deepEqual([owner, name], [order, 'Смартфон Samsung Galaxy A15']);
		const numbers = { LineNumber: 1, Количество: 2, Цена: 1299.25, Сумма: 2598.5 };
		assert.deepEqual(row, { ...numbers, Номенклатура_Key: IDS.samsung });

		const saved = await snapshot();
		const changed = structuredClone(CLIENT_AND_ORDER);
		changed[0].data.Description = 'Another name';
		assert.deepEqual(await run(together(changed)), expected('unchanged', true));
		assert.deepEqual(await snapshot(), saved);
		// Create with the same ID finds the same record.
		const [again] = await run(create(CLIENTS, 'ext-client', { Description: 'x' }));
		assert.deepEqual([again.Ref_Key, again._replayed], [client, true]);
	},
);

test('Save Several Together: when a later record fails, none of the list stays', T, async () => {
	const before = await snapshot();
	const tooMany = { Склад: '000000001', Товары: [{ Номенклатура: '000000018', Количество: 500 }] };
	const list = (object: string) => [
		{ object: CLIENTS, Ref_Key: IDS.popescu, data: { НаименованиеПолное: 'must not stay' } },
		{ object: CLIENTS, sourceId: 'ext-gone', data: { Description: 'must not stay' } },
		{ object, sourceId: 'ext-too-many', post: true, data: tooMany },
	];
	const shortage = 'Не хватает товара "Телевизор LG 43UR78006LK" на складе: в наличии 1, нужно 500';
	const order = await failure(run(together(list(ORDERS))));
	assert.equal(order.message, `Record 3 (${ORDERS}): 1C refused the operation.`);
	assert.ok(String(order.description).startsWith(`${shortage} Request `));
	// The sale's 1C code sets Cancel and shows a message. Over OData that reason is lost; here it arrives.
	const sale = await failure(run(together(list(SALES))));
	assert.equal(sale.message, `Record 3 (${SALES}): 1C refused the operation.`);
	assert.ok(String(sale.description).startsWith(`${shortage} Не удалось провести`));
	assert.deepEqual(await snapshot(), before);
});

test("a refusal of the configuration's own code is no lock, whatever its words", T, async () => {
	const Description = 'Сейф уже заблокирован, already locked, blocat deja';
	const goods = [{ Номенклатура: { sourceId: 'ext-safe-box' }, Количество: 1 }];
	const order = { Склад: '000000001', Товары: goods };
	const list = [
		{ object: ITEMS, sourceId: 'ext-safe-box', data: { Description, ВидНоменклатуры: 'Товар' } },
		{ object: ORDERS, sourceId: 'ext-safe-order', post: true, data: order },
	];
	const { message, description } = await failure(run(together(list)));
	assert.equal(message, `Record 2 (${ORDERS}): 1C refused the operation.`);
	assert.ok(String(description).startsWith(`Не хватает товара "${Description}"`));
});

test('Save Several Together posts a document that an earlier run saved unposted', T, async () => {
	const goods = [{ Номенклатура: '000000011', Количество: 1, Цена: 100, Сумма: 100 }];
	const data = { Контрагент: 'Alfa-Trade SRL', Склад: '000000001', Товары: goods };
	const seen = [];
	for (const post of [undefined, true, true]) {
		const record = { object: ORDERS, sourceId: 'ext-post-later', data, post };
		const [{ result, Posted }] = await run(together([record]));
		seen.push([result, Posted]);
	}
	assert.deepEqual(seen, [
		['created', false],
		['posted', true],
		['unchanged', true],
	]);
	// 1C posts no document that is marked for deletion, and the others of the list must not fail with it.
	const [{ Ref_Key: key }] = await run(
		together([{ object: ORDERS, sourceId: 'ext-post-later', data: {} }]),
	);
	await other('POST', `${at(ORDERS, key)}/Unpost`);
	await other('PATCH', at(ORDERS, key), { DeletionMark: true });
	const [marked, client] = await run(
		together([
			{ object: ORDERS, sourceId: 'ext-post-later', data: {}, post: true },
			{ object: CLIENTS, sourceId: 'ext-beside-marked', data: { Description: 'Beside' } },
		]),
	);
	assert.deepEqual([marked.result, marked.Posted, client.result], ['unchanged', false, 'created']);
});

test('Save Several Together: each input item is a transaction of its own', T, async () => {
	const client = (sourceId: string, data: IDataObject) => ({ object: CLIENTS, sourceId, data });
	const lists = [
		[client('ext-item-1', { Description: 'Item 1' })],
		[client('ext-item-2', { Description: 'Item 2' }), client('ext-item-2b', {})],
		[client('ext-item-3', { Description: 'Item 3' })],
	];
	const itemParameters = lists.map((records) => together(records));
	const items = lists.map(() => ({ json: {} }));
	const results = await output(context({ itemParameters, items, continueOnFail: true }));
	const [first, second, third, ...rest] = results.map(({ json }) => json);
	assert.deepEqual([first.saved, third.saved, rest], [true, true, []]);
	assert.match(String(second.error), /^Record 2 \(Catalog_Контрагенты\): 1C's check of required/);
	const found = await run(
		query(
			'ВЫБРАТЬ Т.Наименование КАК N ИЗ Справочник.Контрагенты КАК Т ГДЕ Т.Наименование ПОДОБНО "Item _"',
		),
	);
	assert.deepEqual(found.map((row) => row.N).sort(), ['Item 1', 'Item 3']);
});

test('Save Several Together posts, posts again after a change, and unposts', T, async () => {
	const conditions = where(['Номенклатура_Key', 'eq', IDS.tshirt]);
	const stock = async () => {
		const [row] = await run(
			register('balance', STOCK, { dimensions: ['Номенклатура'], conditions }),
		);
		return row['ВНаличииBalance'];
	};
	assert.equal(await stock(), 16);
	const goods = (quantity: number) => ({
		Склад: '000000001',
		Товары: [
			{ Номенклатура: 'Tricou din bumbac', Контрагент: 'Alfa-Trade SRL', Количество: quantity },
		],
	});
	const [sale] = await run(
		together([{ object: SALES, sourceId: 'ext-sale', post: true, data: goods(2) }]),
	);
	assert.deepEqual([sale.Posted, await stock()], [true, 14]);
	const change = async (more: IDataObject) => {
		const [saved] = await run(together([{ object: SALES, Ref_Key: sale.Ref_Key, ...more }]));
		return [saved.result, saved.Posted, await stock()];
	};
	// Without post a posted document stays posted, and its register rows follow the new data.
	assert.deepEqual(await change({ data: goods(5) }), ['updated', true, 11]);
	assert.deepEqual(await change({ post: false }), ['updated', false, 16]);
	assert.deepEqual(await change({ data: goods(1) }), ['updated', false, 16]);
	// An expression gives true as text.
	assert.deepEqual(await change({ post: 'true', data: {} }), ['updated', true, 15]);
	assert.deepEqual(await change({ post: false }), ['updated', false, 16]);
});

test(
	'a change that expects another version of the record is refused and saves nothing',
	T,
	async () => {
		const { Ref_Key: id, DataVersion: version } = await other('POST', CLIENTS, {
			Description: 'V',
		});
		const change = (Description: string) => {
			const item = { type: CLIENTS, id, mode: 'update', version, data: { Description } };
			return extension('batch', { items: [item] });
		};
		assert.equal((await change('First')).status, 200);
		const second = await change('Second');
		const { code, retry, message } = second.json.error as IDataObject;
		assert.deepEqual([second.status, code, retry], [409, 'conflict', undefined]);
		assert.match(String(message), /^Record 1 .*: The record changed in 1C since /);
		const [client] = await run(record('get', CLIENTS, { key: id }));
		assert.equal(client.Description, 'First');
	},
);

test("Save Several Together refuses what 1C cannot keep, with the field's name", T, async () => {
	const before = await snapshot();
	const goods = (...rows: IDataObject[]) => ({ Товары: rows });
	const samsung = { Номенклатура: '000000011', Количество: 1 };
	const base = { ДокументОснование: IDS.orderDraft };
	const cases: Array<[string, IDataObject, string]> = [
		[CLIENTS, { КодФискальный: '1' }, 'Поле "Наименование" не заполнено'],
		[
			CLIENTS,
			{ Description: 'Д'.repeat(101) },
			'Description: the text has 101 characters, 1C keeps 100.',
		],
		[
			CLIENTS,
			{ Description: 'x', КодФискальный: '10026000123456' },
			'КодФискальный: the text has 14 characters, 1C keeps 13.',
		],
		[
			CLIENTS,
			{ Description: 'x', Code: '000000001' },
			'Значение "000000001" поля "Код" не уникально',
		],
		[
			ITEMS,
			{ Description: 'x', ВидНоменклатуры: 'Marfă' },
			'ВидНоменклатуры: "Marfă" is not one of Товар, Услуга, Работа.',
		],
		[ITEMS, { Description: 'x', IsFolder: true, Артикул: 'A-1' }, 'Реквизит недоступен для группы'],
		[
			ORDERS,
			{ СуммаДокумента: 1.239 },
			'СуммаДокумента: 1C cannot store 1,239 without changing it.',
		],
		[
			ORDERS,
			goods(samsung, { ...samsung, Количество: 2.5555 }),
			'Товары, row 2, Количество: 1C cannot store 2,5555 without changing it.',
		],
		[ORDERS, base, 'ДокументОснование can link to several kinds of records.'],
		[
			ACCOUNTS,
			{ Description: 'x' },
			'The extension cannot create records of the kind ChartOfAccounts.',
		],
	];
	for (const [object, data, reason] of cases) {
		const refused = failure(run(together([{ object, sourceId: 'ext-refused', data }])));
		const { message, description } = await refused;
		const own = !/(?:1C refused the operation|check of required fields failed)\.$/.test(message);
		const said = own ? message : `Record 1 (${object}): ${String(description)}`;
		assert.ok(said.startsWith(`Record 1 (${object}): ${reason}`), said);
	}
	const posted = {
		object: CLIENTS,
		sourceId: 'ext-refused',
		post: true,
		data: { Description: 'x' },
	};
	const catalog = await failure(run(together([posted])));
	assert.equal(catalog.message, `Record 1 (${CLIENTS}): ${CLIENTS} cannot be posted.`);
	const absent = await failure(run(together([{ object: CLIENTS, Ref_Key: MISSING, data: {} }])));
	assert.equal(absent.message, `Record 1 (${CLIENTS}): 1C has no record ${MISSING}.`);
	assert.deepEqual(await snapshot(), before);

	const skipped = { checkOnly: true, options: { checkRequired: false } };
	const nameless = [{ object: CLIENTS, sourceId: 'ext-refused', data: { КодФискальный: '1' } }];
	assert.equal((await run(together(nameless, skipped)))[0].result, 'created');
	const type = { ДокументОснование_Type: `StandardODATA.${ORDERS}` };
	const linked = [{ object: ORDERS, sourceId: 'ext-refused', data: { ...base, ...type } }];
	assert.equal((await run(together(linked, { checkOnly: true })))[0].result, 'created');
});

test('Save Several Together checks the list before 1C is asked to save', T, async () => {
	const order = (data: IDataObject) => [{ object: ORDERS, sourceId: 'ext-list', data }];
	const cases: Array<[IDataObject[], RegExp]> = [
		[[], /^Records must be a list of objects/],
		[[{ object: CLIENTS, data: {} }], /^Record 1: give either sourceId/],
		[[{ object: CLIENTS, sourceId: ' ', data: {} }], /^Record 1: give either sourceId/],
		[
			[{ object: 'Catalog_Нет', sourceId: 'a' }],
			/^Record 1: The entity set Catalog_Нет is not in the 1C/,
		],
		[[{ object: RATES, sourceId: 'a' }], /is not a catalog, document, chart/],
		[order({ Нет: 1, Posted: true }), /cannot be written to Document_ЗаказКлиента: Нет, Posted\./],
		[order({ Товары: [{ Нет: 1 }] }), /cannot be written to Document_ЗаказКлиента: Товары\.Нет\./],
		[order({ Date: '31.12.2026' }), /^Record 1: Data field Date: Dates must look like/],
		[
			order({ СуммаДокумента: '12,5' }),
			/^Record 1: Data field СуммаДокумента: "12,5" is not a number/,
		],
		[order({ Контрагент: 'Нет такого' }), /has no record in Catalog_Контрагенты for "Нет такого"/],
		[
			order({ Контрагент: { sourceId: 'ext-no-such-client' } }),
			/no record of Catalog_Контрагенты was created with the sourceId "ext-no-such-client"/,
		],
	];
	for (const [records, message] of cases) {
		const fn = context({ parameters: together(records) });
		assert.match((await failure(output(fn))).message, message);
		assert.ok(fn.requests.every(({ url }) => !url.includes('/v1/batch')));
	}
});

test('Save Several Together links records of one list by their source IDs', T, async () => {
	const later = { object: CLIENTS, sourceId: 'ext-linked', data: { Description: 'Linked SRL' } };
	const parent = { sourceId: 'ext-folder' };
	const book = { Parent: parent, Description: 'Carte', ЕдиницаИзмерения: 'шт' };
	// The client is given twice, as when two orders of one client are saved together.
	const [folder, item, client, twin, order] = await run(
		together([
			{
				object: ITEMS,
				sourceId: 'ext-folder',
				data: { IsFolder: true, Description: 'Папка Cărți' },
			},
			{ object: ITEMS, sourceId: 'ext-book', data: book },
			later,
			later,
			{
				object: ORDERS,
				sourceId: 'ext-linked-order',
				data: {
					Контрагент: { sourceId: 'ext-linked' },
					Товары: [{ Номенклатура: { sourceId: 'ext-book' }, Количество: 3 }],
				},
			},
		]),
	);
	assert.deepEqual([client.result, twin.result], ['created', 'unchanged']);
	const [stored] = await run(record('get', ITEMS, { key: item.Ref_Key }));
	assert.deepEqual(
		[stored.Parent_Key, stored.Parent_Name, stored['ЕдиницаИзмерения_Key'], stored.IsFolder],
		[folder.Ref_Key, 'Папка Cărți', IDS.unitPiece, false],
	);
	const [linked] = await run(record('get', ORDERS, { key: order.Ref_Key }));
	const [row] = linked['Товары'] as IDataObject[];
	assert.deepEqual([linked['Контрагент_Name'], row['Номенклатура_Name']], ['Linked SRL', 'Carte']);
	// A document without a date gets the time of 1C.
	assert.match(String(order.Date), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
	// A later run links to the same client, which 1C has by now.
	const known = { Контрагент: { sourceId: 'ext-linked' } };
	const [next] = await run(create(ORDERS, 'ext-next-order', known));
	assert.equal(next['Контрагент_Key'], client.Ref_Key);
});

test('Save Several Together links a record to a later one of the list', T, async () => {
	const client = { object: CLIENTS, sourceId: 'ext-later', data: { Description: 'Later SRL' } };
	const data = { Контрагент: { sourceId: 'ext-later' } };
	const order = { object: ORDERS, sourceId: 'ext-earlier', data };
	const saved = await run(together([order, client], { checkOnly: true }));
	assert.deepEqual(
		saved.map(({ result }) => result),
		['created', 'created'],
	);
});

test('Save Several Together refuses a link of a kind that the field cannot hold', T, async () => {
	const link = {
		ДокументОснование: IDS.warehouseCentral,
		ДокументОснование_Type: `StandardODATA.${WAREHOUSES}`,
	};
	// Create, over OData, is refused by 1C itself.
	const created = await failure(run(create(ORDERS, 'ext-wrong-kind', link)));
	assert.equal(created.message, MESSAGES.INVALID_VALUE);
	const list = [{ object: ORDERS, sourceId: 'ext-wrong-kind', data: link }];
	assert.match((await failure(run(together(list)))).message, /ДокументОснование/);
});

// ---- Trigger: events of the extension ----

test('the trigger reports each save, posting and deletion once, in order', T, async () => {
	const state: IDataObject = {};
	assert.deepEqual(await poll(state, EVENTS), []);
	const date = '2026-12-25T10:00:00';
	const { Ref_Key: order } = await other('POST', ORDERS, {
		Date: date,
		Контрагент_Key: IDS.stefan,
	});
	await other('POST', `${at(ORDERS, order)}/Post`);
	await other('POST', `${at(ORDERS, order)}/Unpost`);
	await other('PATCH', at(ORDERS, order), { Комментарий: 'schimbat „ș” Ё' });
	await other('PATCH', at(ORDERS, order), { DeletionMark: true });
	await other('PATCH', at(ORDERS, order), { DeletionMark: false });
	const { Ref_Key: client } = await other('POST', CLIENTS, { Description: 'Șters curând' });
	await other('DELETE', at(CLIENTS, client));
	await other('POST', WAREHOUSES, { Description: 'Not watched' });

	const items = await poll(state, EVENTS);
	assert.deepEqual(events(items), [
		'saved new',
		'posted',
		'unposted',
		'saved',
		'marked',
		'saved',
		'saved new',
		'deleted',
	]);
	const [created] = items;
	assert.deepEqual([created._object, created._user], [ORDERS, 'Интеграция']);
	assert.match(String(created._time), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
	// The record comes as it is now, not as it was at the event.
	assert.deepEqual(
		[created.Ref_Key, created['Комментарий'], created['Контрагент_Name'], created['Товары']],
		[order, 'schimbat „ș” Ё', 'Ştefan şi Fiii SRL', []],
	);
	// Of a record that is gone only the event is left.
	const { _time, ...deleted } = items[7];
	assert.equal(typeof _time, 'string');
	assert.deepEqual(deleted, {
		Ref_Key: client,
		_event: 'deleted',
		_isNew: false,
		_object: CLIENTS,
		_user: 'Интеграция',
	});
	assert.deepEqual(await poll(state, EVENTS), []);
});

test(
	'the trigger leaves out changes by its own 1C user, unless it is told to keep them',
	T,
	async () => {
		const own: IDataObject = {};
		const all: IDataObject = {};
		const ignoring = { ...EVENTS, ignoreOwn: true };
		await poll(own, ignoring);
		await poll(all, EVENTS);
		await run(create(CLIENTS, 'ext-by-n8n', { Description: 'By n8n' }));
		const { Ref_Key: byOther } = await other('POST', CLIENTS, { Description: 'By another' });
		const users = (items: IDataObject[]) => items.map((item) => item._user);
		const seen = await poll(own, ignoring);
		assert.deepEqual(users(seen), ['Интеграция']);
		assert.equal(seen[0].Ref_Key, byOther);
		assert.deepEqual(users(await poll(all, EVENTS)), ['n8n', 'Интеграция']);
	},
);

test(
	'the trigger gives only the chosen events; Created also takes an order posted at once',
	T,
	async () => {
		const created = { ...EVENTS, extensionEvents: ['created'], includeRecord: false };
		const posted = { ...EVENTS, extensionEvents: ['posted'], includeRecord: false };
		const [first, second]: IDataObject[] = [{}, {}];
		await poll(first, created);
		await poll(second, posted);
		const order = { object: ORDERS, sourceId: 'ext-at-once', post: true, data: {} };
		const client = { object: CLIENTS, sourceId: 'ext-event', data: { Description: 'Event' } };
		const [{ Ref_Key: key }] = await run(together([order, client]));
		await other('PATCH', at(CLIENTS, uuidFromKey(`${CLIENTS}\next-event`)), {
			Description: 'Event 2',
		});
		assert.deepEqual(events(await poll(first, created)).sort(), ['posted new', 'saved new']);
		const [item, ...rest] = await poll(second, posted);
		assert.deepEqual([item.Ref_Key, item._object, rest], [key, ORDERS, []]);
		assert.deepEqual(Object.keys(item).sort(), [
			'Ref_Key',
			'_event',
			'_isNew',
			'_object',
			'_time',
			'_user',
		]);
		// What was not asked for is confirmed too, so it does not come when the events are changed later.
		assert.deepEqual(await poll(second, EVENTS), []);
	},
);

test('one trigger may watch every object of a large configuration', T, async () => {
	const ask = (count: number) => ({
		subscription: 'every-object-of-a-large-one',
		types: Array.from({ length: count }, (_, i) => (i % 2 ? ORDERS : CLIENTS)),
		confirm: [],
		limit: 1,
	});
	assert.equal((await extension('events', ask(5000))).status, 200);
	const tooMany = [400, 'bad_request', 'At most 5000 types in one request.'];
	assert.deepEqual(await refusal('events', ask(5001)), tooMany);
});

test('events that n8n did not confirm come again; confirmed ones leave the queue', T, async () => {
	const state: IDataObject = {};
	await poll(state, EVENTS);
	await other('POST', CLIENTS, { Description: 'At least once' });
	const items = await poll(state, EVENTS);
	assert.equal(items.length, 1);
	// n8n stopped before it stored the state of that poll.
	assert.deepEqual(await poll({ ...state, received: [] }, EVENTS), items);
	assert.deepEqual(await poll(state, EVENTS), []);
	assert.deepEqual(await poll({ ...state, received: [] }, EVENTS), []);
});

test('a save that 1C takes back leaves no event', T, async () => {
	const state: IDataObject = {};
	await poll(state, EVENTS);
	const client = { object: CLIENTS, sourceId: 'ext-no-event', data: { Description: 'No event' } };
	await run(together([client], { checkOnly: true }));
	await failure(run(together([client, { object: CLIENTS, sourceId: 'ext-no-event-2', data: {} }])));
	assert.deepEqual(await poll(state, EVENTS), []);
	// The order was saved, and only its posting refused.
	const tooMany = { Склад: '000000001', Товары: [{ Номенклатура: '000000018', Количество: 50 }] };
	await failure(run(create(ORDERS, 'ext-refused-post', tooMany, { postDocument: true })));
	assert.deepEqual(events(await poll(state, EVENTS)), ['saved new']);
});

test('600 changes arrive in one poll, each once', T, async () => {
	const state: IDataObject = {};
	const keysOnly = { ...EVENTS, includeRecord: false };
	await poll(state, keysOnly);
	const saved = new Set<unknown>();
	for (let list = 0; list < 3; list++) {
		const records = Array.from({ length: 200 }, (_, i) => ({
			object: CLIENTS,
			sourceId: `ext-many-${list}-${i}`,
			data: { Description: `Many ${list}-${i}` },
		}));
		for (const { Ref_Key: key } of await run(together(records))) saved.add(key);
	}
	const first = await poll(state, keysOnly);
	const second = await poll(state, keysOnly);
	assert.deepEqual([saved.size, first.length, second.length], [600, 600, 0]);
	assert.deepEqual(new Set(first.map((item) => item.Ref_Key)), saved);
});

test('the trigger follows a new choice of objects at once', T, async () => {
	const state: IDataObject = {};
	await poll(state, EVENTS);
	await other('POST', CLIENTS, { Description: 'Queued before the change' });
	const warehouses = { ...EVENTS, extensionSets: [WAREHOUSES] };
	assert.deepEqual(await poll(state, warehouses), []);
	await other('POST', CLIENTS, { Description: 'Not watched any more' });
	const { Ref_Key: key } = await other('POST', WAREHOUSES, { Description: 'Depozit nou' });
	const [item, ...rest] = await poll(state, warehouses);
	assert.deepEqual([item.Ref_Key, item.Description, rest], [key, 'Depozit nou', []]);
});

test(
	'record-level limits: the trigger is silent about orders that the user may not see',
	T,
	async () => {
		const user = 'bigorders';
		const orders = { ...EVENTS, extensionSets: [ORDERS] };
		const state: IDataObject = {};
		await poll(state, orders, { user });
		const date = { Date: '2026-12-25T10:00:00' };
		await other('POST', ORDERS, { ...date, СуммаДокумента: 10 });
		const big = await other('POST', ORDERS, { ...date, СуммаДокумента: 9000 });
		// It was above the limit when it was saved, and is not any more.
		const { Ref_Key: lowered } = await other('POST', ORDERS, { ...date, СуммаДокумента: 8000 });
		await other('PATCH', at(ORDERS, lowered), { СуммаДокумента: 20 });
		const [item, ...rest] = await poll(state, orders, { user });
		assert.deepEqual(
			[item.Ref_Key, item['СуммаДокумента'], item._event, rest],
			[big.Ref_Key, 9000, 'saved', []],
		);
		assert.deepEqual(await poll(state, orders, { user }), []);
		// 1C can no longer tell whether a deleted order was within the limits: its key comes, and nothing else of it.
		await other('DELETE', at(ORDERS, lowered));
		const [{ _time, ...deleted }] = await poll(state, orders, { user });
		assert.equal(typeof _time, 'string');
		assert.deepEqual(deleted, {
			Ref_Key: lowered,
			_event: 'deleted',
			_isNew: false,
			_object: ORDERS,
			_user: 'Интеграция',
		});
	},
);

test(
	'the trigger refuses an object that the user may not read or 1C does not record',
	T,
	async () => {
		const set = (name: string, more: IDataObject = {}) => ({
			...EVENTS,
			extensionSets: [name],
			...more,
		});
		const message = async (parameters: IDataObject, user?: string) => {
			return (await failure(poll({}, parameters, { user }))).message;
		};
		assert.equal(await message(set(CLIENTS), 'limited'), `The 1C user may not read ${CLIENTS}.`);
		assert.deepEqual(await poll({}, set(ITEMS), { user: 'limited' }), []);
		const onlyThese = `Only catalogs and documents can be watched, not ${ACCOUNTS}.`;
		assert.equal(await message(set(ACCOUNTS)), onlyThese);
		assert.equal(await message({ ...EVENTS, extensionSets: [] }), 'Choose what to watch.');
		assert.equal(
			await message(set(CLIENTS, { extensionEvents: [] })),
			'Choose at least one event.',
		);
		assert.match(await message(set('Catalog_Нет')), /^Catalog_Нет is not in the 1C metadata\./);
		assert.match(await message(set(RATES)), /is not a catalog, a document or another object/);
	},
);

test('the trigger warns when 1C no longer has its subscription, and goes on', T, async () => {
	const state = { subscribed: BASE, subscription: randomUUID(), received: [randomUUID()] };
	const gaps: string[] = [];
	assert.deepEqual(await poll(state, EVENTS, { gaps }), []);
	assert.equal(gaps.length, 1);
	assert.match(gaps[0], /^1C no longer knew this trigger\./);
	await other('POST', CLIENTS, { Description: 'After the gap' });
	assert.deepEqual(events(await poll(state, EVENTS)), ['saved new']);
});

test('a manual run gives existing records in the shape of a real event', T, async () => {
	const orders = { ...EVENTS, extensionSets: [ORDERS] };
	const state: IDataObject = {};
	await poll(state, orders);
	const { Ref_Key: key } = await other('POST', ORDERS, { Date: '2027-01-01T00:00:00' });
	const manual: IDataObject = {};
	const [sample, ...others] = await poll(manual, orders, { mode: 'manual' });
	assert.deepEqual([sample.Ref_Key, others.length, manual], [key, 4, {}]);
	const [real] = await poll(state, orders);
	assert.deepEqual(Object.keys(sample).sort(), Object.keys(real).sort());
	assert.deepEqual([sample._event, sample._isNew], [real._event, real._isNew]);
});

test(
	'a manual run works for a user with record-level limits, as the trigger itself does',
	T,
	async () => {
		const orders = { ...EVENTS, extensionSets: [ORDERS] };
		const sample = await poll({}, orders, { user: 'bigorders', mode: 'manual' });
		assert.ok(sample.length > 0);
		assert.ok(sample.every((order) => Number(order['СуммаДокумента']) > 5000));
	},
);

// ---- Safe mode ----

test(
	'in Safe mode the trigger is refused, 1C still saves, and queued events wait',
	T,
	async (t) => {
		t.after(() => setSafeMode('unsafe'));
		const state: IDataObject = {};
		await poll(state, EVENTS);
		const { Ref_Key: queued } = await other('POST', CLIENTS, { Description: 'Before Safe mode' });
		await setSafeMode('safe');
		const gaps: string[] = [];
		assert.deepEqual(await poll(state, EVENTS, { gaps }), []);
		assert.deepEqual(gaps, [SAFE_MODE]);
		assert.equal((await failure(poll(state, EVENTS))).message, SAFE_MODE);
		const [{ extension }] = await run(CHECK);
		const { safeMode, capabilities } = extension as IDataObject;
		const { query: queries, batch, events: queue } = capabilities as IDataObject;
		assert.deepEqual([safeMode, queries], [true, { available: true }]);
		assert.equal((batch as IDataObject).available, true);
		assert.match(String((batch as IDataObject).reason), PARTLY);
		assert.deepEqual(queue, { available: false, reason: SAFE_MODE });

		// The handlers of the extension run with every save, so they must not stop one.
		const saved = await other('POST', ORDERS, { Date: '2026-12-25T10:00:00' });
		await other('POST', `${at(ORDERS, saved.Ref_Key)}/Post`);
		await other('DELETE', at(ORDERS, saved.Ref_Key));
		const [own] = await run(create(CLIENTS, 'ext-safe', { Description: 'Saved in Safe mode' }));
		assert.equal(own._warnings, undefined);

		await setSafeMode('unsafe');
		const items = await poll(state, EVENTS, { gaps });
		assert.deepEqual([items.length, items[0].Ref_Key], [1, queued]);
		assert.match(gaps[1], /^1C answered without the extension for a while\./);
	},
);

test('in Safe mode queries and Save Several Together work', T, async (t) => {
	t.after(() => setSafeMode('unsafe'));
	await setSafeMode('safe');
	const count = query(
		'ВЫБРАТЬ КОЛИЧЕСТВО(*) КАК N ИЗ Справочник.Номенклатура КАК Т ГДЕ Т.ЭтоГруппа',
	);
	assert.ok(Number((await run(count))[0].N) >= 3);
	const list = [{ object: CLIENTS, sourceId: 'ext-safe-list', data: { Description: 'Safe' } }];
	assert.equal((await run(together(list)))[0].saved, true);
	// The missing right may be one that Safe mode took away, and the message says so.
	const { message } = await failure(run(together(list), { user: 'limited' }));
	assert.match(message, /The extension runs in safe mode, which also blocks rights/);
});

// ---- Version 2: Record writes ----

test(
	'Record > Create from the form: links by name and code, a table, posted at once',
	T,
	async () => {
		const name = 'Смартфон Samsung Galaxy A15';
		const table = [{ Номенклатура: name, Количество: 2, Цена: 50.25, Сумма: 100.5 }];
		const fields = {
			Контрагент_Key: 'Ştefan şi Fiii SRL',
			Склад_Key: '000000001',
			СуммаДокумента: 100.5,
			Комментарий: '„ș” ё',
			// The form sends null for a field left empty.
			Date: null,
			ДокументОснование: null,
			Товары: JSON.stringify(table),
		};
		const options = { postDocument: true };
		const parameters = { idempotencyKey: 'ext-form', options };
		const [order] = await run(record('create', ORDERS, { ...parameters, ...form(fields) }));
		assert.deepEqual(
			[order.Posted, order['Контрагент_Key'], order['Склад_Key'], order['Комментарий']],
			[true, IDS.stefan, IDS.warehouseCentral, '„ș” ё'],
		);
		assert.equal((order['Товары'] as IDataObject[])[0]['Номенклатура_Key'], IDS.samsung);
		assert.equal(order._warnings, undefined);
		const [stored] = await run(record('get', ORDERS, { key: order.Ref_Key }));
		assert.deepEqual([stored.Posted, stored.DataVersion], [true, order.DataVersion]);
		// The client has another name by the time of the second run: the order is found by its ID alone.
		const renamed = form({ ...fields, Контрагент_Key: 'No such client' });
		const [again] = await run(record('create', ORDERS, { ...parameters, ...renamed }));
		assert.deepEqual(
			[again.Ref_Key, again._replayed, again.DataVersion],
			[order.Ref_Key, true, order.DataVersion],
		);
	},
);

test('Record > Create takes the matching fields of each input item', T, async () => {
	const columns = { mappingMode: 'autoMapInputData', value: null };
	const rows = [
		{
			Description: 'Primul „Client” SRL',
			КодФискальный: '1003600000001',
			other: 'x',
			Ref_Key: 'x',
		},
		{ Description: 'Second', КодФискальный: { nested: true } },
		{ Description: 'Третий', КодФискальный: null },
	];
	const parameters = record('create', CLIENTS, { dataMode: 'form', columns });
	const results = await output(
		context({
			parameters,
			items: rows.map((json) => ({ json }) as INodeExecutionData),
			itemParameters: rows.map((_, i) => ({ idempotencyKey: `ext-auto-${i}` })),
			continueOnFail: true,
		}),
	);
	const [first, second, third] = results.map(({ json }) => json);
	assert.deepEqual(
		[first.Description, first['КодФискальный'], first.Ref_Key],
		[rows[0].Description, '1003600000001', uuidFromKey(`${CLIENTS}\next-auto-0`)],
	);
	assert.deepEqual(second, {
		error: 'Data field КодФискальный: Expected text. The value is {"nested":true}.',
	});
	assert.deepEqual([third.Description, third['КодФискальный']], ['Третий', '']);
});

test('a link by name must mean one record that can be used there', T, async () => {
	for (const id of ['ext-twin-1', 'ext-twin-2']) {
		await run(create(CLIENTS, id, { Description: 'Același nume' }));
	}
	const goods = (Номенклатура: string) => ({ Товары: [{ Номенклатура, Количество: 1 }] });
	const none = 'Create it first, give its key, or say which field has this value';
	const cases: Array<[string, IDataObject, string]> = [
		[
			ORDERS,
			{ Контрагент: 'Același nume' },
			`Data field Контрагент: more than one record in ${CLIENTS} matches "Același nume": `,
		],
		// A record marked for deletion, a folder where an item belongs, and an item where a folder does.
		[
			ORDERS,
			goods('Чайник электрический Tefal'),
			`Товары.Номенклатура, row 1: the only match in ${ITEMS} for "Чайник электрический Tefal" is marked for deletion: `,
		],
		[
			ORDERS,
			goods('Телефоны'),
			`Товары.Номенклатура, row 1: 1C has no record in ${ITEMS} for "Телефоны" by name or code. ${none}`,
		],
		[
			ITEMS,
			{ Description: 'x', Parent: '000000011' },
			`Data field Parent: 1C has no record in ${ITEMS} for "000000011" by name or code. ${none}`,
		],
	];
	const before = await snapshot();
	for (const [set, data, message] of cases) {
		// The records that match, or are close to it, stand in the middle or at the end.
		const error = await failure(run(create(set, 'ext-link', data)));
		assert.equal(error.message.slice(0, message.length), message);
	}
	assert.deepEqual(await snapshot(), before);
	const quoted = { Товары: [{ Номенклатура: "Geacă O'Neill Hybrid", Количество: 1 }] };
	const [order] = await run(create(ORDERS, 'ext-quoted', quoted));
	assert.equal((order['Товары'] as IDataObject[])[0]['Номенклатура_Key'], IDS.oneill);
});

test('Record > Create says that a document stays saved when its posting fails', T, async () => {
	const data = { Склад: '000000001', Товары: [{ Номенклатура: '000000018', Количество: 50 }] };
	const parameters = create(ORDERS, 'ext-not-posted', data, { postDocument: true });
	const error = await failure(run(parameters));
	assert.equal(
		error.message,
		`${MESSAGES.REFUSED_BY_1C} The document is saved in 1C but not posted.`,
	);
	assert.match(String(error.description), /в наличии 1, нужно 50$/);
	const key = uuidFromKey(`${ORDERS}\next-not-posted`);
	// The reason is gone, so the second run posts the order it finds.
	await run(record('update', ORDERS, { key, dataMode: 'json', data: { Товары: [] } }));
	const [again] = await run(parameters);
	assert.deepEqual([again.Ref_Key, again._replayed, again.Posted], [key, true, true]);
});

test(
	'Record > Update with Post Again changes a posted order and never leaves it unposted in silence',
	T,
	async (t) => {
		const [{ Ref_Key: key }] = await run(create(ORDERS, 'ext-repost', {}, { postDocument: true }));
		const update = (
			data: IDataObject,
			options: IDataObject = { repost: true },
			call: Call = {},
		) => {
			return run(record('update', ORDERS, { key, dataMode: 'json', data, options }), call);
		};
		const state = async () => {
			const [order] = await run(record('get', ORDERS, { key }));
			return [order.Posted, order['Комментарий']];
		};
		const plain = await failure(update({ Комментарий: 'x' }, {}));
		assert.match(plain.message, /^The document is posted\. Turn on the option Post Again/);
		const [changed] = await update({ Комментарий: 'schimbat', Контрагент: 'Alfa-Trade SRL' });
		assert.deepEqual([changed.Posted, changed['Контрагент_Key']], [true, IDS.alfaTrade]);
		assert.deepEqual(await state(), [true, 'schimbat']);

		// Without Safe mode it is one transaction: what 1C refuses changes nothing.
		const kind = { ДокументОснование: IDS.orderDraft, ДокументОснование_Type: 'StandardODATA.Нет' };
		const tooMany = { Склад: '000000001', Товары: [{ Номенклатура: '000000018', Количество: 50 }] };
		await failure(update({ Комментарий: 'refused', ...kind }));
		const atOnce = await failure(update({ Комментарий: 'too many', ...tooMany }));
		assert.equal(atOnce.message, `Record 1 (${ORDERS}): 1C refused the operation.`);
		assert.deepEqual(await state(), [true, 'schimbat']);

		// In Safe mode the steps go one by one. 1C refuses the change itself: the order goes back to posted.
		t.after(() => setSafeMode('unsafe'));
		await setSafeMode('safe');
		const inSteps = { user: 'Интеграция' };
		const again = { repost: true };
		const refused = await failure(update({ Комментарий: 'refused', ...kind }, again, inSteps));
		assert.equal(refused.message, MESSAGES.INVALID_VALUE);
		assert.deepEqual(await state(), [true, 'schimbat']);
		// 1C takes the change and refuses the posting: the message says how the order was left.
		const unposted = await failure(update({ Комментарий: 'too many', ...tooMany }, again, inSteps));
		assert.match(unposted.message, /The document is saved in 1C but not posted\. Post it yourself/);
		assert.deepEqual(await state(), [false, 'too many']);
		// An order that was not posted stays so.
		const [draft] = await update({ Комментарий: 'draft' });
		assert.equal(draft.Posted, false);
		const warning = 'The document was not posted before, so it was not posted now.';
		assert.deepEqual(draft._warnings, [warning]);
	},
);

// ---- Version 2: Save Row and Delete Row ----

test(
	'Register > Save Row adds a row, changes it by its keys, and Delete Row removes it',
	T,
	async () => {
		const rate = (row: IDataObject) => {
			return register('saveRow', RATES, { row: { Валюта: 'EUR', ...row } });
		};
		const stored = async () => {
			const filters = where(['Period', 'ge', '2026-12-25']);
			const rows = await run(register('getRecords', RATES, { filters }));
			return rows.map((row) => [row.Period, row['Валюта_Name'], row['Курс'], row['Кратность']]);
		};
		const day = '2026-12-25T00:00:00';
		const [added] = await run(rate({ Period: '2026-12-25', Курс: 19.71, Кратность: 1 }));
		assert.deepEqual(added, { Period: day, Валюта_Key: IDS.eur, Курс: 19.71, Кратность: 1 });
		// The register keeps one rate a day, so any time of that day means the same row. The other fields stay.
		await run(rate({ Period: '2026-12-25T15:30:00', Курс: '20.5' }));
		assert.deepEqual(await stored(), [[day, 'EUR', 20.5, 1]]);
		const gone = register('deleteRow', RATES, { row: { Period: '2026-12-25', Валюта: 'EUR' } });
		assert.deepEqual(await run(gone), [{ deleted: true }]);
		assert.deepEqual(await stored(), []);
		assert.deepEqual(await run(gone), [{ deleted: false }]);
	},
);

test('Register > Save Row keeps quotes, signs and Cyrillic in a key', T, async () => {
	const barcode = (operation: string, row: IDataObject) =>
		run(register(operation, BARCODES, { row }));
	for (const code of ["48'4", 'a+b?c%', 'a&b=c,d', 'Ж „ș” "q"', 'a\\b(c)']) {
		await barcode('saveRow', { Штрихкод: code, Номенклатура: '000000011' });
		const [changed] = await barcode('saveRow', { Штрихкод: code, Номенклатура: '000000012' });
		assert.deepEqual(changed, { Штрихкод: code, Номенклатура_Key: IDS.xiaomi });
		const filters = where(['Штрихкод', 'eq', code]);
		assert.deepEqual(await run(register('getRecords', BARCODES, { filters })), [
			{ ...changed, Номенклатура_Name: 'Смартфон Xiaomi Redmi 13C' },
		]);
		assert.deepEqual(await barcode('deleteRow', { Штрихкод: code }), [{ deleted: true }], code);
	}
	// Apache takes no encoded / in an address: such a row can be added, and not changed or deleted.
	const slash = { Штрихкод: '4/8', Номенклатура: '000000011' };
	const [added] = await barcode('saveRow', slash);
	assert.equal(added['Штрихкод'], '4/8');
	const refused = /^The key of this row .*holds a character such as \//;
	assert.match((await failure(barcode('saveRow', slash))).message, refused);
	assert.match((await failure(barcode('deleteRow', slash))).message, refused);
});

test(
	'Save Row and Delete Row refuse an incomplete row, other registers and other users',
	T,
	async () => {
		const cases: Array<[string, IDataObject, RegExp]> = [
			[RATES, { Курс: 1 }, /^Row needs a value for each key field of .*: Period, Валюта_Key\.$/],
			[RATES, { Нет: 1 }, /^Row: Нет is not in the 1C metadata/],
			[RATES, { Period: '25.12.2026' }, /^Row field Period: Dates must look like/],
			['InformationRegister_ЦеныНоменклатуры', { Цена: 1 }, /gets its rows from documents\./],
			[STOCK, {}, /gets its rows from documents\./],
		];
		for (const [name, row, message] of cases) {
			for (const operation of ['saveRow', 'deleteRow']) {
				const fn = context({ parameters: register(operation, name, { row }) });
				assert.match((await failure(output(fn))).message, message);
				assert.ok(fn.requests.every(({ method }) => method === 'GET'));
			}
		}
		const row = { Штрихкод: '4840000000017', Номенклатура: '000000012' };
		for (const user of ['reader', 'limited']) {
			for (const operation of ['saveRow', 'deleteRow']) {
				const error = await failure(run(register(operation, BARCODES, { row }), { user }));
				assert.equal(error.message, MESSAGES.ACCESS_DENIED, `${user}: ${operation}`);
			}
		}
		const filters = where(['Штрихкод', 'eq', row['Штрихкод']]);
		const [kept] = await run(register('getRecords', BARCODES, { filters }));
		assert.equal(kept['Номенклатура_Key'], IDS.samsung);
	},
);

test('Register > Save Row warns when 1C stored another value, as Create does', T, async () => {
	const row = { Period: '2026-12-26', Валюта: 'USD', Курс: 18.123456 };
	const [saved] = await run(register('saveRow', RATES, { row }));
	assert.equal(saved['Курс'], 18.1235);
	assert.match(JSON.stringify(saved._warnings), /Курс/);
});

// ---- Trigger: comparing records ----

test('Comparing Records reports new, changed and deleted records, once each', T, async () => {
	const state: IDataObject = {};
	assert.deepEqual(await poll(state, COMPARE), []);
	assert.deepEqual(await poll(state, COMPARE), []);
	const onlyNew = { ...COMPARE, compareEvents: ['new'] };
	const newOnly: IDataObject = {};
	await poll(newOnly, onlyNew);
	const { Ref_Key: key } = await other('POST', CLIENTS, { Description: 'Comparat „ș” Ё' });
	const [added, ...rest] = await poll(state, COMPARE);
	assert.deepEqual(
		[added.Ref_Key, added.Description, added._event, added._object, rest],
		[key, 'Comparat „ș” Ё', 'new', CLIENTS, []],
	);
	assert.equal((await poll(newOnly, onlyNew)).length, 1);
	await other('PATCH', at(CLIENTS, key), { DeletionMark: true });
	const [changed] = await poll(state, COMPARE);
	assert.deepEqual([changed.Ref_Key, changed.DeletionMark, changed._event], [key, true, 'changed']);
	await other('DELETE', at(CLIENTS, key));
	const gone = { Ref_Key: key, _event: 'deleted', _object: CLIENTS };
	assert.deepEqual(await poll(state, COMPARE), [gone]);
	assert.deepEqual(await poll(state, COMPARE), []);
	assert.deepEqual(await poll(newOnly, onlyNew), []);
	// Another object starts from what it has now.
	assert.deepEqual(await poll(state, { ...COMPARE, compareSet: ORDERS }), []);
});

test('Comparing Records needs an object with records that the user may read', T, async () => {
	const message = async (compareSet: string, user?: string) => {
		return (await failure(poll({}, { ...COMPARE, compareSet }, { user }))).message;
	};
	assert.equal(await message(CLIENTS, 'limited'), MESSAGES.ACCESS_DENIED);
	assert.equal(await message(ORDERS, 'bigorders'), MESSAGES.ACCESS_DENIED);
	assert.deepEqual(await poll({}, { ...COMPARE, compareSet: ITEMS }, { user: 'limited' }), []);
	assert.deepEqual(await poll({}, { ...COMPARE, compareSet: ACCOUNTS }), []);
	assert.equal(await message(''), 'Choose what to watch.');
	assert.match(await message(RATES), /is not a catalog, a document or another object/);
	assert.match(await message(`${ORDERS}_Товары`), /is not a catalog, a document or another object/);
});

// Last, because it leaves no place for another trigger.
test(
	'batch copies a record as an unposted one of today, and data wins over the copy',
	T,
	async () => {
		const id = randomUUID();
		const item = {
			type: ORDERS,
			mode: 'create',
			id,
			copyOf: 'ЗК00-000002',
			data: { Комментарий: 'copy' },
		};
		const { json } = await extension('batch', { items: [item] });
		assert.deepEqual([(json.items as IDataObject[])[0].Posted, json.saved], [false, true]);
		const [copy] = await run(record('get', ORDERS, { key: id }));
		assert.deepEqual(
			[copy['Контрагент_Name'], copy['Комментарий'], (copy['Товары'] as unknown[]).length],
			['ÎI Popescu Ion', 'copy', 1],
		);
		assert.notEqual(copy.Date, '2026-11-21T09:30:00');
		const based = { type: ORDERS, mode: 'create', id: randomUUID() };
		const source = { type: CLIENTS, id: IDS.alfaTrade };
		assert.deepEqual(await refusal('batch', { items: [{ ...based, basedOn: source }] }), [
			400,
			'bad_request',
			`Record 1 (${ORDERS}): ${ORDERS} cannot be based on ${CLIENTS}.`,
		]);
	},
);

test('batch saves rows of independent registers, and at most 200 records', T, async () => {
	const row = (type: string, data: IDataObject) => ({ type, mode: 'save', data });
	const rate = { Period: '2026-12-20', Валюта: 'EUR' };
	const save = [
		row(RATES, { ...rate, Курс: 20.1, Кратность: 1 }),
		row(BARCODES, { Штрихкод: '48400012', Номенклатура_Key: IDS.samsung }),
	];
	const { json } = await extension('batch', { items: save });
	assert.deepEqual(json.items, [
		{ type: RATES, result: 'saved' },
		{ type: BARCODES, result: 'saved' },
	]);
	// The numbers of a new row that got no value.
	const bare = row(RATES, { Period: '2026-12-21', Валюта: 'EUR', Курс: 20.1 });
	const { json: left } = await extension('batch', { items: [bare], dryRun: true });
	assert.deepEqual(left.items, [{ type: RATES, result: 'saved', zeros: ['Кратность'] }]);
	// What the request leaves out stays as it was.
	await extension('batch', { items: [row(RATES, { ...rate, Курс: 20.2 })] });
	const text = `ВЫБРАТЬ Т.Курс, Т.Кратность ИЗ РегистрСведений.КурсыВалют КАК Т ГДЕ Т.Период = &P`;
	const asked = { text, parameters: [{ name: 'P', value: '2026-12-20' }], limit: 10 };
	assert.deepEqual((await extension('query', asked)).json.rows, [[20.2, 1]]);

	assert.deepEqual(await refusal('batch', { items: [row(STOCK, {})] }), [
		400,
		'bad_request',
		`Record 1 (${STOCK}): ${STOCK} is written by documents only.`,
	]);
	const many = Array.from({ length: 201 }, (_, i) => row(BARCODES, { Штрихкод: `9${i}` }));
	assert.deepEqual(await refusal('batch', { items: many }), [
		400,
		'bad_request',
		'At most 200 records in one request.',
	]);
	const count = {
		text: 'ВЫБРАТЬ КОЛИЧЕСТВО(*) ИЗ РегистрСведений.Штрихкоды КАК Т ГДЕ Т.Штрихкод ПОДОБНО "9%"',
		parameters: [],
		limit: 1,
	};
	assert.deepEqual((await extension('query', count)).json.rows, [[0]]);
});

test('a request without its lists means empty ones', T, async () => {
	const { status, json } = await extension('query', { text: 'ВЫБРАТЬ 1 КАК A', limit: 1 });
	assert.deepEqual([status, json.rows], [200, [[1]]]);
	assert.deepEqual((await extension('batch', {})).json, { saved: true, items: [], messages: [] });
});

test('1C refuses a trigger beyond the hundredth, and the others go on', T, async () => {
	await setSafeMode('unsafe');
	const state: IDataObject = {};
	await poll(state, EVENTS);
	let refused: Failure | undefined;
	for (let n = 0; n < 100 && refused === undefined; n++) {
		await poll({}, EVENTS).catch((error: Failure) => {
			refused = error;
		});
	}
	assert.match(String(refused?.message), /^1C already serves 100 event triggers, /);
	await other('POST', CLIENTS, { Description: 'With a hundred triggers' });
	assert.deepEqual(events(await poll(state, EVENTS)), ['saved new']);
});
