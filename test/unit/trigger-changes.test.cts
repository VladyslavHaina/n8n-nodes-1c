import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, IHttpRequestOptions, IPollFunctions } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import { MANUAL_SAMPLE, PAGE_SIZE } from '../../nodes/shared/constants';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import type { FakePollContext } from '../helpers/fake-context.cjs';
import { createPollContext } from '../helpers/fake-context.cjs';
import type { Row } from '../mock/odata-model.cjs';
import type { MockOData, MockSettings, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const CHANGES_PER_POLL = 100;
const RECORDS_PER_RUN = 1000;
const EVENTS_PER_RUN = 5000;
const COMPARE_MAX = 20_000;

type FailNext = NonNullable<MockSettings['failNext']>;

interface PollOptions {
	parameters?: IDataObject;
	/** The object of the node's static data; the same one is passed again to keep the state. */
	state?: IDataObject;
	mode?: 'trigger' | 'manual';
	/** Runs before each request of the poll, with its decoded address. */
	before?: (url: string) => void;
	timeout?: number;
	/** Collects the failed executions that a poll reports while it goes on. Without it such a report fails the poll. */
	gaps?: string[];
	/** The time n8n still gives this poll. */
	budgetMs?: number;
}

/** One poll of the trigger, as n8n runs it. Null means that the workflow does not start. */
async function poll(
	origin: string,
	{ parameters, state, mode, before, timeout, gaps, budgetMs }: PollOptions,
	see?: (fn: FakePollContext) => void,
): Promise<IDataObject[] | null> {
	const fn = createPollContext({
		credentials: {
			oneCODataApi: { baseUrl: `${origin}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
		},
		parameters,
		staticData: state,
		mode,
	});
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: IPollFunctions,
		name: string,
		options: IHttpRequestOptions,
	) {
		before?.(decodeURIComponent(options.url));
		return await send.call(this, name, timeout === undefined ? options : { ...options, timeout });
	} as typeof send;
	fn.__emitError = (error) => {
		if (gaps === undefined) throw error;
		assert.ok(error instanceof NodeApiError || error instanceof NodeOperationError);
		gaps.push(error.message);
	};
	if (budgetMs !== undefined) fn.getPollBudgetMs = () => budgetMs;
	see?.(fn);
	const result = await new OneCTrigger().poll.call(fn);
	return result && result[0].map((item) => item.json);
}

const ref = (n: number, block = '00000000') =>
	`${block}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function odataError(value: string) {
	return { 'odata.error': { code: '-1', message: { lang: 'ru', value } } };
}

function option(request: RequestLog, name: string): string | undefined {
	return request.params.find(([key]) => key === name)?.[1];
}

function last<V>(list: V[]): V {
	assert.ok(list.length > 0);
	return list[list.length - 1];
}

function dataRequests(mock: MockOData): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata'));
}

/** One poll as n8n 3 does it: with its own copy of the state, which is kept only when the poll does not fail. */
async function pollOf3(origin: string, options: PollOptions & { state: IDataObject }) {
	const state = structuredClone(options.state);
	const items = await poll(origin, { ...options, state });
	for (const key of Object.keys(options.state)) delete options.state[key];
	Object.assign(options.state, state);
	return items;
}

function stored(mock: MockOData, set: string, key: string): Row {
	const row = mock.state.rows.get(set)?.find((r) => r.Ref_Key === key);
	assert.ok(row, `${set} ${key}`);
	return row;
}

let versions = 0;

/** Saves a record again with other values, as a user of 1C does. */
function change(mock: MockOData, set: string, key: string, fields: Row = {}): void {
	Object.assign(stored(mock, set, key), { DataVersion: `changed-${++versions}`, ...fields });
}

function remove(mock: MockOData, set: string, key: string): void {
	const rows = mock.state.rows.get(set) ?? [];
	rows.splice(rows.indexOf(stored(mock, set, key)), 1);
}

function addMany(mock: MockOData, set: string, count: number, block?: string): string[] {
	const keys = Array.from({ length: count }, (_, i) => ref(i + 1, block));
	for (const [i, key] of keys.entries()) {
		mock.addRow(set, { Ref_Key: key, Code: `N${i}`, Description: `Client ${i}` });
	}
	return keys;
}

/** Remembers the state and says whether a poll changed it. */
function keeps(state: IDataObject): () => void {
	const before = structuredClone(state);
	return () => assert.deepEqual(state, before);
}

// ---------- Comparing records

function comparing(set: string, events = ['new', 'changed']): IDataObject {
	return { watch: 'compare', compareSet: set, compareEvents: events };
}

async function watchClients(t: TestContext, set = CLIENTS, events?: string[]) {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const state: IDataObject = {};
	const parameters = comparing(set, events);
	const next = async (more: PollOptions = {}) =>
		await poll(mock.url, { parameters, state, ...more });
	assert.equal(await next(), null, 'the first poll only remembers');
	return { mock, state, next };
}

const brief = (items: IDataObject[] | null) =>
	items && items.map((item) => [item._event, item.Ref_Key]);

test('the first poll remembers what is there and starts nothing', T, async (t) => {
	const { mock, state } = await watchClients(t);
	const [request, ...others] = dataRequests(mock);
	assert.equal(others.length, 0);
	assert.ok(request.path.endsWith(`/${CLIENTS}`));
	assert.equal(option(request, '$select'), 'Ref_Key,DataVersion');
	assert.equal(option(request, '$orderby'), 'Ref_Key asc');
	const rows = mock.state.rows.get(CLIENTS) ?? [];
	assert.equal(rows.length, 4);
	assert.deepEqual(
		state.versions,
		Object.fromEntries(rows.map((row) => [row.Ref_Key, row.DataVersion])),
	);
});

test('the first record of an empty catalog is new', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	mock.state.rows.set(CLIENTS, []);
	const parameters = comparing(CLIENTS);
	const state: IDataObject = {};
	assert.equal(await poll(mock.url, { parameters, state }), null);
	mock.addRow(CLIENTS, { Ref_Key: ref(1), Description: 'Primul client' });
	assert.deepEqual(brief(await poll(mock.url, { parameters, state })), [['new', ref(1)]]);
});

test('a quiet poll reads the versions, starts nothing and changes no state', T, async (t) => {
	const { mock, state, next } = await watchClients(t);
	const same = keeps(state);
	assert.equal(await next(), null);
	same();
	assert.equal(dataRequests(mock).length, 2);
});

test('a new record comes whole, with its table and the names of its links, once', T, async (t) => {
	const { mock, next } = await watchClients(t, ORDERS);
	const added = mock.addRow(ORDERS, {
		Ref_Key: ref(1),
		Number: 'ЗК00-000004',
		Date: '2026-12-25T11:00:00',
		Контрагент_Key: IDS.stefan,
		СуммаДокумента: 298,
		Комментарий: 'Livrare "azi", str. Ștefan cel Mare',
		ДокументОснование: IDS.orderPosted,
		ДокументОснование_Type: `StandardODATA.${ORDERS}`,
		Товары: [{ Номенклатура_Key: IDS.tshirt, Количество: 2, Цена: 149, Сумма: 298 }],
	});
	assert.deepEqual(await next(), [
		{
			Ref_Key: ref(1),
			DataVersion: added.DataVersion,
			Number: 'ЗК00-000004',
			Date: '2026-12-25T11:00:00',
			DeletionMark: false,
			Posted: false,
			Контрагент_Key: IDS.stefan,
			Контрагент_Name: 'Ştefan şi Fiii SRL',
			Склад_Key: null,
			Склад_Name: null,
			СуммаДокумента: 298,
			Комментарий: 'Livrare "azi", str. Ștefan cel Mare',
			ДокументОснование: IDS.orderPosted,
			ДокументОснование_Type: `StandardODATA.${ORDERS}`,
			ДокументОснование_Name: 'ЗК00-000002 (2026-11-21T14:30:00)',
			Товары: [
				{
					Ref_Key: ref(1),
					LineNumber: 1,
					Номенклатура_Key: IDS.tshirt,
					Номенклатура_Name: 'Tricou din bumbac',
					Количество: 2,
					Цена: 149,
					Сумма: 298,
				},
			],
			_event: 'new',
			_object: ORDERS,
		},
	]);
	assert.equal(await next(), null);
});

test(
	'a changed record comes as it is now, also when it is only marked for deletion',
	T,
	async (t) => {
		const { mock, next } = await watchClients(t);
		change(mock, CLIENTS, IDS.veter, { Description: 'ООО «Южный ветер»' });
		change(mock, CLIENTS, IDS.popescu, { DeletionMark: true });
		const items = await next();
		assert.deepEqual(brief(items), [
			['changed', IDS.popescu],
			['changed', IDS.veter],
		]);
		assert.equal(items?.[0].DeletionMark, true);
		assert.equal(items?.[1].Description, 'ООО «Южный ветер»');
		assert.equal(items?.[1].DeletionMark, false);
		assert.equal(await next(), null);
	},
);

test('a deleted record comes as its key alone, and only if it is asked for', T, async (t) => {
	const all = await watchClients(t, CLIENTS, ['new', 'changed', 'deleted']);
	change(all.mock, CLIENTS, IDS.veter);
	all.mock.addRow(CLIENTS, { Ref_Key: ref(1), Description: 'Nou' });
	remove(all.mock, CLIENTS, IDS.stefan);
	const items = await all.next();
	assert.deepEqual(brief(items), [
		['new', ref(1)],
		['changed', IDS.veter],
		['deleted', IDS.stefan],
	]);
	assert.deepEqual(items?.[2], { Ref_Key: IDS.stefan, _event: 'deleted', _object: CLIENTS });
	assert.equal(await all.next(), null);

	const usual = await watchClients(t);
	remove(usual.mock, CLIENTS, IDS.stefan);
	assert.equal(await usual.next(), null);
	assert.ok(!(IDS.stefan in (usual.state.versions as IDataObject)), 'it is forgotten');
	// Restored from a copy of the base, it is new again.
	usual.mock.addRow(CLIENTS, { Ref_Key: IDS.stefan, Description: 'Ştefan' });
	assert.deepEqual(brief(await usual.next()), [['new', IDS.stefan]]);
});

test('the state survives being stored as JSON, as n8n stores it', T, async (t) => {
	const { mock, state } = await watchClients(t);
	const restored = JSON.parse(JSON.stringify(state)) as IDataObject;
	change(mock, CLIENTS, IDS.veter);
	const parameters = comparing(CLIENTS);
	assert.deepEqual(brief(await poll(mock.url, { parameters, state: restored })), [
		['changed', IDS.veter],
	]);
});

test('all versions come in one answer, so no record can slip between two pages', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const keys = addMany(mock, CLIENTS, PAGE_SIZE + 100);
	const state: IDataObject = {};
	const parameters = comparing(CLIENTS, ['new', 'changed', 'deleted']);
	assert.equal(await poll(mock.url, { parameters, state }), null);
	assert.equal(dataRequests(mock).length, 1);
	assert.equal(Object.keys(state.versions as object).length, PAGE_SIZE + 104);
	remove(mock, CLIENTS, keys[0]);
	assert.deepEqual(brief(await poll(mock.url, { parameters, state })), [['deleted', keys[0]]]);
	const recheck = last(dataRequests(mock));
	assert.match(option(recheck, '$filter') ?? '', new RegExp(keys[0]));
});

test('a record that is deleted before it can be read starts nothing as new', T, async (t) => {
	const { mock, state, next } = await watchClients(t);
	mock.addRow(CLIENTS, { Ref_Key: ref(1), Description: 'Scurt' });
	mock.addRow(CLIENTS, { Ref_Key: ref(2), Description: 'Rămâne' });
	const before = (url: string) => {
		const there = mock.state.rows.get(CLIENTS)?.some((row) => row.Ref_Key === ref(1));
		if (there && url.includes('$filter=Ref_Key')) remove(mock, CLIENTS, ref(1));
	};
	assert.deepEqual(brief(await next({ before })), [['new', ref(2)]]);
	assert.equal(await next(), null);
	assert.ok(!(ref(1) in (state.versions as IDataObject)));
});

test('more changes than one poll takes come with the next polls, each once', T, async (t) => {
	const { mock, state, next } = await watchClients(t);
	const keys = addMany(mock, CLIENTS, 2 * CHANGES_PER_POLL + 30);
	change(mock, CLIENTS, IDS.veter);
	const seen: unknown[] = [];
	const sizes: number[] = [];
	for (let items = await next(); items; items = await next()) {
		sizes.push(items.length);
		seen.push(...items.map((item) => item.Ref_Key));
		assert.ok(
			items.every((item) => item._event === (item.Ref_Key === IDS.veter ? 'changed' : 'new')),
		);
	}
	assert.deepEqual(sizes, [CHANGES_PER_POLL, CHANGES_PER_POLL, 31]);
	assert.deepEqual(seen, [...keys, IDS.veter]);
	assert.equal(Object.keys(state.versions as object).length, keys.length + 4);
	// 1C fails on a longer chain of conditions, so the records are read ten at a time.
	const chains = dataRequests(mock)
		.map((r) => option(r, '$filter')?.split(' or ').length)
		.filter((length) => length !== undefined);
	assert.equal(Math.max(...chains), 10);
});

test('more deletions than one poll takes come with the next polls', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const keys = addMany(mock, CLIENTS, CHANGES_PER_POLL + 20);
	const parameters = comparing(CLIENTS, ['deleted']);
	const state: IDataObject = {};
	await poll(mock.url, { parameters, state });
	mock.state.rows.set(CLIENTS, []);
	const first = await poll(mock.url, { parameters, state });
	const second = await poll(mock.url, { parameters, state });
	assert.deepEqual([first?.length, second?.length], [CHANGES_PER_POLL, 24]);
	const seen = new Set([...(first ?? []), ...(second ?? [])].map((item) => item.Ref_Key));
	assert.ok(keys.every((key) => seen.has(key)) && seen.has(IDS.veter));
	assert.equal(await poll(mock.url, { parameters, state }), null);
});

test(
	'after a restored backup the new versions are remembered, and it is said once',
	T,
	async (t) => {
		const mock = await startMockOData();
		t.after(() => mock.close());
		const keys = addMany(mock, CLIENTS, 30);
		const state: IDataObject = {};
		const gaps: string[] = [];
		const parameters = comparing(CLIENTS);
		const next = async () => await pollOf3(mock.url, { parameters, state, gaps });
		assert.equal(await next(), null);
		// 1C gives every record a new version when a backup is restored.
		for (const row of mock.state.rows.get(CLIENTS) ?? [])
			row.DataVersion = `restored-${row.Ref_Key}`;
		mock.addRow(CLIENTS, { Ref_Key: ref(99), Description: 'Nou' });
		assert.deepEqual(brief(await next()), [['new', ref(99)]], 'a new record is still new');
		assert.equal(gaps.length, 1);
		assert.match(
			gaps[0],
			/^34 of 34 known records of Catalog_Контрагенты have a new version at once/,
		);
		assert.equal(await next(), null);
		change(mock, CLIENTS, keys[3]);
		assert.deepEqual(brief(await next()), [['changed', keys[3]]]);
		assert.equal(gaps.length, 1);
	},
);

test('a change of many records, but not of most, is reported', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const keys = addMany(mock, CLIENTS, 60);
	const state: IDataObject = {};
	const parameters = comparing(CLIENTS);
	assert.equal(await poll(mock.url, { parameters, state }), null);
	for (const key of keys.slice(0, 32)) change(mock, CLIENTS, key);
	assert.equal((await poll(mock.url, { parameters, state }))?.length, 32);
	// Most of a short list is an ordinary day's work.
	const few = await watchClients(t);
	for (const key of [IDS.veter, IDS.stefan, IDS.popescu]) change(few.mock, CLIENTS, key);
	assert.equal((await few.next())?.length, 3);
});

test('changes nobody asked for do not hold up the others', T, async (t) => {
	const { mock, next } = await watchClients(t, CLIENTS, ['changed']);
	// The new ones come first in the order of the keys, and there are more of them than one poll takes.
	const keys = addMany(mock, CLIENTS, CHANGES_PER_POLL + 100);
	change(mock, CLIENTS, IDS.veter);
	assert.deepEqual(brief(await next()), [['changed', IDS.veter]]);
	assert.equal(await next(), null);
	// They were remembered, so their next change is a change.
	change(mock, CLIENTS, keys[7]);
	assert.deepEqual(brief(await next()), [['changed', keys[7]]]);
});

test(
	'up to 20,000 records are compared, and more are refused without losing the state',
	T,
	async (t) => {
		const mock = await startMockOData();
		t.after(() => mock.close());
		const rows = Array.from({ length: COMPARE_MAX }, (_, i) => ({
			Ref_Key: ref(i + 1),
			DataVersion: 'v1',
		}));
		mock.state.rows.set(CLIENTS, rows);
		const state: IDataObject = {};
		const parameters = comparing(CLIENTS);
		assert.equal(await poll(mock.url, { parameters, state }), null);
		assert.equal(Object.keys(state.versions as object).length, COMPARE_MAX);
		const same = keeps(state);
		rows.push({ Ref_Key: ref(COMPARE_MAX + 1), DataVersion: 'v1' });
		for (const mode of ['trigger', 'manual'] as const) {
			await assert.rejects(poll(mock.url, { parameters, state, mode }), (error: unknown) => {
				assert.ok(error instanceof NodeOperationError);
				assert.equal(
					error.message,
					`${CLIENTS} has ${COMPARE_MAX + 1} records, and at most ${COMPARE_MAX} can be compared. Watch it with the 1C extension, or documents by their date.`,
				);
				return true;
			});
		}
		assert.equal(dataRequests(mock).length, 3, 'one request each');
		same();
	},
);

test('another object or another base starts over without events', T, async (t) => {
	const { mock, state } = await watchClients(t);
	const other = comparing(ORDERS);
	assert.equal(await poll(mock.url, { parameters: other, state }), null);
	change(mock, ORDERS, IDS.orderDraft);
	assert.deepEqual(brief(await poll(mock.url, { parameters: other, state })), [
		['changed', IDS.orderDraft],
	]);

	const copy = await startMockOData();
	t.after(() => copy.close());
	copy.addRow(ORDERS, { Ref_Key: ref(1) });
	assert.equal(await poll(copy.url, { parameters: other, state }), null);
	copy.addRow(ORDERS, { Ref_Key: ref(2) });
	assert.deepEqual(brief(await poll(copy.url, { parameters: other, state })), [['new', ref(2)]]);
});

test(
	'a poll that fails at any step leaves the state, and the next one reports all',
	T,
	async (t) => {
		const failures: Array<[FailNext, string]> = [
			[{ status: 400, body: '' }, MESSAGES.BAD_QUERY],
			[{ status: 401, body: '' }, MESSAGES.AUTH_FAILED],
			[{ status: 403, body: '' }, MESSAGES.ACCESS_DENIED],
			[{ status: 404, body: '<html></html>' }, MESSAGES.NOT_PUBLISHED],
			[{ status: 500, body: odataError('Нарушение прав доступа!') }, MESSAGES.ACCESS_DENIED],
			[{ status: 500, body: 'fatal' }, MESSAGES.SERVER_ERROR],
			[{ status: 501, body: '' }, MESSAGES.NOT_SUPPORTED],
			[{ status: 200, body: '<!DOCTYPE html><html></html>' }, MESSAGES.UNEXPECTED_HTML],
			[{ status: 200, body: '{"value": [' }, MESSAGES.BAD_RESPONSE],
			[{ status: 200, body: { value: null } }, MESSAGES.BAD_RESPONSE],
		];
		const { mock, state, next } = await watchClients(t, CLIENTS, ['new', 'changed', 'deleted']);
		change(mock, CLIENTS, IDS.veter);
		remove(mock, CLIENTS, IDS.stefan);
		const same = keeps(state);
		// The versions, the changed record, and the absent record that is asked for once more.
		const steps = ['$select=Ref_Key,DataVersion', IDS.veter, IDS.stefan];
		for (const step of steps) {
			for (const [failNext, message] of failures) {
				let failed = false;
				const before = (url: string) => {
					if (failed || !url.includes(step)) return;
					failed = true;
					// Names are asked for first; where 1C cannot give them the read is repeated without.
					mock.set({ failNext: { ...failNext, times: 2 } });
				};
				await assert.rejects(next({ before }), { message }, `${step}: ${message}`);
				mock.set({ failNext: null });
				same();
			}
		}
		assert.deepEqual(brief(await next()), [
			['changed', IDS.veter],
			['deleted', IDS.stefan],
		]);
		assert.equal(await next(), null);
	},
);

test('a 1C that does not answer in time leaves the state as it was', T, async (t) => {
	const { mock, state, next } = await watchClients(t);
	change(mock, CLIENTS, IDS.veter);
	const same = keeps(state);
	mock.set({ slowMs: 300 });
	t.mock.method(Math, 'random', () => 0);
	await assert.rejects(next({ timeout: 40 }), { message: MESSAGES.TIMEOUT });
	same();
	mock.set({ slowMs: 0 });
	assert.deepEqual(brief(await next()), [['changed', IDS.veter]]);
});

test('an older 1C that knows no names gives the record without them', T, async (t) => {
	const { mock, next } = await watchClients(t, ORDERS);
	mock.set({ noNames: true });
	change(mock, ORDERS, IDS.orderDraft);
	const [order] = (await next()) ?? [];
	assert.equal(order.Контрагент_Key, IDS.alfaTrade);
	assert.ok(!('Контрагент_Name' in order));
	assert.deepEqual(order.Товары, [
		{
			Ref_Key: IDS.orderDraft,
			LineNumber: 1,
			Номенклатура_Key: IDS.samsung,
			Количество: 2,
			Цена: 2999,
			Сумма: 5998,
		},
	]);
});

test('what cannot be compared is refused before the read', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const cases: Array<[IDataObject, RegExp]> = [
		[comparing(''), /^Choose what to watch\.$/],
		[comparing('Catalog_Нет'), /^Catalog_Нет is not in the 1C metadata\. If it exists in 1C, ask/],
		[comparing(`${ORDERS}_Товары`), /is not a catalog, a document or another object with records/],
		[comparing('InformationRegister_КурсыВалют'), /is not a catalog, a document or another object/],
		[comparing('Catalog_A(1)'), /is not a valid 1C name/],
		[comparing(CLIENTS, []), /^Choose at least one event\.$/],
		[{ ...comparing(CLIENTS), compareEvents: 'new' }, /^Choose at least one event\.$/],
	];
	for (const mode of ['trigger', 'manual'] as const) {
		for (const [parameters, message] of cases) {
			const state: IDataObject = {};
			await assert.rejects(poll(mock.url, { parameters, state, mode }), { message });
			assert.deepEqual(state, {});
		}
	}
	assert.equal(dataRequests(mock).length, 0);
});

test('a test run shows the newest documents and does not touch the state', T, async (t) => {
	const { mock, state, next } = await watchClients(t, ORDERS);
	for (let day = 1; day <= MANUAL_SAMPLE; day++) {
		mock.addRow(ORDERS, { Ref_Key: ref(day), Date: `2026-12-0${day}T10:00:00` });
	}
	const same = keeps(state);
	assert.deepEqual(
		brief(await next({ mode: 'manual' })),
		[5, 4, 3, 2, 1].map((day) => ['new', ref(day)]),
	);
	same();
	assert.equal((await next())?.length, MANUAL_SAMPLE, 'the real poll still reports them');
});

test('a test run on a catalog, which has no date, shows some of its records', T, async (t) => {
	const { next } = await watchClients(t);
	const items = await next({ mode: 'manual' });
	assert.deepEqual(
		items?.map((item) => [item.Description, item._event, item._object]),
		['Alfa-Trade SRL', 'ÎI Popescu Ion', 'Ştefan şi Fiii SRL', 'ООО «Северный ветер»'].map(
			(name) => [name, 'new', CLIENTS],
		),
	);
});

// ---------- Events of the 1C extension

interface Change {
	id: string;
	event?: string;
	isNew?: boolean;
	type?: string;
	Ref_Key?: string;
	time?: string;
	user?: string;
}

interface Asked {
	subscription: string;
	types: string[];
	confirm: string[];
	ignoreOwn: boolean;
	limit: number;
}

interface Answer {
	status: number;
	body?: unknown;
	headers?: Record<string, string>;
}

const SERVICE_PATH = '/trade/hs/n8n-polidataverse/v1/';
const SAFE_MODE =
	'The extension runs in safe mode. An administrator can clear Safe mode for it in Configuration extensions.';

/** The /events service of the extension, as extension/src has it: what is not confirmed comes again. */
class Extension {
	/** What each poll sent. */
	readonly asked: Asked[] = [];
	queue: Change[] = [];
	readonly subscriptions = new Set<string>();
	/** Answers the next request with this instead of the events. */
	next?: Answer;
	/** 1C answers as if the extension were switched off, or refuses events in Safe mode. */
	state: 'on' | 'off' | 'safe' = 'on';
	/** The next answer says that nothing had asked for more than eight days. */
	missed = false;
	/** The connection breaks after the next request was handled, so its answer is lost. */
	loseNext = false;
	delayMs = 0;

	changed(event: string, type: string, key: string, more: Partial<Change> = {}): string {
		const id = `event-${this.queue.length + 1}-${++versions}`;
		const time = '2026-12-25T10:15:00';
		this.queue.push({
			id,
			event,
			isNew: false,
			type,
			Ref_Key: key,
			time,
			user: 'Мария',
			...more,
		});
		return id;
	}

	answer(asked: Asked): Answer {
		this.asked.push(asked);
		const { next } = this;
		this.next = undefined;
		if (next) return next;
		if (this.state === 'off') return { status: 404, body: '' };
		if (this.state === 'safe') {
			return { status: 501, body: own('not_supported_here', SAFE_MODE) };
		}
		this.queue = this.queue.filter(({ id }) => !asked.confirm.includes(id));
		const started = !this.subscriptions.has(asked.subscription);
		this.subscriptions.add(asked.subscription);
		const events = this.queue.slice(0, asked.limit);
		const { missed } = this;
		this.missed = false;
		return {
			status: 200,
			body: {
				started,
				...(missed ? { missed } : {}),
				events,
				more: this.queue.length > events.length,
			},
		};
	}

	info(): Answer {
		if (this.state === 'off') return { status: 404, body: '' };
		const events =
			this.state === 'safe' ? { available: false, reason: SAFE_MODE } : { available: true };
		return { status: 200, body: { api: 1, version: '1.1.0', capabilities: { events } } };
	}
}

function watching(sets: string[], more: IDataObject = {}): IDataObject {
	return { watch: 'extension', extensionSets: sets, ...more };
}

/** A 1C base with the extension: it is answered here, everything else by the simulator. */
async function startBase(t: TestContext) {
	const mock = await startMockOData();
	const extension = new Extension();
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const body = Buffer.concat(chunks);
			if (req.url?.startsWith(SERVICE_PATH)) {
				const answer =
					req.url === `${SERVICE_PATH}events`
						? extension.answer(JSON.parse(body.toString('utf8')) as Asked)
						: extension.info();
				if (extension.loseNext) {
					extension.loseNext = false;
					req.socket.destroy();
					return;
				}
				const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
				const type = { 'Content-Type': 'application/json; charset=utf-8' };
				setTimeout(() => {
					res.writeHead(answer.status, { ...type, ...answer.headers });
					res.end(text);
				}, extension.delayMs);
				return;
			}
			const { method, headers } = req;
			const forward = http.request(`${mock.url}${req.url}`, { method, headers }, (from) => {
				res.writeHead(from.statusCode ?? 502, from.headers);
				from.pipe(res);
			});
			forward.end(body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await mock.close();
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { mock, extension, url };
}

/** The trigger after its first poll, which only subscribes. */
async function subscribe(t: TestContext, parameters: IDataObject = watching([ORDERS])) {
	const base = await startBase(t);
	const state: IDataObject = {};
	const gaps: string[] = [];
	const next = async (more: PollOptions = {}) =>
		await poll(base.url, { parameters, state, gaps, ...more });
	assert.equal(await next(), null, 'the first poll only subscribes');
	assert.deepEqual(gaps, [], 'a new subscription is not a dropped one');
	return { ...base, state, gaps, next };
}

test('the first poll subscribes to the chosen objects and starts nothing', T, async (t) => {
	const { mock, extension, state } = await subscribe(t, watching([ORDERS, CLIENTS]));
	const [asked, ...others] = extension.asked;
	assert.equal(others.length, 0);
	const { subscription, ...rest } = asked;
	assert.match(subscription, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	assert.deepEqual(rest, {
		types: [ORDERS, CLIENTS],
		confirm: [],
		ignoreOwn: true,
		limit: RECORDS_PER_RUN,
	});
	assert.equal(state.subscription, subscription);
	assert.equal(dataRequests(mock).length, 0);
});

test('an event comes with its record, and the next poll confirms it', T, async (t) => {
	const { extension, next } = await subscribe(t);
	const id = extension.changed('posted', ORDERS, IDS.orderPosted, { isNew: true });
	const items = await next();
	assert.equal(items?.length, 1);
	const { Товары, ...order } = items?.[0] ?? {};
	assert.equal((Товары as IDataObject[])[0].Номенклатура_Name, 'Mașină de spălat Bosch Serie 4');
	assert.deepEqual(
		{ ...order, DataVersion: '' },
		{
			Ref_Key: IDS.orderPosted,
			DataVersion: '',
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
			ДокументОснование_Type: `StandardODATA.${ORDERS}`,
			ДокументОснование_Name: 'ЗК00-000001 (2026-11-20T10:15:00)',
			_event: 'posted',
			_isNew: true,
			_object: ORDERS,
			_time: '2026-12-25T10:15:00',
			_user: 'Мария',
		},
	);
	assert.equal(await next(), null);
	assert.equal(await next(), null);
	assert.deepEqual(
		extension.asked.map((asked) => asked.confirm),
		[[], [], [id], []],
	);
	assert.equal(new Set(extension.asked.map((asked) => asked.subscription)).size, 1);
	assert.equal(extension.queue.length, 0);
});

test('events whose record cannot be read are not confirmed and come again', T, async (t) => {
	const { mock, extension, state, next } = await subscribe(t);
	const id = extension.changed('posted', ORDERS, IDS.orderPosted);
	const same = keeps(state);
	const failures: Array<[FailNext, string]> = [
		[{ status: 500, body: 'fatal' }, MESSAGES.SERVER_ERROR],
		[{ status: 403, body: '' }, MESSAGES.ACCESS_DENIED],
		[{ status: 200, body: '<html></html>' }, MESSAGES.UNEXPECTED_HTML],
	];
	for (const [failNext, message] of failures) {
		mock.set({ failNext });
		await assert.rejects(next(), { message });
		same();
	}
	assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
	assert.equal(await next(), null);
	assert.deepEqual(
		extension.asked.map((asked) => asked.confirm),
		[[], [], [], [], [], [id]],
	);
});

test('events of an answer that is lost on the way come again', T, async (t) => {
	const { extension, state, next } = await subscribe(t);
	const first = extension.changed('posted', ORDERS, IDS.orderPosted);
	await next();
	const second = extension.changed('posted', ORDERS, IDS.orderDraft);
	const same = keeps(state);
	extension.loseNext = true;
	await assert.rejects(next(), { message: MESSAGES.UNREACHABLE });
	same();
	assert.equal(extension.asked.length, 3, 'a POST is not repeated by itself');
	extension.delayMs = 300;
	await assert.rejects(next({ timeout: 40 }), { message: MESSAGES.TIMEOUT });
	extension.delayMs = 0;
	same();
	assert.deepEqual(brief(await next()), [['posted', IDS.orderDraft]]);
	assert.equal(await next(), null);
	// The first event is confirmed each time until a poll goes well; 1C has long forgotten it.
	assert.deepEqual(
		extension.asked.map((asked) => asked.confirm),
		[[], [], [first], [first], [first], [second]],
	);
});

test(
	'Created is every new record, whichever way it was saved, with the event as it was',
	T,
	async (t) => {
		const parameters = watching([ORDERS], { extensionEvents: ['created'], includeRecord: false });
		const { extension, next } = await subscribe(t, parameters);
		const ids = [
			extension.changed('posted', ORDERS, ref(1), { isNew: true }),
			extension.changed('saved', ORDERS, ref(2), { isNew: true }),
			extension.changed('saved', ORDERS, ref(3)),
			extension.changed('posted', ORDERS, ref(4)),
		];
		const items = await next();
		assert.deepEqual(
			items?.map((item) => [item._event, item._isNew, item.Ref_Key]),
			[
				['posted', true, ref(1)],
				['saved', true, ref(2)],
			],
		);
		await next();
		assert.deepEqual(last(extension.asked).confirm.sort(), ids.sort(), 'the others too');
	},
);

test('only the chosen events start the workflow', T, async (t) => {
	const all = ['saved', 'posted', 'unposted', 'marked', 'deleted'];
	for (const chosen of [...all.map((event) => [event]), undefined]) {
		const parameters = watching([ORDERS], {
			includeRecord: false,
			...(chosen ? { extensionEvents: chosen } : {}),
		});
		const { extension, next } = await subscribe(t, parameters);
		for (const event of all) extension.changed(event, ORDERS, IDS.orderDraft);
		const items = await next();
		// Created and Posted are the default.
		assert.deepEqual(
			items?.map((item) => item._event),
			chosen ?? ['posted'],
		);
		assert.equal(await next(), null);
		assert.equal(extension.queue.length, 0);
	}
});

test('Ignore Changes Made by This Credential is sent to 1C as it is set', T, async (t) => {
	for (const ignoreOwn of [true, false]) {
		const { extension } = await subscribe(t, watching([ORDERS], { ignoreOwn }));
		assert.equal(extension.asked[0].ignoreOwn, ignoreOwn);
	}
});

test('without Include the Record an event is its key and what happened', T, async (t) => {
	const { mock, extension, next } = await subscribe(
		t,
		watching([ORDERS], { includeRecord: false }),
	);
	extension.changed('posted', ORDERS, IDS.orderPosted, { user: 'Ștefan «admin»' });
	assert.deepEqual(await next(), [
		{
			Ref_Key: IDS.orderPosted,
			_event: 'posted',
			_isNew: false,
			_object: ORDERS,
			_time: '2026-12-25T10:15:00',
			_user: 'Ștefan «admin»',
		},
	]);
	assert.equal(dataRequests(mock).length, 0);
});

test('a deleted record is not looked for', T, async (t) => {
	const parameters = watching([CLIENTS], { extensionEvents: ['deleted'] });
	const { mock, extension, next } = await subscribe(t, parameters);
	extension.changed('deleted', CLIENTS, ref(9));
	assert.deepEqual(await next(), [
		{
			Ref_Key: ref(9),
			_event: 'deleted',
			_isNew: false,
			_object: CLIENTS,
			_time: '2026-12-25T10:15:00',
			_user: 'Мария',
		},
	]);
	assert.equal(dataRequests(mock).length, 0);
});

test('a record the user may not see stays hidden, and does not stop the others', T, async (t) => {
	const { mock, extension, next } = await subscribe(t);
	// The extension leaves only the number of an event whose record the user may not see.
	extension.queue.push({ id: 'hidden' });
	// Rights that changed since: the event came, but the record is not among those 1C gives.
	const late = extension.changed('posted', ORDERS, ref(5));
	const seen = extension.changed('posted', ORDERS, IDS.orderPosted);
	const items = await next();
	assert.deepEqual(brief(items), [
		['posted', ref(5)],
		['posted', IDS.orderPosted],
	]);
	assert.deepEqual(Object.keys(items?.[0] ?? {}), [
		'Ref_Key',
		'_event',
		'_isNew',
		'_object',
		'_time',
		'_user',
	]);
	assert.equal(items?.[1].Number, 'ЗК00-000002');
	const [read] = dataRequests(mock);
	assert.equal(option(read, 'allowedOnly'), 'true');
	await next();
	assert.deepEqual(last(extension.asked).confirm, ['hidden', late, seen]);
});

test('several objects keep the order of 1C, and each record is read once', T, async (t) => {
	const parameters = watching([ORDERS, CLIENTS], { extensionEvents: ['saved', 'posted'] });
	const { mock, extension, next } = await subscribe(t, parameters);
	extension.changed('saved', CLIENTS, IDS.stefan);
	extension.changed('saved', ORDERS, IDS.orderPosted);
	extension.changed('saved', CLIENTS, IDS.veter);
	extension.changed('posted', ORDERS, IDS.orderPosted.toUpperCase());
	const items = await next();
	assert.deepEqual(
		items?.map((item) => [item._object, item._event, item.Description ?? item.Number]),
		[
			[CLIENTS, 'saved', 'Ştefan şi Fiii SRL'],
			[ORDERS, 'saved', 'ЗК00-000002'],
			[CLIENTS, 'saved', 'ООО «Северный ветер»'],
			[ORDERS, 'posted', 'ЗК00-000002'],
		],
	);
	assert.deepEqual(
		dataRequests(mock).map((r) => [last(r.path.split('/')), option(r, '$filter')]),
		[
			[ORDERS, `Ref_Key eq guid'${IDS.orderPosted}'`],
			[CLIENTS, `Ref_Key eq guid'${IDS.stefan}' or Ref_Key eq guid'${IDS.veter}'`],
		],
	);
});

function addOrders(mock: MockOData, extension: Extension, count: number): string[] {
	const keys = Array.from({ length: count }, (_, i) => ref(i + 1));
	for (const key of keys) {
		mock.addRow(ORDERS, { Ref_Key: key, Number: key.slice(-4), Date: '2026-12-25T10:00:00' });
		extension.changed('posted', ORDERS, key);
	}
	return keys;
}

test('more events than one run takes come in order over several polls', T, async (t) => {
	const { mock, extension, next } = await subscribe(t);
	const keys = addOrders(mock, extension, RECORDS_PER_RUN + 12);
	const first = await next();
	const second = await next();
	assert.deepEqual([first?.length, second?.length], [RECORDS_PER_RUN, 12]);
	const seen = [...(first ?? []), ...(second ?? [])];
	assert.deepEqual(
		seen.map((item) => [item.Ref_Key, item.Number]),
		keys.map((key) => [key, key.slice(-4)]),
	);
	assert.equal(await next(), null);
	assert.equal(extension.queue.length, 0);
});

test('without the records one run takes more events', T, async (t) => {
	const { extension } = await subscribe(t, watching([ORDERS], { includeRecord: false }));
	assert.equal(extension.asked[0].limit, EVENTS_PER_RUN);
});

test('a big run is confirmed in parts, and nothing comes twice meanwhile', T, async (t) => {
	const { extension, next } = await subscribe(t, watching([ORDERS], { includeRecord: false }));
	for (let i = 1; i <= 2300; i++) extension.changed('posted', ORDERS, ref(i));
	assert.equal((await next())?.length, 2300);
	extension.changed('posted', ORDERS, IDS.orderPosted);
	// On a slow 1C the time of a poll is up after each part.
	assert.equal(await next({ budgetMs: 0 }), null);
	assert.equal(await next({ budgetMs: 0 }), null);
	assert.deepEqual(brief(await next({ budgetMs: 0 })), [['posted', IDS.orderPosted]]);
	assert.deepEqual(
		extension.asked.slice(2).map((asked) => asked.confirm.length),
		[1000, 1000, 300],
	);
	assert.equal(await next(), null);
	assert.equal(extension.queue.length, 0);
});

test('one poll reads past thousands of events nobody asked for', T, async (t) => {
	const { extension, state, next } = await subscribe(t);
	const early = extension.changed('posted', ORDERS, IDS.orderPosted);
	// An import saves an order again and again; only Created and Posted are watched.
	for (let i = 0; i < 3 * RECORDS_PER_RUN; i++) extension.changed('saved', ORDERS, ref(1));
	const late = extension.changed('posted', ORDERS, IDS.orderDraft);
	const posted = [
		['posted', IDS.orderPosted],
		['posted', IDS.orderDraft],
	];
	assert.deepEqual(brief(await next()), posted);
	// What the workflow gets waits in 1C for the next poll, in case n8n does not keep this one.
	const waiting = extension.queue.map(({ id }) => id);
	assert.deepEqual([waiting[0], last(waiting)], [early, late]);
	assert.ok(waiting.length < RECORDS_PER_RUN, 'the rest is confirmed at once');
	assert.deepEqual((state.received as string[]).sort(), waiting.sort());
	assert.equal(await next(), null);
	assert.equal(extension.queue.length, 0);
});

test(
	'a poll that read on and then fails or is abandoned loses and doubles nothing',
	T,
	async (t) => {
		const { mock, extension, state, url } = await subscribe(t);
		extension.changed('posted', ORDERS, IDS.orderPosted);
		for (let i = 0; i < 2 * RECORDS_PER_RUN; i++) extension.changed('saved', ORDERS, ref(1));
		extension.changed('posted', ORDERS, IDS.orderDraft);
		const parameters = watching([ORDERS]);
		mock.set({ failNext: { status: 500, body: 'fatal' } });
		await assert.rejects(pollOf3(url, { parameters, state }), { message: MESSAGES.SERVER_ERROR });
		// n8n 3 drops what an abandoned poll returns, and its state.
		assert.equal((await poll(url, { parameters, state: structuredClone(state) }))?.length, 2);
		assert.deepEqual(brief(await pollOf3(url, { parameters, state })), [
			['posted', IDS.orderPosted],
			['posted', IDS.orderDraft],
		]);
		assert.equal(await pollOf3(url, { parameters, state }), null);
		assert.equal(extension.queue.length, 0);
	},
);

test(
	'when the time is up a poll hands over what it has read, and the next one the rest',
	T,
	async (t) => {
		const { mock, extension, next } = await subscribe(t);
		const keys = addOrders(mock, extension, 230);
		for (let i = 0; i < RECORDS_PER_RUN; i++) extension.changed('saved', ORDERS, ref(1));
		const seen: unknown[] = [];
		const sizes: number[] = [];
		for (let items = await next({ budgetMs: 0 }); items; items = await next({ budgetMs: 0 })) {
			sizes.push(items.length);
			seen.push(...items.map((item) => item.Ref_Key));
		}
		assert.deepEqual(sizes, [50, 50, 50, 50, 30]);
		assert.deepEqual(seen, keys);
	},
);

test('a poll that starts while a slow one still runs does nothing', T, async (t) => {
	const { extension, next } = await subscribe(t);
	extension.changed('posted', ORDERS, IDS.orderPosted);
	extension.delayMs = 150;
	const polls = await Promise.all([next(), next()]);
	assert.deepEqual(
		polls.map((items) => items?.length),
		[1, undefined],
	);
	extension.delayMs = 0;
	assert.equal(await next(), null, 'the event came once');
	// A failed poll does not block the next one.
	extension.loseNext = true;
	await assert.rejects(next());
	extension.changed('posted', ORDERS, IDS.orderPosted);
	assert.equal((await next())?.length, 1);
});

test('a poll that n8n 3 abandoned does not hold up the next one', T, async (t) => {
	const { extension, state, url } = await subscribe(t);
	extension.changed('posted', ORDERS, IDS.orderPosted);
	extension.delayMs = 300;
	// n8n 3 reads the stored state anew for each poll.
	const abandoned = poll(url, { parameters: watching([ORDERS]), state: structuredClone(state) });
	const next = await poll(url, { parameters: watching([ORDERS]), state: structuredClone(state) });
	assert.equal(next?.length, 1);
	await abandoned;
});

test(
	'waiting events of an object that is no longer watched do not start the workflow',
	T,
	async (t) => {
		const { extension, state, url } = await subscribe(t, watching([ORDERS, CLIENTS]));
		const old = extension.changed('posted', CLIENTS, IDS.veter);
		extension.changed('posted', ORDERS, IDS.orderPosted);
		const items = await poll(url, { parameters: watching([ORDERS]), state });
		assert.deepEqual(brief(items), [['posted', IDS.orderPosted]]);
		assert.ok((state.received as string[]).includes(old), 'they are confirmed');
	},
);

test(
	'a subscription that 1C no longer knows is one failed execution, and goes on',
	T,
	async (t) => {
		const { extension, state, gaps, url } = await subscribe(t);
		const parameters = watching([ORDERS]);
		const next = async () => await pollOf3(url, { parameters, state, gaps });
		await next();
		assert.deepEqual(gaps, []);
		state.polled = '2026-12-16T18:05:00';
		extension.subscriptions.clear();
		assert.equal(await next(), null);
		assert.equal(gaps.length, 1);
		assert.match(
			gaps[0],
			/^1C no longer knew this trigger\. .* when the extension was installed again\./,
		);
		assert.match(gaps[0], /after the last good poll at 2026-12-16T18:05:00\.$/);
		extension.changed('posted', ORDERS, IDS.orderPosted);
		assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
		assert.equal(gaps.length, 1);
		assert.equal(new Set(extension.asked.map((asked) => asked.subscription)).size, 1);
	},
);

test(
	'after more than eight days the stored events come, and the gap is said once',
	T,
	async (t) => {
		const { mock, extension, state, gaps, url } = await subscribe(t);
		const parameters = watching([ORDERS]);
		const next = async () => await pollOf3(url, { parameters, state, gaps });
		extension.changed('posted', ORDERS, IDS.orderPosted);
		extension.missed = true;
		// 1C says it only once, so it is not lost when the same poll fails afterwards.
		mock.set({ failNext: { status: 500, body: 'fatal' } });
		await assert.rejects(next(), { message: MESSAGES.SERVER_ERROR });
		assert.equal(gaps.length, 1);
		assert.match(gaps[0], /^This trigger did not ask 1C for changes for more than eight days/);
		assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
		assert.equal(await next(), null);
		assert.equal(gaps.length, 1);
	},
);

test('the gap is said also when the answer that names it was lost', T, async (t) => {
	const { extension, state, gaps, url } = await subscribe(t);
	const next = async () => await pollOf3(url, { parameters: watching([ORDERS]), state, gaps });
	extension.changed('posted', ORDERS, IDS.orderPosted);
	const daysAgo = (days: number) =>
		new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19);
	// A trigger that asks every week comes a little early or late.
	state.polled = daysAgo(7.5);
	assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
	assert.deepEqual(gaps, []);

	state.polled = daysAgo(9);
	extension.missed = true;
	extension.loseNext = true;
	await assert.rejects(next(), { message: MESSAGES.UNREACHABLE });
	assert.deepEqual(gaps, []);
	assert.equal(await next(), null);
	assert.equal(await next(), null);
	assert.equal(gaps.length, 1);
	assert.match(gaps[0], /^This trigger did not ask 1C for changes for more than eight days/);
});

test('changes missed while the extension was off are said at the first good poll', T, async (t) => {
	const { extension, state, gaps, url } = await subscribe(t);
	const parameters = watching([ORDERS]);
	const next = async () => await pollOf3(url, { parameters, state, gaps });
	for (const [gone, message] of [
		['safe', /^The extension runs in safe mode\./],
		['off', /^This needs the Polidataverse extension in 1C, and 1C did not answer/],
	] as const) {
		gaps.length = 0;
		extension.state = gone;
		// The first poll that meets it is a failed execution too, but one whose state n8n 3 keeps.
		assert.equal(await next(), null);
		assert.match(last(gaps), message);
		await assert.rejects(next(), { message });
		await assert.rejects(next(), { message });
		assert.equal(gaps.length, 1);
		extension.state = 'on';
		extension.changed('posted', ORDERS, IDS.orderPosted);
		assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
		assert.match(gaps[1], /^1C answered without the extension for a while\./);
		assert.equal(await next(), null);
		assert.equal(gaps.length, 2);
	}
});

test('at a new address of the same base the waiting events still come', T, async (t) => {
	const { extension, state, gaps, url } = await subscribe(t);
	const given = extension.changed('posted', ORDERS, IDS.orderDraft);
	const parameters = watching([ORDERS]);
	await poll(url, { parameters, state });
	extension.changed('posted', ORDERS, IDS.orderPosted);
	const moved = url.replace('127.0.0.1', 'localhost');
	assert.deepEqual(brief(await poll(moved, { parameters, state, gaps })), [
		['posted', IDS.orderPosted],
	]);
	assert.deepEqual(last(extension.asked).confirm, [given]);
	assert.deepEqual(gaps, []);
});

test('another base does not know the trigger and starts it anew without a word', T, async (t) => {
	const { extension, state, gaps } = await subscribe(t);
	extension.changed('posted', ORDERS, IDS.orderPosted);
	const parameters = watching([ORDERS]);
	const copy = await startBase(t);
	assert.equal(await poll(copy.url, { parameters, state, gaps }), null);
	assert.deepEqual(gaps, []);
	copy.extension.changed('posted', ORDERS, IDS.orderDraft);
	assert.deepEqual(brief(await poll(copy.url, { parameters, state, gaps })), [
		['posted', IDS.orderDraft],
	]);
});

const own = (code: string, message: string, messages: string[] = []) => ({
	error: { code, message, requestId: 'a1b2', messages },
});

test('with Safe mode on the trigger says so in the words of the extension', T, async (t) => {
	const { url, extension } = await startBase(t);
	extension.state = 'safe';
	const state: IDataObject = {};
	// The first poll throws, so that n8n does not activate the workflow.
	await assert.rejects(poll(url, { parameters: watching([ORDERS]), state }), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, SAFE_MODE);
		assert.equal(error.httpCode, '501');
		assert.equal(error.description, "Request a1b2 in 1C's event log.");
		return true;
	});
	assert.deepEqual(state, {});
});

test('every other refusal of /events is explained, and the events wait', T, async (t) => {
	const { extension, state, next } = await subscribe(t);
	const id = extension.changed('posted', ORDERS, IDS.orderPosted);
	const same = keeps(state);
	const text = { 'Content-Type': 'text/plain; charset=UTF-8' };
	const only = `Only catalogs and documents can be watched, not ChartOfAccounts_Хозрасчетный.`;
	const cases: Array<[Answer, RegExp]> = [
		[
			{ status: 403, body: '\uFEFFНедостаточно прав', headers: text },
			/^The 1C user may not use the extension\. .*n8n_Доступ/,
		],
		[
			{ status: 403, body: own('access_denied', `The 1C user may not read ${ORDERS}.`) },
			/^The 1C user may not read Document_ЗаказКлиента\.$/,
		],
		[{ status: 400, body: own('bad_request', only) }, /^Only catalogs and documents can be/],
		[{ status: 401, body: '' }, /^1C rejected the user name or password\.$/],
		[{ status: 409, body: own('conflict', 'Locked.') }, /^Locked\.$/],
		[{ status: 422, body: own('refused', 'Блокировка') }, /^Блокировка$/],
		[{ status: 500, body: 'Ошибка', headers: text }, /^1C reported an internal error\.$/],
		[{ status: 503, body: '' }, /^1C is unavailable right now\./],
		[{ status: 200, body: '<!DOCTYPE html><html></html>' }, /could not read\.$/],
		[{ status: 200, body: '{"events": [' }, /could not read\.$/],
		[{ status: 200, body: '' }, /could not read\.$/],
		[{ status: 200, body: [] }, /could not read\.$/],
		[{ status: 200, body: { started: false } }, /could not read\.$/],
		[{ status: 200, body: { started: false, events: [null] } }, /could not read\.$/],
	];
	for (const [answer, message] of cases) {
		extension.next = answer;
		await assert.rejects(next(), { message }, `${answer.status} ${String(message)}`);
		same();
	}
	assert.equal(extension.asked.length, cases.length + 1, 'nothing is repeated by itself');
	assert.deepEqual(brief(await next()), [['posted', IDS.orderPosted]]);
	assert.deepEqual(state.received, [id]);
});

test('what cannot be watched is refused before 1C is asked for events', T, async (t) => {
	const { extension, url } = await startBase(t);
	const cases: Array<[IDataObject, RegExp]> = [
		[watching([]), /^Choose what to watch\.$/],
		[{ ...watching([]), extensionSets: ORDERS }, /^Choose what to watch\.$/],
		[watching([ORDERS, '']), /^Choose what to watch\.$/],
		[watching([ORDERS, 'Catalog_Нет']), /^Catalog_Нет is not in the 1C metadata\./],
		[watching(['AccumulationRegister_Продажи']), /is not a catalog, a document or another/],
		[watching([ORDERS], { extensionEvents: [] }), /^Choose at least one event\.$/],
	];
	for (const [parameters, message] of cases) {
		const state: IDataObject = {};
		await assert.rejects(poll(url, { parameters, state }), { message });
		assert.deepEqual(state, {});
	}
	assert.equal(extension.asked.length, 0);
});

test(
	'a test run shows records in the shape of real events and asks for no events',
	T,
	async (t) => {
		const { mock, extension, state, next } = await subscribe(t, watching([ORDERS, CLIENTS]));
		const same = keeps(state);
		const sample = (await next({ mode: 'manual' })) ?? [];
		assert.equal(extension.asked.length, 1, 'only the first poll asked');
		same();
		assert.deepEqual(
			sample.map((item) => [item.Ref_Key, item._event, item._isNew, item._object, item._time]),
			[
				[IDS.orderMarked, 'saved', true, ORDERS, '2026-11-22T09:00:00'],
				[IDS.orderPosted, 'posted', true, ORDERS, '2026-11-21T14:30:00'],
				[IDS.orderDraft, 'saved', true, ORDERS, '2026-11-20T10:15:00'],
			],
		);
		assert.equal(mock.log.filter((r) => r.path.endsWith(`/${CLIENTS}`)).length, 0);

		extension.changed('posted', ORDERS, IDS.orderPosted, { isNew: true });
		const [real] = (await next()) ?? [];
		assert.deepEqual({ ...sample[1], _time: '', _user: '' }, { ...real, _time: '', _user: '' });
		assert.equal(typeof sample[1]._user, typeof real._user);
	},
);

test('a test run fails like the real poll when the extension cannot record', T, async (t) => {
	const { mock, extension, url } = await startBase(t);
	const parameters = watching([ORDERS]);
	extension.state = 'safe';
	await assert.rejects(poll(url, { parameters, mode: 'manual' }), { message: SAFE_MODE });
	extension.state = 'off';
	await assert.rejects(poll(url, { parameters, mode: 'manual' }), {
		message: /^This needs the Polidataverse extension in 1C/,
	});
	assert.equal(dataRequests(mock).length, 0);
});

test('without Include the Record a test run shows what a real event brings', T, async (t) => {
	const parameters = watching([ORDERS], { includeRecord: false });
	const { extension, next } = await subscribe(t, parameters);
	const [sample] = (await next({ mode: 'manual' })) ?? [];
	extension.changed('posted', ORDERS, IDS.orderPosted);
	const [real] = (await next()) ?? [];
	assert.deepEqual(Object.keys(sample).sort(), Object.keys(real).sort());
});
