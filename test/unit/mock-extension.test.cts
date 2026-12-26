import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { CREDIT_DAYS } from '../mock/extension-describe.cjs';
import type { ExtensionSettings } from '../mock/extension-server.cjs';
import { ADDED_REPORT, COMMAND, SERVICE, startMockExtension } from '../mock/extension-server.cjs';
import { IDS } from '../mock/odata-server.cjs';

const ORDER = 'Document_ЗаказКлиента';
const CLIENT = 'Catalog_Контрагенты';
type Json = Record<string, never>;

async function start(t: TestContext, settings: ExtensionSettings = {}) {
	const mock = await startMockExtension({ version: '1.2.0', safeMode: false, ...settings });
	t.after(() => mock.close());
	const call = async (action: string, body?: object) => {
		const response = await fetch(`${mock.url}${SERVICE}${action}`, {
			method: body ? 'POST' : 'GET',
			headers: { Authorization: `Basic ${Buffer.from('n8n:secret').toString('base64')}` },
			body: body && JSON.stringify(body),
		});
		return [response.status, (await response.json()) as Json] as const;
	};
	const batch = async (...items: object[]) => await call('batch', { items });
	return { mock, call, batch };
}

test('describe, publish, commands and the event log answer from version 1.2.0 on', async (t) => {
	const { mock, call } = await start(t);
	const [, { objects }] = await call('describe');
	assert.deepEqual(
		(objects as Json[]).find(({ name }) => name === CLIENT),
		{
			name: CLIENT,
			title: 'Контрагенты',
			create: true,
			update: true,
		},
	);
	const [, order] = await call(`describe?name=${ORDER}`);
	assert.deepEqual([order.post, order.search], [true, ['Number']]);
	assert.deepEqual(
		(order.fields as Json[]).find(({ name }) => name === 'Контрагент'),
		{
			name: 'Контрагент',
			title: 'Клиент',
			types: [CLIENT],
			required: true,
			hint: 'Кто заказал',
		},
	);
	assert.equal((await call('describe?name=Catalog_Нет'))[0], 404);
	// 1C reads a + in an address as a plus, not as a space.
	const [, { error: unknown }] = await call('describe?name=a+b%20c');
	assert.match((unknown as Json).message, /^1C has no object a\+b c that/);

	const asked = { objects: ['Document_СчетНаОплатуПокупателю'] };
	const [, preview] = await call('publish', { ...asked, dryRun: true });
	assert.deepEqual(
		[preview.saved, (preview.added as Json[]).length, mock.published.size],
		[false, 2, 0],
	);
	assert.equal((await call('publish', { ...asked, dryRun: false }))[1].saved, true);
	assert.equal(mock.published.size, 2);
	mock.set({ notAdmin: true });
	assert.equal((await call('publish', asked))[0], 403);

	assert.equal(((await call('commands'))[1].commands as Json[])[0].id, COMMAND);
	const records = [{ type: CLIENT, id: 'Alfa-Trade SRL' }];
	assert.deepEqual(await call('command', { id: COMMAND, records }), [
		200,
		{ result: { Sent: 1 }, messages: [] },
	]);
	assert.equal(((await call('eventlog?errors=1'))[1].entries as Json[]).length, 1);

	mock.set({ version: '1.1.0' });
	for (const action of ['describe', 'commands', 'eventlog', 'result?job=x']) {
		const [status, { error }] = await call(action);
		assert.deepEqual([status, (error as Json).code], [404, 'unknown_action'], action);
	}
});

test('batch fills from another record, takes added fields and register rows, and keeps its limits', async (t) => {
	const { mock, batch } = await start(t);
	const id = '0a0b0c0d-0000-11e6-80c4-00155d0a0b77';
	const create = { type: ORDER, mode: 'create', id };
	const from = (type: string, key: string) => ({ ...create, basedOn: { type, id: key } });
	const [, made] = await batch(from(ORDER, IDS.orderPosted));
	assert.equal((made.items as Json[])[0].Posted, false);
	const codes = async (...items: object[]) => {
		const [status, { error }] = await batch(...items);
		return [status, (error as Json).code];
	};
	const other = { ...create, id: '0a0b0c0d-0000-11e6-80c4-00155d0a0b78' };
	assert.deepEqual(await codes({ ...other, basedOn: { type: CLIENT, id: IDS.alfaTrade } }), [
		422,
		'refused',
	]);
	assert.deepEqual(
		await codes({ ...other, basedOn: { type: 'Catalog_Склады', id: IDS.warehouseCentral } }),
		[400, 'bad_request'],
	);
	const client = { type: CLIENT, mode: 'update', id: IDS.alfaTrade };
	assert.equal((await batch({ ...client, added: { [CREDIT_DAYS]: 45 } }))[0], 200);
	assert.deepEqual(await codes({ ...client, added: { nothing: 1 } }), [400, 'bad_value']);
	const barcode = { type: 'InformationRegister_Штрихкоды', mode: 'save', data: { Штрихкод: '48' } };
	assert.deepEqual((await batch(barcode))[1].items, [{ type: barcode.type, result: 'saved' }]);
	assert.deepEqual(await codes({ ...barcode, type: 'AccumulationRegister_Продажи' }), [
		400,
		'bad_request',
	]);
	const before = mock.saved.size;
	assert.deepEqual(await codes(...Array(201).fill(barcode)), [400, 'bad_request']);
	assert.equal(mock.saved.size, before);
});

test('a report comes from a job when the node asks for one, and a record by its name', async (t) => {
	const { call } = await start(t, { jobAnswers: 1, table: { columns: ['A'], rows: [[1]] } });
	assert.ok(
		((await call('reports'))[1].reports as Json[]).some(({ name }) => name === ADDED_REPORT),
	);
	const report = { name: 'СписокСкладов', format: 'rows', parameters: [], filters: [], limit: 5 };
	const [status, { job }] = await call('report?wait=1', report);
	assert.equal(status, 202);
	assert.equal((await call(`result?job=${job}`))[0], 202);
	assert.deepEqual((await call(`result?job=${job}`))[1].rows, [[1]]);
	assert.deepEqual((await call(`result?job=${job}&cancel=1`))[1], { cancelled: true });
	assert.equal((await call(`result?job=${job}`))[0], 404);
	assert.equal((await call('report', report))[0], 200);

	const files = `files?type=${ORDER}&id=`;
	assert.equal(((await call(`${files}ЗК00-000002`))[1].files as Json[]).length, 1);
	assert.equal((await call(`${files}7`))[0], 404);
	assert.equal(((await call(`printforms?type=${ORDER}`))[1].languages as Json[]).length, 2);
});
