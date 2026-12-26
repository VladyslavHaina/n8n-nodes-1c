import type { IDataObject } from 'n8n-workflow';
import {
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	PRODUCT_MAX_LIMIT,
	TOOL_MAX_LITERAL_LENGTH,
	TOOL_MAX_NAME_LENGTH,
} from '../../shared/constants';
import { odataRequest } from '../../shared/odata/client';
import { invalid, oneCError } from '../../shared/odata/errors';
import { andAll, buildFilter } from '../../shared/odata/filter';
import {
	dateTimeLiteral,
	guidLiteral,
	nowLocal,
	NUMERIC_TYPES,
	stringLiteral,
} from '../../shared/odata/literals';
import type { SetKind } from '../../shared/odata/metadata';
import {
	entityTypeOf,
	navigationTargetSet,
	registerRecordSet,
	setKind,
} from '../../shared/odata/metadata';
import { assertName, entityPath, searchFilter, selectList } from '../../shared/odata/url';
import { cleanRecord, sanitizeText } from '../../shared/output';
import { capProductOutput, limitOf } from '../../shared/toolMode';
import type { AccountPlan, PricePlan, ServiceMark, StockPlan } from '../../shared/finder';
import type { ActionContext, ActionRunner, FilterRow, ODataModel } from '../../shared/types';
import type { Row } from './common';
import { chunks, notInMetadata, param as readParam, textOf } from './common';
import { accountCodes, accountKeys, parametersNotApplied, virtualTable } from './register';

type Param = (name: string, fallback: unknown) => unknown;
type Lookup<T> = (keys: string[]) => Promise<Map<string, T>>;
interface Dimension {
	name: string;
	key: string;
}

const ARTICLE = 'Артикул';
const KIND_NAMES: Partial<Record<SetKind, string>> = {
	catalog: 'a catalog',
	accumulationRegister: 'an accumulation register',
	accountingRegister: 'an accounting register',
	chartOfAccounts: 'a chart of accounts',
	informationRegister: 'an information register',
};
// 1C keeps no stock of these item types, so a missing balance does not mean sold out.
const UNTRACKED_TYPES = new Set(['Услуга', 'Работа', 'Набор', 'Service']);
const NOT_TRACKED = { available: null, stock: 'not tracked' };
// Retail and UNF end a price with a newer row in which this field is No.
const IN_FORCE = 'Актуальность';
const PRICE_LABELS =
	'currency and pricesIncludeVat are settings of this node; they are not read from 1C.';

function lower(value: unknown): string {
	return typeof value === 'string' ? value.toLowerCase() : '';
}

function add(totals: Map<string, number>, key: string, value: number): void {
	totals.set(key, (totals.get(key) ?? 0) + (Number.isFinite(value) ? value : 0));
}

function eqRows(field: string, values: string[]): FilterRow[] {
	return values.map((value) => ({ field, operator: 'eq', value }));
}

function filterOptions(ctx: ActionContext) {
	return { toolMode: ctx.toolMode, style: ctx.creds.virtualTableParameters, virtualTable: true };
}

// Without a Period, 1C's balances and latest prices include records dated in the future.
function periodNow(ctx: ActionContext) {
	return { name: 'Period', literal: dateTimeLiteral(nowLocal(ctx.timeZone)) };
}

// In the path styles one call per key keeps each URL segment short (design 5.4).
function keyGroups(ctx: ActionContext, keys: string[]): string[][] {
	return ctx.creds.virtualTableParameters === 'query'
		? chunks(keys, MAX_OR_VALUES)
		: keys.map((key) => [key]);
}

function setOf(model: ODataModel, value: unknown, parameter: string, kind: SetKind): string {
	if (value === '' || value === undefined) throw invalid(`Choose the ${parameter}.`);
	assertName(value);
	if (!model.entitySets.has(value)) throw notInMetadata(value, parameter);
	if (setKind(value) !== kind) throw invalid(`${parameter}: ${value} is not ${KIND_NAMES[kind]}.`);
	return value;
}

function fieldOf(
	fields: Map<string, string>,
	value: unknown,
	parameter: string,
	numeric = false,
): string {
	assertName(value);
	if (!fields.has(value)) throw notInMetadata(value, parameter);
	if (numeric && !NUMERIC_TYPES.has(fields.get(value) as string)) {
		throw invalid(`${parameter}: ${value} is not a number field.`);
	}
	return value;
}

function dimensionOf(
	model: ODataModel,
	register: string,
	fields: Map<string, string>,
	value: unknown,
	parameter: string,
	catalog?: string,
): Dimension {
	assertName(value);
	const key = `${value}_Key`;
	if (!fields.has(key)) throw notInMetadata(value, parameter);
	// A wrong item dimension would report every product as out of stock or without a price.
	const target = navigationTargetSet(model, registerRecordSet(model, register), value);
	if (catalog !== undefined && target !== undefined && target !== catalog) {
		throw oneCError('CONFIGURATION', {
			message: `${parameter}: ${value} of ${register} refers to ${target}, not to the items catalog ${catalog}.`,
		});
	}
	return { name: value, key };
}

function searchFieldsOf(value: unknown, fields: Map<string, string>, hasCode: boolean): string[] {
	if (!Array.isArray(value) || value.length === 0)
		throw invalid('Choose at least one search field.');
	for (const name of value) assertName(name);
	const present = (value as string[]).filter((name) => fields.has(name));
	if (present.length === 0) throw notInMetadata(value.join(', '), 'Search Fields');
	// A catalog with numeric codes has a number Code, skipped like a missing field while others are left.
	const searched =
		hasCode || present.length === 1 ? present : present.filter((name) => name !== 'Code');
	for (const name of searched) {
		if (fields.get(name) !== 'Edm.String')
			throw invalid(`Search Fields: ${name} is not a text field.`);
	}
	// The exact-code alternative joins the OR chain of a one-word search.
	const max = hasCode ? MAX_OR_VALUES - 1 : MAX_OR_VALUES;
	if (searched.length > max) throw invalid(`Choose at most ${max} search fields.`);
	return searched;
}

function itemTypeFieldOf(
	param: Param,
	accounting: boolean,
	fields: Map<string, string>,
): string | undefined {
	const name = accounting
		? textOf(param('accountingItemTypeField', 'Услуга'))
		: textOf(param('stockItemTypeField', 'ТипНоменклатуры'));
	if (name === '') return undefined;
	assertName(name);
	const [type, kind] = accounting ? ['Edm.Boolean', 'yes/no'] : ['Edm.String', 'text'];
	if (fields.has(name) && fields.get(name) !== type) {
		throw invalid(`Item Type Field: ${name} is not a ${kind} field.`);
	}
	return name;
}

function accumulationStock(
	ctx: ActionContext,
	model: ODataModel,
	param: Param,
	catalog: string,
): Lookup<number> {
	const register = setOf(
		model,
		param('stockRegister', 'AccumulationRegister_ТоварыНаСкладах'),
		'Stock Register',
		'accumulationRegister',
	);
	const table = virtualTable(model, register, 'Balance');
	const fields = table.types;
	const item = dimensionOf(
		model,
		register,
		fields,
		param('stockItemDimension', 'Номенклатура'),
		'Stock Item Dimension',
		catalog,
	);
	const warehouseName = textOf(param('stockWarehouseDimension', 'Склад'));
	const warehouse =
		warehouseName === ''
			? undefined
			: dimensionOf(model, register, fields, warehouseName, 'Stock Warehouse Dimension');
	const quantity = fieldOf(
		fields,
		param('stockQuantityField', 'ВНаличииBalance'),
		'Stock Quantity Field',
		true,
	);
	const value = param('warehouses', []);
	if (!Array.isArray(value)) throw invalid('Warehouses must be a list of keys.');
	const warehouses = new Set(
		value.map((key) => {
			guidLiteral(String(key)); // throws on a bad GUID
			return String(key).trim().toLowerCase();
		}),
	);
	if (warehouses.size > 0 && warehouse === undefined) {
		throw invalid('Warehouses need a Stock Warehouse Dimension.');
	}
	const subtractNames = param('stockSubtractFields', []);
	if (!Array.isArray(subtractNames)) throw invalid('Subtract Fields must be a list of names.');
	const subtract = subtractNames.map((name) => fieldOf(fields, name, 'Subtract Fields', true));
	table.accepts('Condition', 'Stock Item Dimension');
	const byWarehouse = warehouse !== undefined && warehouses.size > 0 ? warehouse : undefined;
	const dimensions = byWarehouse ? `${item.name},${byWarehouse.name}` : item.name;
	return async (keys) => {
		const totals = new Map<string, number>();
		for (const group of keyGroups(ctx, keys)) {
			const condition = buildFilter(
				eqRows(item.key, group),
				{ fields },
				'or',
				filterOptions(ctx),
			) as string;
			const rows = await table.call(ctx, [
				periodNow(ctx),
				{ name: 'Dimensions', literal: stringLiteral(dimensions) },
				{ name: 'Condition', literal: condition, parameter: 'Stock Item Dimension' },
			]);
			const asked = new Set(group);
			for (const row of rows) {
				// Balance rows carry no date, so a row of another item is the only sign that 1C ignored the parameters.
				if (!asked.has(lower(row[item.key])))
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				// Warehouses stay out of the Condition, which keeps path-style URL segments short.
				if (byWarehouse && !warehouses.has(lower(row[byWarehouse.key]))) continue;
				const free = subtract.reduce(
					(left, name) => left - Number(row[name]),
					Number(row[quantity]),
				);
				add(totals, lower(row[item.key]), free);
			}
		}
		return totals;
	};
}

function accountingStock(
	ctx: ActionContext,
	model: ODataModel,
	param: Param,
	catalog: string,
): Lookup<number> {
	const register = setOf(
		model,
		param('accountingRegister', 'AccountingRegister_Хозрасчетный'),
		'Accounting Register',
		'accountingRegister',
	);
	const chart = setOf(
		model,
		param('chartOfAccounts', 'ChartOfAccounts_Хозрасчетный'),
		'Chart of Accounts',
		'chartOfAccounts',
	);
	if (!entityTypeOf(model, chart).properties.some((p) => p.name === 'Code')) {
		throw notInMetadata(`${chart}.Code`, 'Chart of Accounts');
	}
	const codes = accountCodes(param('stockAccounts', '211, 216, 217'), 'Stock Accounts');
	if (codes.length === 0) throw invalid('Stock Accounts: enter at least one account code.');
	const table = virtualTable(model, register, 'Balance');
	const fields = table.types;
	const number = Number(param('itemExtDimension', 1));
	if (![1, 2, 3].includes(number)) throw invalid('Item Ext Dimension must be 1, 2 or 3.');
	const extDimension = fieldOf(fields, `ExtDimension${number}`, 'Item Ext Dimension');
	const quantity = fieldOf(
		fields,
		param('accountingQuantityField', 'КоличествоBalanceDr'),
		'Accounting Quantity Field',
		true,
	);
	table.accepts('AccountCondition', 'Stock Accounts');
	table.accepts('Condition', 'Item Ext Dimension');
	const catalogType = stringLiteral(catalog);
	return async (keys) => {
		const style = ctx.creds.virtualTableParameters;
		const accounts = await accountKeys(ctx, chart, codes);
		// In the path styles two accounts and one item pass the URL segment limit, and a call per account would multiply the calls, so accounts are checked here.
		const accountGroups = style === 'query' ? chunks(accounts, MAX_OR_VALUES) : [accounts];
		const totals = new Map<string, number>();
		for (const accountGroup of accountGroups) {
			const accountArgs =
				style === 'query'
					? [
							{
								name: 'AccountCondition',
								literal: accountGroup
									.map((key) => `Account_Key eq ${guidLiteral(key)}`)
									.join(' or '),
								parameter: 'Stock Accounts',
							},
						]
					: [];
			const askedAccounts = new Set(accountGroup);
			for (const group of keyGroups(ctx, keys)) {
				// ExtDimension can hold several types, so the item key is cast to the catalog.
				const condition = group
					.map((key) => `${extDimension} eq cast(${guidLiteral(key)},${catalogType})`)
					.join(' or ');
				const rows = await table.call(ctx, [
					periodNow(ctx),
					...accountArgs,
					{ name: 'Condition', literal: condition, parameter: 'Item Ext Dimension' },
				]);
				const asked = new Set(group);
				for (const row of rows) {
					// 1C can leave its parameters unapplied without an error; a row of another item or account shows it.
					if (!asked.has(lower(row[extDimension]))) throw parametersNotApplied(style);
					if (askedAccounts.has(lower(row.Account_Key))) {
						add(totals, lower(row[extDimension]), Number(row[quantity]));
					} else if (style === 'query') {
						throw parametersNotApplied(style);
					}
				}
			}
		}
		return totals;
	};
}

function latestPrices(
	ctx: ActionContext,
	model: ODataModel,
	param: Param,
	catalog: string,
): Lookup<Set<number>> {
	const register = setOf(
		model,
		param('priceRegister', 'InformationRegister_ЦеныНоменклатуры'),
		'Price Register',
		'informationRegister',
	);
	const table = virtualTable(model, register, 'SliceLast');
	const fields = table.types;
	const target = { fields };
	const item = dimensionOf(
		model,
		register,
		fields,
		param('priceItemDimension', 'Номенклатура'),
		'Price Item Dimension',
		catalog,
	);
	const typeName = textOf(param('priceTypeDimension', 'ВидЦены'));
	let typeCondition: string | undefined;
	let priceType: { field: string; key: string } | undefined;
	if (typeName !== '') {
		const field = dimensionOf(model, register, fields, typeName, 'Price Type Dimension').key;
		const key = textOf(param('priceType', ''));
		if (key === '') throw invalid('Choose the Price Type.');
		typeCondition = buildFilter(eqRows(field, [key]), target, 'and', filterOptions(ctx));
		priceType = { field, key: key.toLowerCase() };
	}
	const priceField = fieldOf(fields, param('priceField', 'Цена'), 'Price Field', true);
	table.accepts('Condition', 'Price Item Dimension');
	return async (keys) => {
		const now = nowLocal(ctx.timeZone);
		const prices = new Map<string, Set<number>>();
		for (const group of keyGroups(ctx, keys)) {
			const condition = andAll([
				buildFilter(eqRows(item.key, group), target, 'or', filterOptions(ctx)),
				typeCondition,
			]) as string;
			const rows = await table.call(ctx, [
				{ name: 'Period', literal: dateTimeLiteral(now) },
				{ name: 'Condition', literal: condition, parameter: 'Price Item Dimension' },
			]);
			for (const row of rows) {
				// 1C can leave its parameters unapplied without an error; a later price or another price type shows it.
				if (textOf(row.Period).slice(0, 19) > now)
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				if (priceType && lower(row[priceType.field]) !== priceType.key)
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				const price = Math.round(Number(row[priceField]) * 100) / 100;
				if (!Number.isFinite(price) || price === 0 || row[IN_FORCE] === false) continue;
				const key = lower(row[item.key]);
				prices.set(key, (prices.get(key) ?? new Set<number>()).add(price));
			}
		}
		return prices;
	};
}

function stockFields(total: number, display: string, threshold: number): IDataObject {
	const quantity = Math.round(total * 1000) / 1000;
	if (display === 'exact') return { available: quantity > 0, quantity };
	if (quantity <= 0) return { available: false, stock: 'out of stock' };
	return {
		available: true,
		stock: display === 'bands' && quantity <= threshold ? 'low' : 'in stock',
	};
}

// Several prices (sizes, packages, or no price-type dimension) mean the price depends on the variant.
function priceFields(values: Set<number> | undefined): IDataObject {
	if (values && values.size > 1) return { price: null, priceVaries: true };
	return { price: values ? [...values][0] : null };
}

export const runProduct: ActionRunner = async (ctx) => {
	const param: Param = (name, fallback) => readParam(ctx, name, fallback);
	const query = textOf(param('searchText', '')).replace(/\s+/g, ' ');
	const limit = limitOf(ctx.toolMode, param('maxProducts', 5), PRODUCT_MAX_LIMIT);
	const model = await ctx.model();

	// Every name is checked against the metadata before the first data request (I6).
	const catalog = setOf(
		model,
		param('itemsCatalog', 'Catalog_Номенклатура'),
		'Items Catalog',
		'catalog',
	);
	const itemType = entityTypeOf(model, catalog);
	const itemFields = new Map(itemType.properties.map((p) => [p.name, p.type]));
	const hasCode = itemFields.get('Code') === 'Edm.String';
	const searchFields = searchFieldsOf(
		param('searchFields', ['Description', ARTICLE, 'Code']),
		itemFields,
		hasCode,
	);
	const stockSource = param('stockSource', 'accumulation');
	const stock =
		stockSource === 'accumulation'
			? accumulationStock(ctx, model, param, catalog)
			: stockSource === 'accounting'
				? accountingStock(ctx, model, param, catalog)
				: undefined;
	if (stock === undefined && stockSource !== 'none') {
		throw invalid('Stock Source must be accumulation, accounting or none.');
	}
	const accounting = stockSource === 'accounting';
	const typeName = stock ? itemTypeFieldOf(param, accounting, itemFields) : undefined;
	const typeField = typeName !== undefined && itemFields.has(typeName) ? typeName : undefined;
	const priceSource = param('priceSource', 'sliceLast');
	const prices = priceSource === 'sliceLast' ? latestPrices(ctx, model, param, catalog) : undefined;
	if (prices === undefined && priceSource !== 'none') {
		throw invalid('Price Source must be sliceLast or none.');
	}
	const display = textOf(param('stockDisplay', 'yesNo'));
	if (!['yesNo', 'exact', 'bands'].includes(display)) {
		throw invalid('Stock Display must be yesNo, exact or bands.');
	}
	const threshold = Number(param('lowStockThreshold', 5));
	if (!Number.isFinite(threshold) || threshold < 0) {
		throw invalid('Low Stock Threshold must be a number of 0 or more.');
	}
	const currency = textOf(param('currency', 'MDL'));
	const pricesIncludeVat = param('pricesIncludeVat', true) === true;

	const words = searchFilter(query, searchFields, {
		ignoreDiacritics: param('ignoreDiacritics', true) === true,
		toolMode: ctx.toolMode,
	});
	const codeLiteral = stringLiteral(
		query,
		ctx.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH,
	);
	const filter = andAll([
		hasCode ? `(${words}) or Code eq ${codeLiteral}` : words,
		itemFields.has('IsFolder') ? 'IsFolder eq false' : undefined,
		itemFields.has('DeletionMark') ? 'DeletionMark eq false' : undefined,
	]) as string;
	const select = ['Ref_Key', ...['Description', 'Code', ARTICLE].filter((f) => itemFields.has(f))];
	if (typeField !== undefined && !select.includes(typeField)) select.push(typeField);
	const response = await odataRequest(ctx.client, {
		method: 'GET',
		path: entityPath(catalog),
		query: [
			['$select', selectList(select)],
			['$filter', filter],
			['$orderby', itemFields.has('Description') ? 'Description asc,Ref_Key asc' : 'Ref_Key asc'],
			['$top', String(limit + 1)],
			['allowedOnly', 'true'],
		],
		kind: 'data',
	});
	const rows = (response.json as { value?: unknown } | undefined)?.value;
	const isItem = (row: unknown): row is Row =>
		typeof row === 'object' && row !== null && typeof (row as Row).Ref_Key === 'string';
	if (!Array.isArray(rows) || !rows.every(isItem)) throw oneCError('BAD_RESPONSE');
	if (rows.length === 0) {
		return [{ json: { query, found: 0, more: false, items: [], asOf: new Date().toISOString() } }];
	}
	// The extra row only shows that more items match than the limit.
	const more = rows.splice(limit).length > 0;

	const keys = rows.map((row) => lower(row.Ref_Key));
	const quantities = stock ? await stock(keys) : undefined;
	const priceSets = prices ? await prices(keys) : undefined;
	const untracked = (row: Row) =>
		typeField !== undefined &&
		(accounting ? row[typeField] === true : UNTRACKED_TYPES.has(row[typeField] as string));
	const items = rows.map((row, i): IDataObject => {
		const clean = cleanRecord(row, { toolMode: ctx.toolMode, types: itemFields });
		const item: IDataObject = {
			id: row.Ref_Key as string,
			name: ctx.toolMode
				? sanitizeText(textOf(clean.Description), TOOL_MAX_NAME_LENGTH)
				: textOf(clean.Description),
		};
		if (clean.Code !== undefined) item.code = clean.Code as string;
		if (clean[ARTICLE] !== undefined) item.article = clean[ARTICLE] as string;
		if (quantities) {
			const total = quantities.get(keys[i]) ?? 0;
			Object.assign(item, untracked(row) ? NOT_TRACKED : stockFields(total, display, threshold));
		}
		if (priceSets)
			Object.assign(item, priceFields(priceSets.get(keys[i])), { currency, pricesIncludeVat });
		return item;
	});
	const result = {
		query,
		found: items.length,
		more,
		items,
		...(priceSets ? { currency, priceLabels: PRICE_LABELS } : {}),
		asOf: new Date().toISOString(),
		// Without the field a service cannot be told from goods that are sold out.
		...(typeName !== typeField
			? {
					_warnings: [
						`Item Type Field: ${catalog} has no field ${typeName}, so an item that keeps no stock, such as a service, shows as out of stock. Enter the catalog's own field, or clear Item Type Field.`,
					],
				}
			: {}),
	};
	return [{ json: ctx.toolMode ? capProductOutput(result) : result }];
};

export interface PriceRow {
	price: number;
	currency?: string;
	pack?: string;
}

export interface ProductPlan {
	items: string;
	search: string[];
	stock?: StockPlan | AccountPlan;
	company?: string;
	prices?: PricePlan;
	priceType?: string;
	/** The currency of every price, when it is a constant of 1C or typed in the node. */
	currency?: string;
	service?: ServiceMark;
}

/** The quantity of each product by its key; without keys that of every product. */
export const stockLookup: (
	ctx: ActionContext,
	model: ODataModel,
	plan: ProductPlan,
	warehouses: string[],
) => (keys?: string[]) => Promise<Map<string, number>> = () => {
	throw new Error('Not built yet');
};

export const priceLookup: (
	ctx: ActionContext,
	model: ODataModel,
	plan: ProductPlan,
) => (keys?: string[]) => Promise<Map<string, PriceRow[]>> = () => {
	throw new Error('Not built yet');
};
