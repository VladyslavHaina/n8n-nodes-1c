import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type {
	IDataObject,
	INodeParameters,
	INodeProperties,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeHelpers, nodeNameToToolName } from 'n8n-workflow';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import type { MockExtension } from '../mock/extension-server.cjs';
import { COMMAND, startMockExtension } from '../mock/extension-server.cjs';
import { EMPTY_GUID } from '../mock/odata-model.cjs';
import { IDS, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 60_000 };
const CLIENTS = 'Catalog_Контрагенты';
const ORDERS = 'Document_ЗаказКлиента';
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const SALES = 'AccumulationRegister_Продажи';

async function start(t: TestContext): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false });
	t.after(() => mock.close());
	return mock;
}

interface Call {
	version?: 1 | 2 | 3;
	tool?: boolean;
	/** The time zone of 1C. */
	timeZone?: string;
}

async function run(mock: MockExtension, parameters: IDataObject, call: Call = {}) {
	const { version = 3, tool = false, timeZone = 'Europe/Chisinau' } = call;
	const fn = createExecuteContext({
		nodeType: tool ? 'oneCTool' : 'oneC',
		parameters,
		typeVersion: version,
		credentials: {
			oneCODataApi: {
				baseUrl: `${mock.url}${TRADE_BASE}`,
				username: 'n8n',
				password: 'secret',
				access: 'readWrite',
				timeZone,
			},
		},
	});
	const [items] = await (version === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return items.map(({ json }) => json);
}

async function failure(mock: MockExtension, parameters: IDataObject, call: Call = {}) {
	const reason: unknown = await run(mock, parameters, call).then(
		(output) => assert.fail(`the node did not fail: ${JSON.stringify(output)}`),
		(error: unknown) => error,
	);
	return (reason as Error).message;
}

const filters = (...rows: Array<[string, string, unknown]>): IDataObject => ({
	filters: {
		conditions: rows.map(([field, operator, value]) => ({ field, operator, value })),
	} as IDataObject,
});
const record = (operation: string, object: string, more: IDataObject = {}): IDataObject => ({
	resource: 'record',
	operation,
	object,
	...more,
});
const rows = (register: string, more: IDataObject = {}): IDataObject => ({
	resource: 'register',
	operation: 'getRows',
	register,
	...more,
});
const report = (...given: Array<[string, string, unknown]>): IDataObject => ({
	resource: 'report',
	operation: 'run',
	report: 'ОстаткиТоваров',
	...filters(...given),
});
const fields = (value: IDataObject, matchingColumns: string[] = []): IDataObject => ({
	columns: { mappingMode: 'defineBelow', value, matchingColumns, schema: [] },
});
const reportsRun = (mock: MockExtension) => mock.log.filter(({ action }) => action === 'report');
const reads = (mock: MockExtension) =>
	mock.odata.log.filter(({ path }) => !path.endsWith('$metadata'));
const option = (params: Array<[string, string]>, name: string) =>
	params.find(([key]) => key === name)?.[1];
const writes = (mock: MockExtension) => mock.odata.log.filter(({ method }) => method !== 'GET');

test('a filter whose value is empty stops, and names Is Empty', T, async (t) => {
	const mock = await start(t);
	const empty = (name: string) =>
		`${name}: the value is empty. To find records without one choose Is Empty.`;
	for (const value of [undefined, null, '', '  ', EMPTY_GUID]) {
		for (const [name, operator] of [
			['Контрагент', 'eq'],
			['Контрагент', 'ne'],
			['СуммаДокумента', 'gt'],
			['Date', 'ge'],
			['Number', 'contains'],
			['Товары.Номенклатура', 'eq'],
		]) {
			const given = record('getMany', ORDERS, filters([name, operator, value]));
			assert.equal(await failure(mock, given), empty(name), `${name} ${operator}`);
		}
		assert.equal(await failure(mock, rows(STOCK, filters(['Склад', 'eq', value]))), empty('Склад'));
		assert.equal(await failure(mock, report(['Дата', 'ge', value])), empty('Дата'));
		// A match without a value would change a record that has none either.
		const upsert = fields({ Description: 'x', КодФискальный: value as string }, ['КодФискальный']);
		assert.equal(
			await failure(mock, record('createOrUpdate', CLIENTS, upsert)),
			'The field to match on, КодФискальный, is empty.',
		);
	}
	assert.equal(reads(mock).length + reportsRun(mock).length, 0);

	assert.equal(
		await failure(mock, record('getMany', ORDERS, filters(['', 'eq', '']))),
		'Choose a field in each filter.',
	);
	// Zero and No are values, and Is Empty needs none.
	for (const row of [
		['СуммаДокумента', 'eq', 0],
		['Posted', 'eq', false],
		['Склад', 'empty', undefined],
	] as Array<[string, string, unknown]>) {
		await run(mock, record('getMany', ORDERS, filters(row)));
	}
	for (const [name, operator] of [
		['Date', 'ge'],
		['Контрагент', 'eq'],
	]) {
		const agent = record('getMany', ORDERS, {
			...filters([name, operator, '']),
			options: { fields: ['Number'] },
		});
		const [answer] = await run(mock, agent, { tool: true });
		assert.equal(answer.message, `${name}: a value is required.`);
	}
});

test('a day in the filters of a report is the whole day', T, async (t) => {
	const mock = await start(t);
	// {{ $today }} in Chisinau, while 1C runs on UTC.
	const today = { toISO: () => '2026-12-25T00:00:00.000+02:00' };
	const sent = async (name: string, operator: string, value: unknown) => {
		await run(mock, report([name, operator, value]), { timeZone: 'UTC' });
		const body = JSON.parse(reportsRun(mock).slice(-1)[0].body.toString('utf8')) as {
			filters: Array<{ operator: string; value: string }>;
		};
		return body.filters.map((one) => `${one.operator} ${one.value}`);
	};
	for (const day of ['2026-12-25', today]) {
		assert.deepEqual(await sent('Дата', 'eq', day), ['ge 2026-12-25', 'le 2026-12-25T23:59:59']);
		assert.deepEqual(await sent('Дата', 'le', day), ['le 2026-12-25T23:59:59']);
		assert.deepEqual(await sent('Дата', 'gt', day), ['gt 2026-12-25T23:59:59']);
		assert.deepEqual(await sent('Дата', 'ge', day), ['ge 2026-12-25']);
		assert.deepEqual(await sent('Дата', 'lt', day), ['lt 2026-12-25']);
		assert.match(
			await failure(mock, report(['Дата', 'ne', day]), { timeZone: 'UTC' }),
			/^Дата: a report cannot leave out one day\. Use Less Than/,
		);
		// A date without a time has no other moment.
		assert.deepEqual(await sent('ДатаОплаты', 'ne', day), ['ne 2026-12-25']);
	}
	assert.deepEqual(await sent('Дата', 'le', '2026-12-25T10:00'), ['le 2026-12-25T10:00']);
	assert.deepEqual(await sent('Дата', 'ne', '2026-12-25T10:00'), ['ne 2026-12-25T10:00']);
	assert.deepEqual(await sent('Номенклатура.Артикул', 'eq', '2026-12-25'), ['eq 2026-12-25']);
});

test(
	'a query, a report and a command get the day of {{ $today }} and numbers without noise',
	T,
	async (t) => {
		const mock = await start(t);
		mock.set({ table: { columns: ['N'], rows: [[1]] } });
		const today = { toISO: () => '2026-12-25T00:00:00.000+02:00' };
		const last = (action: string) =>
			JSON.parse(
				mock.log
					.filter((entry) => entry.action === action && entry.method === 'POST')
					.slice(-1)[0]
					.body.toString('utf8'),
			) as { parameters: unknown; filters: Array<{ value: string }> };
		const parameters = {
			parameters: [
				{ name: 'A', value: today },
				{ name: 'B', value: 10.1 + 20.2 },
			],
		};
		const system = { resource: 'system', parameters };
		const utc = { timeZone: 'UTC' };
		await run(mock, { ...system, operation: 'runQuery', queryText: 'ВЫБРАТЬ &A, &B' }, utc);
		assert.deepEqual(last('query').parameters, [
			{ name: 'A', value: '2026-12-25T00:00:00' },
			{ name: 'B', value: '30.3' },
		]);
		await run(mock, { ...system, operation: 'runCommand', command: COMMAND }, utc);
		assert.deepEqual(last('command').parameters, { A: '2026-12-25T00:00:00', B: 30.3 });
		await run(mock, report(['Номенклатура.Артикул', 'eq', 10.1 + 20.2]), utc);
		assert.equal(last('report').filters[0].value, '30.3');
	},
);

test('turnovers name every link, and 1C is asked for no more rows than the limit', T, async (t) => {
	const mock = await start(t);
	for (const [register, view, names] of [
		[SALES, '', ['Номенклатура', 'Контрагент']],
		[STOCK, 'balanceAndTurnovers', ['Номенклатура', 'Склад']],
	] as Array<[string, string, string[]]>) {
		const before = reads(mock).length;
		const [row] = await run(mock, rows(register, { view, limit: 1 }));
		for (const name of names) assert.equal(typeof row[`${name}_Name`], 'string', name);
		const asked = reads(mock).slice(before);
		assert.deepEqual(
			asked.map(({ params }) => [option(params, '$select'), option(params, '$top')]),
			[[['*', ...names.map((name) => `${name}____Presentation`)].join(), '2']],
		);
	}
});

test('a 1C that knows no names still keeps the limit in version 3', T, async (t) => {
	const mock = await start(t);
	const asked = async (parameters: IDataObject, version: 2 | 3) => {
		const before = reads(mock).length;
		const answer = await run(mock, parameters, { version });
		const tops = reads(mock)
			.slice(before)
			.map(({ params }) => option(params, '$top'));
		return { answer, tops };
	};
	const turnovers = { startPeriod: '2026-01-01', endPeriod: '2026-12-31' };
	const old = {
		resource: 'register',
		operation: 'turnovers',
		register: SALES,
		limit: 1,
		...turnovers,
	};
	// $top gives the rows in another order, so version 2 stays with the first rows of the whole table.
	const { answer, tops } = await asked(old, 2);
	assert.deepEqual(tops, ['2', undefined]);
	assert.ok(!Object.keys(answer[0]).some((name) => name.endsWith('_Name')));
	mock.odata.set({ noNames: true });
	assert.deepEqual((await asked(rows(SALES, { limit: 1 }), 3)).tops, ['2', '2']);
});

test('the empty key is an empty record in every version, not a wrong address', T, async (t) => {
	const mock = await start(t);
	const more = { ...fields({ Комментарий: 'x' }), state: 'posted', printForm: 'СчетНаОплату' };
	for (const operation of ['get', 'update', 'changeState', 'print']) {
		assert.equal(
			await failure(mock, record(operation, ORDERS, { record: EMPTY_GUID, ...more })),
			'Record is empty. Give a key, a number, a code or a name.',
			operation,
		);
	}
	for (const version of [1, 2] as const) {
		for (const operation of ['get', 'post', 'setDeletionMark']) {
			const old = { resource: 'record', operation, entitySet: ORDERS, key: EMPTY_GUID };
			assert.equal(
				await failure(mock, old, { version }),
				'Key is empty. Give the Ref_Key of a record.',
			);
		}
	}
	assert.equal(reads(mock).length, 0);
});

test('version 3 names Publish Objects where something is not published', T, async (t) => {
	const mock = await start(t);
	const missing = 'The entity set Catalog_Нет is not in the 1C metadata. If it exists in 1C,';
	assert.equal(
		await failure(mock, record('getMany', 'Catalog_Нет')),
		`${missing} publish it with System > Publish Objects (needs the 1C extension), or ask your 1C partner.`,
	);
	const old = { resource: 'record', operation: 'getMany', entitySet: 'Catalog_Нет' };
	assert.equal(
		await failure(mock, old, { version: 2 }),
		`${missing} ask your 1C partner to add it to the standard OData interface content.`,
	);
});

test('Check Connection shows its problems first', T, async (t) => {
	const mock = await start(t);
	const check = async (resource: string, version: 2 | 3) => {
		const [answer] = await run(mock, { resource, operation: 'checkConnection' }, { version });
		// The clock stands in it twice.
		return JSON.parse(JSON.stringify(answer).replace(/T\d\d:\d\d:\d\d/g, '')) as IDataObject;
	};
	const answer = await check('system', 3);
	const old = await check('metadata', 2);
	assert.deepEqual(answer, old);
	const [first, ...others] = Object.keys(answer);
	assert.equal(first, 'problems');
	assert.deepEqual(Object.keys(old), [...others, 'problems']);
});

test('contacts and added fields are not written as rows of their tables', T, async (t) => {
	const mock = await start(t);
	const table = (name: string, more: IDataObject = {}) => ({
		...more,
		options: { data: { [name]: [{ PhoneNumber: '069123456' }] }, checkOnly: false },
	});
	const refused =
		'ContactInformation cannot be written as a table: 1C would lose the contacts or added fields that it holds. Use the fields that begin with Contact: and Added:, or in JSON {"contacts": {"Email": "info@example.com"}} and {"added": {"Credit days": 45}}. They need the 1C extension.';
	const same = { sourceId: '7', ...fields({ Description: 'Alfa-Trade SRL' }, ['Description']) };
	const writing = (operation: string, name = 'ContactInformation') =>
		record(operation, CLIENTS, table(name, { record: IDS.alfaTrade, ...same }));
	for (const operation of ['create', 'update', 'createOrUpdate']) {
		assert.equal(await failure(mock, writing(operation)), refused);
	}
	const records = [
		{ object: CLIENTS, record: IDS.alfaTrade, data: { ДополнительныеРеквизиты: [] } },
	];
	assert.match(
		await failure(mock, record('saveTogether', '', { records, options: { checkOnly: false } })),
		/^Record 1: ДополнительныеРеквизиты cannot be written as a table/,
	);
	mock.set({ service: 'missing' });
	for (const operation of ['update', 'createOrUpdate']) {
		assert.match(
			await failure(mock, writing(operation, 'КонтактнаяИнформация')),
			/^КонтактнаяИнформация cannot be written as a table/,
		);
	}
	// Without the extension a new record has no other way. This 1C only lacks the table.
	const create = await failure(mock, writing('create', 'КонтактнаяИнформация'));
	assert.match(create, /КонтактнаяИнформация/);
	assert.doesNotMatch(create, /cannot be written as a table/);
	assert.equal(writes(mock).length + mock.log.filter(({ action }) => action === 'batch').length, 0);
});

test("the test button of n8n's editor finds each tool under the name n8n gives it", () => {
	// n8n adds these two when it makes a tool of the node.
	const description = {
		...oneCV3.description,
		name: 'oneCTool',
		outputs: ['ai_tool'],
	} as INodeTypeDescription;
	const operations = (oneCV3.description.properties as INodeProperties[]).filter(
		({ name }) => name === 'operation',
	);
	let tools = 0;
	for (const { options = [], displayOptions } of operations) {
		const [resource] = displayOptions?.show?.resource as string[];
		for (const one of options) {
			const hidden = 'displayOptions' in one && one.displayOptions?.hide?.['@tool'];
			if (hidden || !('value' in one) || resource === 'file') continue;
			tools++;
			const name = NodeHelpers.makeNodeName(
				{ resource, operation: one.value as string },
				description,
			);
			// n8n puts a number after the name of a second node.
			for (const own of [name, `${name}12`]) {
				assert.equal(own.replace(/ /g, '_'), nodeNameToToolName(own), own);
			}
		}
	}
	assert.equal(tools, 6);
});

test('n8n marks the field of a filter or a sort rule that is empty', () => {
	const { properties } = oneCV3.description;
	const issues = (parameters: IDataObject) => {
		const node = {
			id: '1',
			name: '1C',
			type: 'oneC',
			typeVersion: 3,
			position: [0, 0] as [number, number],
			parameters: {},
		};
		const given = NodeHelpers.getNodeParameters(
			properties,
			parameters as INodeParameters,
			true,
			false,
			node,
			oneCV3.description,
		);
		const found = NodeHelpers.getNodeParametersIssues(
			properties,
			{ ...node, parameters: given ?? {} },
			oneCV3.description,
		);
		return Object.keys(found?.parameters ?? {});
	};
	const field = (value: string) => ({ __rl: true, mode: 'list', value });
	const filled = (name: string) => ({
		filters: { conditions: [{ field: field(name), operator: 'empty' }] },
		sort: { rules: [{ field: field(name), direction: 'asc' }] },
	});
	for (const place of [
		record('getMany', '', { object: field(CLIENTS) }),
		rows('', { register: field(STOCK) }),
	]) {
		assert.deepEqual(issues({ ...place, ...filled('Description') }), []);
		assert.deepEqual(issues({ ...place, ...filled('={{ $json.name }}') }), []);
		assert.deepEqual(issues(place), []);
		assert.deepEqual(issues({ ...place, ...filled('') }), ['field']);
	}
});
