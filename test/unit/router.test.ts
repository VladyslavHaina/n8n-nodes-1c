import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import * as record from '../../nodes/OneC/actions/record';
import { OneC } from '../../nodes/OneC/OneC.node';
import { TOOL_MAX_OUTPUT_CHARS } from '../../nodes/shared/constants';
import { MESSAGES, oneCError } from '../../nodes/shared/odata/errors';
import type { ActionContext } from '../../nodes/shared/types';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context';
import { createExecuteContext } from '../helpers/fake-context';
import type { MockOData } from '../mock/odata-server';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server';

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
	const [output] = await new OneC().execute.call(fn);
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

test('the credential is read once per execution', T, async (t) => {
	const mock = await start(t);
	const fn = context(mock, {
		items: [{ json: {} }, { json: {} }, { json: {} }],
		parameters: LIST_SETS,
	});
	const getCredentials = t.mock.method(fn, 'getCredentials');
	assert.ok((await run(fn)).length > 0);
	assert.equal(getCredentials.mock.callCount(), 1);
});
