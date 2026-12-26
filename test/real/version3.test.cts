import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { resourceMapping } from '../../nodes/OneC/v3/lists';
import type { ExecuteContextOptions } from '../helpers/fake-context.cjs';
import {
	createExecuteContext,
	createLoadOptionsContext,
	createPollContext,
} from '../helpers/fake-context.cjs';
import { oneCTriggerV2, oneCV3 } from '../helpers/one-c.cjs';
import { IS_ONEC_REAL } from '../helpers/onec-real.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

// Version 3 of the node and version 2 of the trigger against the real 1C: Training version 8.3.27 in the container
// onec-real, base "trade". It serves one request at a time and every user has an empty password. On another address
// the base must be there already, with our extension and without Safe mode.
const REAL = process.env.ONEC_REAL_URL;
const skip = REAL === undefined ? 'set ONEC_REAL_URL, for example http://127.0.0.1:18080' : false;
const T = { timeout: 60_000, skip };

const ITEMS = 'Catalog_Номенклатура';
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const RECEIPTS = 'Document_ПриобретениеТоваровУслуг';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const RATES = 'InformationRegister_КурсыВалют';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const ACCOUNTS = 'ChartOfAccounts_Хозрасчетный';

const SCRIPTS = path.resolve(__dirname, '../../../test/real-1c/trade');
const script = (name: string, ...more: string[]) =>
	execFileSync(`${SCRIPTS}/${name}`, more, { stdio: 'pipe' });
if (IS_ONEC_REAL) {
	before(() => script('build.sh'));
	after(() => script('build.sh'));
}

const credentials = (username = 'n8n') => ({
	oneCODataApi: { baseUrl: `${REAL}${TRADE_BASE}`, username, password: '', access: 'readWrite' },
});

/** A request of another program, as the user Интеграция. */
async function other(method: string, address: string, body?: IDataObject | string) {
	const response = await fetch(`${REAL}${TRADE_BASE}/${encodeURI(address)}?$format=json`, {
		method,
		headers: {
			Authorization: `Basic ${Buffer.from('Интеграция:').toString('base64')}`,
			'Content-Type': 'application/json',
		},
		body: typeof body === 'object' ? JSON.stringify(body) : body,
	});
	assert.ok(response.ok, `${method} ${address}: ${response.status}`);
}
const at = (set: string, key: unknown) => `odata/standard.odata/${set}(guid'${String(key)}')`;

interface Call extends ExecuteContextOptions {
	user?: string;
}

async function run(parameters: IDataObject, { user, ...options }: Call = {}) {
	const fn = createExecuteContext({
		parameters,
		typeVersion: 3,
		credentials: credentials(user),
		...options,
	});
	return (await oneCV3.execute.call(fn))[0].map(({ json }) => json);
}

async function failure(attempt: Promise<unknown>) {
	const fail = () => assert.fail('the node did not fail');
	return (await attempt.then(fail, (error: unknown) => error)) as Error & { description?: string };
}

const record = (operation: string, object: string, more: IDataObject = {}): IDataObject => {
	return { resource: 'record', operation, object, ...more };
};
const register = (operation: string, name: string, more: IDataObject = {}): IDataObject => {
	return { resource: 'register', operation, register: name, ...more };
};
const system = (operation: string, more: IDataObject = {}): IDataObject => {
	return { resource: 'system', operation, ...more };
};
const filters = (...rows: Array<[string, string, unknown]>) => ({
	filters: {
		conditions: rows.map(([field, operator, value]) => ({ field, operator, value })),
	} as IDataObject,
});
const fields = (value: IDataObject, matchingColumns: string[] = [], name = 'columns') => ({
	[name]: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] } as IDataObject,
});
const goods = (item: string | string[], count: number): IDataObject => ({
	'Товары.Номенклатура': item,
	'Товары.Количество': count,
	'Товары.Цена': 10,
	'Товары.Сумма': 10,
});

/** Each call is one poll of the same trigger. `gaps` gets the errors that it shows while it goes on. */
function trigger(events: string[], objects = [ORDERS], options: IDataObject = {}) {
	const staticData: IDataObject = {};
	return async (gaps?: string[]) => {
		const parameters = { objects, events, options: { includeOwn: true, ...options } };
		const fn = createPollContext({
			typeVersion: 2,
			parameters,
			staticData,
			credentials: credentials(),
		});
		fn.__emitError = (error) => {
			if (gaps === undefined) throw error;
			gaps.push(error.message);
		};
		const items = await oneCTriggerV2.poll.call(fn);
		return (items?.[0] ?? []).map(({ json }) => [json.Ref_Key, (json._events as string[]).join()]);
	};
}

const order = (sourceId: string, more: IDataObject = {}) =>
	record('create', ORDERS, {
		sourceId,
		...fields({ Контрагент: 'Alfa-Trade SRL', Склад: '000000001', ...goods('000000011', 1) }),
		...more,
	});

// ---- Without the extension ----

test(
	'without the extension new orders are found by date, posted ones when posted',
	T,
	async (t) => {
		if (!IS_ONEC_REAL) return t.skip('this base has the extension already');
		const [created, posted] = [trigger(['created']), trigger(['posted'])];
		const compared = trigger(['created', 'changed', 'deleted'], [CLIENTS]);
		for (const first of [created, posted, compared]) assert.deepEqual(await first(), []);
		const [{ Ref_Key: draft }] = await run(order('v3-dates'));
		const [{ Ref_Key: client }] = await run(
			record('create', CLIENTS, { sourceId: 'v3-compare', ...fields({ Description: 'Comparat' }) }),
		);
		assert.deepEqual(await created(), [[draft, 'created']]);
		assert.deepEqual(await posted(), []);
		assert.deepEqual(await compared(), [[client, 'created']]);
		await run(
			record('update', CLIENTS, { record: client, ...fields({ НаименованиеПолное: 'x' }) }),
		);
		assert.deepEqual(await compared(), [[client, 'changed']]);
		await other('DELETE', at(CLIENTS, client));
		assert.deepEqual(await compared(), [[client, 'deleted']]);
		await run(record('changeState', ORDERS, { record: draft, state: 'posted' }));
		assert.deepEqual(await posted(), [[draft, 'posted']]);
		assert.match(
			(await failure(trigger(['unposted'])())).message,
			/^Unposted needs the 1C extension\. How to install it: /,
		);
		const update = record('update', ORDERS, { record: draft, ...fields({ Комментарий: 'x' }) });
		assert.match(
			(await failure(run(update))).message,
			/^The document is posted\. Set it to Unposted/,
		);
	},
);

// ---- With it ----

test('Check Connection says what works, and each resource answers', T, async () => {
	if (IS_ONEC_REAL) script('extension.sh', 'unsafe');
	const [about] = await run(system('checkConnection'));
	assert.equal(about.connection, 'direct');
	assert.equal((about.extension as IDataObject).version, '1.2.0');
	const file = { resource: 'file', operation: 'getMany', object: ORDERS, record: 'ЗК00-000001' };
	assert.match((await failure(run(file))).message, /has no standard file subsystem/);
	const report = { resource: 'report', operation: 'run', report: 'Продажи' };
	assert.equal((await failure(run(report))).message, '1C has no report Продажи.');

	const fn = createLoadOptionsContext({ typeVersion: 3, credentials: credentials() });
	const { fields: found } = await resourceMapping.getProductSettings.call(fn);
	const value = Object.fromEntries(found.map(({ id, defaultValue }) => [id, defaultValue]));
	const settings = { value: { ...value, priceType: IDS.priceRetail, currency: 'MDL' } };
	const product = { resource: 'product', operation: 'getMany', searchText: 'samsung', settings };
	const [phone] = await run(product);
	assert.deepEqual([phone.id, phone.quantity, phone.price], [IDS.samsung, 15, 2999]);
	const text = 'ВЫБРАТЬ Т.Наименование ИЗ Справочник.Склады КАК Т ГДЕ Т.Код = &К';
	const parameters = { parameters: [{ name: 'К', value: '000000001' }] };
	const [warehouse] = await run(system('runQuery', { queryText: text, parameters }));
	assert.equal(warehouse.Наименование, 'Depozitul central Chișinău');
});

test('the same order twice is one document, with its rows and links by name', T, async () => {
	const parameters = record('create', ORDERS, {
		sourceId: 'v3-shop-1',
		...fields({
			Контрагент: 'Alfa-Trade SRL',
			Склад: '000000001',
			ДокументОснование: 'ЗК00-000002',
			...goods(['000000011', '000000013'], 2),
		}),
	});
	const [first] = await run(parameters);
	assert.deepEqual(first._rows, { Товары: 2 });
	const rows = (first.Товары as IDataObject[]).map((row) => row.Номенклатура_Key);
	assert.deepEqual(rows, [IDS.samsung, IDS.bosch]);
	assert.equal(first.ДокументОснование, IDS.orderPosted);
	const [again] = await run(parameters);
	assert.deepEqual([again.Ref_Key, again._replayed], [first.Ref_Key, true]);
});

test('Create or Update makes a client once, then changes it', T, async () => {
	const save = (Description: string) =>
		run(
			record('createOrUpdate', CLIENTS, {
				...fields({ Description, КодФискальный: '1016600009999' }, ['КодФискальный']),
			}),
		);
	const [made] = await save('Nou SRL');
	const [changed] = await save('Nou și bun SRL');
	assert.deepEqual([made._created, changed._created], [true, false]);
	assert.deepEqual([changed.Ref_Key, changed.Description], [made.Ref_Key, 'Nou și bun SRL']);
});

test('six orders at once for one new client give one client', T, async () => {
	const КодФискальный = '1016600008888';
	const save = record('createOrUpdate', CLIENTS, {
		...fields({ Description: 'Șase SRL', КодФискальный }, ['КодФискальный']),
	});
	// The Training version has one session, so some of the six may hear that 1C is busy.
	const six = await Promise.allSettled(Array.from({ length: 6 }, () => run(save)));
	for (const one of six) {
		if (one.status === 'rejected') assert.match(String(one.reason), /1C is busy/);
	}
	const made = six.flatMap((one) => (one.status === 'fulfilled' ? one.value : []));
	const more = filters(['КодФискальный', 'eq', КодФискальный]);
	const saved = await run(record('getMany', CLIENTS, more));
	assert.deepEqual([saved.length, made.filter(({ _created }) => _created).length], [1, 1]);
	assert.ok(made.every(({ Ref_Key }) => Ref_Key === saved[0].Ref_Key));
});

test('a copy, and records of several kinds saved together', T, async () => {
	const source = { startFrom: 'copy', sourceRecord: 'ЗК00-000002', sourceId: 'v3-copy' };
	const [copy] = await run(
		record('create', ORDERS, { ...source, ...fields({ Комментарий: 'copie' }) }),
	);
	const [origin] = await run(record('get', ORDERS, { record: 'ЗК00-000002' }));
	assert.deepEqual([copy.Комментарий, copy.Posted], ['copie', false]);
	const goodsOf = ({ Товары }: IDataObject) =>
		(Товары as IDataObject[]).map((row) => [row.Номенклатура_Key, row.Количество]);
	assert.deepEqual(goodsOf(copy), goodsOf(origin));

	const client = { КодФискальный: '1016600007777', Description: 'Împreună SRL' };
	const line = { Номенклатура: '000000011', Количество: 1, Цена: 5, Сумма: 5 };
	const records = [
		{ object: CLIENTS, match: ['КодФискальный'], data: client },
		{ object: ORDERS, sourceId: 'v3-together', post: true, data: { Товары: [line] } },
		{ object: RATES, data: { Period: '2026-12-21', Валюта: 'EUR', Курс: 19.5, Кратность: 1 } },
	];
	const together = record('saveTogether', '', { records });
	const results = async () => (await run(together)).map((row) => row.result);
	assert.deepEqual(await results(), ['created', 'created', 'saved']);
	assert.notEqual((await results())[1], 'created');
	const rate = filters(['Period', 'eq', '2026-12-21']);
	const [saved] = await run(register('getRows', RATES, { view: 'records', ...rate }));
	assert.equal(saved.Курс, 19.5);
});

test('a posted document is changed in one step, and its stock follows', T, async () => {
	const stock = async () => {
		const more = { ...filters(['Номенклатура', 'eq', '000000015']) };
		const [row] = await run(register('getRows', STOCK, more));
		return Number(row.ВНаличииBalance);
	};
	const before = await stock();
	const rows = (count: number) =>
		fields({
			// A balance as of now leaves out what moved in this very second.
			Date: '2026-12-01',
			'Товары.Номенклатура': '000000015',
			'Товары.Склад': '000000001',
			'Товары.Количество': count,
		});
	const receipt = { sourceId: 'v3-receipt', post: true, ...rows(5) };
	const [made] = await run(record('create', RECEIPTS, receipt));
	assert.deepEqual([made.Posted, await stock()], [true, before + 5]);
	const [changed] = await run(record('update', RECEIPTS, { record: made.Ref_Key, ...rows(8) }));
	assert.deepEqual([changed.Posted, await stock()], [true, before + 8]);
	await run(record('changeState', RECEIPTS, { record: made.Ref_Key, state: 'unposted' }));
	assert.equal(await stock(), before);
});

test('a day without a time is the whole day, in $filter and in a query', T, async () => {
	const cases = {
		eq: ['ЗК00-000002'],
		ne: ['ЗК00-000003', 'ЗК00-000001'],
		le: ['ЗК00-000002', 'ЗК00-000001'],
		gt: ['ЗК00-000003'],
		lt: ['ЗК00-000001'],
		ge: ['ЗК00-000003', 'ЗК00-000002'],
	};
	const today = { toISO: () => '2026-11-21T00:00:00.000-05:00' };
	const [known, onRows] = [
		['Date', 'lt', '2026-11-30'],
		['Товары.Количество', 'gt', 0],
	] as Array<[string, string, unknown]>;
	for (const [operator, expected] of Object.entries(cases)) {
		for (const day of ['2026-11-21', today]) {
			for (const more of [[], [onRows]]) {
				const rows = await run(
					record('getMany', ORDERS, {
						...filters(['Date', operator, day], known, ...more),
						options: { includeDeleted: true, fields: ['Number'] },
					}),
				);
				const numbers = rows.map((row) => row.Number);
				assert.deepEqual(numbers, expected, `${operator} ${more.length}`);
			}
		}
	}
	const day = filters(['Period', 'eq', '2026-11-20']);
	assert.equal((await run(register('getRows', RATES, { view: 'records', ...day }))).length, 2);
});

test('entries of accounts, and a rate that is saved and deleted', T, async () => {
	const entries = { view: 'entries', limit: 2, options: { accountCodes: '216' } };
	const [entry] = await run(register('getRows', LEDGER, entries));
	assert.ok('AccountDr_Name' in entry && 'Period' in entry);
	const key = { Period: '2026-12-20', Валюта: 'EUR' };
	const rate = fields({ ...key, Курс: 20.1, Кратность: 1 }, [], 'rowColumns');
	assert.equal((await run(register('saveRow', RATES, rate)))[0].Курс, 20.1);
	const gone = register('deleteRow', RATES, fields(key, [], 'rowKeys'));
	assert.deepEqual(await run(gone), [{ deleted: true }]);
});

test(
	'who may see only some records gets those with a word, and who may see none an error',
	T,
	async () => {
		const [first, ...others] = await run(record('getMany', ORDERS), { user: 'bigorders' });
		assert.deepEqual(first._warnings, ['1C shows this user only some of the records.']);
		assert.ok(others.every(({ _warnings }) => _warnings === undefined));
		const { message } = await failure(run(record('getMany', ORDERS), { user: 'limited' }));
		assert.match(message, /^The 1C user has no right to this data|may see none/);
		const [item] = await run(record('getMany', ITEMS, { limit: 1 }), { user: 'limited' });
		assert.ok(item.Ref_Key);
	},
);

test('an order that is created and posted at once starts the workflow once', T, async () => {
	const poll = trigger(['created', 'posted', 'unposted', 'marked']);
	assert.deepEqual(await poll(), []);
	const [{ Ref_Key: key }] = await run(order('v3-trigger', { post: true }));
	assert.deepEqual(await poll(), [[key, 'created,posted']]);
	assert.deepEqual(await poll(), []);
	await run(record('changeState', ORDERS, { record: key, state: 'unposted' }));
	await run(record('changeState', ORDERS, { record: key, state: 'marked' }));
	assert.deepEqual(await poll(), [[key, 'unposted,marked']]);
});

test(
	'an account beside an order is compared, because the extension does not record it',
	T,
	async () => {
		const poll = trigger(['created', 'changed'], [ORDERS, ACCOUNTS]);
		assert.deepEqual(await poll(), []);
		const [{ Ref_Key: key }] = await run(order('v3-beside'));
		const [account] = await run(record('getMany', ACCOUNTS, { limit: 1 }));
		await other('PATCH', at(ACCOUNTS, account.Ref_Key), { Description: 'Cont nou' });
		assert.deepEqual(await poll(), [
			[key, 'created'],
			[account.Ref_Key, 'changed'],
		]);
		assert.match(
			(await failure(trigger(['posted', 'marked'], [ACCOUNTS])())).message,
			/can be watched only for Created, Changed and Deleted\.$/,
		);
	},
);

test(
	'Safe mode stops a new trigger; a running one says so, and later what it missed',
	T,
	async (t) => {
		const setSafeMode = (mode: string) => other('POST', 'hs/setup/extension', mode);
		t.after(() => setSafeMode('unsafe'));
		const running = trigger(['created']);
		await running();
		const [{ Ref_Key: waiting }] = await run(order('v3-before-safe'));
		await setSafeMode('safe');
		const gaps: string[] = [];
		assert.deepEqual(await running(gaps), []);
		assert.match(gaps.join(), /^The extension runs in safe mode\./);
		for (const poll of [running, trigger(['created'])]) {
			assert.match((await failure(poll())).message, /^The extension runs in safe mode\./);
		}
		await setSafeMode('unsafe');
		assert.deepEqual(await running(gaps), [[waiting, 'created']]);
		assert.match(gaps[1], /^1C answered without the extension for a while\./);
		assert.deepEqual([await running(gaps), gaps.length], [[], 2]);
	},
);
