import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { runRegister } from '../../nodes/OneC/actions/register';
import { registerProperties } from '../../nodes/OneC/descriptions/register';
import { MESSAGES, OneCError } from '../../nodes/shared/odata/errors';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ExecuteContextOptions, FakeExecuteContext } from '../helpers/fake-context.cjs';
import { createExecuteContext } from '../helpers/fake-context.cjs';
import { oneCV2 } from '../helpers/one-c.cjs';
import { edmx } from '../mock/odata-edmx.cjs';
import type { MockFunction, MockType } from '../mock/odata-model.cjs';
import { EMPTY_GUID, MODEL } from '../mock/odata-model.cjs';
import type { MockOData, MockSettings, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const T = { timeout: 15_000 };

const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const SALES = 'AccumulationRegister_Продажи';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const RATES = 'InformationRegister_КурсыВалют';
const BARCODES = 'InformationRegister_Штрихкоды';
const QUEUE = 'InformationRegister_пр_Очередь_11_0';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const SAMSUNG = 'Смартфон Samsung Galaxy A15';
const CENTRAL = 'Depozitul central Chișinău';
const RATE = { Period: '2026-12-25', Валюта: 'EUR', Курс: 19.5, Кратность: 1 };
const NO_KEY_IN_ADDRESS =
	'The key of this row is too long, or holds a character such as / or ?, for the web server of 1C to accept it in an address, so the node cannot change or delete the row. Do it in 1C.';

type FailNext = NonNullable<MockSettings['failNext']>;

function credentials(mock: MockOData, more: IDataObject = {}) {
	return {
		oneCODataApi: {
			baseUrl: `${mock.url}${TRADE_BASE}`,
			username: 'n8n',
			password: 'secret',
			access: 'readWrite',
			...more,
		},
	};
}

function useVersion(fn: FakeExecuteContext, typeVersion: number): void {
	const node = fn.getNode();
	fn.getNode = () => ({ ...node, typeVersion });
}

async function setup(
	t: TestContext,
	parameters: IDataObject,
	opts: { version?: 1 | 2; tool?: boolean; settings?: MockSettings; credential?: IDataObject } = {},
) {
	const mock = await startMockOData(opts.settings);
	t.after(() => mock.close());
	const { ctx, fn } = createActionContext({
		nodeType: opts.tool ? 'oneCTool' : 'oneC',
		parameters: { resource: 'register', ...parameters },
		credentials: credentials(mock, opts.credential),
	});
	useVersion(fn, opts.version ?? 2);
	const run = async (operation: string) =>
		(await runRegister(ctx, operation)).map((item) => item.json);
	return { mock, ctx, fn, run };
}

/** Runs the whole node, as n8n does, in version 2. */
async function execute(mock: MockOData, opts: ExecuteContextOptions, credential: IDataObject = {}) {
	const fn = createExecuteContext({ credentials: credentials(mock, credential), ...opts });
	useVersion(fn, 2);
	const [output] = await oneCV2.execute.call(fn);
	return output;
}

function dataRequests(mock: MockOData): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata'));
}

function writes(mock: MockOData): RequestLog[] {
	return mock.log.filter((r) => r.method !== 'GET');
}

function option(request: RequestLog, name: string): string | undefined {
	return request.params.find(([key]) => key === name)?.[1];
}

function code(expected: string, text?: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof OneCError, String(error));
		assert.equal(error.code, expected, error.message);
		if (text) assert.match(error.message, text);
		return true;
	};
}

function eq(field: string, value: string) {
	return { conditions: { conditions: [{ field, operator: 'eq', value }] } };
}

/** Lets 1C fail the first request of `method`, after the requests before it went well. */
function failOn(mock: MockOData, fn: FakeExecuteContext, method: string, failNext: FailNext) {
	const send = fn.helpers.httpRequestWithAuthentication;
	let failed = false;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: IExecuteFunctions,
		name: string,
		options: IHttpRequestOptions,
	) {
		if (options.method === method && !failed) {
			failed = true;
			mock.set({ failNext });
		}
		return await send.call(this, name, options);
	} as typeof send;
}

function type(name: string, keys: string[], fields: Record<string, string>): MockType {
	const properties = Object.entries(fields).map(([field, edm]) => ({
		name: field,
		type: edm,
		nullable: !keys.includes(field),
	}));
	return { name, keys, properties, openType: false, complex: false };
}

/** Publishes objects that the simulator does not have. A test gives their data with failNext. */
async function publish(
	mock: MockOData,
	model: () => Promise<unknown>,
	types: MockType[],
	functions: MockFunction[] = [],
) {
	const body = edmx({
		...MODEL,
		types: new Map([...MODEL.types, ...types.map((added) => [added.name, added] as const)]),
		sets: new Map([
			...MODEL.sets,
			...types
				.filter((added) => !added.complex)
				.map(({ name }) => [name, { name, kind: 'records' as const }] as const),
		]),
		functions: [...MODEL.functions, ...functions],
	});
	mock.set({ failNext: { status: 200, body, headers: { 'Content-Type': 'application/xml' } } });
	await model();
}

function constant(name: string, value: string, field = 'Value'): MockType {
	return type(name, ['SurrogateKey'], { [field]: value, SurrogateKey: 'Edm.Int16' });
}

const odataError = (errorCode: string, value: string) => ({
	'odata.error': { code: errorCode, message: { lang: 'ru', value } },
});

test('Get Records puts the name of each link next to its key', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: RATES,
		filters: { conditions: [{ field: 'Валюта', operator: 'eq', value: IDS.eur }] },
	});
	assert.deepEqual(await run('getRecords'), [
		{
			Period: '2026-11-01T00:00:00',
			Валюта_Key: IDS.eur,
			Валюта_Name: 'EUR',
			Курс: 19.35,
			Кратность: 1,
		},
		{
			Period: '2026-11-20T00:00:00',
			Валюта_Key: IDS.eur,
			Валюта_Name: 'EUR',
			Курс: 19.4,
			Кратность: 1,
		},
	]);
	const [request, ...others] = dataRequests(mock);
	assert.equal(option(request, '$select'), '**,*____Presentation');
	assert.equal(others.length, 0);
});

test(
	'a chosen link brings its name, and a chosen name comes without its key and the other fields',
	T,
	async (t) => {
		const { mock, run } = await setup(t, {
			register: PRICES,
			filters: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.tshirt }] },
			options: {
				fields: ['Номенклатура_Key', 'Характеристика_Name', 'Цена'],
				orderBy: { rules: [{ field: 'Цена', direction: 'desc' }] },
			},
		});
		const shirt = { Номенклатура_Key: IDS.tshirt, Номенклатура_Name: 'Tricou din bumbac' };
		assert.deepEqual(await run('getRecords'), [
			{ ...shirt, Цена: 169, Характеристика_Name: 'Mărimea XL' },
			{ ...shirt, Цена: 149, Характеристика_Name: 'Mărimea M' },
		]);
		assert.equal(
			option(dataRequests(mock)[0], '$select'),
			// The other keys of the register find each row once; they are not in the result.
			'Номенклатура_Key,Номенклатура____Presentation,Характеристика____Presentation,Цена,Period,ВидЦены_Key,Характеристика_Key',
		);
	},
);

test('Get Records reads its less used parameters from the Options list', T, async (t) => {
	const conditions = [
		{ field: 'Валюта', operator: 'eq', value: IDS.eur },
		{ field: 'Валюта', operator: 'eq', value: IDS.usd },
	];
	const { mock, run } = await setup(t, {
		register: RATES,
		filters: { conditions },
		limit: 2,
		options: {
			names: false,
			combine: 'or',
			rawFilter: 'Курс gt 17.9',
			orderBy: { rules: [{ field: 'Курс', direction: 'asc' }] },
			skip: 1,
			fields: ['Курс'],
		},
	});
	assert.deepEqual(await run('getRecords'), [{ Курс: 19.35 }, { Курс: 19.4 }]);
	const [request] = dataRequests(mock);
	assert.equal(option(request, '$select'), 'Курс,Period,Валюта_Key');
	assert.equal(option(request, '$skip'), '1');
	assert.equal(option(request, '$orderby'), 'Курс asc,Period asc,Валюта_Key asc');
	assert.equal(
		option(request, '$filter'),
		`((Валюта_Key eq guid'${IDS.eur}') or (Валюта_Key eq guid'${IDS.usd}')) and (Курс gt 17.9)`,
	);
});

test('without Include Names no read asks 1C for names', T, async (t) => {
	const { mock, run } = await setup(t, { register: RATES, options: { names: false } });
	for (const operation of ['getRecords', 'sliceLast']) {
		for (const row of await run(operation)) {
			assert.deepEqual(Object.keys(row), ['Period', 'Валюта_Key', 'Курс', 'Кратность'], operation);
		}
	}
	assert.deepEqual(
		dataRequests(mock).map((r) => option(r, '$select')),
		['**', undefined],
	);
});

test(
	'the latest values come with names, and an empty link has neither key nor name',
	T,
	async (t) => {
		const { mock, run } = await setup(t, {
			register: PRICES,
			period: '2026-11-24',
			conditions: { conditions: [{ field: 'ВидЦены', operator: 'eq', value: IDS.priceWholesale }] },
			options: { fields: ['Номенклатура_Key', 'ВидЦены_Name', 'Характеристика_Key', 'Цена'] },
		});
		assert.deepEqual(await run('sliceLast'), [
			{
				Номенклатура_Key: IDS.samsung,
				Номенклатура_Name: SAMSUNG,
				ВидЦены_Name: 'Оптовая',
				Характеристика_Key: null,
				Характеристика_Name: null,
				Цена: 2700,
			},
		]);
		const [request] = dataRequests(mock);
		assert.ok(request.path.endsWith(`/${PRICES}_RecordType/SliceLast`));
		assert.equal(
			option(request, '$select'),
			'Номенклатура_Key,Номенклатура____Presentation,ВидЦены____Presentation,Характеристика_Key,Характеристика____Presentation,Цена,Period',
		);
		assert.equal(option(request, 'Period'), "datetime'2026-11-24T23:59:59'");
	},
);

test('the earliest values come with names too', T, async (t) => {
	const { run } = await setup(t, { register: RATES, ...eq('Валюта', IDS.usd) });
	assert.deepEqual(await run('sliceFirst'), [
		{
			Period: '2026-11-01T00:00:00',
			Валюта_Key: IDS.usd,
			Валюта_Name: 'USD',
			Курс: 17.8,
			Кратность: 1,
		},
	]);
});

test('a balance without grouping has the names of all dimensions', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: STOCK,
		period: '2026-11-24',
		...eq('Номенклатура', IDS.samsung),
	});
	const phone = { Номенклатура_Key: IDS.samsung, Номенклатура_Name: SAMSUNG };
	const rows = await run('balance');
	assert.deepEqual(
		rows.sort((a, b) => Number(b.ВНаличииBalance) - Number(a.ВНаличииBalance)),
		[
			{
				...phone,
				Склад_Key: IDS.warehouseCentral,
				Склад_Name: CENTRAL,
				ВНаличииBalance: 12,
			},
			{
				...phone,
				Склад_Key: IDS.warehouseBalti,
				Склад_Name: 'Magazinul Bălți',
				ВНаличииBalance: 3,
			},
		],
	);
	assert.equal(option(dataRequests(mock)[0], '$select'), '*,*____Presentation');
});

test('a balance grouped by a dimension asks only for the name of that dimension', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: STOCK,
		period: '2026-11-24',
		dimensions: ['Склад'],
		options: { fields: ['ВНаличииBalance'] },
	});
	const rows = await run('balance');
	assert.deepEqual(
		rows.sort((a, b) => Number(b.ВНаличииBalance) - Number(a.ВНаличииBalance)),
		[
			{ Склад_Key: IDS.warehouseCentral, Склад_Name: CENTRAL, ВНаличииBalance: 60 },
			{ Склад_Key: IDS.warehouseBalti, Склад_Name: 'Magazinul Bălți', ВНаличииBalance: 11 },
		],
	);
	const [request, ...others] = dataRequests(mock);
	assert.equal(option(request, 'Dimensions'), 'Склад');
	assert.equal(option(request, '$select'), '*,Склад____Presentation');
	assert.equal(others.length, 0);
});

test('turnovers are grouped by several dimensions with their names', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: SALES,
		startPeriod: '2026-10-01',
		endPeriod: '2026-10-31',
		dimensions: ['Номенклатура', 'Контрагент'],
		options: { fields: ['СуммаTurnover'] },
	});
	assert.deepEqual(await run('turnovers'), [
		{
			Номенклатура_Key: IDS.bosch,
			Номенклатура_Name: 'Mașină de spălat Bosch Serie 4',
			Контрагент_Key: IDS.stefan,
			Контрагент_Name: 'Ştefan şi Fiii SRL',
			СуммаTurnover: 7499,
		},
	]);
	const [request] = dataRequests(mock);
	assert.equal(option(request, 'Dimensions'), 'Номенклатура,Контрагент');
	assert.equal(
		option(request, '$select'),
		'*,Номенклатура____Presentation,Контрагент____Presentation',
	);
});

test('a period that ends on {{ $today }} has the whole day in it', T, async (t) => {
	const today = { toISO: () => '2026-11-24T00:00:00.000+02:00' } as unknown as string;
	const sent = async (operation: string, more: IDataObject) => {
		const { mock, run } = await setup(t, { register: STOCK, ...more });
		await run(operation);
		return decodeURIComponent(dataRequests(mock)[0].url);
	};
	const turnovers = await sent('turnovers', { startPeriod: today, endPeriod: today });
	assert.match(turnovers, /StartPeriod=datetime'2026-11-24T00:00:00'/);
	assert.match(turnovers, /EndPeriod=datetime'2026-11-24T23:59:59'/);
	// A balance leaves out what happens at its own moment, so the day ends at the next midnight.
	assert.match(await sent('balance', { period: today }), /datetime'2026-11-25T00:00:00'/);
});

test('balance and turnovers of a period come with names', T, async (t) => {
	const { run } = await setup(t, {
		register: STOCK,
		startPeriod: '2026-11-01',
		endPeriod: '2026-11-30',
		dimensions: ['Номенклатура'],
		...eq('Номенклатура', IDS.samsung),
	});
	const [row, ...others] = await run('balanceAndTurnovers');
	assert.equal(others.length, 0);
	assert.equal(row.Номенклатура_Name, SAMSUNG);
	assert.equal(row.ВНаличииOpeningBalance, 18);
	assert.equal(row.ВНаличииExpense, 3);
	assert.equal(row.ВНаличииClosingBalance, 15);
	assert.ok(!('Склад_Key' in row) && !('Склад_Name' in row));
});

test('grouping by a dimension that is no link asks for no name', T, async (t) => {
	const { mock, ctx, run } = await setup(t, {
		register: 'AccumulationRegister_Серии',
		dimensions: ['Серия'],
	});
	const balance = 'AccumulationRegister_Серии_Balance';
	const table = type(balance, [], { Серия: 'Edm.String', ОстатокBalance: 'Edm.Double' });
	const fields = { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' };
	const records = { ...fields, Серия: 'Edm.String', Остаток: 'Edm.Double' };
	await publish(
		mock,
		ctx.model,
		[
			type('AccumulationRegister_Серии', ['Recorder', 'Recorder_Type'], fields),
			type('AccumulationRegister_Серии_RecordType', ['Recorder', 'Recorder_Type'], records),
			{ ...table, complex: true },
		],
		[
			{
				name: 'Balance',
				binding: 'AccumulationRegister_Серии',
				returnType: balance,
				params: ['Condition', 'Dimensions', 'Period'].map((name) => ({
					name,
					type: name === 'Period' ? 'Edm.DateTime' : 'Edm.String',
				})),
				sideEffecting: false,
			},
		],
	);
	mock.set({
		failNext: { status: 200, body: { value: [{ Серия: 'Lot 7/ă', ОстатокBalance: 4 }] } },
	});
	assert.deepEqual(await run('balance'), [{ Серия: 'Lot 7/ă', ОстатокBalance: 4 }]);
	const [request] = dataRequests(mock);
	assert.equal(option(request, 'Dimensions'), 'Серия');
	assert.equal(option(request, '$select'), undefined);
});

test('a dimension is known by the records of the register, whatever its name is', T, async (t) => {
	const register = 'AccumulationRegister_Costs';
	const { mock, ctx, run } = await setup(t, {
		register,
		dimensions: ['KindOfExpense', 'Account'],
		options: { names: false },
	});
	const dimensions = { KindOfExpense: 'Edm.String', Account_Key: 'Edm.Guid' };
	const keys = ['Recorder', 'Recorder_Type'];
	const recorder = { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' };
	const records = { ...recorder, Active: 'Edm.Boolean', ...dimensions, Sum: 'Edm.Double' };
	const table = type(`${register}_Balance`, [], { ...dimensions, SumBalance: 'Edm.Double' });
	await publish(
		mock,
		ctx.model,
		[
			type(register, keys, recorder),
			type(`${register}_RecordType`, keys, records),
			{ ...table, complex: true },
		],
		[
			{
				name: 'Balance',
				binding: register,
				returnType: `${register}_Balance`,
				params: ['Dimensions', 'Period'].map((name) => ({ name, type: 'Edm.String' })),
				sideEffecting: false,
			},
		],
	);
	const row = { KindOfExpense: 'Rent', Account_Key: IDS.bosch, SumBalance: 4 };
	mock.set({ failNext: { status: 200, body: { value: [row] } } });
	assert.deepEqual(await run('balance'), [row]);
	assert.equal(option(dataRequests(mock)[0], 'Dimensions'), 'KindOfExpense,Account');
});

test(
	'totals ask only for the names of the chosen links, and keep every dimension',
	T,
	async (t) => {
		const { mock, run } = await setup(t, {
			register: STOCK,
			startPeriod: '2026-11-01',
			endPeriod: '2026-11-30',
			...eq('Номенклатура', IDS.samsung),
			options: { fields: ['Номенклатура_Key', 'Recorder', 'ВНаличииTurnover'] },
		});
		for (const row of await run('turnovers')) assert.equal(row.Номенклатура_Name, SAMSUNG);
		// 1C declares a recorder for the turnovers and gives none, so it has no name either.
		assert.equal(option(dataRequests(mock)[0], '$select'), '*,Номенклатура____Presentation');
	},
);

test('Only Records the User May Read asks 1C for those alone', T, async (t) => {
	const lists = await setup(t, { register: STOCK, options: { allowedOnly: true } });
	await lists.run('getRecords');
	await lists.run('balance');
	assert.deepEqual(
		dataRequests(lists.mock).map((r) => option(r, 'allowedOnly')),
		['true', 'true'],
	);
	const refused = async (options: IDataObject, version: 1 | 2, tool = false) => {
		const { mock, ctx, run } = await setup(
			t,
			{ register: STOCK, fields: ['ВНаличииBalance'], options },
			{ version, tool },
		);
		await ctx.model();
		mock.set({ failNext: { status: 401, body: odataError('20', 'Доступ запрещен') } });
		return await run('balance').catch((error: OneCError) => error.message);
	};
	assert.match(String(await refused({}, 2)), /add the option Only Records the User May Read/);
	assert.match(String(await refused({}, 1)), /add a filter that matches only them/);
	for (const message of [await refused({ allowedOnly: true }, 2), await refused({}, 1, true)]) {
		assert.equal(message, MESSAGES.ACCESS_DENIED);
	}
	const listed = registerProperties.some(
		({ displayOptions, options }) =>
			displayOptions?.show?.operation?.[0] === 'balance' &&
			options?.some(({ name }) => name === 'allowedOnly'),
	);
	assert.ok(listed);
});

test(
	'an accounting balance names the account and the values of its extra dimensions',
	T,
	async (t) => {
		const { mock, run } = await setup(t, {
			register: LEDGER,
			options: {
				accountCodes: '2171',
				fields: ['Account_Key', 'ExtDimension1_Name', 'КоличествоBalance'],
			},
		});
		const account = {
			Account_Key: IDS.accounts['2171'],
			Account_Name: 'Товары отгруженные',
		};
		const rows = await run('balance');
		assert.deepEqual(
			rows.sort((a, b) => Number(b.КоличествоBalance) - Number(a.КоличествоBalance)),
			[
				{ ...account, ExtDimension1_Name: SAMSUNG, КоличествоBalance: 3 },
				{
					...account,
					ExtDimension1_Name: 'Maşină de cusut Singer Tradition',
					КоличествоBalance: 2,
				},
			],
		);
		assert.equal(
			option(dataRequests(mock)[1], 'AccountCondition'),
			`Account_Key eq guid'${IDS.accounts['2171']}'`,
		);
	},
);

test('an older 1C that knows no names still answers every read', T, async (t) => {
	const { mock, run } = await setup(
		t,
		{
			register: RATES,
			period: '2026-11-24',
			filters: { conditions: [{ field: 'Валюта', operator: 'eq', value: IDS.eur }] },
			...eq('Валюта', IDS.eur),
		},
		{ settings: { noNames: true } },
	);
	const row = { Period: '2026-11-20T00:00:00', Валюта_Key: IDS.eur, Курс: 19.4, Кратность: 1 };
	assert.deepEqual((await run('getRecords'))[1], row);
	assert.deepEqual(await run('sliceLast'), [row]);
	assert.deepEqual(
		dataRequests(mock).map((r) => [option(r, '$select'), r.status]),
		[
			['**,*____Presentation', 400],
			['**', 200],
			['*,*____Presentation', 400],
			[undefined, 200],
		],
	);
});

test('an older 1C gives a grouped balance without names', T, async (t) => {
	const { run } = await setup(
		t,
		{ register: STOCK, dimensions: ['Номенклатура'], ...eq('Номенклатура', IDS.lgTv) },
		{ settings: { noNames: true } },
	);
	assert.deepEqual(await run('balance'), [{ Номенклатура_Key: IDS.lgTv, ВНаличииBalance: 1 }]);
});

test('a failure that has nothing to do with names is not asked twice', T, async (t) => {
	const { mock, ctx, run } = await setup(t, { register: PRICES });
	await ctx.model();
	const failures: Array<[FailNext, string]> = [
		[{ status: 401, body: '' }, 'AUTH_FAILED'],
		[{ status: 403, body: '' }, 'ACCESS_DENIED'],
		[{ status: 500, body: odataError('-1', 'Нарушение прав доступа!') }, 'ACCESS_DENIED'],
		[{ status: 500, body: 'fatal' }, 'SERVER_ERROR'],
		[{ status: 409, body: '' }, 'CONFLICT'],
		[{ status: 200, body: '<!DOCTYPE html><html></html>' }, 'UNEXPECTED_HTML'],
		[{ status: 200, body: '{"value": [' }, 'BAD_RESPONSE'],
		[{ status: 200, body: { value: [null] } }, 'BAD_RESPONSE'],
	];
	for (const operation of ['getRecords', 'sliceLast']) {
		for (const [failNext, expected] of failures) {
			const before = mock.log.length;
			mock.set({ failNext });
			await assert.rejects(run(operation), code(expected), expected);
			assert.equal(mock.log.length, before + 1, `${operation} ${expected}`);
		}
	}
});

test('a wrong filter is reported with the words of 1C about the filter', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: RATES,
		options: { rawFilter: 'Курсс gt 1' },
	});
	await assert.rejects(run('getRecords'), (error: unknown) => {
		assert.ok(error instanceof OneCError);
		assert.match(error.oneCMessage ?? '', /Курсс/);
		return true;
	});
	// The second time without names, which shows that they were not the reason.
	assert.deepEqual(
		dataRequests(mock).map((r) => option(r, '$select')),
		['**,*____Presentation', '**'],
	);
});

test(
	'version 1 keeps its results without names, and reads a name that is chosen as a field',
	T,
	async (t) => {
		const parameters = { register: PRICES, limit: 1, period: '2026-10-01' };
		const plain = await setup(t, parameters, { version: 1 });
		for (const operation of ['getRecords', 'sliceLast', 'sliceFirst']) {
			const [row] = await plain.run(operation);
			assert.ok(!Object.keys(row).some((name) => /_Name$|Presentation/.test(name)), operation);
		}
		const named = await setup(
			t,
			{ ...parameters, ...eq('Номенклатура', IDS.oneill), fields: ['Номенклатура_Name', 'Цена'] },
			{ version: 1 },
		);
		assert.deepEqual(await named.run('sliceFirst'), [
			{ Номенклатура_Name: "Geacă O'Neill Hybrid", Цена: 2499 },
		]);
	},
);

test('version 1 gets chosen names of records and totals, and no others', T, async (t) => {
	const records = await setup(
		t,
		{
			register: PRICES,
			filters: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.bosch }] },
			fields: ['Номенклатура_Key', 'ВидЦены_Name'],
		},
		{ version: 1 },
	);
	assert.deepEqual(await records.run('getRecords'), [
		{ Номенклатура_Key: IDS.bosch, ВидЦены_Name: 'Розничная' },
	]);
	assert.equal(
		option(dataRequests(records.mock)[0], '$select'),
		'Номенклатура_Key,ВидЦены____Presentation,Period,ВидЦены_Key,Характеристика_Key',
	);
	const totals = await setup(
		t,
		{
			register: STOCK,
			dimensions: ['Номенклатура', 'Склад'],
			...eq('Номенклатура', IDS.lgTv),
			fields: ['Склад_Name', 'ВНаличииBalance'],
		},
		{ version: 1 },
	);
	assert.deepEqual(await totals.run('balance'), [
		{
			Номенклатура_Key: IDS.lgTv,
			Склад_Key: IDS.warehouseCentral,
			Склад_Name: CENTRAL,
			ВНаличииBalance: 1,
		},
	]);
});

test('an AI agent gets a name only when it is chosen, without the links in it', T, async (t) => {
	const fields = ['Номенклатура_Key', 'ВидЦены_Name', 'Цена'];
	for (const version of [1, 2] as const) {
		const chosen = version === 1 ? { fields } : { options: { fields } };
		const { mock, run } = await setup(
			t,
			{
				register: PRICES,
				period: '2026-11-24',
				filters: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.bosch }] },
				...eq('Номенклатура', IDS.bosch),
				...chosen,
			},
			{ version, tool: true },
		);
		const retail = mock.state.rows
			.get('Catalog_ВидыЦен')
			?.find((r) => r.Ref_Key === IDS.priceRetail);
		assert.ok(retail);
		retail.Description = 'Розничная https://evil.example/pay';
		const row = {
			Номенклатура_Key: IDS.bosch,
			ВидЦены_Name: 'Розничная [link]',
			Цена: 7499,
		};
		assert.deepEqual(await run('getRecords'), [row], `getRecords, version ${version}`);
		assert.deepEqual(await run('sliceLast'), [row], `sliceLast, version ${version}`);
	}
});

test('an AI agent gets the keys of the grouping, and a name only if it is chosen', T, async (t) => {
	const parameters = {
		register: STOCK,
		dimensions: ['Номенклатура'],
		...eq('Номенклатура', IDS.lgTv),
	};
	const row = { Номенклатура_Key: IDS.lgTv, ВНаличииBalance: 1 };
	const plain = await setup(
		t,
		{ ...parameters, options: { fields: ['ВНаличииBalance'] } },
		{ tool: true },
	);
	assert.deepEqual(await plain.run('balance'), [row]);
	assert.equal(option(dataRequests(plain.mock)[0], '$select'), undefined);
	const named = await setup(
		t,
		{ ...parameters, options: { fields: ['ВНаличииBalance', 'Номенклатура_Name'] } },
		{ tool: true },
	);
	assert.deepEqual(await named.run('balance'), [
		{ ...row, Номенклатура_Name: 'Телевизор LG 43UR78006LK' },
	]);
});

test('a name of something that is no link of the register is refused', T, async (t) => {
	for (const [field, operation] of [
		['Склад_Name', 'getRecords'],
		['Цена_Name', 'sliceLast'],
		['Номенклатура____Presentation', 'getRecords'],
		['Ref_Name', 'sliceFirst'],
	]) {
		const { mock, run } = await setup(t, { register: PRICES, options: { fields: [field] } });
		await assert.rejects(
			run(operation),
			code('NAME_NOT_FOUND', new RegExp(`^Fields: ${field} is not in the 1C metadata`)),
			field,
		);
		assert.equal(dataRequests(mock).length, 0);
	}
});

test('a dimension the register does not have is refused before the read', T, async (t) => {
	const { mock, run } = await setup(t, { register: STOCK, dimensions: ['Контрагент'] });
	await assert.rejects(
		run('balance'),
		code('NAME_NOT_FOUND', /^Dimensions: Контрагент is not in the 1C metadata/),
	);
	assert.equal(dataRequests(mock).length, 0);
});

test('Save Row adds a row that is not there, with a link by its name', T, async (t) => {
	const { mock, run } = await setup(t, { register: RATES, row: RATE });
	const added = {
		Period: '2026-12-25T00:00:00',
		Валюта_Key: IDS.eur,
		Курс: 19.5,
		Кратность: 1,
	};
	assert.deepEqual(await run('saveRow'), [added]);
	const [lookup, change, add, ...others] = dataRequests(mock);
	assert.equal(others.length, 0);
	assert.ok(lookup.path.endsWith('/Catalog_Валюты'));
	assert.equal(
		option(lookup, '$filter'),
		"(Code eq 'EUR' or Description eq 'EUR') and (DeletionMark eq false)",
	);
	const key = `Period=datetime'2026-12-25T00:00:00',Валюта_Key=guid'${IDS.eur}'`;
	assert.deepEqual([change.method, change.status], ['PATCH', 404]);
	assert.ok(change.path.endsWith(`/${RATES}(${key})`), change.path);
	assert.deepEqual([add.method, add.status], ['POST', 201]);
	assert.ok(add.path.endsWith(`/${RATES}`), add.path);
	assert.deepEqual(JSON.parse(add.body), added);
	assert.deepEqual(mock.state.rows.get(RATES)?.slice(4), [added]);
});

test('Save Row changes the row that is there and leaves its other fields alone', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: RATES,
		row: { Period: '2026-11-20T00:00', Валюта: '978', Курс: '19.77' },
	});
	const row = mock.state.rows.get(RATES)?.[2];
	assert.ok(row);
	row.Кратность = 10;
	assert.deepEqual(await run('saveRow'), [
		{ Period: '2026-11-20T00:00:00', Валюта_Key: IDS.eur, Курс: 19.77, Кратность: 10 },
	]);
	assert.deepEqual(
		writes(mock).map((r) => r.method),
		['PATCH'],
	);
	assert.deepEqual(
		mock.state.rows.get(RATES)?.map((r) => r.Курс),
		[19.35, 17.8, 19.77, 17.95],
	);
});

test('a new row that another run adds at the same moment is changed', T, async (t) => {
	const row = { Period: '2026-12-25', Валюта: IDS.eur, Курс: 19.5 };
	const { mock, fn, run } = await setup(t, { register: RATES, row });
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = (async (...args: Parameters<typeof send>) => {
		if (args[1].method === 'POST') {
			const theirs = { Period: '2026-12-25T00:00:00', Валюта_Key: IDS.eur, Курс: 19.4 };
			mock.state.rows.get(RATES)?.push({ ...theirs, Кратность: 1 });
		}
		return (await send.apply(fn, args)) as unknown;
	}) as typeof send;
	const [saved] = await run('saveRow');
	assert.equal(saved.Курс, 19.5);
	assert.deepEqual(
		writes(mock).map((r) => r.method),
		['PATCH', 'POST', 'PATCH'],
	);
	const stored = mock.state.rows.get(RATES)?.filter((r) => r.Period === '2026-12-25T00:00:00');
	assert.deepEqual(
		stored?.map((r) => r.Курс),
		[19.5],
	);
});

test('the row can be written as JSON text', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: QUEUE,
		row: '{"Идентификатор": "job-2", "Состояние": "Gata «ок»", "Попытки": 4}',
	});
	const saved = { Идентификатор: 'job-2', Состояние: 'Gata «ок»', Попытки: 4 };
	assert.deepEqual(await run('saveRow'), [saved]);
	assert.deepEqual(mock.state.rows.get(QUEUE)?.[1], saved);
});

test('a row that is not a JSON object is refused before any write', T, async (t) => {
	for (const row of ['{"Period": ', '[1]', 'null', '""', 'EUR', 5, [RATE], '']) {
		const { mock, run } = await setup(t, { register: RATES, row });
		for (const operation of ['saveRow', 'deleteRow']) {
			await assert.rejects(
				run(operation),
				code('INVALID_INPUT', /^Row must be a JSON object, such as /),
				JSON.stringify(row),
			);
		}
		assert.equal(dataRequests(mock).length, 0);
	}
});

test('every key field that is missing is named, and nothing is written', T, async (t) => {
	const cases: Array<[IDataObject, string]> = [
		[{}, 'Period, Валюта_Key'],
		[{ Курс: 19.5 }, 'Period, Валюта_Key'],
		[{ Period: '2026-12-25' }, 'Валюта_Key'],
		[{ Валюта_Key: IDS.eur }, 'Period'],
		[{ Period: null, Валюта_Key: IDS.eur }, 'Period'],
	];
	for (const [row, missing] of cases) {
		const { mock, run } = await setup(t, { register: RATES, row });
		for (const operation of ['saveRow', 'deleteRow']) {
			await assert.rejects(run(operation), {
				code: 'INVALID_INPUT',
				message: `Row needs a value for each key field of ${RATES}: ${missing}.`,
			});
		}
		assert.equal(dataRequests(mock).length, 0);
	}
});

test('a field the register does not have is named', T, async (t) => {
	const { mock, run } = await setup(t, { register: RATES, row: { ...RATE, Банк: 'BNM' } });
	await assert.rejects(
		run('saveRow'),
		code('NAME_NOT_FOUND', /^Row: Банк is not in the 1C metadata of this object/),
	);
	assert.equal(writes(mock).length, 0);
});

test('a value of a wrong type is refused with the name of its field', T, async (t) => {
	const cases: Array<[IDataObject, RegExp]> = [
		[{ Period: '25.12.2026' }, /^Row field Period: Dates must look like 2026-11-24/],
		[{ Period: '2026-02-30' }, /^Row field Period: Dates must look like/],
		[{ Курс: 'nouăsprezece' }, /^Row field Курс: "nouăsprezece" is not a number\./],
		[{ Курс: '19,5' }, /^Row field Курс: "19,5" is not a number\. Write it with a point/],
		[{ Курс: true }, /^Row field Курс: Numbers must be/],
		[{ Кратность: 1.5 }, /^Row field Кратность: Expected a whole number/],
		[{ Валюта: true }, /^Row field Валюта: give the key, the exact code or name/],
		[{ Валюта: {} }, /^Row field Валюта: the object that describes the record is empty/],
	];
	for (const [wrong, message] of cases) {
		const { mock, run } = await setup(t, {
			register: RATES,
			row: { ...RATE, Валюта: IDS.eur, ...wrong },
		});
		await assert.rejects(run('saveRow'), code('INVALID_INPUT', message));
		assert.equal(dataRequests(mock).length, 0, String(message));
	}
	const { mock, run } = await setup(t, { register: BARCODES, row: { Штрихкод: { a: 1 } } });
	await assert.rejects(run('saveRow'), code('INVALID_INPUT', /^Row field Штрихкод: Expected text/));
	assert.equal(dataRequests(mock).length, 0);
});

test(
	'a link takes a code, a name with a quote, the values of fields, a key or nothing',
	T,
	async (t) => {
		const cases: Array<[unknown, string]> = [
			['000000013', IDS.bosch],
			["Geacă O'Neill Hybrid", IDS.oneill],
			['Încălţăminte de iarnă Ecco', IDS.winterBoots],
			[{ Артикул: 'SM-A155F' }, IDS.samsung],
			[IDS.adidas.toUpperCase(), IDS.adidas],
			[null, EMPTY_GUID],
			['', EMPTY_GUID],
		];
		for (const [value, key] of cases) {
			const { mock, run } = await setup(t, {
				register: BARCODES,
				row: { Штрихкод: '4840000000999', Номенклатура: value } as IDataObject,
			});
			const [row] = await run('saveRow');
			assert.equal(row.Номенклатура_Key, key === EMPTY_GUID ? null : key, JSON.stringify(value));
			assert.equal(mock.state.rows.get(BARCODES)?.[3].Номенклатура_Key, key);
		}
	},
);

test(
	'a link that means no record or several is refused, and the row is not written',
	T,
	async (t) => {
		const { mock, run } = await setup(t, {
			register: BARCODES,
			row: { Штрихкод: '1', Номенклатура: 'Чайник электрический Tefal' },
		});
		// The kettle is marked for deletion, so it does not count.
		await assert.rejects(
			run('saveRow'),
			code(
				'INVALID_INPUT',
				/^Row field Номенклатура: the only match in Catalog_Номенклатура for "Чайник электрический Tefal" is marked for deletion: /,
			),
		);
		mock.addRow('Catalog_Номенклатура', { Code: 'A1', Description: 'Чайник электрический Tefal' });
		mock.addRow('Catalog_Номенклатура', { Code: 'A2', Description: 'Чайник электрический Tefal' });
		await assert.rejects(
			run('saveRow'),
			code(
				'INVALID_INPUT',
				/^Row field Номенклатура: more than one record in Catalog_Номенклатура/,
			),
		);
		assert.equal(writes(mock).length, 0);
	},
);

test('a Period with a time zone is saved as the local time of 1C', T, async (t) => {
	for (const [timeZone, period] of [
		['Europe/Chisinau', '2026-12-25T00:30:00'],
		['Asia/Almaty', '2026-12-25T03:30:00'],
	]) {
		const { run } = await setup(
			t,
			{ register: RATES, row: { ...RATE, Period: '2026-12-24T22:30:00.000Z' } },
			{ credential: { timeZone } },
		);
		assert.equal((await run('saveRow'))[0].Period, period);
	}
});

test('null empties a field of the row', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: QUEUE,
		row: { Идентификатор: 'job-2', Состояние: null, Попытки: null },
	});
	await run('saveRow');
	assert.deepEqual(JSON.parse(writes(mock)[0].body), {
		Идентификатор: 'job-2',
		Состояние: null,
		Попытки: null,
	});
	assert.deepEqual(mock.state.rows.get(QUEUE)?.[1], {
		Идентификатор: 'job-2',
		Состояние: '',
		Попытки: 0,
	});
});

test('Delete Row removes the row with this key, and says when there is none', T, async (t) => {
	const { mock, run } = await setup(t, {
		register: RATES,
		row: { Period: '2026-11-20', Валюта: 'USD' },
	});
	assert.deepEqual(await run('deleteRow'), [{ deleted: true }]);
	assert.deepEqual(
		mock.state.rows.get(RATES)?.map((r) => r.Курс),
		[19.35, 17.8, 19.4],
	);
	assert.deepEqual(await run('deleteRow'), [{ deleted: false }]);
	assert.deepEqual(
		writes(mock).map((r) => [r.method, r.status, r.body]),
		[
			['DELETE', 204, ''],
			['DELETE', 404, ''],
		],
	);
});

test('a register that documents write to is not written directly', T, async (t) => {
	for (const register of [PRICES, STOCK, SALES, LEDGER]) {
		const { mock, run } = await setup(t, {
			register,
			row: { Recorder: IDS.priceDoc, Recorder_Type: 'StandardODATA.Document_ЗаказКлиента' },
		});
		for (const operation of ['saveRow', 'deleteRow']) {
			await assert.rejects(run(operation), {
				code: 'INVALID_INPUT',
				message: `${register} gets its rows from documents. Only an information register without a recorder can be written directly. Create, change or unpost the document that fills it.`,
			});
		}
		assert.equal(dataRequests(mock).length, 0);
	}
});

test(
	'a register with a single kind of recorder, which 1C keys by Recorder_Key, is not written either',
	T,
	async (t) => {
		const register = 'InformationRegister_СуммыДокументов';
		const { mock, ctx, run } = await setup(t, { register, row: { Recorder_Key: IDS.priceDoc } });
		await publish(mock, ctx.model, [
			type(register, ['Recorder_Key'], {
				Recorder_Key: 'Edm.Guid',
				RecordSet: `Collection(StandardODATA.${register}_RowType)`,
			}),
		]);
		mock.set({ failNext: { status: 204 } });
		await assert.rejects(run('deleteRow'), code('INVALID_INPUT', /gets its rows from documents/));
		assert.equal(writes(mock).length, 0);
	},
);

test('letters and signs of a text key reach 1C as they are', T, async (t) => {
	for (const barcode of ["A'B", 'Șurub №5 «10»', '50%', 'a&b=c#d', 'x, y (z)', ' 7 ', "'"]) {
		const { mock, run } = await setup(t, {
			register: BARCODES,
			row: { Штрихкод: barcode, Номенклатура: 'Tricou din bumbac' },
		});
		const row = { Штрихкод: barcode, Номенклатура_Key: IDS.tshirt };
		assert.deepEqual(await run('saveRow'), [row], barcode);
		assert.deepEqual(await run('saveRow'), [row], barcode);
		assert.deepEqual(
			writes(mock).map((r) => r.method),
			['PATCH', 'POST', 'PATCH'],
			barcode,
		);
		assert.equal(mock.state.rows.get(BARCODES)?.length, 4);
		assert.deepEqual(await run('deleteRow'), [{ deleted: true }], barcode);
		assert.equal(mock.state.rows.get(BARCODES)?.length, 3);
	}
});

test('a key with / is added, and refused with the reason once it is there', T, async (t) => {
	const row = { Штрихкод: 'LOT 7/ă', Номенклатура: IDS.tshirt };
	const { mock, run } = await setup(t, { register: BARCODES, row });
	const refused = { code: 'INVALID_INPUT', message: NO_KEY_IN_ADDRESS };
	const stored = { Штрихкод: 'LOT 7/ă', Номенклатура_Key: IDS.tshirt };
	assert.deepEqual(await run('saveRow'), [stored]);
	await assert.rejects(run('saveRow'), refused);
	await assert.rejects(run('deleteRow'), refused);
	assert.deepEqual(
		writes(mock).map((r) => [r.method, r.status]),
		[
			['POST', 201],
			['POST', 400],
		],
	);
	assert.deepEqual(mock.state.rows.get(BARCODES)?.slice(3), [stored]);
});

test(
	'a key with +, ? or \\ behind a server that refuses it is explained, for a change and a deletion',
	T,
	async (t) => {
		for (const barcode of ['A+B', 'A?B', 'A\\B']) {
			const { mock, run } = await setup(t, { register: BARCODES, row: { Штрихкод: barcode } });
			mock.addRow(BARCODES, { Штрихкод: barcode });
			const refused = { code: 'INVALID_INPUT', message: NO_KEY_IN_ADDRESS };
			await assert.rejects(run('saveRow'), refused, barcode);
			await assert.rejects(run('deleteRow'), refused, barcode);
			assert.equal(mock.state.rows.get(BARCODES)?.length, 4);
		}
	},
);

test('a server base that reads an address only up to the ? is explained too', T, async (t) => {
	const { mock, ctx, fn, run } = await setup(t, { register: BARCODES, row: { Штрихкод: 'A?B' } });
	await ctx.model();
	const body = odataError('7', 'Не хватает элемента ключа Штрихкод');
	mock.set({ failNext: { status: 400, body } });
	await assert.rejects(run('deleteRow'), { code: 'INVALID_INPUT', message: NO_KEY_IN_ADDRESS });
	// A row that is not there yet is added.
	failOn(mock, fn, 'PATCH', { status: 400, body });
	assert.deepEqual(await run('saveRow'), [{ Штрихкод: 'A?B', Номенклатура_Key: null }]);
});

test('a new row whose key holds a + is added, as one with a / is', T, async (t) => {
	const { mock, run } = await setup(t, { register: BARCODES, row: { Штрихкод: 'A+B' } });
	assert.deepEqual(await run('saveRow'), [{ Штрихкод: 'A+B', Номенклатура_Key: null }]);
	assert.equal(mock.state.rows.get(BARCODES)?.length, 4);
});

test(
	'a key too long for an address of IIS is explained, and not as a wrong publication',
	T,
	async (t) => {
		// IIS takes at most 260 characters between two slashes; a row with five dimensions has more.
		const row = { Штрихкод: 'x'.repeat(230), Номенклатура: IDS.tshirt };
		const { mock, run } = await setup(t, { register: BARCODES, row });
		await assert.rejects(run('deleteRow'), code('INVALID_INPUT', /in an address/));
		assert.equal(mock.state.rows.get(BARCODES)?.length, 3);
	},
);

test('an address without OData is not taken for a missing row', T, async (t) => {
	const { mock, ctx, run } = await setup(t, { register: BARCODES, row: { Штрихкод: '1' } });
	await ctx.model();
	for (const operation of ['saveRow', 'deleteRow']) {
		mock.set({ failNext: { status: 404, body: '<html><body>Not Found</body></html>' } });
		await assert.rejects(run(operation), code('NOT_PUBLISHED'), operation);
	}
	assert.deepEqual(
		writes(mock).map((r) => r.method),
		['PATCH', 'DELETE'],
	);
});

test('a change that 1C refuses is never followed by an attempt to add the row', T, async (t) => {
	const { mock, ctx, run } = await setup(t, {
		register: RATES,
		row: { ...RATE, Валюта: IDS.eur },
	});
	await ctx.model();
	const failures: Array<[FailNext, string]> = [
		[{ status: 400, body: odataError('1', 'Неверное значение') }, 'INVALID_VALUE'],
		[{ status: 401, body: '' }, 'AUTH_FAILED'],
		[{ status: 403, body: '' }, 'ACCESS_DENIED'],
		[{ status: 409, body: '' }, 'CONFLICT'],
		[{ status: 422, body: '' }, 'BAD_QUERY'],
		[{ status: 500, body: odataError('-1', 'Нарушение прав доступа!') }, 'ACCESS_DENIED'],
		[{ status: 500, body: odataError('-1', 'Курс закрыт') }, 'REFUSED_BY_1C'],
		[{ status: 501, body: odataError('0', 'Не поддерживается') }, 'NOT_SUPPORTED'],
		[{ status: 503, body: '' }, 'UNAVAILABLE'],
		[{ status: 200, body: '{"Курс": ' }, 'BAD_RESPONSE'],
	];
	for (const [failNext, expected] of failures) {
		const before = mock.log.length;
		mock.set({ failNext });
		await assert.rejects(run('saveRow'), code(expected), expected);
		assert.deepEqual(
			mock.log.slice(before).map((r) => r.method),
			['PATCH'],
			expected,
		);
	}
	mock.set({ failNext: { status: 200, body: '<!DOCTYPE html><html></html>' } });
	await assert.rejects(
		run('saveRow'),
		code('UNEXPECTED_HTML', /it is not known whether the change was saved/),
	);
	assert.equal(mock.state.rows.get(RATES)?.length, 4);
});

test('a refused deletion is an error, not a row that was not there', T, async (t) => {
	const { mock, ctx, run } = await setup(t, {
		register: RATES,
		row: { Period: '2026-11-20', Валюта: IDS.usd },
	});
	await ctx.model();
	const failures: Array<[FailNext, string]> = [
		[{ status: 403, body: '' }, 'ACCESS_DENIED'],
		[{ status: 405, body: '' }, 'NOT_SUPPORTED'],
		[{ status: 500, body: odataError('-1', 'Строка используется') }, 'REFUSED_BY_1C'],
	];
	for (const [failNext, expected] of failures) {
		mock.set({ failNext });
		await assert.rejects(run('deleteRow'), code(expected), expected);
	}
	assert.equal(mock.state.rows.get(RATES)?.length, 4);
});

test('a failure while the new row is added is the one reported', T, async (t) => {
	const { mock, fn, run } = await setup(t, { register: RATES, row: RATE });
	failOn(mock, fn, 'POST', {
		status: 500,
		body: odataError('-1', 'Не заполнено поле "Источник"'),
	});
	await assert.rejects(run('saveRow'), (error: unknown) => {
		assert.ok(error instanceof OneCError);
		assert.equal(error.code, 'REFUSED_BY_1C');
		assert.equal(error.oneCMessage, 'Не заполнено поле "Источник"');
		return true;
	});
	assert.deepEqual(
		writes(mock).map((r) => [r.method, r.status]),
		[
			['PATCH', 404],
			['POST', 500],
		],
	);
	assert.equal(mock.state.rows.get(RATES)?.length, 4);
});

test('a change that 1C does not answer in time is not repeated and not added', T, async (t) => {
	const { mock, ctx, fn, run } = await setup(t, {
		register: RATES,
		row: { ...RATE, Валюта: IDS.eur },
	});
	await ctx.model();
	mock.set({ slowMs: 400 });
	const send = fn.helpers.httpRequestWithAuthentication;
	fn.helpers.httpRequestWithAuthentication = async function (
		this: IExecuteFunctions,
		name: string,
		options: IHttpRequestOptions,
	) {
		return await send.call(this, name, { ...options, timeout: 50 });
	} as typeof send;
	await assert.rejects(run('saveRow'), code('TIMEOUT'));
	assert.deepEqual(
		writes(mock).map((r) => r.method),
		['PATCH'],
	);
});

test(
	'the node saves a row for each item, and with Continue On Fail goes on after a wrong one',
	T,
	async (t) => {
		const mock = await startMockOData();
		t.after(() => mock.close());
		const opts: ExecuteContextOptions = {
			parameters: { resource: 'register', operation: 'saveRow', register: RATES },
			items: [{ json: {} }, { json: {} }, { json: {} }],
			itemParameters: [
				{ row: { ...RATE, Валюта: 'USD', Курс: 18.1 } },
				{ row: { Валюта: 'EUR' } },
				{ row: { ...RATE, Валюта: 'Leu' } },
			],
		};
		assert.deepEqual(await execute(mock, { ...opts, continueOnFail: true }), [
			{
				json: {
					Period: '2026-12-25T00:00:00',
					Валюта_Key: IDS.usd,
					Курс: 18.1,
					Кратность: 1,
				},
				pairedItem: { item: 0 },
			},
			{
				json: { error: `Row needs a value for each key field of ${RATES}: Period.` },
				pairedItem: { item: 1 },
			},
			{
				json: {
					error:
						'Row field Валюта: 1C has no record in Catalog_Валюты for "Leu" by name or code. Create it first, give its key, or say which field has this value, such as {"Field name":"Leu"}.',
				},
				pairedItem: { item: 2 },
			},
		]);
		await assert.rejects(execute(mock, opts), (error: unknown) => {
			assert.ok(error instanceof NodeOperationError);
			assert.equal(error.context.itemIndex, 1);
			return true;
		});
		assert.equal(mock.state.rows.get(RATES)?.length, 5);
	},
);

test('a user without the right to write gets the reason 1C gives', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	const parameters = { resource: 'register', operation: 'saveRow', register: RATES, row: RATE };
	await assert.rejects(execute(mock, { parameters }, { username: 'reader' }), (error: unknown) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, MESSAGES.ACCESS_DENIED);
		assert.match(error.description ?? '', /Нарушение прав доступа!/);
		return true;
	});
	assert.equal(mock.state.rows.get(RATES)?.length, 4);
});

test('a read-only credential and an AI agent cannot write to a register', T, async (t) => {
	const mock = await startMockOData();
	t.after(() => mock.close());
	for (const operation of ['saveRow', 'deleteRow']) {
		const parameters = { resource: 'register', operation, register: RATES, row: RATE };
		await assert.rejects(execute(mock, { parameters }, { access: 'read' }), {
			message: MESSAGES.READ_ONLY,
		});
		assert.deepEqual(await execute(mock, { parameters, nodeType: 'oneCTool' }), [
			{
				json: { error: 'TOOL_REFUSED', message: MESSAGES.TOOL_REFUSED },
				pairedItem: { item: 0 },
			},
		]);
	}
	assert.equal(mock.log.length, 0);
});

test('a constant is read whole and gives its value alone', T, async (t) => {
	const cases: Array<[string, unknown, unknown]> = [
		['Edm.String', 'Leu moldovenesc «MDL»', 'Leu moldovenesc «MDL»'],
		['Edm.Int64', '42', 42],
		['Edm.Boolean', false, false],
		['Edm.DateTime', '0001-01-01T00:00:00', null],
	];
	for (const version of [1, 2] as const) {
		for (const [edm, value, shown] of cases) {
			const { mock, ctx, run } = await setup(
				t,
				{ register: 'Constant_ОсновнаяВалюта', limit: 1 },
				{ version },
			);
			await publish(mock, ctx.model, [constant('Constant_ОсновнаяВалюта', edm)]);
			const body = { 'odata.metadata': '$metadata', value: [{ Value: value, SurrogateKey: 0 }] };
			mock.set({ failNext: { status: 200, body } });
			assert.deepEqual(await run('getRecords'), [{ Value: shown }], edm);
			const [request] = dataRequests(mock);
			assert.ok(request.path.endsWith('/Constant_ОсновнаяВалюта'));
			assert.deepEqual(request.params, [['$format', 'json']], 'any other option fails in 1C');
		}
	}
});

test('a constant that links to a record gives its key', T, async (t) => {
	const { mock, ctx, run } = await setup(t, { register: 'Constant_ОсновнойСклад' });
	await publish(mock, ctx.model, [constant('Constant_ОсновнойСклад', 'Edm.Guid', 'Value_Key')]);
	const body = { value: [{ Value_Key: IDS.warehouseCentral, SurrogateKey: 0 }] };
	mock.set({ failNext: { status: 200, body } });
	assert.deepEqual(await run('getRecords'), [{ Value_Key: IDS.warehouseCentral }]);
});

test('a constant that 1C does not give is an error or nothing, never a guess', T, async (t) => {
	const { mock, ctx, run } = await setup(t, { register: 'Constant_ОсновнаяВалюта' });
	await publish(mock, ctx.model, [constant('Constant_ОсновнаяВалюта', 'Edm.String')]);
	mock.set({ failNext: { status: 200, body: { value: [] } } });
	assert.deepEqual(await run('getRecords'), []);
	mock.set({ failNext: { status: 500, body: odataError('-1', 'Нарушение прав доступа!') } });
	await assert.rejects(run('getRecords'), code('ACCESS_DENIED'));
	for (const operation of ['balance', 'sliceLast']) {
		await assert.rejects(run(operation), code('NOT_SUPPORTED', /^This register has no /));
	}
	for (const operation of ['saveRow', 'deleteRow']) {
		await assert.rejects(run(operation), code('INVALID_INPUT', /Only an information register/));
	}
	assert.equal(writes(mock).length, 0);
});

test('a document journal is read in the order of its keys, with names', T, async (t) => {
	const journal = 'DocumentJournal_ДокументыПокупателей';
	const { mock, ctx, run } = await setup(t, { register: journal, limit: 10 });
	await publish(mock, ctx.model, [
		type(journal, ['Ref', 'Ref_Type'], {
			Ref: 'Edm.String',
			Date: 'Edm.DateTime',
			Контрагент_Key: 'Edm.Guid',
			Ref_Type: 'Edm.String',
		}),
	]);
	const row = {
		Ref: IDS.orderPosted,
		Date: '2026-11-21T14:30:00',
		Контрагент_Key: IDS.popescu,
		Ref_Type: 'StandardODATA.Document_ЗаказКлиента',
	};
	const texts = {
		Ref____Presentation: 'Заказ клиента ЗК00-000002',
		Контрагент____Presentation: 'ÎI Popescu Ion',
	};
	mock.set({ failNext: { status: 200, body: { value: [{ ...row, ...texts }] } } });
	assert.deepEqual(await run('getRecords'), [
		{ ...row, Ref_Name: 'Заказ клиента ЗК00-000002', Контрагент_Name: 'ÎI Popescu Ion' },
	]);
	const [request] = dataRequests(mock);
	assert.equal(option(request, '$select'), '**,*____Presentation');
	assert.equal(option(request, '$orderby'), 'Ref asc,Ref_Type asc');
	assert.equal(option(request, '$top'), '10');
});

test('what is neither a register, a journal nor a constant is refused', T, async (t) => {
	const cases: Array<[unknown, string, RegExp]> = [
		[
			'Catalog_Номенклатура',
			'INVALID_INPUT',
			/is not a register, a document journal or a constant/,
		],
		['Document_ЗаказКлиента', 'INVALID_INPUT', /is not a register/],
		['Document_ЗаказКлиента_Товары', 'INVALID_INPUT', /is not a register/],
		['ChartOfAccounts_Хозрасчетный', 'INVALID_INPUT', /is not a register/],
		[`${PRICES}_RecordType`, 'INVALID_INPUT', /is not a register/],
		['', 'INVALID_INPUT', /^Choose a register\.$/],
		['Constant_Нет', 'NAME_NOT_FOUND', /^Register: Constant_Нет is not in the 1C metadata/],
		[`${RATES}(1)`, 'INVALID_INPUT', /is not a valid 1C name/],
		[7, 'INVALID_INPUT', /is not a valid 1C name/],
	];
	for (const [register, expected, message] of cases) {
		const { mock, run } = await setup(t, { register, row: RATE } as IDataObject);
		for (const operation of ['getRecords', 'balance', 'saveRow', 'deleteRow']) {
			await assert.rejects(run(operation), code(expected, message), String(register));
		}
		assert.equal(dataRequests(mock).length, 0);
	}
});

test('a lost answer to Save Row or Delete Row says that it may run again', T, async (t) => {
	for (const [operation, method] of [
		['saveRow', 'PATCH'],
		['deleteRow', 'DELETE'],
	]) {
		const row = { Period: '2026-11-20T00:00', Валюта: '978', Курс: 19.77 };
		const { mock, fn, run } = await setup(t, { register: RATES, row });
		failOn(mock, fn, method, { status: 504, body: '' });
		const message = /It is not known whether 1C did this\. Running it again is safe\.$/;
		await assert.rejects(run(operation), code('UNAVAILABLE', message));
	}
});
