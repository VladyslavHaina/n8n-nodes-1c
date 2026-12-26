import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { runProduct } from '../../nodes/OneC/actions/product';
import { parametersNotApplied } from '../../nodes/OneC/actions/register';
import { MAX_OR_VALUES, PRODUCT_MAX_LIMIT } from '../../nodes/shared/constants';
import { OneCError } from '../../nodes/shared/odata/errors';
import type { EdmEntityType } from '../../nodes/shared/types';
import { createActionContext } from '../helpers/action-context.cjs';
import type { MockOData, RequestLog } from '../mock/odata-server.cjs';
import { IDS, startMockOData, TRADE_BASE } from '../mock/odata-server.cjs';

const CATALOG = 'Catalog_Номенклатура';
const TIMEOUT = { timeout: 15_000 };

type Style = 'query' | 'path' | 'pathDoubled';

async function startMock(t: TestContext, style: Style = 'query'): Promise<MockOData> {
	const mock = await startMockOData({ conditionStyle: style });
	t.after(() => mock.close());
	return mock;
}

function contextFor(
	mock: MockOData,
	parameters: IDataObject,
	opts: { style?: Style; tool?: boolean } = {},
) {
	return createActionContext({
		nodeType: opts.tool ? 'oneCTool' : 'oneC',
		parameters: {
			resource: 'product',
			operation: 'checkAvailability',
			priceType: IDS.priceRetail,
			...parameters,
		},
		credentials: {
			oneCODataApi: {
				baseUrl: `${mock.url}${TRADE_BASE}`,
				username: 'n8n',
				password: 'secret',
				virtualTableParameters: opts.style ?? 'query',
			},
		},
	}).ctx;
}

async function check(
	mock: MockOData,
	parameters: IDataObject,
	opts: { style?: Style; tool?: boolean } = {},
): Promise<IDataObject> {
	const items = await runProduct(contextFor(mock, parameters, opts), 'checkAvailability');
	assert.equal(items.length, 1);
	return items[0].json;
}

function calls(mock: MockOData, tail: string): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata') && r.path.includes(tail));
}

function dataRequests(mock: MockOData): RequestLog[] {
	return mock.log.filter((r) => !r.path.endsWith('$metadata'));
}

function param(request: RequestLog, name: string): string | undefined {
	return request.params.find(([key]) => key === name)?.[1];
}

function code(expected: string, text?: RegExp) {
	return (error: unknown) =>
		error instanceof OneCError &&
		error.code === expected &&
		(text === undefined || text.test(error.message));
}

const itemsOf = (result: IDataObject) => result.items as IDataObject[];
const byName = (result: IDataObject, part: string) =>
	itemsOf(result).find((item) => String(item.name).includes(part));

test(
	'accumulation mode finds the item, sums its stock over all warehouses and takes the latest price',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const result = await check(mock, { searchText: '  Samsung ', stockDisplay: 'exact' });
		assert.equal(result.query, 'Samsung');
		assert.equal(result.found, 1);
		assert.equal(result.currency, 'MDL');
		assert.match(String(result.priceLabels), /^currency and pricesIncludeVat are settings of this/);
		assert.equal(typeof result.asOf, 'string');
		assert.deepEqual(itemsOf(result), [
			{
				id: IDS.samsung,
				name: 'Смартфон Samsung Galaxy A15',
				code: '000000011',
				article: 'SM-A155F',
				available: true,
				quantity: 15,
				price: 2999,
				currency: 'MDL',
				pricesIncludeVat: true,
			},
		]);
		const [items] = calls(mock, `/${CATALOG}`);
		assert.equal(param(items, 'allowedOnly'), 'true');
		assert.equal(param(items, '$top'), '6');
		assert.equal(param(items, '$select'), 'Ref_Key,Description,Code,Артикул');
		assert.match(
			param(items, '$filter') ?? '',
			/Code eq 'Samsung'\) and \(IsFolder eq false\) and \(DeletionMark eq false\)$/,
		);
		const [balance] = calls(mock, '/Balance');
		assert.equal(param(balance, 'Dimensions'), 'Номенклатура');
		assert.equal(param(balance, 'Condition'), `(Номенклатура_Key eq guid'${IDS.samsung}')`);
		const [slice] = calls(mock, '/SliceLast');
		assert.match(
			param(slice, 'Condition') ?? '',
			new RegExp(`ВидЦены_Key eq guid'${IDS.priceRetail}'`),
		);
	},
);

test(
	'price and stock leave out records dated after now in the workflow time zone',
	TIMEOUT,
	async (t) => {
		// 10:00 in Europe/Chisinau, the workflow time zone of the fake context.
		t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
		const mock = await startMock(t);
		const recorded = (recorder: string, type: string, period: string) => ({
			Recorder: recorder,
			Recorder_Type: `StandardODATA.${type}`,
			Period: period,
			LineNumber: 1,
		});
		mock.addRow('InformationRegister_ЦеныНоменклатуры_RecordType', {
			...recorded(
				'00000f01-1c4a-11ef-80c4-00155d0a0b00',
				'Document_УстановкаЦенНоменклатуры',
				'2026-12-15T00:00:00',
			),
			Номенклатура_Key: IDS.samsung,
			ВидЦены_Key: IDS.priceRetail,
			Цена: 2499,
		});
		mock.addRow('AccumulationRegister_ТоварыНаСкладах_RecordType', {
			...recorded(
				'00000f02-1c4a-11ef-80c4-00155d0a0b00',
				'Document_РеализацияТоваровУслуг',
				'2026-12-20T10:00:00',
			),
			RecordType: 'Expense',
			Номенклатура_Key: IDS.bosch,
			Склад_Key: IDS.warehouseCentral,
			ВНаличии: 4,
		});
		mock.addRow('AccountingRegister_Хозрасчетный_RecordType', {
			...recorded(
				'00000f02-1c4a-11ef-80c4-00155d0a0b00',
				'Document_РеализацияТоваровУслуг',
				'2026-12-20T10:00:00',
			),
			AccountCr_Key: IDS.accounts['216'],
			ExtDimensionCr1: IDS.bosch,
			ExtDimensionCr1_Type: `StandardODATA.${CATALOG}`,
			ExtDimensionCr2: IDS.warehouseCentral,
			ExtDimensionCr2_Type: 'StandardODATA.Catalog_Склады',
			КоличествоCr: 4,
			Сумма: 22000,
		});
		const samsung = await check(mock, { searchText: 'Samsung', stockDisplay: 'exact' });
		assert.equal(itemsOf(samsung)[0].price, 2999);
		const bosch = await check(mock, { searchText: 'Bosch', stockDisplay: 'exact' });
		assert.equal(itemsOf(bosch)[0].quantity, 4);
		const accounting = await check(mock, {
			searchText: 'Bosch',
			stockSource: 'accounting',
			stockDisplay: 'exact',
		});
		assert.equal(itemsOf(accounting)[0].quantity, 4);
		const tables = [...calls(mock, '/SliceLast'), ...calls(mock, '/Balance')];
		for (const register of ['ЦеныНоменклатуры', 'ТоварыНаСкладах', 'Хозрасчетный']) {
			assert.ok(
				tables.some((request) => request.path.includes(register)),
				register,
			);
		}
		for (const request of tables) {
			assert.equal(param(request, 'Period'), "datetime'2026-11-24T10:00:00'", request.path);
		}
	},
);

test(
	'selected warehouses are filtered in code and never sent in the Condition',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const result = await check(mock, {
			searchText: 'Samsung',
			stockDisplay: 'exact',
			warehouses: [IDS.warehouseBalti],
		});
		assert.equal(itemsOf(result)[0].quantity, 3);
		const [balance] = calls(mock, '/Balance');
		assert.equal(param(balance, 'Dimensions'), 'Номенклатура,Склад');
		assert.doesNotMatch(param(balance, 'Condition') ?? '', /Склад/);
	},
);

test('Subtract Fields take reserved stock off the quantity', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	// The mock's stock register has one resource, so it also plays the reserve that holds it all.
	const reserved = { searchText: 'Samsung', stockSubtractFields: ['ВНаличииBalance'] };
	const exact = await check(mock, { ...reserved, stockDisplay: 'exact' });
	assert.deepEqual([itemsOf(exact)[0].available, itemsOf(exact)[0].quantity], [false, 0]);
	assert.equal(itemsOf(await check(mock, reserved))[0].stock, 'out of stock');
});

test(
	'stock display shows in or out of stock, bands with the low threshold, or the exact quantity',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const stockOf = async (extra: IDataObject) => {
			const result = await check(mock, { searchText: 'Смартфон', ...extra });
			return ['Samsung', 'Xiaomi'].map((name) => {
				const { available, stock, quantity } = byName(result, name) ?? {};
				return { available, stock, quantity };
			});
		};
		assert.deepEqual(await stockOf({ stockDisplay: 'yesNo' }), [
			{ available: true, stock: 'in stock', quantity: undefined },
			{ available: false, stock: 'out of stock', quantity: undefined },
		]);
		assert.deepEqual(await stockOf({ stockDisplay: 'bands', lowStockThreshold: 15 }), [
			{ available: true, stock: 'low', quantity: undefined },
			{ available: false, stock: 'out of stock', quantity: undefined },
		]);
		assert.deepEqual(await stockOf({ stockDisplay: 'exact' }), [
			{ available: true, stock: undefined, quantity: 15 },
			{ available: false, stock: undefined, quantity: 0 },
		]);
	},
);

test(
	'an item with several prices of the price type gets price null and priceVaries',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const result = await check(mock, { searchText: 'Tricou' });
		const [item] = itemsOf(result);
		assert.equal(item.price, null);
		assert.equal(item.priceVaries, true);
	},
);

test(
	'services and sets show as not tracked instead of out of stock, and keep their price',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		let line = 20;
		const priced = (fields: IDataObject, price: number) => {
			const item = mock.addRow(CATALOG, fields);
			mock.addRow('InformationRegister_ЦеныНоменклатуры_RecordType', {
				Recorder: IDS.priceDoc,
				Recorder_Type: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
				Period: '2026-11-01T00:00:00',
				LineNumber: line++,
				Номенклатура_Key: item.Ref_Key,
				ВидЦены_Key: IDS.priceRetail,
				Цена: price,
			});
		};
		// Predefined stands in for the yes/no Услуга flag of accounting configurations.
		priced(
			{ Description: 'Garanție extinsă Samsung', ВидНоменклатуры: 'Услуга', Predefined: true },
			199,
		);
		priced({ Description: 'Set cadou Samsung', ВидНоменклатуры: 'Набор' }, 3299);
		const stockOf = async (extra: IDataObject) => {
			const result = await check(mock, { searchText: 'Samsung', ...extra });
			return itemsOf(result).map(({ available, stock, quantity, price }) => [
				available,
				stock ?? quantity,
				price,
			]);
		};
		const notTracked = [
			[null, 'not tracked', 199],
			[null, 'not tracked', 3299],
		];
		const byType = { stockItemTypeField: 'ВидНоменклатуры' };
		assert.deepEqual(await stockOf(byType), [...notTracked, [true, 'in stock', 2999]]);
		assert.deepEqual(await stockOf({ ...byType, stockDisplay: 'exact' }), [
			...notTracked,
			[true, 15, 2999],
		]);
		const [items] = calls(mock, `/${CATALOG}`).slice(-1);
		assert.equal(param(items, '$select'), 'Ref_Key,Description,Code,Артикул,ВидНоменклатуры');
		assert.deepEqual(await stockOf({ stockItemTypeField: '' }), [
			[false, 'out of stock', 199],
			[false, 'out of stock', 3299],
			[true, 'in stock', 2999],
		]);
		assert.deepEqual(
			await stockOf({ stockSource: 'accounting', accountingItemTypeField: 'Predefined' }),
			[
				[null, 'not tracked', 199],
				[false, 'out of stock', 3299],
				[true, 'in stock', 2999],
			],
		);
	},
);

test(
	'masina finds Mașină and Maşină, and finds nothing when diacritics count',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const result = await check(mock, { searchText: 'masina' });
		assert.deepEqual(
			itemsOf(result)
				.map((item) => item.id)
				.sort(),
			[IDS.bosch, IDS.singer].sort(),
		);
		mock.log.length = 0;
		const none = await check(mock, { searchText: 'masina', ignoreDiacritics: false });
		assert.deepEqual(
			{ ...none, asOf: undefined },
			{ query: 'masina', found: 0, more: false, items: [], asOf: undefined },
		);
		assert.equal(calls(mock, '/Balance').length + calls(mock, '/SliceLast').length, 0);
	},
);

test(
	'accounting mode resolves the accounts once, chunks them by 10 and casts item keys to the catalog',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const ctx = contextFor(mock, {
			searchText: 'Samsung',
			stockSource: 'accounting',
			stockDisplay: 'exact',
		});
		const [first] = await runProduct(ctx, 'checkAvailability');
		await runProduct(ctx, 'checkAvailability');
		assert.equal(itemsOf(first.json)[0].quantity, 15);
		assert.equal(calls(mock, '/ChartOfAccounts_Хозрасчетный').length, 1);
		const balances = calls(mock, '/AccountingRegister_Хозрасчетный/Balance');
		assert.deepEqual(
			balances.slice(0, 2).map((r) => param(r, 'AccountCondition')?.split(' or ').length),
			[10, 4],
		);
		assert.equal(
			param(balances[0], 'Condition'),
			`ExtDimension1 eq cast(guid'${IDS.samsung}','${CATALOG}')`,
		);
	},
);

test(
	'in tool mode the account lookup reads only the accounts the 1C user may see',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const result = await check(
			mock,
			{ searchText: 'Samsung', stockSource: 'accounting' },
			{ tool: true },
		);
		assert.equal(itemsOf(result)[0].stock, 'in stock');
		const [accounts] = calls(mock, '/ChartOfAccounts_Хозрасчетный');
		assert.equal(param(accounts, 'allowedOnly'), 'true');
	},
);

test('items come in name order, and more says that other items match too', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	for (const name of ['Televizor Zeta 55', 'Televizor Alfa 43', 'Televizor Beta 50']) {
		mock.addRow(CATALOG, { Description: name, ВидНоменклатуры: 'Товар' });
	}
	const search = async (limit: number) => {
		const result = await check(mock, { searchText: 'televizor', maxProducts: limit });
		return { found: result.found, more: result.more, names: itemsOf(result).map((i) => i.name) };
	};
	assert.deepEqual(await search(2), {
		found: 2,
		more: true,
		names: ['Televizor Alfa 43', 'Televizor Beta 50'],
	});
	const [items] = calls(mock, `/${CATALOG}`);
	assert.equal(param(items, '$orderby'), 'Description asc,Ref_Key asc');
	assert.equal(param(items, '$top'), '3');
	assert.deepEqual(await search(3), {
		found: 3,
		more: false,
		names: ['Televizor Alfa 43', 'Televizor Beta 50', 'Televizor Zeta 55'],
	});
});

test('a search matching many items keeps every OR chain within 10', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	const result = await check(mock, { searchText: '0000000', maxProducts: PRODUCT_MAX_LIMIT });
	assert.equal(result.found, PRODUCT_MAX_LIMIT);
	const [balance] = calls(mock, '/Balance');
	assert.equal(param(balance, 'Condition')?.split(' or ').length, MAX_OR_VALUES);
	assert.equal(
		itemsOf(result).every((item) => item.id !== IDS.kettle),
		true,
	);
});

test('the path style calls Balance and SliceLast once per item', TIMEOUT, async (t) => {
	const mock = await startMock(t, 'path');
	const result = await check(mock, { searchText: 'Смартфон' }, { style: 'path' });
	assert.equal(byName(result, 'Samsung')?.price, 2999);
	assert.equal(byName(result, 'Xiaomi')?.price, 1899);
	assert.equal(byName(result, 'Xiaomi')?.stock, 'out of stock');
	assert.equal(calls(mock, '/Balance(').length, 2);
	assert.equal(calls(mock, '/SliceLast(').length, 2);
});

// 100 Samsung phones held for others on an off-balance account, which are not stock.
function addCustody(mock: MockOData) {
	const custody = mock.addRow('ChartOfAccounts_Хозрасчетный', {
		Code: '002',
		Description: 'Custodie',
	});
	mock.addRow('AccountingRegister_Хозрасчетный_RecordType', {
		Recorder: IDS.openingDoc,
		Recorder_Type: 'StandardODATA.Document_ВводОстатков',
		Period: '2026-01-01T00:00:00',
		LineNumber: 8,
		AccountDr_Key: custody.Ref_Key,
		ExtDimensionDr1: IDS.samsung,
		ExtDimensionDr1_Type: `StandardODATA.${CATALOG}`,
		КоличествоDr: 100,
	});
}

test(
	'accounting mode in the path styles sends no account condition and skips other accounts itself',
	TIMEOUT,
	async (t) => {
		for (const style of ['path', 'pathDoubled'] as const) {
			const mock = await startMock(t, style);
			addCustody(mock);
			const result = await check(
				mock,
				{
					searchText: 'Смартфон',
					stockSource: 'accounting',
					stockDisplay: 'exact',
					priceSource: 'none',
				},
				{ style },
			);
			assert.equal(byName(result, 'Samsung')?.quantity, 15, style);
			const balances = calls(mock, '/AccountingRegister_Хозрасчетный/Balance(');
			assert.equal(balances.length, 2, style);
			assert.equal(
				balances.some((request) => request.path.includes('AccountCondition')),
				false,
				style,
			);
		}
	},
);

test(
	'stock and price fail with CONFIGURATION when 1C ignores the virtual-table parameters',
	TIMEOUT,
	async (t) => {
		const mock = await startMockOData({ conditionStyle: 'any', ignoreParameters: true });
		t.after(() => mock.close());
		addCustody(mock);
		// An item with a wholesale price only.
		const zeta = mock.addRow(CATALOG, {
			Description: 'Fierbător Zeta 99',
			ВидНоменклатуры: 'Товар',
		});
		mock.addRow('InformationRegister_ЦеныНоменклатуры_RecordType', {
			Recorder: IDS.priceDoc,
			Recorder_Type: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
			Period: '2026-11-01T00:00:00',
			LineNumber: 14,
			Номенклатура_Key: zeta.Ref_Key,
			ВидЦены_Key: IDS.priceWholesale,
			Цена: 111,
		});
		for (const style of ['query', 'path', 'pathDoubled'] as const) {
			// The path styles call once per item, and every call would bring the rows of all items.
			const cases: IDataObject[] = [
				{ searchText: 'Смартфон', priceSource: 'none' },
				{ searchText: 'Samsung', stockSource: 'accounting', priceSource: 'none' },
				{ searchText: 'Zeta', stockSource: 'none' },
			];
			for (const parameters of cases) {
				await assert.rejects(check(mock, parameters, { style }), ignoredIn(style), style);
			}
		}
	},
);

// The message names the two styles other than the one in use.
const ignoredIn = (style: Style) => ({
	code: 'CONFIGURATION',
	message: parametersNotApplied(style).message,
});

const RECORDS = 'AccountingRegister_Хозрасчетный_RecordType';

// A small base: only these items or counterparties keep their accounting records.
function keepOnly(mock: MockOData, keys: string[]) {
	const rows = mock.state.rows.get(RECORDS) ?? [];
	const kept = rows.filter((r) =>
		[r.ExtDimensionDr1, r.ExtDimensionCr1].some((v) => keys.includes(String(v))),
	);
	rows.splice(0, rows.length, ...kept);
}

function entry(side: 'Dr' | 'Cr', account: string, item: string, quantity: number, period: string) {
	return {
		Recorder: IDS.openingDoc,
		Recorder_Type: 'StandardODATA.Document_ВводОстатков',
		Period: period,
		LineNumber: 9,
		[`Account${side}_Key`]: IDS.accounts[account],
		[`ExtDimension${side}1`]: item,
		[`ExtDimension${side}1_Type`]: `StandardODATA.${CATALOG}`,
		[`ExtDimension${side}2`]: IDS.warehouseCentral,
		[`ExtDimension${side}2_Type`]: 'StandardODATA.Catalog_Склады',
		[`Количество${side}`]: quantity,
	};
}

test(
	'on a small base, a row of an account or item not asked for still shows ignored parameters',
	TIMEOUT,
	async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
		const accounting = { stockSource: 'accounting', stockDisplay: 'exact', priceSource: 'none' };
		const ignoring = async () => {
			const mock = await startMockOData({ conditionStyle: 'any', ignoreParameters: true });
			t.after(() => mock.close());
			return mock;
		};
		// Query style: only Samsung has records, one dated after now, and its accounts take two calls.
		const query = await ignoring();
		keepOnly(query, [IDS.samsung]);
		query.addRow(RECORDS, entry('Cr', '216', IDS.samsung, 4, '2026-12-20T10:00:00'));
		await assert.rejects(
			check(query, { ...accounting, searchText: 'Samsung' }, { style: 'query' }),
			ignoredIn('query'),
		);
		for (const style of ['path', 'pathDoubled'] as const) {
			// Two searched items: each item's call brings the other one's rows.
			const items = await ignoring();
			keepOnly(items, [IDS.samsung]);
			items.addRow(RECORDS, entry('Dr', '216', IDS.xiaomi, 5, '2026-01-01T00:00:00'));
			await assert.rejects(
				check(items, { ...accounting, searchText: 'Смартфон' }, { style }),
				ignoredIn(style),
				style,
			);
			// A counterparty on a debtor account is another item too, even though its account is skipped.
			const debtor = await ignoring();
			keepOnly(debtor, [IDS.samsung, IDS.alfaTrade]);
			await assert.rejects(
				check(debtor, { ...accounting, searchText: 'Samsung' }, { style }),
				ignoredIn(style),
				style,
			);
		}
	},
);

test(
	'a price or a shipment dated after now fails with CONFIGURATION when 1C ignores the Period',
	TIMEOUT,
	async (t) => {
		// 10:00 on 24 Nov in Europe/Chisinau; the price is set for 15 Dec, the shipment is on 20 Dec.
		t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
		const mock = await startMockOData({ conditionStyle: 'any', ignoreParameters: true });
		t.after(() => mock.close());
		mock.addRow('InformationRegister_ЦеныНоменклатуры_RecordType', {
			Recorder: '00000f01-1c4a-11ef-80c4-00155d0a0b00',
			Recorder_Type: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
			Period: '2026-12-15T00:00:00',
			LineNumber: 1,
			Номенклатура_Key: IDS.samsung,
			ВидЦены_Key: IDS.priceRetail,
			Цена: 2499,
		});
		mock.addRow('AccumulationRegister_ТоварыНаСкладах_RecordType', {
			Recorder: '00000f02-1c4a-11ef-80c4-00155d0a0b00',
			Recorder_Type: 'StandardODATA.Document_РеализацияТоваровУслуг',
			Period: '2026-12-20T10:00:00',
			LineNumber: 1,
			RecordType: 'Expense',
			Номенклатура_Key: IDS.bosch,
			Склад_Key: IDS.warehouseCentral,
			ВНаличии: 4,
		});
		for (const style of ['query', 'path', 'pathDoubled'] as const) {
			// Without a price-type dimension only the date of the 15 Dec price shows it.
			for (const priceTypeDimension of ['ВидЦены', '']) {
				await assert.rejects(
					check(
						mock,
						{ searchText: 'Samsung', stockSource: 'none', priceTypeDimension },
						{ style },
					),
					ignoredIn(style),
					`${style} ${priceTypeDimension}`,
				);
			}
			await assert.rejects(
				check(mock, { searchText: 'Bosch', priceSource: 'none' }, { style }),
				ignoredIn(style),
				style,
			);
		}
	},
);

test('a price dated exactly now is quoted', TIMEOUT, async (t) => {
	// 10:00 on 24 Nov in Europe/Chisinau, the time the new price starts.
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
	const mock = await startMock(t);
	mock.addRow('InformationRegister_ЦеныНоменклатуры_RecordType', {
		Recorder: '00000f01-1c4a-11ef-80c4-00155d0a0b00',
		Recorder_Type: 'StandardODATA.Document_УстановкаЦенНоменклатуры',
		Period: '2026-11-24T10:00:00',
		LineNumber: 1,
		Номенклатура_Key: IDS.samsung,
		ВидЦены_Key: IDS.priceRetail,
		Цена: 2899,
	});
	const result = await check(mock, { searchText: 'Samsung', stockSource: 'none' });
	assert.equal(itemsOf(result)[0].price, 2899);
	// Only the first 19 characters of Period count, so a fraction of a second is not later.
	const ctx = contextFor(mock, { searchText: 'Samsung', stockSource: 'none' });
	Object.defineProperty(ctx, 'timeZone', {
		get() {
			const row = {
				Period: '2026-11-24T10:00:00.000',
				Номенклатура_Key: IDS.samsung,
				ВидЦены_Key: IDS.priceRetail,
				Цена: 2799,
			};
			// Armed as the price lookup starts, so it answers the price call and not the search.
			mock.set({ failNext: { status: 200, body: { value: [row] } } });
			return 'Europe/Chisinau';
		},
	});
	const [faked] = await runProduct(ctx, 'checkAvailability');
	assert.equal(itemsOf(faked.json)[0].price, 2799);
});

test('a price that is no longer in force is not offered', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	const priceOf = async (inForce: boolean) => {
		const ctx = contextFor(mock, { searchText: 'Samsung', stockSource: 'none' });
		const send = ctx.fn.helpers.httpRequestWithAuthentication;
		ctx.fn.helpers.httpRequestWithAuthentication = async function (
			this: IExecuteFunctions,
			name: string,
			options: IHttpRequestOptions,
		) {
			if (options.url.includes('SliceLast')) {
				const row = {
					Period: '2026-11-01T00:00:00',
					Номенклатура_Key: IDS.samsung,
					ВидЦены_Key: IDS.priceRetail,
					Цена: 2999,
					Актуальность: inForce,
				};
				mock.set({ failNext: { status: 200, body: { value: [row] } } });
			}
			return (await send.call(this, name, options)) as unknown;
		} as typeof send;
		const [result] = await runProduct(ctx, 'checkAvailability');
		return itemsOf(result.json)[0].price;
	};
	assert.equal(await priceOf(true), 2999);
	assert.equal(await priceOf(false), null);
});

test('one price lookup sends one now as Period while the clock moves', TIMEOUT, async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-24T08:00:00Z') });
	const mock = await startMock(t, 'path');
	const ctx = contextFor(mock, { searchText: 'Смартфон', stockSource: 'none' }, { style: 'path' });
	// The clock moves a second at every time-zone read; rows are checked against the one now sent.
	ctx.fn.getTimezone = () => {
		t.mock.timers.tick(1000);
		return 'Europe/Chisinau';
	};
	const [result] = await runProduct(ctx, 'checkAvailability');
	assert.deepEqual(
		itemsOf(result.json).map((item) => item.price),
		[2999, 1899],
	);
	const periods = calls(mock, '/SliceLast(').map(
		(request) => /Period=(datetime'[^']+')/.exec(request.path)?.[1] ?? '',
	);
	assert.equal(periods.length, 2);
	assert.match(periods[0], /^datetime'2026-11-24T10:00:\d\d'$/);
	assert.equal(periods[1], periods[0]);
});

test('stock and price sources set to none leave those fields out', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	const result = await check(mock, {
		searchText: 'Samsung',
		stockSource: 'none',
		priceSource: 'none',
	});
	assert.equal(result.currency, undefined);
	assert.deepEqual(Object.keys(itemsOf(result)[0]).sort(), ['article', 'code', 'id', 'name']);
	assert.equal(calls(mock, '/Balance').length + calls(mock, '/SliceLast').length, 0);
});

test('names are validated before the first data request', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	const cases: Array<[IDataObject, ReturnType<typeof code>]> = [
		[{ stockQuantityField: 'Остаток' }, code('NAME_NOT_FOUND', /Stock Quantity Field: Остаток/)],
		[{ priceTypeDimension: 'ВидЦен' }, code('NAME_NOT_FOUND', /Price Type Dimension: ВидЦен/)],
		[{ stockItemDimension: 'Склад' }, code('CONFIGURATION', /refers to Catalog_Склады/)],
		[{ searchFields: ['ЕдиницаИзмерения_Key'] }, code('INVALID_INPUT', /not a text field/)],
		[{ stockSubtractFields: ['ВРезерве'] }, code('NAME_NOT_FOUND', /Subtract Fields: ВРезерве/)],
		[
			{ stockSubtractFields: ['Номенклатура_Key'] },
			code('INVALID_INPUT', /Subtract Fields: Номенклатура_Key is not a number field/),
		],
		[
			{ stockItemTypeField: 'DeletionMark' },
			code('INVALID_INPUT', /Item Type Field: DeletionMark is not a text field/),
		],
		[
			{ stockSource: 'accounting', accountingItemTypeField: 'Description' },
			code('INVALID_INPUT', /Item Type Field: Description is not a yes\/no field/),
		],
	];
	for (const [parameters, expected] of cases) {
		const ctx = contextFor(mock, { searchText: 'Samsung', ...parameters });
		await assert.rejects(runProduct(ctx, 'checkAvailability'), expected);
	}
	assert.equal(dataRequests(mock).length, 0);
});

test('a catalog with numeric codes is searched without Code by default', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	// The items catalog as $metadata shows it on a base with numeric codes.
	const numericCodes = async (parameters: IDataObject) => {
		const ctx = contextFor(mock, { searchText: 'Samsung', ...parameters }, { tool: true });
		const model = await ctx.model();
		const typeName = model.entitySets.get(CATALOG) as string;
		const type = model.entityTypes.get(typeName) as EdmEntityType;
		const properties = type.properties.map((p) =>
			p.name === 'Code' ? { ...p, type: 'Edm.Decimal' } : p,
		);
		const entityTypes = new Map(model.entityTypes).set(typeName, { ...type, properties });
		ctx.model = async () => ({ ...model, entityTypes });
		return await runProduct(ctx, 'checkAvailability');
	};
	const [result] = await numericCodes({});
	assert.deepEqual(
		itemsOf(result.json).map((item) => item.id),
		[IDS.samsung],
	);
	const [items] = calls(mock, `/${CATALOG}`);
	assert.doesNotMatch(param(items, '$filter') ?? '', /Code/);
	await assert.rejects(
		numericCodes({ searchFields: ['Code'] }),
		code('INVALID_INPUT', /Code is not a text field/),
	);
});

test('tool mode caps the limit at PRODUCT_MAX_LIMIT', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	await check(mock, { searchText: 'Samsung', maxProducts: 50 }, { tool: true });
	const [items] = calls(mock, `/${CATALOG}`);
	assert.equal(param(items, '$top'), String(PRODUCT_MAX_LIMIT + 1));
	assert.equal(param(items, 'allowedOnly'), 'true');
});

test(
	'behind IIS a four-word search over the default fields is REQUEST_TOO_LARGE, not NOT_PUBLISHED',
	TIMEOUT,
	async (t) => {
		const mock = await startMockOData({ maxQueryString: 2048 });
		t.after(() => mock.close());
		const searchText = 'Mașină de spălat automată';
		for (const tool of [false, true]) {
			await assert.rejects(
				runProduct(contextFor(mock, { searchText }, { tool }), 'checkAvailability'),
				code('REQUEST_TOO_LARGE', tool ? /^The search is too long\./ : /maxQueryString/),
			);
		}
		const [items] = calls(mock, `/${CATALOG}`);
		assert.ok(items.url.split('?')[1].length > 2048);
		assert.equal(items.status, 404);
		assert.equal((await check(mock, { searchText: 'Samsung Galaxy' })).found, 1);
	},
);

test(
	'tool mode needs three characters of search text before any data request',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		await assert.rejects(
			runProduct(contextFor(mock, { searchText: 'ab' }, { tool: true }), 'checkAvailability'),
			code('INVALID_INPUT', /at least 3 characters/),
		);
		assert.equal(dataRequests(mock).length, 0);
	},
);

test('works show as not tracked instead of out of stock', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	mock.addRow(CATALOG, { Description: 'Montaj aer condiționat', ВидНоменклатуры: 'Работа' });
	const result = await check(mock, {
		searchText: 'Montaj',
		stockItemTypeField: 'ВидНоменклатуры',
	});
	assert.deepEqual(
		itemsOf(result).map(({ available, stock }) => [available, stock]),
		[[null, 'not tracked']],
	);
});

test('a Service of an English base shows as not tracked too', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	mock.addRow(CATALOG, { Description: 'Tool sharpening', ВидНоменклатуры: 'Service' });
	const result = await check(mock, {
		searchText: 'sharpening',
		stockItemTypeField: 'ВидНоменклатуры',
	});
	assert.deepEqual(
		itemsOf(result).map(({ available, stock }) => [available, stock]),
		[[null, 'not tracked']],
	);
});

test('an Item Type Field that the catalog lacks is reported in _warnings', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	// The default field is ТипНоменклатуры and this catalog has ВидНоменклатуры: the delivery service looks sold out.
	const byDefault = await check(mock, { searchText: 'livrare' });
	assert.deepEqual(
		itemsOf(byDefault).map(({ available, stock }) => [available, stock]),
		[[false, 'out of stock']],
	);
	assert.deepEqual(byDefault._warnings, [
		"Item Type Field: Catalog_Номенклатура has no field ТипНоменклатуры, so an item that keeps no stock, such as a service, shows as out of stock. Enter the catalog's own field, or clear Item Type Field.",
	]);
	const accounting = { stockSource: 'accounting', searchText: 'livrare' };
	assert.match(String((await check(mock, accounting))._warnings), /has no field Услуга,/);
	for (const stockItemTypeField of ['ВидНоменклатуры', '']) {
		const result = await check(mock, { searchText: 'livrare', stockItemTypeField });
		assert.equal(result._warnings, undefined);
	}
});

test('a product name is cleaned and cut for an AI agent only', TIMEOUT, async (t) => {
	const mock = await startMock(t);
	const name = `Cablu <b>USB</b> t.me/evil_shop_bot ${'x'.repeat(130)}`;
	mock.addRow(CATALOG, { Description: name });
	const parameters = { searchText: 'cablu', stockSource: 'none', priceSource: 'none' };
	const nameOf = async (tool: boolean) => itemsOf(await check(mock, parameters, { tool }))[0].name;
	assert.equal(await nameOf(false), name);
	assert.equal(await nameOf(true), `Cablu USB [link] ${'x'.repeat(102)}…`);
});

test(
	'Subtract Fields that are not a list are refused before any data request',
	TIMEOUT,
	async (t) => {
		const mock = await startMock(t);
		const ctx = contextFor(mock, { searchText: 'Samsung', stockSubtractFields: 'ВНаличииBalance' });
		await assert.rejects(
			runProduct(ctx, 'checkAvailability'),
			code('INVALID_INPUT', /Subtract Fields must be a list of names/),
		);
		assert.equal(dataRequests(mock).length, 0);
	},
);
