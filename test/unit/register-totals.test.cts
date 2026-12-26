import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { runProduct } from '../../nodes/OneC/actions/product';
import { totalsGroups, virtualTable } from '../../nodes/OneC/actions/register';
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
const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const SALES = 'AccumulationRegister_Продажи';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const GOODS = IDS.accounts['216'];
const SHIPPED = IDS.accounts['2171'];
const CUSTOMERS = IDS.accounts['221'];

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
	const dear = filters(['Курс', 'gt', 17.9], ['Валюта', 'eq', 'USD']);
	assert.deepEqual(await run(mock, rows(RATES, 'sliceFirst', dear)), []);
	for (const typeVersion of [1, 2]) {
		const conditions = { conditions: [{ field: 'Курс', operator: 'lt', value: 17.9 }] };
		assert.deepEqual(
			await run(mock, old('sliceLast', RATES, { conditions }), { typeVersion }),
			[],
			String(typeVersion),
		);
	}
});

test('a condition on the date says of which day the latest and first values are', T, async (t) => {
	const mock = await start(t);
	const until: [string, string, unknown] = ['Period', 'le', '2026-11-15'];
	const since: [string, string, unknown] = ['Period', 'ge', '2026-11-15'];
	const cheap: [string, string, unknown] = ['Курс', 'lt', 18];
	const names = ['Валюта_Name', 'Курс'];
	const read = async (view: string, more: IDataObject) =>
		await lines(mock, rows(RATES, view, more), names);
	assert.deepEqual(await read('sliceLast', filters(until)), ['EUR 19.35', 'USD 17.8']);
	assert.deepEqual(await read('sliceFirst', filters(since)), ['EUR 19.4', 'USD 17.95']);
	assert.deepEqual(await read('sliceLast', filters(until, cheap)), ['USD 17.8']);
	assert.equal(option(last(mock), 'Condition'), "(Period le datetime'2026-11-15T23:59:59')");
	assert.equal(option(last(mock), '$filter'), '(Курс lt 18)');
	for (const typeVersion of [1, 2]) {
		for (const [view, [field, operator, value], count] of [
			['sliceLast', until, 17.8],
			['sliceFirst', since, 17.95],
		] as const) {
			const conditions = { conditions: [{ field, operator, value }] };
			const found = await run(mock, old(view, RATES, { conditions }), { typeVersion });
			assert.deepEqual(found.map(({ Курс }) => Курс).sort()[0], count, `${view} ${typeVersion}`);
			assert.equal(found.length, 2);
		}
	}
});

test('Any Filter of the latest values is right or refused', T, async (t) => {
	const mock = await start(t);
	const any = { options: { combine: 'or' } };
	const names = ['Валюта_Name', 'Курс'];
	const dollar: [string, string, unknown] = ['Валюта', 'eq', 'USD'];
	const dear: [string, string, unknown] = ['Курс', 'gt', 19];
	const either = rows(RATES, 'sliceLast', { ...filters(dollar, dear), ...any });
	assert.deepEqual(await lines(mock, either, names), ['EUR 19.4', 'USD 17.95']);
	assert.equal(option(last(mock), 'Condition'), undefined);
	const early: [string, string, unknown] = ['Period', 'le', '2026-11-15'];
	const before = rows(RATES, 'sliceLast', { ...filters(dollar, early), ...any });
	assert.deepEqual(await lines(mock, before, names), ['EUR 19.35', 'USD 17.95']);
	const count = reads(mock).length;
	const mixed = rows(RATES, 'sliceLast', { ...filters(early, dear), ...any });
	await assert.rejects(run(mock, mixed), /Any Filter cannot be used with these filters/);
	assert.equal(reads(mock).length, count);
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

test('a condition on a total stops before 1C is asked', T, async (t) => {
	const mock = await start(t);
	const refused = (name: string) => ({
		message: `${name} is a total and cannot be filtered in 1C. Read the rows and put a Filter node after this one.`,
	});
	const count = () => reads(mock).length;
	const debts = rows(LEDGER, 'balance', filters(['СуммаBalance', 'gt', 1000]));
	await assert.rejects(run(mock, debts), refused('СуммаBalance'));
	const stock = rows(STOCK, 'balance', filters(['ВНаличииBalance', 'gt', 1]));
	await assert.rejects(run(mock, stock), refused('ВНаличииBalance'));
	for (const typeVersion of [1, 2]) {
		const conditions = { conditions: [{ field: 'ВНаличииBalance', operator: 'gt', value: 1 }] };
		const given = old('balance', STOCK, { conditions });
		await assert.rejects(run(mock, given, { typeVersion }), refused('ВНаличииBalance'));
	}
	assert.equal(count(), 0);
	const byGoods = rows(STOCK, 'balance', filters(['Номенклатура', 'eq', IDS.samsung]));
	assert.ok((await run(mock, byGoods)).length > 0);
});

test('totals of an accounting register are grouped by 1C, with the account', T, async (t) => {
	const mock = await start(t);
	const period = { period: 'custom', start: '2026-01-01', end: '2026-12-31' };
	const byGoods = { dimensions: ['ExtDimension1'], ...filters() };
	const stock = await lines(
		mock,
		rows(LEDGER, 'balance', { ...byGoods, returnAll: true, options: { accountCodes: '216' } }),
		['Account_Key', 'Account_Name', 'ExtDimension1_Name', 'КоличествоBalance', 'СуммаBalanceDr'],
	);
	assert.deepEqual(
		stock,
		[
			`${GOODS} Товары Mașină de spălat Bosch Serie 4 4 22000`,
			`${GOODS} Товары Смартфон Samsung Galaxy A15 12 30000`,
			`${GOODS} Товары Телевизор LG 43UR78006LK 1 4500`,
		].sort(),
	);
	assert.equal(option(last(mock), 'Dimensions'), undefined);
	assert.equal(
		option(last(mock), '$select'),
		'Account_Key,ExtDimension1,ExtDimension1_Type,Account____Presentation,ExtDimension1____Presentation,' +
			'СуммаBalance,СуммаBalanceDr,СуммаBalanceCr,КоличествоBalance,КоличествоBalanceDr,КоличествоBalanceCr',
	);
	// Without an order 1C may forget to group once it gets a $top.
	assert.equal(option(last(mock), '$orderby'), 'Account_Key asc');
	const names = ['Account_Key', 'СуммаTurnoverDr'];
	const fields = { options: { fields: ['Account_Key', 'СуммаTurnoverDr'] } };
	assert.deepEqual(
		await lines(mock, rows(LEDGER, 'turnovers', { ...period, ...fields }), names),
		[`${GOODS} 64000`, `${SHIPPED} 12500`, `${CUSTOMERS} 5998`].sort(),
	);
	assert.equal(option(last(mock), '$select')?.includes('ExtDimension'), false);
});

test('versions 1 and 2 group accounting totals too, and keep all their amounts', T, async (t) => {
	const mock = await start(t);
	const grouped = old('balance', LEDGER, { dimensions: ['ExtDimension2'], accountCodes: '216' });
	const [plain] = await run(mock, grouped, { typeVersion: 1 });
	assert.deepEqual(plain, {
		Account_Key: GOODS,
		ExtDimension2: IDS.warehouseCentral,
		ExtDimension2_Type: 'StandardODATA.Catalog_Склады',
		СуммаBalance: 56500,
		СуммаBalanceDr: 56500,
		СуммаBalanceCr: 0,
		КоличествоBalance: 17,
		КоличествоBalanceDr: 17,
		КоличествоBalanceCr: 0,
	});
	const named = await run(mock, grouped, { typeVersion: 2 });
	assert.equal(named.length, 1);
	assert.equal(named[0].Account_Name, 'Товары');
	assert.equal(named[0].ExtDimension2_Name, 'Depozitul central Chișinău');
	// Two rows of one warehouse would say nothing without their account.
	const few = { ...grouped, accountCodes: '', fields: ['СуммаBalance'] };
	const [one] = await run(mock, few, { typeVersion: 1 });
	assert.ok('Account_Key' in one);
});

test('a web server that takes only short addresses gives the same totals', T, async (t) => {
	const mock = await start(t);
	const ask = rows(LEDGER, 'balance', { dimensions: ['ExtDimension1'], ...sort('СуммаBalance') });
	const whole = await run(mock, ask);
	const before = reads(mock).length;
	mock.set({ failNext: { status: 414 } });
	assert.deepEqual(await run(mock, ask), whole);
	const asked = reads(mock)
		.slice(before)
		.map((request) => option(request, '$select')?.split(',').length);
	// All at once, then the groups with their names, then the amounts of each.
	assert.deepEqual(asked, [11, 5, 9]);
});

test('the chosen fields are what totals are counted for in version 3', T, async (t) => {
	const mock = await start(t);
	const fields = (...names: string[]) => ({ options: { fields: names }, returnAll: true });
	const SAMSUNG = 'Смартфон Samsung Galaxy A15';
	const samsung = filters(['Номенклатура', 'eq', SAMSUNG]);
	const item = await lines(
		mock,
		rows(STOCK, 'balance', { ...samsung, ...fields('Номенклатура', 'ВНаличииBalance') }),
		['Номенклатура_Name', 'ВНаличииBalance'],
	);
	assert.deepEqual(item, [`${SAMSUNG} 15`]);
	assert.equal(option(last(mock), 'Dimensions'), 'Номенклатура');
	// An amount alone is one total, also for an agent.
	const amount = rows(STOCK, 'balance', { ...samsung, ...fields('ВНаличииBalance') });
	assert.deepEqual(await run(mock, amount), [{ ВНаличииBalance: 15 }]);
	assert.deepEqual(await run(mock, amount, { nodeType: 'oneCTool' }), [{ ВНаличииBalance: 15 }]);
	assert.equal(option(last(mock), '$top'), undefined);
	const sales = rows(SALES, 'turnovers', fields('Контрагент', 'СуммаTurnover'));
	assert.deepEqual(await lines(mock, sales, ['Контрагент_Name', 'СуммаTurnover']), [
		'Alfa-Trade SRL 8997',
		'ÎI Popescu Ion 9495',
		'Ştefan şi Fiii SRL 7499',
	]);
	// Group By goes first, and versions 1 and 2 stay as they are.
	const both = { ...fields('Номенклатура', 'ВНаличииBalance'), dimensions: ['Склад'] };
	assert.equal((await run(mock, rows(STOCK, 'balance', { ...samsung, ...both }))).length, 2);
	const conditions = {
		conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.samsung }],
	};
	const chosen = { conditions, fields: ['Номенклатура_Key', 'ВНаличииBalance'] };
	for (const typeVersion of [1, 2]) {
		assert.equal((await run(mock, old('balance', STOCK, chosen), { typeVersion })).length, 2);
	}
});

test('totals are not sorted by what they are not counted for', T, async (t) => {
	const mock = await start(t);
	const by = (field: string, more: IDataObject) =>
		run(mock, rows(STOCK, 'balance', { ...sort(field), ...more }));
	const dimensions = ['Склад'];
	await assert.rejects(by('Номенклатура.Description', { dimensions }), {
		message:
			'Sort: the totals here are not counted for Номенклатура. Add it to Group By, or sort by another field.',
	});
	const options = { fields: ['ВНаличииBalance', 'Склад'] };
	await assert.rejects(by('Номенклатура', { options }), /Add it to Field Names/);
	assert.equal((await by('ВНаличииBalance', { dimensions })).length, 2);
	assert.equal((await by('Склад', { dimensions })).length, 2);
	assert.ok((await by('Номенклатура', {})).length > 2);
	const accounts = rows(LEDGER, 'balance', {
		dimensions: ['ExtDimension2'],
		...sort('Account'),
	});
	assert.ok((await run(mock, accounts)).length > 0);
});

test(
	'accounting totals can be grouped by analytics and the account of the other side',
	T,
	async (t) => {
		const mock = await start(t);
		const { ctx } = createActionContext({ credentials: credentials(mock) });
		const model = await ctx.model();
		const groups = (register: string, table: string) =>
			totalsGroups(model, register, virtualTable(model, register, table).fn);
		assert.deepEqual(groups(LEDGER, 'Balance'), ['ExtDimension1', 'ExtDimension2']);
		assert.deepEqual(groups(LEDGER, 'Turnovers'), [
			'ExtDimension1',
			'ExtDimension2',
			'BalancedAccount',
			'BalancedExtDimension1',
			'BalancedExtDimension2',
		]);
		assert.deepEqual(groups(STOCK, 'Balance'), ['Номенклатура', 'Склад']);
	},
);

test(
	'a filter row of versions 1 and 2 has a field, an operator and a value, and no more',
	T,
	async (t) => {
		const mock = await start(t);
		const order = 'Document_ЗаказКлиента';
		const read = async (more: IDataObject, typeVersion: number) => {
			const row = { field: 'Number', operator: 'eq', value: 'ЗК00-000002', ...more };
			const found = await run(
				mock,
				{
					resource: 'record',
					operation: 'getMany',
					entitySet: order,
					filters: { conditions: [row] },
				},
				{ typeVersion },
			);
			return found.map((record) => record.Number);
		};
		for (const typeVersion of [1, 2]) {
			for (const more of [
				{ path: 'Контрагент/Code', type: 'Edm.String' },
				{ path: 'order.number' },
				{ type: 'Enum_X', gone: ["Number ne ''"], fixed: true },
				{ until: 'ЗК00-999999' },
			]) {
				assert.deepEqual(await read(more, typeVersion), ['ЗК00-000002'], JSON.stringify(more));
			}
			const day = {
				field: 'Date',
				operator: 'eq',
				value: '2026-11-21',
				until: '2026-12-31T00:00:00',
			};
			assert.deepEqual(await read(day, typeVersion), []);
			const conditions = { conditions: [{ ...day, field: 'Period', value: '2026-11-21' }] };
			const rates = old('sliceLast', RATES, { conditions });
			assert.deepEqual(await run(mock, rates, { typeVersion }), []);
		}
	},
);
