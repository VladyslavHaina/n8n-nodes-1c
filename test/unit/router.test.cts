import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import * as record from '../../nodes/OneC/actions/record';
import { OPERATIONS } from '../../nodes/OneC/v3/operations';
import { TOOL_MAX_OUTPUT_CHARS } from '../../nodes/shared/constants';
import { odataRequest } from '../../nodes/shared/odata/client';
import { MESSAGES, oneCError } from '../../nodes/shared/odata/errors';
import type { ActionContext } from '../../nodes/shared/types';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const GET_MANY = { resource: 'record', operation: 'getMany', entitySet: 'Catalog_Номенклатура' };
const CREATE = { resource: 'record', operation: 'create', entitySet: 'Catalog_Номенклатура' };
const HTTP_CALL = { resource: 'httpService', operation: 'call', method: 'GET', path: 'test/echo' };
const LIST_SETS = { resource: 'metadata', operation: 'listEntitySets', kinds: [] };
const REFUSED = { error: 'TOOL_REFUSED', message: MESSAGES.TOOL_REFUSED };
const ORDERS = 'Document_ЗаказКлиента';

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

function context(
	mock: MockOData,
	{
		access = 'read',
		username = 'n8n',
		...opts
	}: ExecuteContextOptions & { access?: string; username?: string } = {},
): FakeExecuteContext {
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username,
		password: 'secret',
		access,
	};
	return createExecuteContext({ credentials: { oneCODataApi }, ...opts });
}

async function run(fn: FakeExecuteContext) {
	const [output] = await oneCV2.execute.call(fn);
	return output;
}

test('in tool mode an operation closed to the AI is refused before any request', T, async (t) => {
	const mock = await start(t);
	for (const parameters of [CREATE, LIST_SETS, HTTP_CALL]) {
		const fn = context(mock, { isToolExecution: true, parameters, access: 'readWrite' });
		assert.deepEqual(await run(fn), [{ json: REFUSED, pairedItem: { item: 0 } }]);
	}
	assert.equal(mock.log.length, 0);
});

test(
	'in tool mode $fromAI in a structural parameter, $json and a personal field are refused before any request',
	T,
	async (t) => {
		const mock = await start(t);
		const cases: Array<[IDataObject, RegExp]> = [
			[{ ...GET_MANY, entitySet: "={{ $fromAI('set') }}" }, /"entitySet" must be set in the node/],
			[{ ...GET_MANY, limit: '={{ $json.limit }}' }, /not \$json\.$/],
			[{ ...GET_MANY, fields: ['Телефон'] }, /may not name "Телефон"/],
		];
		for (const [rawParameters, message] of cases) {
			const fn = context(mock, { nodeType: 'oneCTool', parameters: GET_MANY, rawParameters });
			const [item, ...rest] = await run(fn);
			assert.deepEqual(rest, []);
			assert.equal(item.json.error, 'TOOL_REFUSED');
			assert.match(String(item.json.message), message);
		}
		assert.equal(mock.log.length, 0);
	},
);

test('a read-only credential refuses writes before any request', T, async (t) => {
	const mock = await start(t);
	for (const parameters of [CREATE, HTTP_CALL]) {
		await assert.rejects(run(context(mock, { parameters })), (error: unknown) => {
			assert.ok(error instanceof NodeOperationError);
			assert.equal(error.message, MESSAGES.READ_ONLY);
			return true;
		});
	}
	assert.equal(mock.log.length, 0);
});

test('tool mode comes from the oneCTool type while isToolExecution() is false', T, async (t) => {
	const mock = await start(t);
	const fn = context(mock, { nodeType: 'oneCTool', isToolExecution: false, parameters: LIST_SETS });
	assert.equal(fn.isToolExecution(), false);
	assert.deepEqual(await run(fn), [{ json: REFUSED, pairedItem: { item: 0 } }]);
	assert.equal(mock.log.length, 0);
});

test(
	'with continueOnFail a failed item outputs only the error and the next item runs',
	T,
	async (t) => {
		const mock = await start(t);
		const fn = context(mock, {
			continueOnFail: true,
			items: [{ json: {} }, { json: {} }],
			parameters: {
				resource: 'metadata',
				operation: 'describeEntitySet',
				entitySet: 'Catalog_Нет',
			},
			itemParameters: [{}, { entitySet: 'Catalog_Склады' }],
		});
		const [failed, described, ...rest] = await run(fn);
		assert.deepEqual(rest, []);
		assert.deepEqual(Object.keys(failed.json), ['error']);
		assert.match(
			String(failed.json.error),
			/^The entity set Catalog_Нет is not in the 1C metadata\./,
		);
		assert.deepEqual(failed.pairedItem, { item: 0 });
		assert.equal(described.json.name, 'Catalog_Склады');
		assert.deepEqual(described.pairedItem, { item: 1 });
	},
);

test("with continueOnFail 1C's reason has a name that n8n's error output accepts", T, async (t) => {
	const mock = await start(t);
	const line = { LineNumber: 1, Номенклатура_Key: IDS.xiaomi, Количество: 1 };
	const order = mock.addRow(ORDERS, { Склад_Key: IDS.warehouseCentral, Товары: [line] });
	const key = String(order.Ref_Key);
	const parameters = { resource: 'record', operation: 'post', entitySet: ORDERS, key };
	const fn = context(mock, { access: 'readWrite', continueOnFail: true, parameters });
	const [item] = await run(fn);
	// n8n 2.48 routes an item to the error output only when its keys are error, message or details.
	assert.deepEqual(item.json, {
		error: MESSAGES.REFUSED_BY_1C,
		details:
			"1C error code -1: Ошибка при выполнении обработчика - 'ОбработкаПроведения' {Документ.ЗаказКлиента.МодульОбъекта(5)}: " +
			'Не хватает товара "Смартфон Xiaomi Redmi 13C" на складе: в наличии 0, нужно 1',
	});
});

test(
	'a read that 1C cannot run is a query error that says why; an AI agent gets no 1C text',
	T,
	async (t) => {
		const mock = await start(t);
		const fields = ['Number'];
		const filters = { conditions: [{ field: 'Комментарий', operator: 'eq', value: 'x' }] };
		const orderBy = { rules: [{ field: 'Комментарий', direction: 'asc' }] };
		const cases: Array<[IDataObject, RegExp, RegExp]> = [
			[
				{ filters },
				/^1C cannot compare this field that way\./,
				/Нельзя сравнивать поля неограниченной длины/,
			],
			[
				{ orderBy },
				/^1C cannot sort by this field/,
				/Недопустимое поле для упорядочивания "Комментарий"/,
			],
		];
		for (const [extra, message, reason] of cases) {
			const parameters = { ...GET_MANY, entitySet: ORDERS, fields, ...extra };
			const [item] = await run(context(mock, { continueOnFail: true, parameters }));
			assert.match(String(item.json.error), message);
			assert.match(String(item.json.details), reason);
			const [told] = await run(context(mock, { nodeType: 'oneCTool', parameters }));
			assert.deepEqual(told.json, { error: 'BAD_QUERY', message: item.json.error });
		}
	},
);

test('a write the 1C user has no right to is ACCESS_DENIED, as a read is', T, async (t) => {
	const mock = await start(t);
	const parameters = { ...CREATE, idempotencyKey: 'no-right', data: { Description: 'x' } };
	const fn = context(mock, { username: 'reader', access: 'readWrite', parameters });
	await assert.rejects(run(fn), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, MESSAGES.ACCESS_DENIED);
		assert.equal(error.description, '1C error code -1: Нарушение прав доступа!');
		return true;
	});
});

test('two executions at the same moment on a one-session 1C both get their rows', T, async (t) => {
	const mock = await startMockOData({ poolSize: 1, slowMs: 50 });
	t.after(() => mock.close());
	t.mock.method(Math, 'random', () => 0);
	const read = () => run(context(mock, { parameters: { ...GET_MANY, limit: 2 } }));
	// The first run loads the object list, so the two that follow meet on their data request.
	await read();
	const [first, second] = await Promise.all([read(), read()]);
	assert.deepEqual([first.length, second.length], [2, 2]);
	assert.deepEqual(
		mock.log.map((entry) => entry.status),
		[200, 200, 200, 400, 200],
	);
});

test('in tool mode a failure is { error, message } with our text only', T, async (t) => {
	const mock = await start(t);
	t.mock.method(record, 'runRecord', async (ctx: ActionContext) => {
		if (ctx.itemIndex === 0) {
			throw oneCError('SERVER_ERROR', { oneCCode: '42', oneCMessage: 'Ошибка в модуле объекта' });
		}
		throw new Error(`Request to ${ctx.creds.odataRoot} failed`);
	});
	const fn = context(mock, {
		nodeType: 'oneCTool',
		items: [{ json: {} }, { json: {} }],
		parameters: GET_MANY,
	});
	assert.deepEqual(await run(fn), [
		{ json: { error: 'SERVER_ERROR', message: MESSAGES.SERVER_ERROR }, pairedItem: { item: 0 } },
		{ json: { error: 'INTERNAL', message: MESSAGES.INTERNAL }, pairedItem: { item: 1 } },
	]);
});

test('every output item is paired with the input item it came from', T, async (t) => {
	const mock = await start(t);
	const fn = context(mock, {
		items: [{ json: {} }, { json: {} }],
		parameters: LIST_SETS,
		itemParameters: [{ kinds: ['accountingRegister'] }, { kinds: ['chartOfAccounts'] }],
	});
	const output = await run(fn);
	const pairs = output.map((item) => [item.json.kind, item.pairedItem]);
	assert.ok(pairs.some(([kind]) => kind === 'accountingRegister'));
	assert.ok(pairs.some(([kind]) => kind === 'chartOfAccounts'));
	for (const [kind, pairedItem] of pairs) {
		assert.deepEqual(pairedItem, { item: kind === 'accountingRegister' ? 0 : 1 });
	}
});

test('in tool mode the output is capped to the tool size, and only there', T, async (t) => {
	const mock = await start(t);
	const text = 'x'.repeat(1000);
	t.mock.method(record, 'runRecord', async () =>
		Array.from({ length: 40 }, (_, n) => ({ json: { n, text } })),
	);
	const tool = await run(context(mock, { nodeType: 'oneCTool', parameters: GET_MANY }));
	assert.ok(tool.length > 0 && tool.length < 40);
	assert.ok(JSON.stringify(tool.map((item) => item.json)).length <= TOOL_MAX_OUTPUT_CHARS);
	assert.equal(tool[tool.length - 1].json.truncated, true);
	assert.ok(tool.every((item) => (item.pairedItem as { item: number }).item === 0));
	assert.equal((await run(context(mock, { parameters: GET_MANY }))).length, 40);
});

test('in tool mode an empty result tells the model that nothing matched', T, async (t) => {
	const mock = await start(t);
	t.mock.method(record, 'runRecord', async () => []);
	assert.deepEqual(await run(context(mock, { nodeType: 'oneCTool', parameters: GET_MANY })), [
		{ json: { found: 0, message: 'Nothing in 1C matches the request.' }, pairedItem: { item: 0 } },
	]);
	assert.deepEqual(await run(context(mock, { parameters: GET_MANY })), []);
});

test('the metadata resource is dispatched to its runner', T, async (t) => {
	const mock = await start(t);
	const fn = context(mock, { parameters: { ...LIST_SETS, kinds: ['accountingRegister'] } });
	assert.deepEqual(await run(fn), [
		{
			json: {
				name: 'AccountingRegister_Хозрасчетный',
				kind: 'accountingRegister',
				isTabularSection: false,
			},
			pairedItem: { item: 0 },
		},
		{
			json: {
				name: 'AccountingRegister_Хозрасчетный_RecordType',
				kind: 'accountingRegister',
				isTabularSection: false,
			},
			pairedItem: { item: 0 },
		},
	]);
});

test(
	'each item goes to the 1C its credential names, with one $metadata read for each 1C',
	T,
	async (t) => {
		const [first, second] = [await start(t), await start(t)];
		for (const [mock, name] of [[first, 'A'] as const, [second, 'B'] as const]) {
			mock.addRow('Catalog_Склады', { Description: `Only in ${name}` });
		}
		const at = (mock: MockOData, username: string) => ({
			baseUrl: `${mock.url}${TRADE_BASE}`,
			username,
			password: username === 'n8n' ? 'secret' : 'пароль',
		});
		const itemCredentials = [
			at(first, 'n8n'),
			at(second, 'Интеграция'),
			at(first, 'n8n'),
			{ baseUrl: 'ftp://1c.example.md/trade' },
			at(second, 'Интеграция'),
		];
		const fn = context(first, {
			items: itemCredentials.map(() => ({ json: {} })),
			itemCredentials,
			continueOnFail: true,
			parameters: { ...GET_MANY, entitySet: 'Catalog_Склады', limit: 50, fields: ['Description'] },
		});
		const output = await run(fn);
		const seen = itemCredentials.map((_, item) =>
			output
				.filter((one) => (one.pairedItem as { item: number }).item === item)
				.map(({ json }) => String(json.Description ?? json.error))
				.filter((text) => /^Only in|https/.test(text)),
		);
		const refused =
			'The address must use https. Plain http works only inside your own network, such as http://192.168.1.10/trade or http://server/trade';
		assert.deepEqual(seen, [['Only in A'], ['Only in B'], ['Only in A'], [refused], ['Only in B']]);
		for (const mock of [first, second]) {
			const paths = mock.log.map((entry) => entry.path.split('/').pop());
			assert.deepEqual(paths, ['$metadata', 'Catalog_Склады', 'Catalog_Склады']);
		}
	},
);

test(
	'a name that is new in 1C is found: before it is refused, $metadata is read again, once a minute',
	T,
	async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const mock = await start(t);
		const reads = () => mock.log.filter((entry) => entry.path.endsWith('/$metadata')).length;
		const old = edmx(MODEL).replace(/Catalog_Склады/g, 'Catalog_Другие');
		mock.set({ failNext: { status: 200, body: old } });
		const parameters = {
			resource: 'record',
			operation: 'create',
			entitySet: 'Catalog_Склады',
			idempotencyKey: 'new-name',
			data: { Description: 'Depozit nou' },
		};
		const create = async () => await run(context(mock, { parameters, access: 'readWrite' }));
		const unknown = /Catalog_Склады is not in the 1C metadata/;
		await assert.rejects(create(), unknown);
		await assert.rejects(create(), unknown);
		assert.equal(reads(), 1);
		t.mock.timers.tick(60_000);
		assert.equal((await create())[0].json.Description, 'Depozit nou');
		assert.equal(reads(), 2);
		assert.equal(mock.log.filter((entry) => entry.method === 'POST').length, 1);
	},
);

test(
	'a field that is new in 1C can be written, once the description is a minute old',
	T,
	async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const mock = await start(t);
		const reads = () => mock.log.filter((entry) => entry.path.endsWith('/$metadata')).length;
		const old = edmx(MODEL).replace(/<Property Name="Комментарий"[^>]*\/>/g, '');
		mock.set({ failNext: { status: 200, body: old } });
		const write = async (data: IDataObject) =>
			await run(
				context(mock, {
					parameters: {
						resource: 'record',
						operation: 'update',
						entitySet: 'Document_ЗаказКлиента',
						key: IDS.orderDraft,
						data,
					},
					access: 'readWrite',
				}),
			);
		const refused = /cannot be written to Document_ЗаказКлиента: Комментарий\./;
		await assert.rejects(write({ Комментарий: 'nou' }), refused);
		assert.equal(reads(), 1);
		t.mock.timers.tick(60_000);
		// A field that the description has and nobody can write is no reason to read it again.
		await assert.rejects(write({ Posted: true }), /are operations of their own/);
		assert.equal(reads(), 1);
		assert.equal((await write({ Комментарий: 'nou' }))[0].json.Комментарий, 'nou');
		assert.equal(reads(), 2);
	},
);

test('an action that has sent a write does not run again for a fresh name', T, async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const mock = await start(t);
	const ran = t.mock.method(record, 'runRecord', async ({ client, model }: ActionContext) => {
		await model();
		t.mock.timers.tick(60_000);
		await odataRequest(client, {
			method: 'POST',
			path: 'Catalog_%D0%A1%D0%BA%D0%BB%D0%B0%D0%B4%D1%8B',
			body: { Description: 'x' },
			kind: 'data',
		});
		throw oneCError('NAME_NOT_FOUND');
	});
	await assert.rejects(run(context(mock, { access: 'readWrite', parameters: CREATE })));
	assert.equal(ran.mock.callCount(), 1);
});

test('version 3 runs in the same loop, and items of one credential share the root of its caches', async (t) => {
	const roots: object[] = [];
	t.mock.method(OPERATIONS, 'record.get', async ({ root }: ActionContext) => {
		roots.push(root);
		return [{ json: { ran: true } }];
	});
	const fn = createExecuteContext({
		items: [{ json: {} }, { json: {} }, { json: {} }, { json: {} }],
		parameters: { resource: 'record', operation: 'get' },
		itemParameters: [{}, {}, {}, { operation: 'delete' }],
		credentials: { oneCODataApi: { baseUrl: 'https://1c.example.md/a', username: 'n8n' } },
		itemCredentials: [{}, { username: 'other' }, {}, {}],
		continueOnFail: true,
	});
	const [output] = await oneCV3.execute.call(fn);
	assert.deepEqual(
		output.map(({ json, pairedItem }) => [json, pairedItem]),
		[
			[{ ran: true }, { item: 0 }],
			[{ ran: true }, { item: 1 }],
			[{ ran: true }, { item: 2 }],
			[{ error: 'Unknown operation.' }, { item: 3 }],
		],
	);
	assert.ok(roots[0] === roots[2] && roots[0] !== roots[1]);
});
