import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { afterEach, mock as timers, test } from 'node:test';
import type { IDataObject, IHttpRequestOptions, IPollFunctions } from 'n8n-workflow';
import { MANUAL_SAMPLE } from '../../nodes/shared/constants';
import { MESSAGES } from '../../nodes/shared/odata/errors';
import { createLoadOptionsContext, createPollContext } from '../helpers/fake-context.cjs';
import { oneCTriggerV2 } from '../helpers/one-c.cjs';
import type { Extension } from '../mock/event-queue.cjs';
import { own, SAFE_MODE, startBase } from '../mock/event-queue.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import type { MockOData, RequestLog } from '../mock/odata-server.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const CLIENTS = 'Catalog_Контрагенты';
const ITEMS = 'Catalog_Номенклатура';
const ORDERS = 'Document_ЗаказКлиента';
const ACCOUNTS = 'ChartOfAccounts_Хозрасчетный';
const EVERY = ['created', 'changed', 'posted', 'unposted', 'marked', 'deleted'];
const DOCS = 'https://github.com/VladyslavHaina/n8n-nodes-1c#the-1c-extension';
/** 12:00 in Chisinau. The orders of the simulator are a day older or marked for deletion. */
const NOW = '2026-11-22T10:00:00Z';

afterEach(() => timers.timers.reset());

interface PollOptions {
	mode?: 'manual';
	now?: string;
	/** The time n8n still gives this poll. */
	budgetMs?: number;
	/** n8n 3 gives up a poll that takes too long, and keeps nothing of it. */
	abandoned?: boolean;
	see?: (fn: IPollFunctions) => void;
}

/** A trigger in n8n 3: each poll gets a copy of the state, which is kept only when the poll does not fail. */
function trigger(url: string, objects: string[], events: string[], options: IDataObject = {}) {
	const parameters: IDataObject = { objects, events, options };
	const gaps: string[] = [];
	const it = {
		url,
		parameters,
		gaps,
		state: {} as IDataObject,
		async poll({ mode, now, budgetMs, abandoned, see }: PollOptions = {}) {
			const staticData = structuredClone(it.state);
			const fn = createPollContext({
				credentials: {
					oneCODataApi: { baseUrl: `${it.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
				},
				parameters,
				staticData,
				mode,
				now,
			});
			fn.__emitError = (error) => gaps.push(error.message);
			if (budgetMs !== undefined) fn.getPollBudgetMs = () => budgetMs;
			see?.(fn);
			const items = await oneCTriggerV2.poll.call(fn).catch((error: unknown) => {
				// n8n 2 keeps the state also after a failure.
				assert.deepEqual(staticData, it.state);
				throw error;
			});
			if (mode === undefined && !abandoned) it.state = structuredClone(staticData);
			return items && items[0].map(({ json }) => json);
		},
	};
	return it;
}

const brief = (items: IDataObject[] | null) =>
	items?.map((item) => [item._object, item.Ref_Key, (item._events as string[]).join()]);

/** The requests for records, without the metadata. */
const reads = (mock: MockOData): RequestLog[] =>
	mock.log.filter((request) => !request.path.endsWith('$metadata'));

const param = (request: RequestLog, name: string) =>
	request.params.find(([key]) => key === name)?.[1];

/** The events that the last poll confirmed. */
const confirmed = ({ asked }: Extension) => asked[asked.length - 1].confirm;

let saves = 0;

function change(mock: MockOData, set: string, key: string, fields: IDataObject = {}): void {
	const row = mock.state.rows.get(set)?.find(({ Ref_Key }) => Ref_Key === key);
	assert.ok(row, key);
	Object.assign(row, { DataVersion: `saved-${++saves}`, ...fields });
}

function remove(mock: MockOData, set: string, key: string): void {
	const rows = mock.state.rows.get(set) ?? [];
	mock.state.rows.set(
		set,
		rows.filter(({ Ref_Key }) => Ref_Key !== key),
	);
}

const add = (mock: MockOData, set: string, fields: IDataObject): string =>
	String(mock.addRow(set, fields).Ref_Key);

/** A base with the extension on or off, and a trigger after its first poll, which starts nothing. */
async function started(
	t: TestContext,
	state: 'on' | 'off',
	objects: string[],
	events: string[],
	options: IDataObject = {},
	first: PollOptions = {},
) {
	const base = await startBase(t);
	base.extension.state = state;
	const it = trigger(base.url, objects, events, options);
	assert.equal(await it.poll(first), null, 'the first poll starts nothing');
	return { ...base, it };
}

// ---- By the extension ----

test(
	'an order that is created and posted at once is one item, with the whole record',
	T,
	async (t) => {
		const { extension, it } = await started(t, 'on', [ORDERS, CLIENTS], ['created', 'posted']);
		assert.deepEqual(it.state.ways, { [ORDERS]: 'extension', [CLIENTS]: 'extension' });
		const ids = [
			extension.changed('saved', ORDERS, IDS.orderPosted, { isNew: true }),
			extension.changed('saved', CLIENTS, IDS.stefan, { isNew: true }),
			extension.changed('posted', ORDERS, IDS.orderPosted, {
				time: '2026-12-25T10:16:00',
				user: 'Ион',
			}),
		];
		const items = await it.poll();
		assert.deepEqual(brief(items), [
			[ORDERS, IDS.orderPosted, 'created,posted'],
			[CLIENTS, IDS.stefan, 'created'],
		]);
		const [order] = items ?? [];
		assert.equal(order.Контрагент_Name, 'ÎI Popescu Ion');
		assert.equal(
			(order.Товары as IDataObject[])[0].Номенклатура_Name,
			'Mașină de spălat Bosch Serie 4',
		);
		assert.equal(order._time, '2026-12-25T10:16:00');
		assert.equal(order._user, 'Ион');
		assert.ok(!('_event' in order) && !('_isNew' in order) && !('_watch' in order));
		assert.equal(await it.poll(), null);
		assert.deepEqual(confirmed(extension), ids);
	},
);

test('the events of 1C are the events of the form', T, async (t) => {
	const { extension, it } = await started(t, 'on', [ORDERS], EVERY);
	const happened = async (chosen: string[]) => {
		it.parameters.events = chosen;
		await it.poll();
		const seen: string[] = [];
		for (const [event, isNew] of [
			['saved', true],
			['saved', false],
			['posted', true],
			['posted', false],
			['unposted', false],
			['marked', false],
			['deleted', false],
		] as const) {
			extension.changed(event, ORDERS, IDS.orderPosted, { isNew });
			const items = await it.poll();
			seen.push(items === null ? '-' : (items[0]._events as string[]).join());
		}
		return seen;
	};
	assert.deepEqual(await happened(EVERY), [
		'created',
		'changed',
		'created,posted',
		'changed,posted',
		'unposted',
		'marked',
		'deleted',
	]);
	assert.deepEqual(await happened(['created']), ['created', '-', 'created', '-', '-', '-', '-']);
	assert.deepEqual(await happened(['changed']), ['-', 'changed', '-', 'changed', '-', '-', '-']);
	assert.deepEqual(await happened(['posted']), ['-', '-', 'posted', 'posted', '-', '-', '-']);
	const subscriptions = new Set(extension.asked.map(({ subscription }) => subscription));
	assert.equal(subscriptions.size, 1, 'another choice of events keeps the queue in 1C');
});

test('a deleted record is only its key, and it is not looked for', T, async (t) => {
	const { mock, extension, it } = await started(t, 'on', [ORDERS], ['created', 'deleted']);
	const before = reads(mock).length;
	extension.changed('deleted', ORDERS, IDS.orderDraft);
	assert.deepEqual(await it.poll(), [
		{
			Ref_Key: IDS.orderDraft,
			_object: ORDERS,
			_time: '2026-12-25T10:15:00',
			_user: 'Мария',
			_events: ['deleted'],
		},
	]);
	assert.equal(reads(mock).length, before);
});

test('changes that n8n itself made count only with the option', T, async (t) => {
	for (const [options, ignoreOwn] of [
		[{}, true],
		[{ includeOwn: false }, true],
		[{ includeOwn: true }, false],
	] as Array<[IDataObject, boolean]>) {
		const { extension } = await started(t, 'on', [ORDERS], ['created'], options);
		assert.equal(extension.asked[0].ignoreOwn, ignoreOwn);
	}
});

test(
	'an extension that cannot record stops the trigger, and no other way is tried',
	T,
	async (t) => {
		const { mock, extension, url } = await startBase(t);
		const it = trigger(url, [ORDERS], ['created']);
		extension.state = 'safe';
		await assert.rejects(it.poll(), { message: SAFE_MODE });
		await assert.rejects(it.poll({ mode: 'manual' }), { message: SAFE_MODE });
		assert.deepEqual(it.state, {});
		assert.equal(reads(mock).length, 0);
		assert.equal(extension.asked.length, 0);
	},
);

test('only an address without the extension means that there is none', T, async (t) => {
	const { extension, url } = await startBase(t);
	const it = trigger(url, [ORDERS], ['created']);
	const answer = extension.info.bind(extension);
	for (const [status, body, message] of [
		[403, 'Недостаточно прав', /^The 1C user may not use the extension\./],
		[403, own('access_denied', 'No.'), /^No\.$/],
		[500, '', /^1C reported an internal error\.$/],
		[401, '', /^1C rejected the user name or password\.$/],
	] as const) {
		extension.info = () => ({ status, body });
		await assert.rejects(it.poll(), { message });
		assert.deepEqual(it.state, {});
	}
	extension.info = answer;
	await it.poll();
	assert.deepEqual(it.state.ways, { [ORDERS]: 'extension' });
});

test('without a web server an event brings its key alone', T, async (t) => {
	const { mock, extension, url } = await startBase(t);
	const it = trigger(url, [ORDERS], ['created', 'posted']);
	const see = (fn: IPollFunctions) => {
		const direct = fn.getCredentials.bind(fn);
		const send = fn.helpers.httpRequestWithAuthentication;
		const secret = { connection: 'connector', connectorSecret: 'k'.repeat(40) };
		let through = true;
		fn.getCredentials = (async (name: string) => ({
			...(await direct(name)),
			...(through ? secret : {}),
		})) as typeof fn.getCredentials;
		// Only what the connector answers matters here: 1C's own answer, or that it has no OData.
		fn.helpers.httpRequestWithAuthentication = async function (
			this: IPollFunctions,
			name: string,
			options: IHttpRequestOptions,
		) {
			const headers = { 'x-1c-connector': 'answer' };
			if (options.url.endsWith('$metadata')) {
				const body = { 'odata.error': { code: '13', message: { value: 'No OData' } } };
				return { statusCode: 501, headers, body: Buffer.from(JSON.stringify(body)) };
			}
			through = false;
			const response = await send.call(this, name, options);
			through = true;
			return { ...response, headers: { ...response.headers, ...headers } };
		} as typeof send;
	};
	assert.equal(await it.poll({ see }), null);
	extension.changed('posted', ORDERS, IDS.orderPosted, { isNew: true });
	assert.deepEqual(await it.poll({ see }), [
		{
			Ref_Key: IDS.orderPosted,
			_object: ORDERS,
			_time: '2026-12-25T10:15:00',
			_user: 'Мария',
			_events: ['created', 'posted'],
		},
	]);
	assert.equal(reads(mock).length, 0);
	// A test run finds the newest keys with a query.
	const { status, body } = extension.info();
	const row = [IDS.orderPosted, ORDERS];
	const answer = { ...(body as object), columns: ['Ref_Key', 'Ref_Type'], rows: [row] };
	extension.info = () => ({ status, body: answer });
	const [sample] = (await it.poll({ see, mode: 'manual' })) ?? [];
	assert.deepEqual(
		{ ...sample, _time: '' },
		{
			Ref_Key: IDS.orderPosted,
			_object: ORDERS,
			_time: '',
			_user: 'n8n',
			_events: ['created'],
			_watch: 'extension',
		},
	);
	// Accounts are not recorded by the extension, and to compare them needs OData.
	it.parameters.objects = [ACCOUNTS];
	it.parameters.events = ['created'];
	await assert.rejects(it.poll({ see }), { message: /^1C does not support this request/ });
});

// ---- Without the extension ----

test('without the extension new documents are found by date, whole and once', T, async (t) => {
	const { mock, it } = await started(t, 'off', [ORDERS], ['created'], {}, { now: NOW });
	assert.deepEqual(it.state.ways, { [ORDERS]: 'dates' });
	const added = add(mock, ORDERS, {
		Number: 'ЗК00-000004',
		Date: '2026-11-22T12:00:00',
		Контрагент_Key: IDS.stefan,
		Товары: [{ Номенклатура_Key: IDS.tshirt, Количество: 2 }],
	});
	const [item, ...others] = (await it.poll({ now: NOW })) ?? [];
	assert.equal(others.length, 0);
	assert.deepEqual(brief([item]), [[ORDERS, added, 'created']]);
	assert.equal(item.Контрагент_Name, 'Ştefan şi Fiii SRL');
	assert.equal((item.Товары as IDataObject[])[0].Номенклатура_Name, 'Tricou din bumbac');
	assert.ok(!('_time' in item) && !('_event' in item));
	assert.equal(await it.poll({ now: NOW }), null);
});

test('Posted alone finds a document when it is posted, not when it is created', T, async (t) => {
	const { mock, it } = await started(t, 'off', [ORDERS], ['posted'], {}, { now: NOW });
	const added = add(mock, ORDERS, { Number: '4', Date: '2026-11-22T12:00:00', Posted: false });
	assert.equal(await it.poll({ now: NOW }), null);
	change(mock, ORDERS, added, { Posted: true });
	assert.deepEqual(brief(await it.poll({ now: NOW })), [[ORDERS, added, 'posted']]);
	assert.equal(await it.poll({ now: NOW }), null);
});

test(
	'a choice of Posted after Created still finds the drafts that are posted later',
	T,
	async (t) => {
		const { mock, it } = await started(t, 'off', [ORDERS], ['created'], {}, { now: NOW });
		const draft = add(mock, ORDERS, { Number: '4', Date: '2026-11-22T12:00:00', Posted: false });
		assert.deepEqual(brief(await it.poll({ now: NOW })), [[ORDERS, draft, 'created']]);
		it.parameters.events = ['posted'];
		assert.equal(await it.poll({ now: NOW }), null);
		change(mock, ORDERS, draft, { Posted: true });
		assert.deepEqual(brief(await it.poll({ now: NOW })), [[ORDERS, draft, 'posted']]);
	},
);

test('other events are found by comparing, for each object on its own', T, async (t) => {
	const events = ['created', 'changed', 'deleted'];
	const { mock, it } = await started(t, 'off', [CLIENTS, ITEMS, ORDERS], events);
	assert.deepEqual(it.state.ways, {
		[CLIENTS]: 'compare',
		[ITEMS]: 'compare',
		[ORDERS]: 'compare',
	});
	const added = add(mock, CLIENTS, { Description: 'Nou' });
	change(mock, ITEMS, IDS.tshirt);
	remove(mock, ORDERS, IDS.orderDraft);
	const items = await it.poll();
	assert.deepEqual(brief(items), [
		[CLIENTS, added, 'created'],
		[ITEMS, IDS.tshirt, 'changed'],
		[ORDERS, IDS.orderDraft, 'deleted'],
	]);
	assert.deepEqual(items?.[2], {
		Ref_Key: IDS.orderDraft,
		_object: ORDERS,
		_events: ['deleted'],
	});
	assert.equal(await it.poll(), null);
});

test('beside documents by the extension other objects are compared', T, async (t) => {
	const { mock, extension, it } = await started(
		t,
		'on',
		[ACCOUNTS, ORDERS],
		['created', 'changed'],
	);
	assert.deepEqual(it.state.ways, { [ACCOUNTS]: 'compare', [ORDERS]: 'extension' });
	assert.deepEqual(extension.asked[0].types, [ORDERS]);
	const added = add(mock, ACCOUNTS, { Code: '999' });
	extension.changed('saved', ORDERS, IDS.orderDraft);
	assert.deepEqual(brief(await it.poll()), [
		[ORDERS, IDS.orderDraft, 'changed'],
		[ACCOUNTS, added, 'created'],
	]);
	assert.equal(await it.poll(), null);
});

test('the way that was found is kept, until the choice changes', T, async (t) => {
	const { mock, extension, it } = await started(t, 'off', [CLIENTS], ['created', 'changed']);
	extension.state = 'on';
	change(mock, CLIENTS, IDS.veter);
	assert.deepEqual(brief(await it.poll()), [[CLIENTS, IDS.veter, 'changed']]);
	it.parameters.options = { fields: ['Code'] };
	assert.equal(await it.poll(), null);
	assert.equal(extension.asked.length, 0, 'the extension came later');
	it.parameters.options = { watch: 'extension' };
	assert.equal(await it.poll(), null);
	assert.equal(extension.asked.length, 1);

	const other = await started(t, 'on', [CLIENTS], ['created']);
	other.extension.state = 'off';
	assert.equal(await other.it.poll(), null);
	assert.match(other.it.gaps[0], /^This needs the Polidataverse extension in 1C/);
	await assert.rejects(other.it.poll(), { message: /^This needs the Polidataverse extension/ });
	assert.deepEqual(other.it.state.ways, { [CLIENTS]: 'extension' });
});

test('one more object leaves the state of the others as it was', T, async (t) => {
	const { mock, extension, it } = await started(t, 'on', [ORDERS], ['created']);
	const missed = extension.changed('saved', ORDERS, IDS.orderDraft, { isNew: true });
	it.parameters.objects = [ORDERS, CLIENTS];
	assert.deepEqual(brief(await it.poll()), [[ORDERS, IDS.orderDraft, 'created']]);
	assert.equal(await it.poll(), null);
	assert.deepEqual(confirmed(extension), [missed]);

	extension.state = 'off';
	const compared = trigger(it.url, [CLIENTS], ['changed']);
	await compared.poll();
	change(mock, CLIENTS, IDS.veter);
	compared.parameters.objects = [ITEMS, CLIENTS];
	assert.deepEqual(brief(await compared.poll()), [[CLIENTS, IDS.veter, 'changed']]);
	compared.parameters.objects = [ITEMS];
	await compared.poll();
	assert.deepEqual(Object.keys(compared.state.parts as object), [ITEMS]);
});

// ---- What is refused at the first poll ----

test('what the way cannot see is refused before anything is remembered', T, async (t) => {
	const { extension, url } = await startBase(t);
	const refused = async (
		objects: string[],
		events: string[],
		options: IDataObject,
		message: string | RegExp,
	) => {
		const it = trigger(url, objects, events, options);
		await assert.rejects(it.poll(), { message });
		await assert.rejects(it.poll({ mode: 'manual' }), { message });
		assert.deepEqual(it.state, {});
	};
	await refused([], ['created'], {}, 'Choose what to watch.');
	await refused([ORDERS], [], {}, 'Choose at least one event.');
	await refused([ORDERS], ['saved'], {}, 'Trigger On has no event saved.');
	await refused([ORDERS], ['created'], { watch: 'push' }, 'Watch By has no way push.');
	await refused([ORDERS, 'Catalog_Нет'], ['created'], {}, /^Catalog_Нет is not in the 1C metadata/);
	await refused(
		[ORDERS, CLIENTS],
		['created'],
		{ fields: ['Description'] },
		/^Field Names or IDs: Description is not in the 1C metadata of Document_ЗаказКлиента\./,
	);
	await refused(
		[CLIENTS],
		['posted'],
		{},
		`${CLIENTS} is never posted. Choose another event, or take it off the list.`,
	);
	await refused(
		[ACCOUNTS],
		['marked'],
		{},
		`${ACCOUNTS} can be watched only for Created, Changed and Deleted.`,
	);
	extension.state = 'off';
	const install = `needs the 1C extension. How to install it: ${DOCS}`;
	await refused([ORDERS], ['unposted'], {}, `Unposted ${install}`);
	await refused([CLIENTS], ['created', 'marked'], {}, `Marked for Deletion ${install}`);
	await refused(
		[ORDERS],
		['created', 'posted'],
		{},
		`Posted together with other events needs the 1C extension. Choose Posted alone, or install it: ${DOCS}`,
	);
	await refused(
		[ORDERS],
		['posted'],
		{ watch: 'compare' },
		'Comparing Records does not see Posted. Take out the option Watch By.',
	);
	await refused(
		[ORDERS],
		['changed'],
		{ watch: 'dates' },
		'Document Dates does not see Changed. Take out the option Watch By.',
	);
	await refused(
		[ORDERS],
		['created', 'posted'],
		{ watch: 'dates' },
		'Document Dates watches for Created or for Posted, not for both. Choose one. Or: Take out the option Watch By.',
	);
	await refused(
		[CLIENTS],
		['created'],
		{ watch: 'dates' },
		`${CLIENTS} is not a document, so it has no date to watch. Take out the option Watch By.`,
	);
	assert.equal(extension.asked.length, 0);
	await refused([ORDERS], ['created'], { watch: 'extension' }, /^This needs the Polidataverse/);
});

// ---- Field Names ----

test('with Field Names a record brings only those fields, in each way', T, async (t) => {
	const fields = ['Number', 'Контрагент_Key', 'ДокументОснование', 'Товары'];
	const given = async (state: 'on' | 'off', events: string[]) => {
		const { mock, extension, it } = await started(t, state, [ORDERS], events, { fields });
		const key = add(mock, ORDERS, {
			Number: '4',
			Date: new Date().toISOString().slice(0, 19),
			Контрагент_Key: IDS.stefan,
			ДокументОснование: IDS.orderDraft,
			ДокументОснование_Type: `StandardODATA.${ORDERS}`,
			Товары: [{ Номенклатура_Key: IDS.tshirt }],
		});
		extension.changed('saved', ORDERS, key, { isNew: true });
		const [item] = (await it.poll()) ?? [];
		assert.equal(item.Контрагент_Name, 'Ştefan şi Fiii SRL');
		assert.equal(item.ДокументОснование_Type, `StandardODATA.${ORDERS}`);
		assert.equal((item.Товары as IDataObject[])[0].Номенклатура_Name, 'Tricou din bumbac');
		return Object.keys(item).filter((name) => !name.startsWith('_'));
	};
	const expected = [
		'Ref_Key',
		'Number',
		'Контрагент_Key',
		'Контрагент_Name',
		'ДокументОснование',
		'ДокументОснование_Name',
		'ДокументОснование_Type',
		'Товары',
	].sort();
	assert.deepEqual((await given('on', ['created'])).sort(), expected);
	assert.deepEqual((await given('off', ['created'])).sort(), expected);
	assert.deepEqual((await given('off', ['created', 'changed'])).sort(), expected);
});

test('with the key alone under Field Names nothing is read', T, async (t) => {
	const fields = ['Ref_Key'];
	const { mock, extension, it } = await started(t, 'on', [ORDERS], ['posted'], { fields });
	extension.changed('posted', ORDERS, IDS.orderPosted);
	const [item] = (await it.poll()) ?? [];
	assert.deepEqual(Object.keys(item), ['Ref_Key', '_object', '_time', '_user', '_events']);
	assert.equal(reads(mock).length, 0);
});

test('getCommonFields lists what all chosen objects have, by title', T, async (t) => {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false });
	t.after(() => mock.close());
	const list = async (objects: unknown) =>
		await oneCTriggerV2.methods.loadOptions.getCommonFields.call(
			createLoadOptionsContext({
				rawParameters: { objects } as IDataObject,
				credentials: {
					oneCODataApi: {
						baseUrl: `${mock.url}${TRADE_BASE}`,
						username: 'n8n',
						password: 'secret',
					},
				},
			}),
		);
	const orders = await list([ORDERS]);
	assert.deepEqual(orders[0], { name: 'Key', value: 'Ref_Key', description: 'Ref_Key' });
	const client = { name: 'Клиент', value: 'Контрагент_Key', description: 'Контрагент_Key' };
	assert.deepEqual(
		orders.find(({ value }) => value === client.value),
		client,
	);
	const table = { name: 'Товары (table)', value: 'Товары', description: 'Товары' };
	assert.deepEqual(
		orders.find(({ value }) => value === table.value),
		table,
	);
	const names = orders.map(({ value }) => value);
	assert.ok(
		names.indexOf('Склад_Key') > names.indexOf('СуммаДокумента'),
		'switched off comes last',
	);
	assert.ok(!names.includes('ДокументОснование_Type'));

	const both = (await list([ORDERS, CLIENTS])).map(({ value }) => value);
	assert.ok(both.includes('DeletionMark'));
	assert.ok(!both.includes('Number') && !both.includes('Description') && !both.includes('Товары'));
	assert.deepEqual(await list([]), []);
	assert.deepEqual(await list('={{ $json.object }}'), []);
});

// ---- Nothing is lost, nothing comes twice ----

test('what an abandoned or failed poll had comes with the next one, once', T, async (t) => {
	const ofExtension = await started(t, 'on', [ORDERS, ACCOUNTS], ['created']);
	const order = ofExtension.extension.changed('saved', ORDERS, IDS.orderDraft, { isNew: true });
	const account = add(ofExtension.mock, ACCOUNTS, { Code: '999' });
	const both = [
		[ORDERS, IDS.orderDraft, 'created'],
		[ACCOUNTS, account, 'created'],
	];
	assert.deepEqual(brief(await ofExtension.it.poll({ abandoned: true })), both);
	// The accounts fail after the events were read, and with them the whole poll.
	const see = (fn: IPollFunctions) => {
		const send = fn.helpers.httpRequestWithAuthentication;
		fn.helpers.httpRequestWithAuthentication = async function (
			this: IPollFunctions,
			name: string,
			options: IHttpRequestOptions,
		) {
			if (decodeURIComponent(options.url).includes(ACCOUNTS)) throw new Error('socket hang up');
			return await send.call(this, name, options);
		} as typeof send;
	};
	await assert.rejects(ofExtension.it.poll({ see }), { message: MESSAGES.UNREACHABLE });
	assert.deepEqual(brief(await ofExtension.it.poll()), both);
	assert.equal(await ofExtension.it.poll(), null);
	assert.deepEqual(confirmed(ofExtension.extension), [order]);

	const byDate = await started(t, 'off', [ORDERS], ['created'], {}, { now: NOW });
	const added = add(byDate.mock, ORDERS, { Number: '4', Date: '2026-11-22T12:00:00' });
	const found = [[ORDERS, added, 'created']];
	assert.deepEqual(brief(await byDate.it.poll({ now: NOW, abandoned: true })), found);
	assert.deepEqual(brief(await byDate.it.poll({ now: NOW })), found);
	assert.equal(await byDate.it.poll({ now: NOW }), null);
});

test('documents that a poll has no time to read come with the next polls', T, async (t) => {
	const { mock, it } = await started(t, 'off', [ORDERS], ['created'], {}, { now: NOW });
	const keys = Array.from({ length: 120 }, (_, i) =>
		add(mock, ORDERS, { Number: `N${i}`, Date: '2026-11-22T12:00:00' }),
	);
	const seen: unknown[] = [];
	const sizes: number[] = [];
	const next = async () => {
		const items = (await it.poll({ now: NOW, budgetMs: 0 })) ?? [];
		sizes.push(items.length);
		seen.push(...items.map(({ Ref_Key }) => Ref_Key));
	};
	await next();
	const [gone] = keys.filter((key) => !seen.includes(key));
	remove(mock, ORDERS, gone);
	await next();
	await next();
	await next();
	// The keys are random, so the removed one is in any of the later parts.
	assert.deepEqual([sizes[0], seen.length, sizes[3]], [50, 119, 0]);
	assert.deepEqual(new Set([...seen, gone]), new Set(keys));
});

test('an object that a poll has no time for is the first of the next poll', T, async (t) => {
	const objects = [CLIENTS, ITEMS, ACCOUNTS];
	const { mock, it } = await started(t, 'off', objects, ['changed']);
	change(mock, CLIENTS, IDS.veter);
	change(mock, ITEMS, IDS.tshirt);
	assert.deepEqual(brief(await it.poll({ budgetMs: 0 })), [[CLIENTS, IDS.veter, 'changed']]);
	change(mock, CLIENTS, IDS.stefan);
	assert.deepEqual(brief(await it.poll({ budgetMs: 0 })), [[ITEMS, IDS.tshirt, 'changed']]);
	assert.equal(await it.poll({ budgetMs: 0 }), null, 'the accounts');
	assert.deepEqual(brief(await it.poll({ budgetMs: 0 })), [[CLIENTS, IDS.stefan, 'changed']]);
	assert.equal(await it.poll(), null);
});

test('a quiet poll of dates or comparing leaves the state as it is', T, async (t) => {
	for (const events of [['created'], ['created', 'changed']]) {
		const { it } = await started(t, 'off', [ORDERS], events, {}, { now: NOW });
		const before = structuredClone(it.state);
		assert.equal(await it.poll({ now: NOW }), null);
		assert.deepEqual(it.state, before);
	}
});

// ---- A test run ----

test(
	'a test run shows records of each object like real events, and names the way',
	T,
	async (t) => {
		const { mock, extension, it } = await started(t, 'on', [ORDERS, ACCOUNTS], ['created']);
		const before = structuredClone(it.state);
		const items = (await it.poll({ mode: 'manual' })) ?? [];
		assert.deepEqual(it.state, before);
		assert.equal(extension.asked.length, 1, 'only the first poll asked for events');
		const of = (set: string) => items.filter(({ _object }) => _object === set);
		assert.deepEqual(
			of(ORDERS).map(({ Ref_Key }) => Ref_Key),
			[IDS.orderMarked, IDS.orderPosted, IDS.orderDraft],
		);
		assert.ok(of(ORDERS).every(({ _watch }) => _watch === 'extension'));
		assert.ok(of(ACCOUNTS).length > 0 && of(ACCOUNTS).length <= MANUAL_SAMPLE);
		assert.ok(of(ACCOUNTS).every(({ _watch }) => _watch === 'compare'));

		const sample = { ...of(ORDERS)[2] };
		extension.changed('saved', ORDERS, IDS.orderDraft, { isNew: true });
		const [real] = (await it.poll()) ?? [];
		assert.equal(sample._watch, 'extension');
		delete sample._watch;
		assert.deepEqual({ ...sample, _time: '', _user: '' }, { ...real, _time: '', _user: '' });
		assert.match(String(sample._time), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
		assert.ok(reads(mock).every((request) => param(request, '$top') !== undefined));

		// The way of the running trigger is shown, not the one that would be found now.
		extension.state = 'off';
		const compared = trigger(it.url, [CLIENTS], ['deleted']);
		await compared.poll();
		extension.state = 'on';
		const [gone] = (await compared.poll({ mode: 'manual' })) ?? [];
		assert.deepEqual(Object.keys(gone), ['Ref_Key', '_object', '_events', '_watch']);
		assert.equal(gone._watch, 'compare');
	},
);

test('a test run refuses too many records to compare, as the trigger does', T, async (t) => {
	const { mock, url } = await startBase(t);
	const [client] = mock.state.rows.get(CLIENTS) ?? [];
	mock.state.rows.set(CLIENTS, Array<typeof client>(20_001).fill(client));
	const it = trigger(url, [CLIENTS], ['created'], { watch: 'compare' });
	const message = /^Catalog_Контрагенты has 20001 records, and at most 20000 can be compared\./;
	await assert.rejects(it.poll({ mode: 'manual' }), { message });
	await assert.rejects(it.poll(), { message });
});

test('a test run for Posted shows posted documents', T, async (t) => {
	const { url } = await startBase(t);
	const items = await trigger(url, [ORDERS], ['posted']).poll({ mode: 'manual' });
	assert.deepEqual(brief(items), [[ORDERS, IDS.orderPosted, 'posted']]);
});
