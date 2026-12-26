import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runMetadata } from '../../nodes/OneC/actions/metadata';
import { NOTHING_PUBLISHED, OneCError } from '../../nodes/shared/odata/errors';
import { nowLocal } from '../../nodes/shared/odata/literals';
import { createActionContext } from '../helpers/action-context.cjs';
import type { MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import { EMPTY_MODEL } from '../mock/odata-model.cjs';
import type { MockOData } from '../mock/odata-server.cjs';
import { startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

async function start(t: TestContext): Promise<MockOData> {
	const mock = await startMockOData();
	t.after(() => mock.close());
	return mock;
}

function context(mock: MockOData, parameters: IDataObject) {
	const oneCODataApi = { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' };
	return createActionContext({ parameters, credentials: { oneCODataApi } }).ctx;
}

function failsWith(code: string, message?: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof OneCError, `expected a OneCError, got ${String(error)}`);
		assert.equal(error.code, code);
		if (message) assert.match(error.message, message);
		return true;
	};
}

test('List Objects with no kind chosen lists every published set in model order', T, async (t) => {
	const ctx = context(await start(t), { kinds: [] });
	const output = await runMetadata(ctx, 'listEntitySets');
	const model = await ctx.model();
	assert.deepEqual(
		output.map((item) => item.json.name),
		[...model.entitySets.keys()],
	);
	assert.deepEqual(output.find((item) => item.json.name === 'Document_ЗаказКлиента_Товары')?.json, {
		name: 'Document_ЗаказКлиента_Товары',
		kind: 'document',
		isTabularSection: true,
	});
});

test('List Objects keeps only the chosen kinds', T, async (t) => {
	const ctx = context(await start(t), { kinds: ['catalog', 'chartOfAccounts'] });
	const output = await runMetadata(ctx, 'listEntitySets');
	const names = output.map((item) => item.json.name);
	assert.ok(
		names.includes('Catalog_Номенклатура') && names.includes('ChartOfAccounts_Хозрасчетный'),
	);
	assert.ok(
		output.every((item) => ['catalog', 'chartOfAccounts'].includes(String(item.json.kind))),
	);
});

test('List Objects refuses a kind not in the list before any request', T, async (t) => {
	const mock = await start(t);
	for (const kinds of [['catalog', 'Catalog'], 'catalog', [null]]) {
		await assert.rejects(
			runMetadata(context(mock, { kinds }), 'listEntitySets'),
			failsWith('INVALID_INPUT', /^Choose the kinds from the list\.$/),
		);
	}
	assert.equal(mock.log.length, 0);
});

test(
	'Describe Object returns keys, fields, tabular sections, functions and composite fields',
	T,
	async (t) => {
		const ctx = context(await start(t), { entitySet: 'Document_ЗаказКлиента' });
		const [item, ...rest] = await runMetadata(ctx, 'describeEntitySet');
		assert.deepEqual(rest, []);
		const json = item.json as {
			fields: Array<{ name: string }>;
			tabularSections: Array<{ name: string; fields: Array<{ name: string }> }>;
		} & IDataObject;
		assert.equal(json.name, 'Document_ЗаказКлиента');
		assert.equal(json.kind, 'document');
		assert.deepEqual(json.keys, ['Ref_Key']);
		assert.deepEqual(
			json.fields.find((field) => field.name === 'Number'),
			{
				name: 'Number',
				type: 'Edm.String',
				nullable: true,
			},
		);
		assert.ok(!json.fields.some((field) => field.name === 'Товары'));
		assert.deepEqual(
			json.tabularSections.map((section) => [section.name, section.fields.map((f) => f.name)]),
			[['Товары', ['Ref_Key', 'LineNumber', 'Номенклатура_Key', 'Количество', 'Цена', 'Сумма']]],
		);
		const params = [{ name: 'PostingModeOperational', type: 'Edm.Boolean' }];
		assert.deepEqual(json.functions, [
			{ name: 'Post', sideEffecting: true, params },
			{ name: 'Unpost', sideEffecting: true, params },
		]);
		assert.deepEqual(json.compositeFields, ['ДокументОснование']);
	},
);

test(
	'Describe Object of a register lists the tables on its _RecordType set and no RecordSet table',
	T,
	async (t) => {
		const mock = await start(t);
		const describe = async (entitySet: string) => {
			const [item] = await runMetadata(context(mock, { entitySet }), 'describeEntitySet');
			const json = item.json as { functions: Array<{ name: string }>; tabularSections: unknown[] };
			return { functions: json.functions.map((fn) => fn.name), tables: json.tabularSections };
		};
		assert.deepEqual(await describe('InformationRegister_ЦеныНоменклатуры'), {
			functions: ['SliceLast', 'SliceFirst'],
			tables: [],
		});
		assert.deepEqual(await describe('AccumulationRegister_ТоварыНаСкладах'), {
			functions: ['Balance', 'Turnovers', 'BalanceAndTurnovers'],
			tables: [],
		});
	},
);

test('Describe Object of a set 1C does not publish is NAME_NOT_FOUND', T, async (t) => {
	const ctx = context(await start(t), { entitySet: 'Catalog_Нет' });
	await assert.rejects(
		runMetadata(ctx, 'describeEntitySet'),
		failsWith('NAME_NOT_FOUND', /^The entity set Catalog_Нет is not in the 1C metadata\./),
	);
});

test('Describe Object refuses a malformed name before any request', T, async (t) => {
	const mock = await start(t);
	await assert.rejects(
		runMetadata(context(mock, { entitySet: "Catalog_X'or'1" }), 'describeEntitySet'),
		failsWith('INVALID_INPUT', /is not a valid 1C name/),
	);
	assert.equal(mock.log.length, 0);
});

test('an unknown metadata operation is refused', T, async (t) => {
	const ctx = context(await start(t), {});
	await assert.rejects(runMetadata(ctx, 'drop'), failsWith('INVALID_INPUT'));
});

/** What version 1.2.0 of the extension answers where all is well. */
const INFO = {
	api: 1,
	version: '1.2.0',
	safeMode: false,
	userInList: true,
	objects: { published: 26, readable: 26, writable: 20 },
	compatibilityMode: 'Версия8_3_24',
	distributed: { extensionsInExchange: true, usedInDistributed: true },
	capabilities: {
		query: { available: true },
		batch: { available: true },
		reports: { available: false, reason: 'This 1C configuration has no reports.' },
		events: { available: true },
		pdf: { available: true },
	},
};

async function startExtension(t: TestContext): Promise<MockExtension> {
	const mock = await startMockExtension();
	t.after(() => mock.close());
	return mock;
}

async function check(mock: MockExtension, info?: IDataObject, credential: IDataObject = {}) {
	const body = { time: nowLocal('Europe/Chisinau'), ...INFO, ...info };
	if (info) mock.set({ failNext: { status: 200, body } });
	const oneCODataApi = {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		access: 'readWrite',
		timeZone: 'Europe/Chisinau',
		...credential,
	};
	const { ctx } = createActionContext({ credentials: { oneCODataApi }, timezone: 'UTC' });
	const [{ json }] = await runMetadata(ctx, 'checkConnection');
	return json as IDataObject & { problems: string[]; extension: IDataObject };
}

test('Check Connection has no problems where all is well, and gives the versions', T, async (t) => {
	const json = await check(await startExtension(t), {});
	assert.deepEqual(json.problems, []);
	const file = join(__dirname, '../../../package.json');
	const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version: string };
	assert.equal(json.nodeVersion, version);
	assert.deepEqual(json.extension.objects, INFO.objects);
	assert.equal(json.extension.version, '1.2.0');
	assert.equal(json.connection, 'direct');
});

test('Check Connection says each problem and what to do about it in one sentence', T, async (t) => {
	const mock = await startExtension(t);
	const none = { published: 26, readable: 0, writable: 0 };
	const safe = 'The extension runs in safe mode. An administrator can clear Safe mode.';
	const cases: Array<[IDataObject, RegExp, IDataObject?]> = [
		[{ version: '1.0.0' }, /version 1\.0\.0, and this node was built for 1\.2\.0\. Update/],
		[{ objects: none }, /may read none of the published objects/],
		[{ objects: { ...none, readable: 26 } }, /allows changes, but the 1C user may change none/],
		[{ userInList: false }, /not in the list Users.*Create the user there, not in Designer/],
		[
			{ distributed: { extensionsInExchange: true, usedInDistributed: false } },
			/distributed base.*"Use in distributed infobase" is ticked/,
		],
		// What 1C does not tell a limited user in Safe mode is no reason to say nothing.
		[
			{ distributed: { extensionsInExchange: true, usedInDistributed: null } },
			/distributed base.*"Use in distributed infobase" is ticked/,
		],
		[
			{ capabilities: { batch: { available: true, reason: safe } } },
			/^Save Several Together: The extension runs/,
		],
		[{ capabilities: { printForms: { available: true, reason: safe } } }, /^Print forms: The/],
		[
			{ capabilities: { events: { available: false, reason: safe } } },
			/^The trigger by events: The extension/,
		],
		[
			{ time: nowLocal('America/New_York') },
			/^The clock of 1C shows .* in the time zone Europe\/Chisinau.*Correct 1C Time Zone/,
		],
		// Without a zone in the credential the node takes that of the workflow.
		[{}, /in the time zone UTC.*Fill in 1C Time Zone in the credential/, { timeZone: '' }],
	];
	for (const [info, message, credential] of cases) {
		const { problems } = await check(mock, info, credential);
		assert.equal(problems.length, 1, JSON.stringify(problems));
		assert.match(problems[0], message);
	}
	// A list of a user who may only read is no fault, and a small difference of the clocks neither.
	const readOnly = { objects: { ...none, readable: 1 } };
	assert.deepEqual((await check(mock, readOnly, { access: 'read' })).problems, []);
	const slow = nowLocal('Europe/Chisinau', new Date(Date.now() - 4 * 60_000));
	assert.deepEqual((await check(mock, { time: slow })).problems, []);
	// The extension cannot tell these to a user without full rights in Safe mode.
	assert.deepEqual((await check(mock, { objects: null, userInList: null })).problems, []);
});

test("Check Connection gives 1C's own reason when the extension does not answer", T, async (t) => {
	const mock = await startExtension(t);
	const said = 'Начало сеанса с информационной базой запрещено. Base is being updated until 23:00';
	mock.set({ failNext: { status: 500, body: said } });
	const { extension, problems } = await check(mock);
	assert.match(String(extension.reason), /^1C is closed for other users right now.*until 23:00$/);
	assert.deepEqual(problems, [
		`Queries, reports, print forms, files and events do not work. ${String(extension.reason)}`,
	]);
});

test('Check Connection reads what 1C publishes now, not what it published before', T, async (t) => {
	const mock = await startExtension(t);
	mock.odata.set({ failNext: { status: 200, body: edmx(EMPTY_MODEL) } });
	const before = await check(mock, {});
	assert.deepEqual([before.publishedObjects, before.problems], [{}, [NOTHING_PUBLISHED]]);
	const reads = () => mock.odata.log.filter((entry) => entry.path.endsWith('/$metadata')).length;
	assert.deepEqual((await check(mock, {})).problems, []);
	const after = await check(mock, {});
	assert.ok(Number((after.publishedObjects as IDataObject).catalog) > 0);
	assert.equal(reads(), 3);
});

test('Check Connection says what works when OData or the extension alone answers', T, async (t) => {
	const mock = await startExtension(t);
	const off = { status: 401, body: '' };
	mock.odata.set({ failNext: off });
	const { problems, publishedObjects, extension } = await check(mock, {});
	assert.deepEqual([publishedObjects, extension.installed], [{}, true]);
	assert.deepEqual(problems, [
		'Records, registers and products do not work. 1C rejected the user name or password.',
	]);
	// Where neither answers, the error of OData is the one to report.
	mock.odata.set({ failNext: off });
	mock.set({ failNext: { status: 404 } });
	await assert.rejects(check(mock), failsWith('AUTH_FAILED'));
});
