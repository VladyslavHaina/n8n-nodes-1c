import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import type { ExtensionSettings, MockExtension } from '../mock/extension-server.cjs';
import { startMockExtension } from '../mock/extension-server.cjs';
import { TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 60_000 };
const RATES = 'InformationRegister_КурсыВалют';
const NO_CLOCK =
	'The time zone could not be checked: make one test document and look at its time in 1C.';

async function start(t: TestContext, settings: ExtensionSettings = {}): Promise<MockExtension> {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	return mock;
}

async function run(
	mock: MockExtension,
	parameters: IDataObject,
	typeVersion = 3,
	nodeType: 'oneC' | 'oneCTool' = 'oneC',
): Promise<IDataObject[]> {
	const baseUrl = `${mock.url}${TRADE_BASE}`;
	const login = { baseUrl, username: 'n8n', password: 'secret', access: 'readWrite' };
	const credentials = { oneCODataApi: { ...login, timeZone: 'Europe/Chisinau' } };
	const fn = createExecuteContext({ nodeType, parameters, typeVersion, credentials });
	const [items] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return items.map(({ json }) => json);
}

const report = (field: string, operator: string): IDataObject => ({
	resource: 'report',
	operation: 'run',
	report: 'ОстаткиТоваров',
	filters: { conditions: [{ field, operator }] },
});
const lastBody = (mock: MockExtension) => {
	const { body } = mock.log.filter(({ action }) => action === 'report').slice(-1)[0];
	return JSON.parse(body.toString('utf8')) as IDataObject;
};

test(
	'Is Empty in a report is a comparison of its own, so 1C counts a missing value',
	T,
	async (t) => {
		const mock = await start(t, { table: { columns: ['N'], rows: [[1]] } });
		for (const nodeType of ['oneC', 'oneCTool'] as const) {
			for (const operator of ['empty', 'notEmpty']) {
				await run(mock, report('Склад', operator), 3, nodeType);
				assert.deepEqual(lastBody(mock).filters, [{ field: 'Склад', operator, value: '' }]);
			}
		}
		// A setting of the report has no comparisons: Is Empty gives it the empty value, as before.
		await run(mock, report('Валюта', 'empty'));
		const { parameters, filters } = lastBody(mock);
		assert.deepEqual([parameters, filters], [[{ name: 'Валюта', value: '' }], []]);
		await assert.rejects(run(mock, report('Валюта', 'notEmpty')), /is a setting of the report/);
	},
);

test('an extension that does not know Is Empty in reports is named', T, async (t) => {
	const mock = await start(t, { version: '1.1.0', table: { columns: ['N'], rows: [[1]] } });
	await assert.rejects(
		run(mock, report('Склад', 'empty')),
		/^\w*Error: This needs version 1\.2\.0/,
	);
	assert.deepEqual(await run(mock, report('Валюта', 'empty')), [{ N: 1 }]);
});

test('a number that JavaScript cannot hold stays the text that 1C sends', T, async (t) => {
	const rows = [['123456789012345679', '12345678901234567891.12345', 1763.5714285714287]];
	const mock = await start(t, { table: { columns: ['Order', 'Sum', 'Average'], rows } });
	const [Order, Sum, Average] = rows[0];
	const queryText = 'ВЫБРАТЬ 1';
	for (const [version, resource, operation] of [
		[2, 'query', 'run'],
		[3, 'system', 'runQuery'],
	] as const) {
		const answer = await run(mock, { resource, operation, queryText }, version);
		assert.deepEqual(answer, [{ Order, Sum, Average }]);
	}
});

test('a new register row of Save Several Together warns of numbers that stay 0', T, async (t) => {
	const mock = await start(t);
	const rate = { Period: '2026-12-26', Валюта: 'EUR', Курс: 19.5 };
	const save = async (checkOnly: boolean, ...rows: IDataObject[]) => {
		const records = rows.map((data) => ({ object: RATES, data }));
		const options = { checkOnly };
		return await run(mock, { resource: 'record', operation: 'saveTogether', records, options });
	};
	const saved = { type: RATES, result: 'saved', saved: true };
	const holds = (verb: string) => [
		`This row is new, and 1C ${verb} 0 in Кратность: no value was given.`,
	];
	assert.deepEqual(await save(false, rate, { ...rate, Кратность: 0 }), [
		{ ...saved, _warnings: holds('now holds') },
		saved,
	]);
	assert.deepEqual(await save(true, rate), [
		{ ...saved, saved: false, _warnings: holds('would hold') },
	]);
});

test(
	'Check Connection without the extension says that the time zone is not checked',
	T,
	async (t) => {
		const mock = await start(t, { service: 'missing' });
		const what = 'Queries, reports, print forms, files and events do not work.';
		const operation = 'checkConnection';
		const [{ problems }] = await run(mock, { resource: 'system', operation });
		assert.equal((problems as string[]).length, 1);
		assert.ok(
			String(problems).startsWith(`${what} ${NO_CLOCK} This needs the Polidataverse extension`),
		);
		const [old] = await run(mock, { resource: 'metadata', operation }, 2);
		assert.ok(String(old.problems).startsWith(`${what} This needs the Polidataverse extension`));
		// With the extension the clock is compared, and nothing is said when it is right.
		const [fine] = await run(await start(t), { resource: 'system', operation });
		assert.ok(!String(fine.problems).includes(NO_CLOCK));
	},
);
