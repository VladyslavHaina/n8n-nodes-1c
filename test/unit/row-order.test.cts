import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { createExecuteContext, createPollContext } from '../helpers/fake-context.cjs';
import { oneCTriggerV1, oneCTriggerV2, oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 30_000 };
const ORDERS = 'Document_ЗаказКлиента';
const ITEMS = [IDS.samsung, IDS.bosch, IDS.tshirt];

/** A 1C server that gives the rows of an order as 10, 2, 1, with the numbers as numbers or as text. */
async function start(t: TestContext, asText: boolean) {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const order = mock.state.rows.get(ORDERS)?.find(({ Ref_Key }) => Ref_Key === IDS.orderPosted);
	assert.ok(order);
	const [row] = order.Товары as IDataObject[];
	const numbers = [10, 2, 1];
	order.Товары = numbers.map((n) => ({
		...row,
		LineNumber: asText ? String(n) : n,
		Количество: n,
		Номенклатура_Key: ITEMS[numbers.length - 1 - numbers.indexOf(n)],
	}));
	const credentials = {
		oneCODataApi: { baseUrl: `${mock.url}${TRADE_BASE}`, username: 'n8n', password: 'secret' },
	};
	return { mock, credentials };
}

const quantities = ({ Товары }: IDataObject) =>
	(Товары as IDataObject[]).map((row) => row.Количество);

test('the rows of a table come in the order of the document', T, async (t) => {
	for (const asText of [false, true]) {
		const { credentials } = await start(t, asText);
		const read = async (typeVersion: number, parameters: IDataObject) => {
			const values = { resource: 'record', ...parameters };
			const fn = createExecuteContext({ credentials, typeVersion, parameters: values });
			const [items] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
			const found = items.find(({ json }) => json.Ref_Key === IDS.orderPosted);
			return quantities((found as { json: IDataObject }).json);
		};
		const many = { operation: 'getMany', returnAll: true };
		for (const typeVersion of [1, 2]) {
			const tables = { tabularSections: ['Товары'] };
			const own = { entitySet: ORDERS, key: IDS.orderPosted, ...tables, options: tables };
			assert.deepEqual(await read(typeVersion, { ...own, ...many }), [1, 2, 10]);
			assert.deepEqual(await read(typeVersion, { ...own, operation: 'get' }), [1, 2, 10]);
		}
		const object = { object: ORDERS, record: IDS.orderPosted };
		assert.deepEqual(await read(3, { ...object, ...many, options: { tables: ['*'] } }), [1, 2, 10]);
		assert.deepEqual(await read(3, { ...object, operation: 'get' }), [1, 2, 10]);

		const sample = async (typeVersion: number, parameters: IDataObject) => {
			const fn = createPollContext({ credentials, typeVersion, parameters, mode: 'manual' });
			const items = await (typeVersion === 2 ? oneCTriggerV2 : oneCTriggerV1).poll.call(fn);
			const found = items?.[0].find(({ json }) => json.Ref_Key === IDS.orderPosted);
			return quantities((found as { json: IDataObject }).json);
		};
		const compare = { watch: 'compare', compareSet: ORDERS, compareEvents: ['new'] };
		assert.deepEqual(await sample(1, compare), [1, 2, 10]);
		const dates = { watch: 'dates', documentType: ORDERS, fields: ['Number', 'Товары'] };
		assert.deepEqual(await sample(1, dates), [1, 2, 10]);
		const watch = { objects: [ORDERS], events: ['created'], options: { watch: 'compare' } };
		assert.deepEqual(await sample(2, watch), [1, 2, 10]);
	}
});
