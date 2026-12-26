import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { resourceMapping } from '../../nodes/OneC/v3/lists';
import { createExecuteContext, createLoadOptionsContext } from '../helpers/fake-context.cjs';
import { oneCV3 } from '../helpers/one-c.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import type { MockProperty } from '../mock/odata-model.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import { TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 20_000 };
const CLIENTS = 'Catalog_Контрагенты';
const FLAGS = 'InformationRegister_Признаки';

const field = (name: string, type = 'Edm.String'): MockProperty => ({ name, type, nullable: true });

// Neither is in the simulator.
MODEL.types.get(CLIENTS)?.properties.push(field('Срочно', 'Edm.Boolean'));
const flags = [field('Объект'), field('Главный', 'Edm.Boolean')];
MODEL.types.set(FLAGS, {
	name: FLAGS,
	keys: flags.map(({ name }) => name),
	properties: [...flags, field('Проверен', 'Edm.Boolean'), field('Текст')],
	openType: false,
	complex: false,
});
MODEL.sets.set(FLAGS, { name: FLAGS, kind: 'records', register: FLAGS });
MODEL.registers.set(FLAGS, {
	set: FLAGS,
	kind: 'information',
	records: FLAGS,
	dimensions: flags.map(({ name }) => name),
	resources: ['Проверен', 'Текст'],
});

test('a yes/no field opens only by hand, also after a list that failed', T, async (t) => {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false });
	t.after(() => mock.close());
	const login = { username: 'n8n', password: 'secret', access: 'readWrite' };
	const credentials = { oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, ...login } };
	const fields = async (
		method: 'getRecordColumns' | 'getRowColumns' | 'getRowKeys',
		more: IDataObject,
	) => {
		const fn = createLoadOptionsContext({
			typeVersion: 3,
			rawParameters: more,
			credentials,
		});
		return new Map((await resourceMapping[method].call(fn)).fields.map((one) => [one.id, one]));
	};
	for (const operation of ['create', 'createOrUpdate', 'update']) {
		for (const value of [undefined, null]) {
			const columns = { mappingMode: 'defineBelow', value, schema: [] };
			const own = (await fields('getRecordColumns', { object: CLIENTS, operation, columns })).get(
				'Срочно',
			);
			assert.deepEqual([own?.type, own?.removed, own?.defaultValue], ['boolean', true, undefined]);
		}
		// n8n then has values without a schema, opens every field and saves the default value of each.
		const columns = { mappingMode: 'defineBelow', value: {}, schema: [] };
		const all = await fields('getRecordColumns', { object: CLIENTS, operation, columns });
		assert.equal(all.get('Срочно')?.defaultValue, null);
		assert.equal('defaultValue' in (all.get('Description') ?? {}), false);
	}
	const row = await fields('getRowColumns', { register: FLAGS });
	const { type, removed, required, options } = row.get('Главный') ?? {};
	assert.deepEqual([row.get('Проверен')?.removed, row.get('Текст')?.removed], [true, false]);
	// A key has to be there, and a choice can stand open without a value.
	assert.deepEqual([type, removed, required], ['options', false, true]);
	assert.deepEqual(options, [
		{ name: 'Yes', value: true },
		{ name: 'No', value: false },
	]);
	assert.equal((await fields('getRowKeys', { register: FLAGS })).get('Главный')?.type, 'options');
	const value = { Объект: 'a', Главный: false, Текст: 'x' };
	const save = {
		resource: 'register',
		operation: 'saveRow',
		register: FLAGS,
		rowColumns: { value },
	};
	const [[{ json }]] = await oneCV3.execute.call(
		createExecuteContext({ typeVersion: 3, parameters: save, credentials }),
	);
	assert.deepEqual([json.Главный, json.Текст], [false, 'x']);
});
