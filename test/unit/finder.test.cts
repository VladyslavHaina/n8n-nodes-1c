import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IHttpRequestOptions } from 'n8n-workflow';
import type { AccountPlan, Findings, PricePlan, StockPlan } from '../../nodes/shared/finder';
import { findProducts } from '../../nodes/shared/finder';
import { parseMetadata } from '../../nodes/shared/odata/metadata';
import type { ODataModel } from '../../nodes/shared/types';
import { createActionContext } from '../helpers/action-context.cjs';

// Small bases made up for these tests, in the shapes that 1C programs have. A line has the fields of an object:
// Link>Catalog_X, Link>* of several kinds, Amount#, Flag? and Text.
type Base = Record<string, string>;
type Row = Record<string, unknown>;

const property = (name: string, type: string) => ({ name, type, nullable: true });

function modelOf(base: Base): ODataModel {
	const model: ODataModel = {
		namespace: '',
		entitySets: new Map(),
		entityTypes: new Map(),
		complexTypes: new Map(),
		associationEnds: new Map(),
		functionsByBinding: new Map(),
	};
	for (const [set, line] of Object.entries(base)) {
		const isRecord = !/^(\w+Register|Constant)_/.test(set);
		const fields = isRecord
			? [
					property('Ref_Key', 'Edm.Guid'),
					property('Code', 'Edm.String'),
					property('Description', 'Edm.String'),
				]
			: [];
		const navigation = [];
		for (const word of line.split(/\s+/).filter(Boolean)) {
			const [, name, kind, to] = /^([\p{L}\p{N}_]+)([>#?]?)(.*)$/u.exec(word) as RegExpExecArray;
			if (to === '*') {
				fields.push(property(name, 'Edm.String'), property(`${name}_Type`, 'Edm.String'));
			} else if (kind === '>') {
				fields.push(property(`${name}_Key`, 'Edm.Guid'));
				model.associationEnds.set(`${set}.${name}`, new Map([['End', to]]));
				navigation.push({ name, relationship: `${set}.${name}`, toRole: 'End' });
			} else {
				const type = { '#': 'Edm.Double', '?': 'Edm.Boolean' }[kind] ?? 'Edm.String';
				fields.push(property(name, name === 'ExtDimensionTypes' ? 'Collection(Row)' : type));
			}
		}
		const isRegister = /^(Accum|Inform|Account)\w+Register_/.test(set);
		if (isRegister) fields.push(property('Period', 'Edm.DateTime'));
		model.entitySets.set(set, set);
		model.entityTypes.set(set, {
			name: set,
			keys: [fields[0].name],
			properties: fields,
			navigation,
		});
		const table = (name: string, suffixes: string[]) => {
			const amounts = (field: string) => suffixes.map((s) => property(field + s, 'Edm.Double'));
			model.complexTypes.set(
				`${set}_${name}`,
				fields.flatMap((one) => (one.type === 'Edm.Double' ? amounts(one.name) : [one])),
			);
			const fn = {
				name,
				sideEffecting: false,
				params: [],
				returnType: `Collection(${set}_${name})`,
			};
			model.functionsByBinding.set(set, [fn]);
		};
		if (set.startsWith('AccumulationRegister')) table('Balance', ['Balance']);
		if (set.startsWith('AccountingRegister')) table('Balance', ['Balance', 'BalanceDr']);
		if (set.startsWith('InformationRegister')) table('SliceLast', ['']);
	}
	return model;
}

const GOODS = 'Номенклатура>Catalog_Номенклатура';
const VARIANT = 'Характеристика>Catalog_ХарактеристикиНоменклатуры';
const PLACE = 'Склад>Catalog_Склады';
const FIRM = 'Организация>Catalog_Организации';
const COMMON: Base = {
	Catalog_Номенклатура: 'Артикул Услуга?',
	Catalog_ХарактеристикиНоменклатуры: `Owner>Catalog_Номенклатура`,
	Catalog_Склады: '',
	Catalog_Организации: '',
	Catalog_Контрагенты: '',
	Catalog_Валюты: '',
	Catalog_ВидыЦен: 'Валюта>Catalog_Валюты ЦенаВключаетНДС?',
	Document_ЗаказКлиента: `Контрагент>Catalog_Контрагенты ${FIRM} ${PLACE} ${GOODS}`,
	Document_Реализация: `Контрагент>Catalog_Контрагенты ${FIRM} ${GOODS} ${VARIANT}`,
};
const PRICES = `ВидЦены>Catalog_ВидыЦен ${GOODS} ${VARIANT}`;

interface Right {
	items: string;
	/** Register, quantity, warehouse, company. */
	stock?: [string, string, string?, string?];
	/** Registers that are right, price, price type, currency. */
	prices: [string[], string, string?, string?];
}

const BASES: Record<string, { base: Base; right: Right }> = {
	wholesale: {
		base: {
			...COMMON,
			AccumulationRegister_ТоварыНаСкладах: `${GOODS} ${VARIANT} ${PLACE} ВНаличии# КОтгрузке#`,
			AccumulationRegister_ЗаказыКлиентов: `Заказ>Document_ЗаказКлиента ${GOODS} Количество# Сумма#`,
			AccumulationRegister_ТоварыКПоступлению: `${PLACE} Документ>* ${GOODS} Количество#`,
			AccumulationRegister_Себестоимость: `${GOODS} ${FIRM} Количество# Стоимость#`,
			InformationRegister_ЦеныНоменклатуры: `${PRICES} Валюта>Catalog_Валюты Цена#`,
			InformationRegister_ЦеныНоменклатуры2: `${PRICES} Валюта>Catalog_Валюты Цена#`,
			InformationRegister_ЦеныНоменклатурыПоставщиков: `Поставщик>Catalog_Контрагенты ${GOODS} Цена#`,
		},
		right: {
			items: 'Catalog_Номенклатура',
			stock: ['AccumulationRegister_ТоварыНаСкладах', 'ВНаличииBalance', 'Склад'],
			prices: [
				['InformationRegister_ЦеныНоменклатуры', 'InformationRegister_ЦеныНоменклатуры2'],
				'Цена',
				'ВидЦены',
				'row.Валюта',
			],
		},
	},
	stores: {
		base: {
			...COMMON,
			AccumulationRegister_ТоварыНаСкладах: `${PLACE} ${GOODS} ${VARIANT} Количество#`,
			AccumulationRegister_ТоварыВЯчейках: `Ячейка>Catalog_Ячейки ${GOODS} ВНаличии# КОтбору#`,
			AccumulationRegister_РезервыТоваров: `${PLACE} ${GOODS} Количество#`,
			Catalog_Ячейки: '',
			InformationRegister_ЦеныНоменклатуры: `${PRICES} Валюта>Catalog_Валюты Цена# Скидка#`,
		},
		right: {
			items: 'Catalog_Номенклатура',
			stock: ['AccumulationRegister_ТоварыНаСкладах', 'КоличествоBalance', 'Склад'],
			prices: [['InformationRegister_ЦеныНоменклатуры'], 'Цена', 'ВидЦены', 'row.Валюта'],
		},
	},
	retail: {
		base: {
			...COMMON,
			AccumulationRegister_ЗапасыНаСкладах: `${FIRM} ${PLACE} ${GOODS} ${VARIANT} Количество#`,
			AccumulationRegister_РасчетыСКлиентами: 'Контрагент>Catalog_Контрагенты Сумма#',
			InformationRegister_ЦеныНоменклатуры: `${PRICES} Цена# Актуальность? Упаковка>Catalog_Упаковки`,
			Catalog_Упаковки: `Owner>Catalog_Номенклатура`,
		},
		right: {
			items: 'Catalog_Номенклатура',
			stock: ['AccumulationRegister_ЗапасыНаСкладах', 'КоличествоBalance', 'Склад', 'Организация'],
			prices: [['InformationRegister_ЦеныНоменклатуры'], 'Цена', 'ВидЦены', 'type.Валюта'],
		},
	},
	accounting: {
		base: {
			...COMMON,
			ChartOfAccounts_Основной:
				'Parent>ChartOfAccounts_Основной Type OffBalance? ExtDimensionTypes',
			ChartOfCharacteristicTypes_ВидыСубконто: 'ValueType',
			AccountingRegister_Основной: `Account>ChartOfAccounts_Основной ${FIRM} Сумма# Количество#`,
			InformationRegister_ЦеныНоменклатуры: `ВидЦены>Catalog_ВидыЦен ${GOODS} Цена#`,
		},
		right: {
			items: 'Catalog_Номенклатура',
			prices: [['InformationRegister_ЦеныНоменклатуры'], 'Цена', 'ВидЦены', 'type.Валюта'],
		},
	},
	small: {
		base: {
			...COMMON,
			Catalog_ВидыЦен: '',
			AccumulationRegister_ТоварыНаСкладах: `${GOODS} ${PLACE} ВНаличии#`,
			AccumulationRegister_Продажи: `${GOODS} Контрагент>Catalog_Контрагенты Количество# Сумма#`,
			InformationRegister_ЦеныНоменклатуры: `${PRICES} Цена#`,
			InformationRegister_Штрихкоды: 'Штрихкод Номенклатура>Catalog_Номенклатура',
		},
		right: {
			items: 'Catalog_Номенклатура',
			stock: ['AccumulationRegister_ТоварыНаСкладах', 'ВНаличииBalance', 'Склад'],
			prices: [['InformationRegister_ЦеныНоменклатуры'], 'Цена', 'ВидЦены'],
		},
	},
	workshop: {
		base: {
			Catalog_Товары: 'Артикул',
			Catalog_Склады: '',
			Catalog_Организации: '',
			Catalog_Контрагенты: '',
			Document_Реализация: `Контрагент>Catalog_Контрагенты Товар>Catalog_Товары ${PLACE}`,
			AccumulationRegister_ОстаткиТоваров: `Товар>Catalog_Товары ${PLACE} Количество#`,
			InformationRegister_ЦеныТоваров: 'Товар>Catalog_Товары Цена#',
		},
		right: {
			items: 'Catalog_Товары',
			stock: ['AccumulationRegister_ОстаткиТоваров', 'КоличествоBalance', 'Склад'],
			prices: [['InformationRegister_ЦеныТоваров'], 'Цена'],
		},
	},
	english: {
		base: {
			Catalog_Products: 'SKU',
			Catalog_Warehouses: '',
			Catalog_Companies: '',
			Catalog_Customers: '',
			Document_SalesOrder: 'Customer>Catalog_Customers Product>Catalog_Products',
			AccumulationRegister_ProductsInWarehouses:
				'Product>Catalog_Products Warehouse>Catalog_Warehouses Company>Catalog_Companies Quantity#',
			InformationRegister_Prices: 'Product>Catalog_Products Price#',
		},
		right: {
			items: 'Catalog_Products',
			stock: [
				'AccumulationRegister_ProductsInWarehouses',
				'QuantityBalance',
				'Warehouse',
				'Company',
			],
			prices: [['InformationRegister_Prices'], 'Price'],
		},
	},
};

// Each name in English and Romanian, longest first, so that a part of a name is not taken for a whole one.
const NAMES = `ХарактеристикиНоменклатуры ProductVariants CaracteristiciProduse
ЦеныНоменклатурыПоставщиков VendorPrices PrețuriFurnizori
ЦеныНоменклатуры2 ProductPrices2 PrețuriProduse2
ЦеныНоменклатуры ProductPrices PrețuriProduse
ТоварыКПоступлению IncomingGoods MărfuriDeRecepționatÎnTranzit
ТоварыВЯчейках GoodsInCells MărfuriÎnCelule
ТоварыНаСкладах GoodsInWarehouses MărfuriÎnDepozite
ЗапасыНаСкладах InventoryInWarehouses StocuriÎnDepozite
ОстаткиТоваров GoodsBalance StocMărfuri
РасчетыСКлиентами CustomerSettlements DecontăriCuClienți
РезервыТоваров ReservedGoods RezervăriMărfuri
ЦенаВключаетНДС PriceIncludesVAT PrețulIncludeTVA
ЗаказыКлиентов CustomerOrders ComenziClienți
Характеристика Variant Caracteristică
ЗаказКлиента SalesOrder ComandăClient
Себестоимость CostOfGoods CostulMărfurilor
ВидыСубконто ExtDimensionKinds TipuriAnalitice
Актуальность IsActual EsteActual
Номенклатура Products Nomenclator
Организации Companies Organizații
Организация Company Organizație
ЦеныТоваров GoodsPrices PrețuriMărfuri
Контрагенты Counterparties Contragenți
Реализация Sale Vânzare
Контрагент Counterparty Contragent
Количество Quantity Cantitate
Поставщик Vendor Furnizor
КОтгрузке ToShip DeLivrat
Стоимость Cost Cost
КОтбору ToPick DeAles
Упаковка Packing Ambalaj
Упаковки Packs Ambalaje
ВНаличии InStock ÎnStoc
Документ Document Document
Основной Main Principal
Штрихкод Barcode CodDeBare
Штрихкоды Barcodes CoduriDeBare
Продажи Sales Vânzări
Артикул SKU Articol
ВидыЦен PriceTypes TipuriDePreț
ВидЦены PriceType TipDePreț
Ячейки Cells Celule
Ячейка Cell Celulă
Валюты Currencies Valute
Валюта Currency Valută
Услуга IsService Serviciu
Скидка Discount Reducere
Товары Goods Mărfuri
Склады Warehouses Depozite
Склад Warehouse Depozit
Заказ Order Comandă
Сумма Amount Sumă
Товар Product Marfă
Цена Price Preț`
	.split('\n')
	.map((line) => line.split(' '));

type Rename = (text: string) => string;
const same: Rename = (text) => text;
const inLanguage =
	(column: number): Rename =>
	(text) =>
		text.replace(/[А-Яа-яЁё][А-Яа-яЁё0-9]*/g, (name) => {
			const row = NAMES.find(([russian]) => russian === name);
			assert.ok(row, `no translation of ${name}`);
			return row[column];
		});
/** Names that say nothing, as in a base by a stranger. */
const hidden: Rename = (text) =>
	text.replace(
		/[А-Яа-яЁё][А-Яа-яЁё0-9]*/g,
		(name) => `Q${NAMES.findIndex(([russian]) => russian === name)}`,
	);

function renamed(base: Base, to: Rename): Base {
	return Object.fromEntries(Object.entries(base).map(([set, line]) => [to(set), to(line)]));
}

function without(base: Base, sets: string[]): Base {
	return Object.fromEntries(Object.entries(base).filter(([set]) => !sets.includes(set)));
}

interface Data {
	/** Rows by set; every other register has one row of today. */
	rows?: Record<string, Row[]>;
	/** What the extension answers to describe, by object; '' is the list. */
	described?: Record<string, Row>;
	/** Sets that the user may not read. */
	denied?: string[];
	/** Sets for which 1C sends something else than data. */
	broken?: string[];
}

function contextOf({ rows = {}, described, denied, broken }: Data = {}) {
	const { ctx, fn } = createActionContext({
		credentials: { oneCODataApi: { baseUrl: 'http://127.0.0.1/base', username: 'n8n' } },
	});
	const asked: string[] = [];
	fn.helpers.httpRequestWithAuthentication = async (_: string, { url }: IHttpRequestOptions) => {
		const { pathname, searchParams } = new URL(url);
		const path = decodeURIComponent(pathname);
		const answer = (statusCode: number, body: unknown) => ({
			statusCode,
			headers: { 'content-type': 'application/json' },
			body: Buffer.from(JSON.stringify(body)),
		});
		if (path.includes('/hs/')) {
			const found = described?.[searchParams.get('name') ?? ''];
			return found ? answer(200, found) : answer(404, {});
		}
		const set = path.slice(path.lastIndexOf('/') + 1);
		asked.push(set);
		if (denied?.includes(set)) {
			return answer(401, { 'odata.error': { code: '20', message: { value: 'Нет прав' } } });
		}
		if (broken?.includes(set)) return answer(200, {});
		const usual = /Register_/.test(set) ? [{ Period: '2026-12-20T00:00:00' }] : [];
		return answer(200, { value: rows[set] ?? usual });
	};
	return { ctx: ctx.client, asked };
}

async function find(base: Base, data?: Data): Promise<Findings> {
	return await findProducts(contextOf(data).ctx, modelOf(base));
}

const ASKS = 'asks, the right one is in the list';
// Its title says what it is, but with hidden names a part of the plan, such as the warehouse, is not known.
const ASKS_REGISTER = 'asks, the right register is in the list';

function verdicts(found: Findings, right: Right, to: Rename) {
	const is = (given: string | undefined, wanted: string | undefined) =>
		given === (wanted === undefined ? undefined : to(wanted));
	const isStock = (plan: StockPlan | AccountPlan) => {
		if (plan.kind === 'accounts' || right.stock === undefined) return false;
		const [set, quantity, warehouse, company] = right.stock;
		return (
			is(plan.set, set) &&
			is(plan.items, right.items) &&
			is(plan.quantity.replace(/Balance$/, ''), quantity.replace(/Balance$/, '')) &&
			is(plan.warehouse, warehouse) &&
			is(plan.company, company)
		);
	};
	const isPrice = (plan: PricePlan) => {
		const [sets, price, type, currency] = right.prices;
		return (
			sets.some((set) => is(plan.set, set)) &&
			is(plan.items, right.items) &&
			is(plan.price, price) &&
			is(plan.type, type) &&
			// Where OData does not show the currency, the form asks for it.
			(is(plan.currency, currency) || plan.currency === undefined)
		);
	};
	const judge = <P extends { set: string }>(
		plans: P[],
		taken: P | undefined,
		ok: (p: P) => boolean,
		sets: string[],
	) => {
		if (taken) return ok(taken) ? 'right' : `WRONG ${taken.set}`;
		if (plans.some(ok)) return ASKS;
		if (plans.some((plan) => sets.some((set) => is(plan.set, set)))) {
			return ASKS_REGISTER;
		}
		return plans.length === 0 ? 'none' : 'asks, none is right';
	};
	return {
		items:
			found.items === undefined
				? found.catalogs.some(({ value }) => is(value, right.items))
					? ASKS
					: 'asks, none is right'
				: is(found.items, right.items)
					? 'right'
					: `WRONG ${found.items}`,
		stock: judge(
			found.stock.plans,
			found.stock.taken,
			isStock,
			right.stock ? [right.stock[0]] : [],
		),
		prices: judge(found.prices.plans, found.prices.taken, isPrice, right.prices[0]),
	};
}

test('45 cases: products, stock and prices are right, or a question', async () => {
	const tally: Record<string, Record<string, number>> = { items: {}, stock: {}, prices: {} };
	for (const [name, { base, right }] of Object.entries(BASES)) {
		const others = Object.keys(base).filter((set) => /^Catalog_/.test(set) && set !== right.items);
		const cases: Array<[string, Base, Rename]> = [
			['as it is', base, same],
			['without the prices', without(base, right.prices[0]), same],
			['without other catalogs', without(base, others), same],
		];
		if (right.stock) cases.push(['without the stock', without(base, [right.stock[0]]), same]);
		if (name !== 'english') {
			cases.push(['in English', renamed(base, inLanguage(1)), inLanguage(1)]);
			cases.push(['in Romanian', renamed(base, inLanguage(2)), inLanguage(2)]);
			cases.push(['with names hidden', renamed(base, hidden), hidden]);
		}
		for (const [label, changed, to] of cases) {
			const result = verdicts(await find(changed), right, to);
			for (const [part, verdict] of Object.entries(result)) {
				assert.doesNotMatch(verdict, /WRONG/, `${name} ${label}: ${part}`);
				tally[part][verdict] = (tally[part][verdict] ?? 0) + 1;
			}
		}
	}
	assert.deepEqual(tally, {
		items: { right: 39, [ASKS]: 6 },
		stock: { right: 28, [ASKS_REGISTER]: 5, 'asks, none is right': 3, none: 9 },
		prices: { right: 27, [ASKS]: 6, [ASKS_REGISTER]: 5, none: 7 },
	});
});

const TITLES = (found: { plans: Array<{ title: string }> }) =>
	found.plans.map(({ title }) => title);
const STORES: Base = {
	...COMMON,
	Catalog_Магазины: '',
	AccumulationRegister_ТоварыНаСкладах: `${GOODS} ${PLACE} ВНаличии# КОтгрузке#`,
	AccumulationRegister_ТоварыВМагазинах: `${GOODS} Магазин>Catalog_Магазины Количество#`,
	InformationRegister_ЦеныНоменклатуры: `${PRICES} Валюта>Catalog_Валюты Цена#`,
	InformationRegister_ЦеныПродажи: `${PRICES} Валюта>Catalog_Валюты Цена#`,
};
const DAY = (Period: string) => [{ Period: `${Period}T00:00:00` }];

test('two registers in use are a question, and an empty or unreadable one is not in use', async () => {
	const both = await find(STORES);
	assert.equal(both.stock.taken, undefined);
	assert.deepEqual(TITLES(both.stock), [
		'Товары в магазинах: Количество',
		'Товары на складах: В наличии − К отгрузке',
		'Товары на складах: В наличии',
	]);
	const one = await find(STORES, { rows: { AccumulationRegister_ТоварыВМагазинах: [] } });
	assert.equal(one.stock.taken?.title, 'Товары на складах: В наличии − К отгрузке');
	assert.deepEqual((one.stock.taken as StockPlan).minus, ['КОтгрузкеBalance']);
	const none = await find(STORES, {
		rows: { AccumulationRegister_ТоварыВМагазинах: [], AccumulationRegister_ТоварыНаСкладах: [] },
	});
	assert.equal(none.stock.taken, undefined);
	const denied = await find(STORES, { denied: ['AccumulationRegister_ТоварыНаСкладах'] });
	assert.equal(denied.stock.taken?.title, 'Товары в магазинах: Количество');
});

test('a price register that the firm has left gives way to the newer one', async () => {
	const last = async (old: string) =>
		(await find(STORES, { rows: { InformationRegister_ЦеныНоменклатуры: DAY(old) } })).prices.taken;
	assert.equal((await last('2026-05-01'))?.set, 'InformationRegister_ЦеныПродажи');
	assert.equal(await last('2026-12-01'), undefined);
	// Stock never goes by the date: a shop can stand still for months.
	const rows = { AccumulationRegister_ТоварыВМагазинах: DAY('2026-01-01') };
	assert.equal((await find(STORES, { rows })).stock.taken, undefined);
});

test('the extension tells of registers that are switched off or not published', async () => {
	const objects = Object.keys(STORES).map((name): Row => ({ name, title: `«${name}»` }));
	const off = objects.map((one) =>
		String(one.name).includes('ВМагазинах') ? { ...one, off: true } : one,
	);
	const found = await find(STORES, { described: { '': { objects: off } } });
	assert.equal(
		found.stock.taken?.title,
		'«AccumulationRegister_ТоварыНаСкладах»: В наличии − К отгрузке',
	);
	const more = [...off, { name: 'AccumulationRegister_ОстаткиТоваров', title: 'Kiosks: goods' }];
	const hidden = await find(STORES, { described: { '': { objects: more } } });
	assert.equal(hidden.stock.taken, undefined);
	assert.deepEqual(hidden.stock.unpublished, ['Kiosks: goods']);
	assert.deepEqual(hidden.prices.unpublished, []);
});

const [ITEM_KIND, PLACE_KIND, FIRM_KIND] = ['k-items', 'k-places', 'k-firms'];
const kindOf = (Ref_Key: string, type: string) => ({
	Ref_Key,
	ValueType: { Types: [`CatalogRef.${type}`] },
});
const account = (Code: string, Description: string, analytics: string[], more: Row = {}) => ({
	Ref_Key: `A${Code}`,
	Parent_Key: '',
	Code,
	Description,
	Type: 'Active',
	OffBalance: false,
	ExtDimensionTypes: analytics.map((key) => ({ ExtDimensionType_Key: key, TurnoversOnly: false })),
	...more,
});
const BOOKS = {
	ChartOfCharacteristicTypes_ВидыСубконто: [
		kindOf(ITEM_KIND, 'Номенклатура'),
		kindOf(PLACE_KIND, 'Склады'),
		kindOf(FIRM_KIND, 'Контрагенты'),
	],
	ChartOfAccounts_Основной: [
		account('211', 'Материалы', [ITEM_KIND, PLACE_KIND]),
		account('2111', 'Сырье', [ITEM_KIND, PLACE_KIND], { Parent_Key: 'A211' }),
		account('216', 'Товары', [ITEM_KIND, PLACE_KIND]),
		account('217', 'Товары отгруженные', [ITEM_KIND, PLACE_KIND]),
		account('002', 'Чужие товары', [ITEM_KIND, PLACE_KIND], { OffBalance: true }),
		account('221', 'Покупатели', [FIRM_KIND]),
		account('521', 'Поставщики', [ITEM_KIND], { Type: 'Passive' }),
	],
};

test('without a stock register the stock is on the accounts with products in a warehouse', async () => {
	const { base } = BASES.accounting;
	const { stock } = await find(base, { rows: BOOKS });
	const taken = stock.taken as AccountPlan;
	assert.deepEqual(taken, {
		kind: 'accounts',
		set: 'AccountingRegister_Основной',
		title: 'Accounts 211 Материалы, 2111 Сырье, 216 Товары',
		items: 'Catalog_Номенклатура',
		quantity: 'КоличествоBalanceDr',
		accounts: ['a211', 'a2111', 'a216'],
		analytic: ITEM_KIND,
		company: 'Организация',
		companies: 'Catalog_Организации',
	});
	assert.deepEqual(TITLES(stock), [
		taken.title,
		// An account that heads others means them too.
		'Accounts 211 Материалы',
		'Account 2111 Сырье',
		'Account 216 Товары',
		'Account 217 Товары отгруженные',
		'Account 002 Чужие товары',
	]);
	// Two sets of books are a question.
	const twice = {
		...base,
		AccountingRegister_Налоговый: base.AccountingRegister_Основной,
	};
	const two = await find(twice, { rows: BOOKS });
	assert.equal(two.stock.taken, undefined);
	assert.ok(TITLES(two.stock).includes('Account 216 Товары, Налоговый'));
});

test('a register that fits by its shape and is empty is not replaced by accounting', async () => {
	const base = { ...BASES.accounting.base, ...BASES.small.base };
	const empty = { AccumulationRegister_ТоварыНаСкладах: [] };
	assert.equal((await find(base, { rows: { ...BOOKS, ...empty } })).stock.taken, undefined);
	const used = await find(base, { rows: BOOKS });
	assert.equal(used.stock.taken?.kind, 'register');
});

test('price types without purchase prices, companies, and the currency of the base', async () => {
	const base = { ...BASES.small.base, Constant_ВалютаУчета: 'Value>Catalog_Валюты' };
	const record = (Ref_Key: string, Description: string) => ({ Ref_Key, Description });
	const rows = {
		Catalog_ВидыЦен: [record('T1', 'Розничная'), record('T2', 'Закупочная')],
		Catalog_Валюты: [record('C1', 'EUR'), record('C2', 'MDL')],
		Constant_ВалютаУчета: [{ Value_Key: 'C2' }],
	};
	const found = await find(base, { rows });
	assert.deepEqual(found.priceTypes, [{ name: 'Розничная', value: 't1' }]);
	assert.equal(found.currency, 'MDL');
	assert.deepEqual(found.companies, []);
	const two = { ...base, Constant_ВалютаОтчетов: 'Value>Catalog_Валюты' };
	assert.equal((await find(two, { rows })).currency, undefined);
	// Retail stock is kept by company, so the companies come with it.
	const retail = await find(BASES.retail.base, {
		rows: { Catalog_Организации: [record('F1', 'Alfa SRL'), record('F2', 'Beta SRL')] },
	});
	assert.deepEqual(
		retail.companies.map(({ name }) => name),
		['Alfa SRL', 'Beta SRL'],
	);
	assert.equal(retail.currency, undefined);
});

test('services are told by a yes/no field, or by the list of values of a field', async () => {
	assert.deepEqual((await find(BASES.small.base)).services, [{ field: 'Услуга', values: [true] }]);
	const base = { ...BASES.small.base, Catalog_Номенклатура: 'Артикул ТипНоменклатуры ВидЧека' };
	const values = (...names: string[]) => names.map((value) => ({ value, title: value }));
	const described = {
		'': { objects: Object.keys(base).map((name) => ({ name, title: name })) },
		Catalog_Номенклатура: {
			fields: [
				{ name: 'ВидЧека', title: '', values: values('Товар', 'Услуга', 'Работа', 'Аванс') },
				{ name: 'ТипНоменклатуры', title: '', values: values('Товар', 'Набор', 'Услуга') },
			],
		},
	};
	// The shortest list first: it is about the products, not about the tax receipt.
	assert.deepEqual((await find(base, { described })).services, [
		{ field: 'ТипНоменклатуры', values: ['Набор', 'Услуга'] },
		{ field: 'ВидЧека', values: ['Услуга', 'Работа'] },
	]);
});

test('without the extension the lists of $metadata are compared with some products', async () => {
	const enums = (name: string, members: string[]) =>
		`<EnumType Name="${name}">${members.map((one) => `<Member Name="${one}"/>`).join('')}</EnumType>`;
	const model = parseMetadata(
		`<Edmx><DataServices><Schema Namespace="S">${enums('Типы', ['Товар', 'Услуга'])}${enums('Цвета', ['Белый'])}</Schema></DataServices></Edmx>`,
	);
	const made = modelOf({ ...BASES.small.base, Catalog_Номенклатура: 'ТипНоменклатуры ВидКод' });
	Object.assign(model, made);
	const rows = { Catalog_Номенклатура: [{ ТипНоменклатуры: 'Товар', ВидКод: 'A-1' }] };
	const { services } = await findProducts(contextOf({ rows }).ctx, model);
	assert.deepEqual(services, [{ field: 'ТипНоменклатуры', values: ['Услуга'] }]);
});

test('where 1C publishes no list, the kinds of products are looked for in the products', async () => {
	const base = { ...BASES.small.base, Catalog_Номенклатура: 'ТипНоменклатуры ВидКод' };
	const products = (type: (i: number) => string, code = 'A-') =>
		Array.from({ length: 1000 }, (_, i) => ({ ТипНоменклатуры: type(i), ВидКод: `${code}${i}` }));
	const services = async (rows: Row[], refused = false) => {
		const { ctx, asked } = contextOf();
		const send = ctx.fn.helpers.httpRequestWithAuthentication;
		// 1C gives the first products of those that meet the filter.
		ctx.fn.helpers.httpRequestWithAuthentication = async function (this: never, name, options) {
			const { pathname, searchParams } = new URL(options.url);
			if (!decodeURIComponent(pathname).endsWith('/Catalog_Номенклатура')) {
				return (await send.call(this, name, options)) as unknown;
			}
			const filter = searchParams.get('$filter') ?? '';
			asked.push(filter);
			const not = [...filter.matchAll(/(\S+) ne '([^']*)'/g)];
			if (not.length > 0 && refused) {
				const message = 'Неверные параметры в операции сравнения. Нельзя сравнивать поля';
				const body = JSON.stringify({ 'odata.error': { code: '-1', message: { value: message } } });
				return { statusCode: 500, headers: {}, body: Buffer.from(body) };
			}
			const left = rows.filter((row) => not.every(([, field, value]) => row[field] !== value));
			const value = left.slice(0, Number(searchParams.get('$top')));
			return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ value })) };
		} as typeof send;
		return { found: (await findProducts(ctx, modelOf(base))).services, asked };
	};
	// The only service is far behind the first products.
	const rare = await services(products((i) => (i === 900 ? 'Услуга' : 'Товар')));
	assert.deepEqual(rare.found, [{ field: 'ТипНоменклатуры', values: ['Услуга'] }]);
	assert.ok(rare.asked.some((filter) => filter.endsWith("ТипНоменклатуры ne 'Товар'")));
	// A field of codes is no list, and no product is looked for by them.
	assert.equal(rare.asked.join().includes('ВидКод ne'), false);
	assert.deepEqual((await services(products(() => 'Товар'))).found, []);
	assert.deepEqual((await services(products(() => ''))).found, []);
	const codes = await services(products(() => 'Товар', 'Услуга'));
	assert.deepEqual(codes.found, []);
	assert.equal(codes.asked.join().includes('ВидКод ne'), false);
	// 1C compares no text of unlimited length. The values of the first products then have to do.
	const text = await services(
		products((i) => (i % 2 ? 'Услуга' : 'Товар')),
		true,
	);
	assert.deepEqual(text.found, [{ field: 'ТипНоменклатуры', values: ['Услуга'] }]);
});

test('1C that does not answer is an error, not an empty register', async () => {
	await assert.rejects(find(STORES, { broken: ['AccumulationRegister_ТоварыНаСкладах'] }), {
		code: 'BAD_RESPONSE',
	});
});

test('what the node holds decides which questions follow', async () => {
	const rows = { Catalog_ВидыЦен: [{ Ref_Key: 'T1', Description: 'Розничная' }] };
	const model = modelOf(STORES);
	const { ctx, asked } = contextOf({ rows });
	const { prices } = await findProducts(ctx, model);
	assert.equal(prices.taken, undefined);
	asked.length = 0;
	const found = await findProducts(ctx, model, { prices: prices.plans[1] });
	assert.deepEqual(found.priceTypes, [{ name: 'Розничная', value: 't1' }]);
	assert.equal(asked.filter((set) => set === 'Catalog_ВидыЦен').length, 1);
});
