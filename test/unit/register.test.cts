import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject } from 'n8n-workflow';
import { OneCODataApi } from '../../credentials/OneCODataApi.credentials';
import {
	accountCodes,
	parametersNotApplied,
	runRegister,
	totalsDimensions,
	virtualTable,
} from '../../nodes/OneC/actions/register';
import { registerProperties } from '../../nodes/OneC/descriptions/register';
import {
	MAX_ACCOUNTS,
	MAX_TOTAL_ROWS,
	PAGE_SIZE,
	TOOL_MAX_LIMIT,
} from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import { parseMetadata } from '../../nodes/shared/odata/metadata';
import { createActionContext } from '../helpers/action-context.cjs';
import type { ConditionStyle, MockOData, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const STOCK = 'AccumulationRegister_ТоварыНаСкладах';
const PRICES = 'InformationRegister_ЦеныНоменклатуры';
const RATES = 'InformationRegister_КурсыВалют';
const LEDGER = 'AccountingRegister_Хозрасчетный';
const CHART = 'ChartOfAccounts_Хозрасчетный';
const TIMEOUT = { timeout: 15_000 };

async function setup(
	t: TestContext,
	parameters: IDataObject,
	opts: { style?: Exclude<ConditionStyle, 'any'>; tool?: boolean; raw?: IDataObject } = {},
) {
	const mock = await startMockOData({ conditionStyle: opts.style ?? 'query' });
	t.after(() => mock.close());
	const { ctx } = createActionContext({
		nodeType: opts.tool ? 'oneCTool' : 'oneC',
		parameters: { resource: 'register', ...parameters },
		rawParameters: opts.raw && { resource: 'register', ...opts.raw },
		credentials: {
			oneCODataApi: {
				baseUrl: `${mock.url}${TRADE_BASE}`,
				username: 'n8n',
				password: 'secret',
				virtualTableParameters: opts.style ?? 'query',
			},
		},
	});
	return { mock, ctx };
}

/** Data requests (not $metadata) whose decoded path ends with `tail`. */
function calls(mock: MockOData, tail: string): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata') && r.path.includes(tail));
}

function param(request: RequestLog, name: string): string | undefined {
	return request.params.find(([key]) => key === name)?.[1];
}

function dataRequests(mock: MockOData): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata'));
}

function code(expected: string, text?: RegExp) {
	return (error: unknown) =>
		error instanceof OneCError &&
		error.code === expected &&
		(text === undefined || text.test(error.message));
}

const guid = (key: string) => `guid'${key}'`;

test(
	'getRecords reads the _RecordType set of a recorder-subordinate register, ordered by its keys',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: STOCK,
			fields: ['Номенклатура_Key', 'ВНаличии', 'RecordType'],
			filters: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.samsung }] },
			orderBy: { rules: [{ field: 'Period', direction: 'desc' }] },
			limit: 2,
		});
		const items = await runRegister(ctx, 'getRecords');
		const [request] = calls(mock, `${STOCK}_RecordType`);
		assert.equal(
			param(request, '$select'),
			'Номенклатура_Key,ВНаличии,RecordType,Recorder,LineNumber,Recorder_Type',
		);
		assert.equal(param(request, '$filter'), `((Номенклатура_Key eq ${guid(IDS.samsung)}))`);
		assert.equal(
			param(request, '$orderby'),
			'Period desc,Recorder asc,LineNumber asc,Recorder_Type asc',
		);
		assert.equal(param(request, '$top'), '2');
		assert.deepEqual(
			items.map((item) => item.json),
			[
				{ Номенклатура_Key: IDS.samsung, ВНаличии: 3, RecordType: 'Expense' },
				{ Номенклатура_Key: IDS.samsung, ВНаличии: 15, RecordType: 'Receipt' },
			],
		);
	},
);

test('getRecords with no fields asks for ** instead of naming every field', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: STOCK, limit: 1 });
	const [item] = await runRegister(ctx, 'getRecords');
	assert.equal(param(calls(mock, `${STOCK}_RecordType`)[0], '$select'), '**');
	assert.equal(typeof item.json.ВНаличии, 'number');
	assert.equal(typeof item.json.Номенклатура_Key, 'string');
});

test(
	'getRecords with Return All pages through every record without repeating one',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, { register: STOCK, returnAll: true });
		const seeded = mock.state.rows.get(`${STOCK}_RecordType`)?.length ?? 0;
		for (let line = 1; line <= PAGE_SIZE; line++) {
			mock.addRow(`${STOCK}_RecordType`, {
				Recorder: IDS.receiptDoc,
				Recorder_Type: 'StandardODATA.Document_ПриобретениеТоваровУслуг',
				Period: '2026-11-15T09:00:00',
				LineNumber: 100 + line,
				RecordType: 'Receipt',
				Номенклатура_Key: IDS.adidas,
				Склад_Key: IDS.warehouseCentral,
				ВНаличии: 1,
			});
		}
		const items = await runRegister(ctx, 'getRecords');
		assert.equal(items.length, seeded + PAGE_SIZE);
		const keys = items.map(
			(item) => `${String(item.json.Recorder)}/${String(item.json.LineNumber)}`,
		);
		assert.equal(new Set(keys).size, items.length);
		assert.deepEqual(
			calls(mock, `${STOCK}_RecordType`).map((r) => param(r, '$select')),
			['**', 'Recorder,LineNumber,Recorder_Type', '**'],
		);
	},
);

test(
	'sliceLast sends the period as the end of that day, with the conditions',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: PRICES,
			period: '2026-10-01',
			conditions: {
				conditions: [{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung }],
			},
			fields: ['Номенклатура_Key', 'ВидЦены_Key', 'Цена'],
		});
		const items = await runRegister(ctx, 'sliceLast');
		const [request] = calls(mock, `${PRICES}_RecordType/SliceLast`);
		assert.equal(param(request, 'Period'), "datetime'2026-10-01T23:59:59'");
		assert.equal(param(request, 'Condition'), `(Номенклатура_Key eq ${guid(IDS.samsung)})`);
		// Only what is needed leaves 1C: the chosen fields, and one row more than the limit. Period is for the check.
		assert.equal(param(request, '$top'), '51');
		assert.equal(param(request, '$select'), 'Номенклатура_Key,ВидЦены_Key,Цена,Period');
		assert.deepEqual(
			items.map((item) => item.json),
			[{ Номенклатура_Key: IDS.samsung, ВидЦены_Key: IDS.priceRetail, Цена: 3199 }],
		);
	},
);

test('sliceFirst sends the period as the start of that day', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, {
		register: PRICES,
		period: '2026-10-01',
		conditions: { conditions: [{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung }] },
		fields: ['Цена'],
	});
	const items = await runRegister(ctx, 'sliceFirst');
	const [request] = calls(mock, `${PRICES}_RecordType/SliceFirst`);
	assert.equal(param(request, 'Period'), "datetime'2026-10-01T00:00:00'");
	assert.deepEqual(items.map((item) => item.json.Цена).sort(), [2700, 2999]);
});

test(
	'sliceLast on a register whose functions are bound to the set itself turns Int64 text into numbers',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, { register: RATES });
		const items = await runRegister(ctx, 'sliceLast');
		assert.equal(calls(mock, `${RATES}/SliceLast`).length, 1);
		const eur = items.find((item) => item.json.Валюта_Key === IDS.eur)?.json;
		assert.equal(eur?.Курс, 19.4);
		assert.equal(eur?.Кратность, 1);
		assert.ok(
			Object.keys(eur ?? {}).every((key) => !key.startsWith('odata.') && !key.includes('@')),
		);
	},
);

test(
	'balance at a date sends the next midnight, Dimensions and the condition, and keeps the chosen fields',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: STOCK,
			period: '2026-11-01',
			dimensions: ['Номенклатура'],
			conditions: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.samsung }] },
			fields: ['ВНаличииBalance'],
		});
		const items = await runRegister(ctx, 'balance');
		const [request] = calls(mock, `${STOCK}/Balance`);
		assert.equal(param(request, 'Period'), "datetime'2026-11-02T00:00:00'");
		assert.equal(param(request, 'Dimensions'), 'Номенклатура');
		assert.equal(param(request, 'Condition'), `(Номенклатура_Key eq ${guid(IDS.samsung)})`);
		assert.deepEqual(
			items.map((item) => item.json),
			[{ Номенклатура_Key: IDS.samsung, ВНаличииBalance: 18 }],
		);
	},
);

test(
	'an empty Period is now in the workflow time zone for sliceLast and balance, and unsent for sliceFirst',
	TIMEOUT,
	async (t) => {
		// 10:00 in Europe/Chisinau, the workflow time zone of the fake context.
		t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
		const now = "datetime'2026-11-24T10:00:00'";
		const prices = await setup(t, {
			register: PRICES,
			conditions: {
				conditions: [
					{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung },
					{ field: 'ВидЦены_Key', operator: 'eq', value: IDS.priceRetail },
				],
			},
			fields: ['Цена'],
		});
		prices.mock.addRow(`${PRICES}_RecordType`, {
			Recorder: '00000f01-1c4a-11ef-80c4-00155d0a0b00',
			Recorder_Type: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
			Period: '2026-12-15T00:00:00',
			LineNumber: 1,
			Номенклатура_Key: IDS.samsung,
			ВидЦены_Key: IDS.priceRetail,
			Цена: 2499,
		});
		const latest = await runRegister(prices.ctx, 'sliceLast');
		assert.deepEqual(
			latest.map((item) => item.json),
			[{ Цена: 2999 }],
		);
		assert.equal(param(calls(prices.mock, 'SliceLast')[0], 'Period'), now);
		const first = await runRegister(prices.ctx, 'sliceFirst');
		assert.deepEqual(
			first.map((item) => item.json),
			[{ Цена: 3199 }],
		);
		assert.equal(param(calls(prices.mock, 'SliceFirst')[0], 'Period'), undefined);

		const stock = await setup(t, {
			register: STOCK,
			dimensions: ['Номенклатура'],
			conditions: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.bosch }] },
			fields: ['ВНаличииBalance'],
		});
		stock.mock.addRow(`${STOCK}_RecordType`, {
			Recorder: '00000f02-1c4a-11ef-80c4-00155d0a0b00',
			Recorder_Type: 'StandardODATA.Document_РеализацияТоваровУслуг',
			Period: '2026-12-20T10:00:00',
			LineNumber: 1,
			RecordType: 'Expense',
			Номенклатура_Key: IDS.bosch,
			Склад_Key: IDS.warehouseCentral,
			ВНаличии: 4,
		});
		const balance = await runRegister(stock.ctx, 'balance');
		assert.deepEqual(
			balance.map((item) => item.json),
			[{ Номенклатура_Key: IDS.bosch, ВНаличииBalance: 4 }],
		);
		assert.equal(param(calls(stock.mock, `${STOCK}/Balance`)[0], 'Period'), now);
	},
);

test(
	'sliceLast and sliceFirst fail with CONFIGURATION when 1C answers rows outside the Period',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: PRICES,
			period: '2026-10-01',
			fields: ['Цена'],
		});
		mock.set({ ignoreParameters: true });
		const ignored = code('CONFIGURATION', /did not apply the virtual-table parameters/);
		// The latest Samsung price is from 1 Nov, the first one from 1 Sep.
		await assert.rejects(runRegister(ctx, 'sliceLast'), ignored);
		await assert.rejects(runRegister(ctx, 'sliceFirst'), ignored);
		// A row without Period cannot show it, so it passes.
		mock.set({ failNext: { status: 200, body: { value: [{ Цена: 2999 }] } } });
		const items = await runRegister(ctx, 'sliceFirst');
		assert.deepEqual(
			items.map((item) => item.json),
			[{ Цена: 2999 }],
		);
	},
);

test('in the path styles the slice error names the two other styles', TIMEOUT, async (t) => {
	for (const style of ['path', 'pathDoubled'] as const) {
		const { mock, ctx } = await setup(
			t,
			{ register: PRICES, period: '2026-10-01', fields: ['Цена'] },
			{ style },
		);
		mock.set({ ignoreParameters: true });
		await assert.rejects(runRegister(ctx, 'sliceLast'), {
			code: 'CONFIGURATION',
			message: parametersNotApplied(style).message,
		});
	}
});

test('a slice row dated exactly at the Period passes', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, {
		register: PRICES,
		period: '2026-11-01T00:00',
		conditions: { conditions: [{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung }] },
		fields: ['Цена'],
	});
	// The prices of 1 Nov are dated 2026-11-01T00:00:00, the Period itself.
	for (const operation of ['sliceLast', 'sliceFirst']) {
		const items = await runRegister(ctx, operation);
		assert.deepEqual(items.map((item) => item.json.Цена).sort(), [2700, 2999], operation);
	}
	// Only the first 19 characters of Period count, so a fraction of a second is not later.
	const row = { Period: '2026-11-01T00:00:00.000', Цена: 2999 };
	mock.set({ failNext: { status: 200, body: { value: [row] } } });
	const items = await runRegister(ctx, 'sliceLast');
	assert.deepEqual(
		items.map((item) => item.json),
		[{ Цена: 2999 }],
	);
});

test('the dimensions of an accounting register are found under both sides of its records', () => {
	const model = parseMetadata(readFileSync('test/fixtures/edmx/ut-shape.xml', 'utf8'));
	const { fn } = virtualTable(model, LEDGER, 'Balance');
	assert.deepEqual(totalsDimensions(model, LEDGER, fn), ['Организация', 'Валюта']);
	// Turnovers also have a currency of the other side, and a field of 1C itself that is no dimension.
	const result = model.complexTypes.get(String(fn.returnType).slice('Collection('.length, -1));
	for (const [name, type] of [
		['ВалютаBalanced_Key', 'Edm.Guid'],
		['PeriodAdjustment', 'Edm.Boolean'],
	]) {
		result?.push({ name, type, nullable: true });
	}
	assert.deepEqual(totalsDimensions(model, LEDGER, fn), [
		'Организация',
		'Валюта',
		'ВалютаBalanced',
	]);
});

test('the CONFIGURATION message names the credential setting and the two other styles', () => {
	const setting = new OneCODataApi().properties.find((p) => p.name === 'virtualTableParameters');
	const options = (setting?.options ?? []).flatMap((option) =>
		'value' in option ? [{ name: option.name, value: option.value }] : [],
	);
	assert.equal(options.length, 3);
	for (const { value } of options) {
		const others = options.flatMap((option) => (option.value === value ? [] : [option.name]));
		assert.equal(
			parametersNotApplied(value as 'query' | 'path' | 'pathDoubled').message,
			`1C did not apply the virtual-table parameters. Set ${setting?.displayName} in the credential to ${others.join(' or ')}.`,
		);
	}
});

test(
	'balance asks for one row more than the limit and marks the last one truncated',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, { register: STOCK, limit: 2 });
		const items = await runRegister(ctx, 'balance');
		const [request] = calls(mock, `${STOCK}/Balance`);
		assert.equal(param(request, '$top'), '3');
		assert.deepEqual(
			items.map((item) => item.json.truncated),
			[undefined, true],
		);
	},
);

test(
	'Return All keeps every virtual-table row in normal mode only; without it Limit marks its cut',
	TIMEOUT,
	async (t) => {
		const returnAll = registerProperties.find((p) => p.name === 'returnAll');
		assert.deepEqual(returnAll?.displayOptions?.show?.operation, [
			'getRecords',
			'sliceLast',
			'sliceFirst',
			'balance',
			'turnovers',
			'balanceAndTurnovers',
		]);
		const parameters = { register: PRICES, period: '2026-11-24', fields: ['Цена'], limit: 5 };
		const all = await setup(t, { ...parameters, returnAll: true });
		const items = await runRegister(all.ctx, 'sliceLast');
		assert.equal(items.length, 13);
		assert.ok(items.every((item) => !('truncated' in item.json)));
		const tool = await setup(t, { ...parameters, returnAll: true }, { tool: true });
		const cut = await runRegister(tool.ctx, 'sliceLast');
		assert.deepEqual(
			cut.map((item) => item.json.truncated),
			[undefined, undefined, undefined, undefined, true],
		);
	},
);

test('Return All on a virtual table refuses more than MAX_TOTAL_ROWS rows', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: RATES, fields: ['Курс'], returnAll: true });
	await ctx.model();
	const rows = Array.from({ length: MAX_TOTAL_ROWS + 1 }, () => ({ Курс: 19.4 }));
	mock.set({ failNext: { status: 200, body: { value: rows } } });
	await assert.rejects(
		runRegister(ctx, 'sliceLast'),
		code('INVALID_INPUT', new RegExp(`More than ${MAX_TOTAL_ROWS} rows`)),
	);
});

test(
	'turnovers and balanceAndTurnovers send the start and the end of the period',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: STOCK,
			startPeriod: '2026-11-01',
			endPeriod: '2026-11-30',
			dimensions: ['Номенклатура'],
			conditions: { conditions: [{ field: 'Номенклатура', operator: 'eq', value: IDS.samsung }] },
		});
		const [turnover] = await runRegister(ctx, 'turnovers');
		assert.equal(turnover.json.ВНаличииTurnover, -3);
		assert.equal(turnover.json.ВНаличииExpense, 3);
		const [both] = await runRegister(ctx, 'balanceAndTurnovers');
		assert.equal(both.json.ВНаличииOpeningBalance, 18);
		assert.equal(both.json.ВНаличииClosingBalance, 15);
		for (const request of [
			...calls(mock, `${STOCK}/Turnovers`),
			...calls(mock, `${STOCK}/BalanceAndTurnovers`),
		]) {
			assert.equal(param(request, 'StartPeriod'), "datetime'2026-11-01T00:00:00'");
			assert.equal(param(request, 'EndPeriod'), "datetime'2026-11-30T23:59:59'");
		}
	},
);

test(
	'turnovers without the end of the period is refused before any request',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, { register: STOCK, startPeriod: '2026-11-01' });
		await assert.rejects(runRegister(ctx, 'turnovers'), code('INVALID_INPUT'));
		assert.equal(dataRequests(mock).length, 0);
	},
);

test(
	'balance of an accounting register resolves account codes with their subaccounts',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, { register: LEDGER, accountCodes: '216, 217' });
		const items = await runRegister(ctx, 'balance');
		const [lookup] = calls(mock, CHART);
		assert.equal(
			param(lookup, '$filter'),
			"Code eq '216' or startswith(Code, '216') or Code eq '217' or startswith(Code, '217')",
		);
		const [balance] = calls(mock, `${LEDGER}/Balance`);
		assert.equal(param(balance, 'AccountCondition')?.split(' or ').length, 4);
		const total = items.reduce((sum, item) => sum + Number(item.json.КоличествоBalanceDr), 0);
		assert.equal(total, 22);
		assert.ok(items.every((item) => item.json.Account_Key !== IDS.accounts['221']));
	},
);

test(
	'account codes never build an OR chain over 10: two alternatives per code, ten accounts per call',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(t, {
			register: LEDGER,
			accountCodes: '211, 216, 217, 221, 2111, 2112',
		});
		await runRegister(ctx, 'balance');
		const lookups = calls(mock, CHART).map((r) => param(r, '$filter')?.split(' or ').length);
		assert.deepEqual(lookups, [10, 2]);
		const balances = calls(mock, `${LEDGER}/Balance`).map(
			(r) => param(r, 'AccountCondition')?.split(' or ').length,
		);
		assert.deepEqual(balances, [10, 5]);
	},
);

test(
	'account codes read the next group of accounts when the limit is just reached, to mark the cut',
	TIMEOUT,
	async (t) => {
		// 211 gives ten accounts (211 and 2111 to 2119), so 216 comes in a second Balance call.
		const { mock, ctx } = await setup(t, { register: LEDGER, accountCodes: '211, 216', limit: 1 });
		mock.addRow(`${LEDGER}_RecordType`, {
			Recorder: IDS.openingDoc,
			Recorder_Type: 'StandardODATA.Document_ВводОстатков',
			Period: '2026-01-01T00:00:00',
			LineNumber: 8,
			AccountDr_Key: IDS.accounts['2111'],
			ExtDimensionDr1: IDS.samsung,
			ExtDimensionDr1_Type: 'StandardODATA.Catalog_Номенклатура',
			КоличествоDr: 1,
			Сумма: 2500,
		});
		const items = await runRegister(ctx, 'balance');
		assert.equal(calls(mock, `${LEDGER}/Balance`).length, 2);
		assert.deepEqual(
			items.map((item) => item.json.truncated),
			[true],
		);
	},
);

test('an account code may have letters of any alphabet', () => {
	assert.deepEqual(accountCodes('МЦ.04, 211.1,УСН, MC1 ', 'Account Codes'), [
		'МЦ.04',
		'211.1',
		'УСН',
		'MC1',
	]);
	for (const wrong of ["211' or 1 eq 1", '211;216', 'x'.repeat(21)]) {
		assert.throws(
			() => accountCodes(wrong, 'Account Codes'),
			code('INVALID_INPUT', /^Account Codes: enter at most 10 account codes/),
		);
	}
});

test('more accounts than MAX_ACCOUNTS are refused, never truncated', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: LEDGER, accountCodes: '211, 216, 217' });
	for (let i = 1; i <= 7; i++) mock.addRow(CHART, { Code: `216${i}`, Description: `Товары ${i}` });
	await assert.rejects(
		runRegister(ctx, 'balance'),
		code('CONFIGURATION', new RegExp(`more than ${MAX_ACCOUNTS} accounts`)),
	);
	assert.equal(calls(mock, `${LEDGER}/Balance`).length, 0);
});

test('a parameter the virtual table lacks is refused before any request', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: STOCK, accountCodes: '216' });
	await assert.rejects(runRegister(ctx, 'balance'), code('INVALID_INPUT', /Account Codes/));
	assert.equal(dataRequests(mock).length, 0);
});

test('a register without the virtual table is NOT_SUPPORTED', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: 'InformationRegister_Штрихкоды' });
	await assert.rejects(
		runRegister(ctx, 'balance'),
		code('NOT_SUPPORTED', /This register has no Balance table/),
	);
	// 1C declares the slices on every information register, and has them only on one with periods.
	for (const [operation, name] of [
		['sliceLast', 'SliceLast'],
		['sliceFirst', 'SliceFirst'],
	]) {
		await assert.rejects(
			runRegister(ctx, operation),
			code('NOT_SUPPORTED', new RegExp(`This register has no ${name} table`)),
		);
	}
	assert.equal(dataRequests(mock).length, 0);
});

test('virtualTable sends only the arguments its function declares', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, {});
	const table = virtualTable(await ctx.model(), PRICES, 'SliceLast');
	await table.call(ctx, [
		{ name: 'Period', literal: "datetime'2026-11-24T00:00:00'" },
		{ name: 'Dimensions', literal: "'Номенклатура'" },
	]);
	const [request] = calls(mock, `${PRICES}_RecordType/SliceLast`);
	assert.equal(param(request, 'Period'), "datetime'2026-11-24T00:00:00'");
	assert.equal(param(request, 'Dimensions'), undefined);
	await assert.rejects(
		table.call(ctx, [{ name: 'Dimensions', literal: "'Номенклатура'", parameter: 'Dimensions' }]),
		code('INVALID_INPUT', /Dimensions/),
	);
	assert.equal(calls(mock, 'SliceLast').length, 1);
});

for (const style of ['query', 'path', 'pathDoubled'] as const) {
	test(`the ${style} condition style passes the mock in its strict mode`, TIMEOUT, async (t) => {
		const { mock, ctx } = await setup(
			t,
			{
				register: PRICES,
				period: '2026-11-24',
				conditions: {
					conditions: [
						{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung },
						{ field: 'ВидЦены_Key', operator: 'eq', value: IDS.priceRetail },
					],
				},
				fields: ['Цена'],
			},
			{ style },
		);
		const items = await runRegister(ctx, 'sliceLast');
		assert.deepEqual(
			items.map((item) => item.json),
			[{ Цена: 2999 }],
		);
		const [request] = calls(mock, 'SliceLast');
		if (style === 'query') {
			assert.ok(request.path.endsWith('/SliceLast'));
		} else {
			assert.deepEqual(
				request.params.filter(([name]) => !name.startsWith('$')),
				[],
			);
			assert.equal(request.path.includes("guid''"), style === 'pathDoubled');
		}
	});
}

test(
	'the path styles refuse a text condition value, so a quote, comma or parenthesis cannot end an argument',
	TIMEOUT,
	async (t) => {
		for (const style of ['path', 'pathDoubled'] as const) {
			const { mock, ctx } = await setup(
				t,
				{
					register: PRICES,
					conditions: {
						conditions: [
							{
								field: 'Recorder_Type',
								operator: 'eq',
								value: "x'),Period=datetime'2000-01-01T00:00:00'",
							},
						],
					},
				},
				{ style },
			);
			await assert.rejects(runRegister(ctx, 'sliceLast'), code('INVALID_INPUT', /URL path/));
			assert.equal(dataRequests(mock).length, 0);
		}
	},
);

test('a virtual-table answer without a value array is BAD_RESPONSE', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: STOCK });
	await ctx.model();
	mock.set({ failNext: { status: 200, body: { value: 'no rows' } } });
	await assert.rejects(runRegister(ctx, 'balance'), code('BAD_RESPONSE'));
});

test('tool mode needs chosen fields and refuses before any request', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: STOCK }, { tool: true });
	await assert.rejects(runRegister(ctx, 'balance'), code('INVALID_INPUT', /fields the AI may see/));
	assert.equal(mock.log.length, 0);
});

test(
	'tool mode refuses a text value that an expression sets in a virtual-table condition',
	TIMEOUT,
	async (t) => {
		const parameters = {
			register: PRICES,
			fields: ['Цена'],
			conditions: { conditions: [{ field: 'Recorder', operator: 'eq', value: "x',Period=" }] },
		};
		const raw = {
			...parameters,
			conditions: {
				conditions: [{ field: 'Recorder', operator: 'eq', value: "={{ $fromAI('recorder') }}" }],
			},
		};
		const { mock, ctx } = await setup(t, parameters, { tool: true, raw });
		await assert.rejects(runRegister(ctx, 'sliceLast'), code('TOOL_REFUSED'));
		assert.equal(dataRequests(mock).length, 0);
	},
);

test('tool mode sends a text condition value typed in the node', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(
		t,
		{
			register: PRICES,
			period: '2026-11-24',
			fields: ['Цена'],
			conditions: {
				conditions: [
					{
						field: 'Recorder_Type',
						operator: 'eq',
						value: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
					},
					{ field: 'Номенклатура_Key', operator: 'eq', value: IDS.samsung },
					{ field: 'ВидЦены_Key', operator: 'eq', value: IDS.priceRetail },
				],
			},
		},
		{ tool: true },
	);
	const items = await runRegister(ctx, 'sliceLast');
	assert.deepEqual(
		items.map((item) => item.json),
		[{ Цена: 2999 }],
	);
	assert.match(
		param(calls(mock, 'SliceLast')[0], 'Condition') ?? '',
		/^\(Recorder_Type eq 'StandardODATA\.Document_УстановкаЦенНоменклатуры'\) and /,
	);
});

test('tool mode getRecords keeps only the chosen fields of each row', TIMEOUT, async (t) => {
	const { mock, ctx } = await setup(t, { register: RATES, fields: ['Курс'] }, { tool: true });
	await ctx.model();
	// A proxy or an extension may answer with more fields than $select asked for.
	const row = { Курс: 19.35, ЦенаЗакупки: 1850.5, КомментарийМенеджера: 'marja 40%' };
	mock.set({ failNext: { status: 200, body: { value: [row] } } });
	const items = await runRegister(ctx, 'getRecords');
	assert.deepEqual(
		items.map((item) => item.json),
		[{ Курс: 19.35 }],
	);
});

test(
	'tool mode getRecords caps the limit, ignores Return All and sends allowedOnly',
	TIMEOUT,
	async (t) => {
		const { mock, ctx } = await setup(
			t,
			{ register: STOCK, fields: ['ВНаличии'], returnAll: true, limit: 500 },
			{ tool: true },
		);
		await runRegister(ctx, 'getRecords');
		const [request] = calls(mock, `${STOCK}_RecordType`);
		// One row more than the limit shows whether the list was cut.
		assert.equal(param(request, '$top'), String(TOOL_MAX_LIMIT + 1));
		assert.equal(param(request, 'allowedOnly'), 'true');
	},
);

test('tool mode getRecords says when more records match than the limit', TIMEOUT, async (t) => {
	const parameters = { register: STOCK, fields: ['ВНаличии'], limit: 2 };
	const marks = async (tool: boolean) => {
		const { ctx } = await setup(t, parameters, { tool });
		return (await runRegister(ctx, 'getRecords')).map((item) => item.json.truncated);
	};
	assert.deepEqual(await marks(true), [undefined, true]);
	assert.deepEqual(await marks(false), [undefined, undefined]);
});

test('the virtual-table Limit hides while Return All is on', () => {
	const limit = registerProperties.find(
		(p) => p.name === 'limit' && p.displayOptions?.show?.operation?.includes('balance'),
	);
	assert.deepEqual(limit?.displayOptions?.show?.returnAll, [false]);
});

test('one Limit shows wherever Return All does, while Return All is off', () => {
	const returnAll = registerProperties.find((p) => p.name === 'returnAll');
	const limits = registerProperties.filter((p) => p.name === 'limit');
	assert.deepEqual(
		limits.map((p) => p.displayOptions?.show),
		[{ ...returnAll?.displayOptions?.show, returnAll: [false] }],
	);
});

test(
	'tool mode refuses a text condition when an expression sets the whole condition list',
	TIMEOUT,
	async (t) => {
		const value = 'StandardODATA.Document_УстановкаЦенНоменклатуры';
		const parameters = {
			register: PRICES,
			fields: ['Цена'],
			conditions: { conditions: [{ field: 'Recorder_Type', operator: 'eq', value }] },
		};
		const raw = { ...parameters, conditions: "={{ $('Chat').first().json.conditions }}" };
		const { mock, ctx } = await setup(t, parameters, { tool: true, raw });
		await assert.rejects(runRegister(ctx, 'sliceLast'), code('TOOL_REFUSED'));
		assert.equal(dataRequests(mock).length, 0);
	},
);
