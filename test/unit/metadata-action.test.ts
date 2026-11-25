import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runMetadata } from '../../nodes/OneC/actions/metadata';
import { OneCError } from '../../nodes/shared/odata/errors';
import { createActionContext } from '../helpers/action-context';
import type { MockOData } from '../mock/odata-server';
import { startMockOData, TRADE_BASE } from '../mock/odata-server';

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
