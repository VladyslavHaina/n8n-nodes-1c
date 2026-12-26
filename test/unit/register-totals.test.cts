import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runProduct } from '../../nodes/OneC/actions/product';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExecuteContextOptions } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2, oneCV3 } from '../helpers/one-c.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import { MODEL } from '../mock/odata-model.cjs';
import type { MockOData, MockSettings, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const RATES = 'InformationRegister_КурсыВалют';

type Call = Omit<ExecuteContextOptions, 'parameters' | 'credentials'> & { style?: string };

const credentials = (mock: MockOData, style = 'query') => ({
	oneCODataApi: {
		baseUrl: `${mock.url}${TRADE_BASE}`,
		username: 'n8n',
		password: 'secret',
		virtualTableParameters: style,
	},
});

async function start(t: TestContext, settings: MockSettings = {}): Promise<MockOData> {
	const mock = await startMockOData(settings);
	t.after(() => mock.close());
	return mock;
}

async function run(mock: MockOData, parameters: IDataObject, { style, ...call }: Call = {}) {
	const { typeVersion = 3 } = call;
	const fn = createExecuteContext({
		...call,
		typeVersion,
		parameters: { resource: 'register', ...parameters },
		credentials: credentials(mock, style),
	});
	const [items] = await (typeVersion === 3 ? oneCV3 : oneCV2).execute.call(fn);
	return items.map(({ json }) => json);
}

const rows = (register: string, view: string, more: IDataObject = {}): IDataObject => ({
	operation: 'getRows',
	register,
	view,
	...more,
});
const filters = (...given: Array<[string, string, unknown]>): IDataObject => ({
	filters: { conditions: given.map(([field, operator, value]) => ({ field, operator, value })) },
});
const sort = (field: string, direction = 'desc'): IDataObject => ({
	sort: { rules: [{ field, direction }] },
});
const old = (operation: string, register: string, more: IDataObject = {}): IDataObject => ({
	operation,
	register,
	...more,
});
const reads = (mock: MockOData): RequestLog[] =>
	mock.log.filter(({ path }) => !path.endsWith('$metadata'));
const option = ({ params }: RequestLog, name: string) => params.find(([key]) => key === name)?.[1];
const last = (mock: MockOData) => reads(mock).slice(-1)[0];

/** Runs the node and gives the rows as text, a line for each. */
async function lines(mock: MockOData, parameters: IDataObject, names: string[], call?: Call) {
	const found = await run(mock, parameters, call);
	return found.map((row) => names.map((name) => String(row[name])).join(' ')).sort();
}

test('the latest values never hold an older row that meets the filter', T, async (t) => {
	const mock = await start(t);
	// The rate of the dollar was 17.8 until 20 November, and is 17.95 since then.
	const cheap: Array<[string, string, unknown]> = [['Курс', 'lt', 17.9]];
	assert.deepEqual(await run(mock, rows(RATES, 'sliceLast', filters(...cheap))), []);
	assert.equal(option(last(mock), 'Condition'), undefined);
	assert.equal(option(last(mock), '$filter'), '(Курс lt 17.9)');
	const dollar = filters(['Валюта', 'eq', 'USD'], ['Курс', 'lt', 18]);
	assert.deepEqual(await lines(mock, rows(RATES, 'sliceLast', dollar), ['Валюта_Name', 'Курс']), [
		'USD 17.95',
	]);
	assert.equal(option(last(mock), 'Condition'), `(Валюта_Key eq guid'${IDS.usd}')`);
	assert.equal(option(last(mock), '$filter'), '(Курс lt 18)');
	// Nor do the earliest ones hold a later row.
	const later = filters(['Period', 'ge', '2026-11-10']);
	assert.deepEqual(await run(mock, rows(RATES, 'sliceFirst', later)), []);
	for (const typeVersion of [1, 2]) {
		const conditions = { conditions: [{ field: 'Курс', operator: 'lt', value: 17.9 }] };
		assert.deepEqual(
			await run(mock, old('sliceLast', RATES, { conditions }), { typeVersion }),
			[],
			String(typeVersion),
		);
	}
});

test('a filter on the latest values goes together with a sort and a limit', T, async (t) => {
	const mock = await start(t);
	const cheap = rows(PRICES, 'sliceLast', {
		...filters(['ВидЦены', 'eq', IDS.priceRetail], ['Цена', 'lt', 3200]),
		...sort('Цена'),
		limit: 2,
	});
	const found = await run(mock, cheap);
	// Samsung cost 3,199 before.
	assert.deepEqual(
		found.map(({ Цена }) => Цена),
		[2999, 2499],
	);
	assert.equal(option(last(mock), '$top'), '3');
	assert.equal(option(last(mock), 'Condition'), `(ВидЦены_Key eq guid'${IDS.priceRetail}')`);
});

test('a text of the latest values is compared in any style of the credential', T, async (t) => {
	for (const style of ['path', 'pathDoubled'] as const) {
		const mock = await start(t, { conditionStyle: style });
		const kind = 'StandardODATA.Document_УстановкаЦенНоменклатуры';
		const conditions = {
			conditions: [
				{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.bosch },
				{ field: 'Recorder_Type', operator: 'eq', value: kind },
			],
		};
		const [row] = await run(mock, old('sliceLast', PRICES, { conditions }), {
			typeVersion: 2,
			style,
		});
		assert.equal(row.Цена, 7499, style);
		assert.match(last(mock).path, /Condition=/);
	}
});

test('a price type that is no dimension is looked for among the latest prices', T, async (t) => {
	const mock = await start(t);
	const field = (name: string, type: string) => ({ name, type, nullable: false });
	const type = {
		name: 'InformationRegister_Цены',
		keys: ['Period', 'Номенклатура_Key'],
		properties: [
			field('Period', 'Edm.DateTime'),
			field('Номенклатура_Key', 'Edm.Guid'),
			field('Валюта_Key', 'Edm.Guid'),
			field('Цена', 'Edm.Double'),
		],
		openType: false,
		complex: false,
	};
	const slice = MODEL.functions.find(({ name }) => name === 'SliceLast');
	assert.ok(slice);
	const { ctx } = createActionContext({
		parameters: {
			resource: 'product',
			operation: 'checkAvailability',
			searchText: 'Samsung',
			stockSource: 'none',
			priceRegister: type.name,
			priceTypeDimension: 'Валюта',
			priceType: IDS.eur,
		},
		credentials: credentials(mock),
	});
	const body = edmx({
		...MODEL,
		types: new Map([...MODEL.types, [type.name, type]]),
		sets: new Map([...MODEL.sets, [type.name, { name: type.name, kind: 'records' }]]),
		functions: [...MODEL.functions, { ...slice, binding: type.name, returnType: type.name }],
	});
	mock.set({ failNext: { status: 200, body, headers: { 'Content-Type': 'application/xml' } } });
	await ctx.model();
	await assert.rejects(runProduct(ctx, 'checkAvailability'));
	const asked = last(mock);
	assert.match(asked.path, /SliceLast$/);
	assert.equal(option(asked, 'Condition'), `((Номенклатура_Key eq guid'${IDS.samsung}'))`);
	assert.equal(option(asked, '$filter'), `((Валюта_Key eq guid'${IDS.eur}'))`);
});
