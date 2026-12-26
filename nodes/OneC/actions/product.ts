import type { IDataObject } from 'n8n-workflow';
import {
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_TOTAL_ROWS,
	PRODUCT_MAX_LIMIT,
	TOOL_MAX_LITERAL_LENGTH,
	TOOL_MAX_NAME_LENGTH,
} from '../../shared/constants';
import { odataRequest } from '../../shared/odata/client';
import { invalid, oneCError } from '../../shared/odata/errors';
import { andAll, buildFilter } from '../../shared/odata/filter';
import {
	dateTimeLiteral,
	EMPTY_GUID,
	guidLiteral,
	isGuid,
	nowLocal,
	NUMERIC_TYPES,
	stringLiteral,
} from '../../shared/odata/literals';
import type { SetKind } from '../../shared/odata/metadata';
import {
	entityTypeOf,
	fieldTypes,
	navigationTargetSet,
	registerRecordSet,
	setKind,
	typesOf,
} from '../../shared/odata/metadata';
import { NAME_SUFFIX, nameField, withNames } from '../../shared/odata/names';
import { fetchList, tooManyRows } from '../../shared/odata/paging';
import { assertName, entityPath, searchFilter, selectList } from '../../shared/odata/url';
import { cleanRecord, sanitizeText } from '../../shared/output';
import { capProductOutput, limitOf } from '../../shared/toolMode';
import type { AccountPlan, PricePlan, ServiceMark, StockPlan } from '../../shared/finder';
import type { ActionContext, ActionRunner, FilterRow, ODataModel } from '../../shared/types';
import type { Row } from './common';
import { chunks, namesIfPossible, notInMetadata, param as readParam, textOf } from './common';
import type { TableArg } from './register';
import {
	accountCodes,
	accountKeys,
	onDimension,
	parametersNotApplied,
	virtualTable,
} from './register';

type Param = (name: string, fallback: unknown) => unknown;
type Lookup<T> = (keys?: string[]) => Promise<Map<string, T>>;

export interface PriceRow {
	price: number;
	currency?: string;
	/** What the price is for, when it is not one piece. */
	pack?: string;
}

/** Where the products, their stock and their prices are. */
export interface ProductPlan {
	items: string;
	search: string[];
	stock?: StockPlan | AccountPlan;
	company?: string;
	prices?: PricePlan;
	priceType?: string;
	/** The currency of every price, when the prices themselves do not name it. */
	currency?: string;
	service?: ServiceMark;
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
export const NOT_TRACKED = { available: null, stock: 'not tracked' };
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

// In the path styles one call per key keeps each URL segment short (design 5.4). Without keys one call reads all.
function keyGroups(ctx: ActionContext, keys?: string[]): Array<string[] | undefined> {
	if (keys === undefined) return [undefined];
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
): string {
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
	return value;
}

export function searchFieldsOf(
	value: unknown,
	fields: Map<string, string>,
	hasCode: boolean,
): string[] {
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

/** The quantity of each product by its key; without keys that of every product with a balance. */
export function stockLookup(
	ctx: ActionContext,
	model: ODataModel,
	{ stock, company }: ProductPlan,
	warehouses: string[],
): Lookup<number> {
	if (stock?.kind === 'accounts') return accountStock(ctx, model, stock, company);
	return registerStock(ctx, model, stock as StockPlan, warehouses, company);
}

function registerStock(
	ctx: ActionContext,
	model: ODataModel,
	plan: StockPlan,
	warehouses: string[],
	company: string | undefined,
): Lookup<number> {
	const table = virtualTable(model, plan.set, 'Balance');
	table.accepts('Condition', 'Stock Item Dimension');
	const item = `${plan.item}_Key`;
	// These stay out of the Condition, which keeps path-style URL segments short.
	const only: Array<[string, Set<string>]> = [];
	if (plan.warehouse && warehouses.length > 0) only.push([plan.warehouse, new Set(warehouses)]);
	if (plan.company && company) only.push([plan.company, new Set([company])]);
	const dimensions = [plan.item, ...only.map(([name]) => name)].join(',');
	return async (keys) => {
		const totals = new Map<string, number>();
		for (const group of keyGroups(ctx, keys)) {
			const rows = await table.call(ctx, [
				periodNow(ctx),
				{ name: 'Dimensions', literal: stringLiteral(dimensions) },
				...(group
					? [
							{
								name: 'Condition',
								literal: buildFilter(
									eqRows(item, group),
									{ fields: table.types },
									'or',
									filterOptions(ctx),
								) as string,
								parameter: 'Stock Item Dimension',
							},
						]
					: []),
			]);
			const asked = group && new Set(group);
			for (const row of rows) {
				// Balance rows carry no date, so a row of another item is the only sign that 1C ignored the parameters.
				if (asked && !asked.has(lower(row[item])))
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				if (!only.every(([name, wanted]) => wanted.has(lower(row[`${name}_Key`])))) continue;
				const free = plan.minus.reduce(
					(left, name) => left - Number(row[name]),
					Number(row[plan.quantity]),
				);
				add(totals, lower(row[item]), free);
			}
		}
		return totals;
	};
}

function accountStock(
	ctx: ActionContext,
	model: ODataModel,
	plan: AccountPlan,
	company: string | undefined,
): Lookup<number> {
	const table = virtualTable(model, plan.set, 'Balance');
	table.accepts('AccountCondition', 'Stock Accounts');
	table.accepts('Condition', 'Item Ext Dimension');
	const comesFirst = isGuid(plan.analytic);
	const extDimension = comesFirst ? 'ExtDimension1' : plan.analytic;
	const analytics: TableArg[] = comesFirst
		? [{ name: 'ExtraDimensions', literal: stringLiteral(plan.analytic), parameter: 'Stock' }]
		: [];
	const catalogType = stringLiteral(plan.items);
	return async (keys) => {
		const style = ctx.creds.virtualTableParameters;
		// In the path styles two accounts and one item pass the URL segment limit, and a call per account would multiply the calls, so accounts are checked here.
		const accountGroups =
			style === 'query' ? chunks(plan.accounts, MAX_OR_VALUES) : [plan.accounts];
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
				const args: TableArg[] = [periodNow(ctx), ...accountArgs, ...analytics];
				if (group) {
					// ExtDimension can hold several types, so the item key is cast to the catalog.
					const literal = group
						.map((key) => `${extDimension} eq cast(${guidLiteral(key)},${catalogType})`)
						.join(' or ');
					args.push({ name: 'Condition', literal, parameter: 'Item Ext Dimension' });
				}
				const rows = await table.call(ctx, args);
				const asked = group && new Set(group);
				for (const row of rows) {
					// 1C can leave its parameters unapplied without an error; a row of another item or account shows it.
					if (asked && !asked.has(lower(row[extDimension]))) throw parametersNotApplied(style);
					if (!askedAccounts.has(lower(row.Account_Key))) {
						if (style === 'query') throw parametersNotApplied(style);
						continue;
					}
					if (plan.company && company && lower(row[`${plan.company}_Key`]) !== company) continue;
					add(totals, lower(row[extDimension]), Number(row[plan.quantity]));
				}
			}
		}
		return totals;
	};
}

/** The prices of each product by its key; without keys those of every product. */
export function priceLookup(
	ctx: ActionContext,
	model: ODataModel,
	plan: ProductPlan,
): Lookup<PriceRow[]> {
	const { set, item, price, type, currency = '', valid, pack, dated } = plan.prices as PricePlan;
	const itemKey = `${item}_Key`;
	const typeKey = type === undefined ? undefined : `${type}_Key`;
	const priceType = lower(plan.priceType);
	const table = dated ? virtualTable(model, set, 'SliceLast') : undefined;
	const records = registerRecordSet(model, set);
	const { keys: recordKeys, properties } = entityTypeOf(model, records);
	const fields = table?.types ?? typesOf(properties);
	const typeCondition =
		typeKey && buildFilter(eqRows(typeKey, [priceType]), { fields }, 'and', filterOptions(ctx));
	table?.accepts('Condition', 'Price Item Dimension');
	const currencyLink = /^row\.(.+)$/.exec(currency)?.[1];
	const links = [currencyLink, pack].filter((link) => link !== undefined);
	const packKey = pack && (fields.has(pack) ? pack : `${pack}_Key`);

	const isFirst = dated ? onDimension(model, set) : () => true;
	const read = async (
		condition: string | undefined,
		after: string | undefined,
		now: string,
		whole: boolean,
	) =>
		await namesIfPossible(links.length > 0, async (names) => {
			const chosen = [itemKey, price, typeKey, valid, packKey, dated ? 'Period' : undefined];
			const select = [
				...chosen.filter((name) => name !== undefined),
				...(names ? links.map(nameField) : []),
			].join(',');
			if (table === undefined) {
				const query: Array<[string, string]> = [
					['$select', [...new Set([...recordKeys, ...select.split(',')])].join(',')],
					['$orderby', recordKeys.map((name) => `${name} asc`).join(',')],
				];
				if (condition) query.push(['$filter', condition]);
				const max = MAX_TOTAL_ROWS + 1;
				const rows = await fetchList(ctx.client, entityPath(records), query, recordKeys, max);
				if (rows.length === max) throw tooManyRows();
				return rows;
			}
			const args: TableArg[] = [{ name: 'Period', literal: dateTimeLiteral(now) }];
			if (condition) {
				args.push({ name: 'Condition', literal: condition, parameter: 'Price Item Dimension' });
			}
			const query: Array<[string, string]> = after ? [['$filter', after]] : [];
			return await table.call(ctx, args, whole || names ? [...query, ['$select', select]] : query);
		});

	return async (keys) => {
		const now = nowLocal(ctx.timeZone);
		const found = new Map<string, PriceRow[]>();
		for (const group of keyGroups(ctx, keys)) {
			const items =
				group && buildFilter(eqRows(itemKey, group), { fields }, 'or', filterOptions(ctx));
			const part = (first: boolean) =>
				andAll([
					isFirst(itemKey) === first ? items : undefined,
					typeKey && isFirst(typeKey) === first ? typeCondition : undefined,
				]);
			for (const row of await read(part(true), part(false), now, group === undefined)) {
				// 1C can leave its parameters unapplied without an error; a later price or another price type shows it.
				if (dated && textOf(row.Period).slice(0, 19) > now)
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				if (typeKey && lower(row[typeKey]) !== priceType)
					throw parametersNotApplied(ctx.creds.virtualTableParameters);
				const value = Number(row[price]);
				if (!Number.isFinite(value) || value === 0 || (valid && row[valid] === false)) continue;
				const nameOf = (link: string | undefined) =>
					textOf(link && withNames(row, fields)[link + NAME_SUFFIX]) || undefined;
				const inPack = textOf(packKey && row[packKey]);
				const key = lower(row[itemKey]);
				const prices = found.get(key) ?? [];
				found.set(key, prices);
				prices.push({
					price: value,
					currency: nameOf(currencyLink) ?? plan.currency,
					// A pack without a name is still no single piece.
					pack: nameOf(pack) ?? (inPack === EMPTY_GUID ? undefined : inPack || undefined),
				});
			}
		}
		return found;
	};
}

/** The stock settings of versions 1 and 2, checked. */
function accumulationPlan(
	model: ODataModel,
	param: Param,
	catalog: string,
): { stock: StockPlan; warehouses: string[] } {
	const register = setOf(
		model,
		param('stockRegister', 'AccumulationRegister_ТоварыНаСкладах'),
		'Stock Register',
		'accumulationRegister',
	);
	const fields = virtualTable(model, register, 'Balance').types;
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
	const warehouses = guidsOf(param('warehouses', []));
	if (warehouses.length > 0 && warehouse === undefined) {
		throw invalid('Warehouses need a Stock Warehouse Dimension.');
	}
	const subtract = param('stockSubtractFields', []);
	if (!Array.isArray(subtract)) throw invalid('Subtract Fields must be a list of names.');
	const minus = subtract.map((name) => fieldOf(fields, name, 'Subtract Fields', true));
	const named = { set: register, title: register, items: catalog };
	return { stock: { kind: 'register', ...named, item, quantity, minus, warehouse }, warehouses };
}

/** The chosen warehouses, each a checked key. */
export function guidsOf(value: unknown): string[] {
	if (!Array.isArray(value)) throw invalid('Warehouses must be a list of keys.');
	return value.map((key) => {
		guidLiteral(String(key)); // throws on a bad GUID
		return String(key).trim().toLowerCase();
	});
}

/** The accounting settings of versions 1 and 2, checked. The accounts are looked up only when a product is found. */
function accountingLookup(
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
	const fields = virtualTable(model, register, 'Balance').types;
	const number = Number(param('itemExtDimension', 1));
	if (![1, 2, 3].includes(number)) throw invalid('Item Ext Dimension must be 1, 2 or 3.');
	const analytic = fieldOf(fields, `ExtDimension${number}`, 'Item Ext Dimension');
	const quantity = fieldOf(
		fields,
		param('accountingQuantityField', 'КоличествоBalanceDr'),
		'Accounting Quantity Field',
		true,
	);
	const named = { set: register, title: register, items: catalog };
	const plan: AccountPlan = { kind: 'accounts', ...named, quantity, analytic, accounts: [] };
	accountStock(ctx, model, plan, undefined);
	return async (keys) => {
		const accounts = await accountKeys(ctx, chart, codes);
		return await accountStock(ctx, model, { ...plan, accounts }, undefined)(keys);
	};
}

/** The price settings of versions 1 and 2, checked. */
function pricePlan(
	model: ODataModel,
	param: Param,
	catalog: string,
): { prices: PricePlan; priceType?: string } {
	const register = setOf(
		model,
		param('priceRegister', 'InformationRegister_ЦеныНоменклатуры'),
		'Price Register',
		'informationRegister',
	);
	const fields = virtualTable(model, register, 'SliceLast').types;
	const item = dimensionOf(
		model,
		register,
		fields,
		param('priceItemDimension', 'Номенклатура'),
		'Price Item Dimension',
		catalog,
	);
	const typeName = textOf(param('priceTypeDimension', 'ВидЦены'));
	const type =
		typeName === ''
			? undefined
			: dimensionOf(model, register, fields, typeName, 'Price Type Dimension');
	const priceType = type === undefined ? undefined : textOf(param('priceType', ''));
	if (priceType === '') throw invalid('Choose the Price Type.');
	const price = fieldOf(fields, param('priceField', 'Цена'), 'Price Field', true);
	const named = { set: register, title: register, items: catalog };
	return { prices: { ...named, item, price, type, valid: IN_FORCE, dated: true }, priceType };
}

/** The $filter for products that match the text, or for all: its words in the search fields, or exactly the code. */
export function itemFilter(
	fields: Map<string, string>,
	text: string | undefined,
	searchFields: string[],
	opts: { ignoreDiacritics: boolean; toolMode: boolean },
): string | undefined {
	const maxLength = opts.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH;
	let match: string | undefined;
	if (text !== undefined) {
		match = searchFilter(text, searchFields, opts);
		if (fields.get('Code') === 'Edm.String') {
			match = `(${match}) or Code eq ${stringLiteral(text, maxLength)}`;
		}
	}
	return andAll([
		match,
		fields.has('IsFolder') ? 'IsFolder eq false' : undefined,
		fields.has('DeletionMark') ? 'DeletionMark eq false' : undefined,
	]);
}

export function stockFields(total: number, display: string, threshold: number): IDataObject {
	const quantity = Math.round(total * 1000) / 1000;
	if (display === 'exact') return { available: quantity > 0, quantity };
	if (quantity <= 0) return { available: false, stock: 'out of stock' };
	return {
		available: true,
		stock: display === 'bands' && quantity <= threshold ? 'low' : 'in stock',
	};
}

// Several prices (sizes, packages, or no price-type dimension) mean the price depends on the variant.
function priceFields(rows: PriceRow[] = []): IDataObject {
	const values = new Set(rows.map(({ price }) => Math.round(price * 100) / 100));
	values.delete(0);
	if (values.size > 1) return { price: null, priceVaries: true };
	return { price: [...values][0] ?? null };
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
	const itemFields = fieldTypes(model, catalog);
	const hasCode = itemFields.get('Code') === 'Edm.String';
	const searchFields = searchFieldsOf(
		param('searchFields', ['Description', ARTICLE, 'Code']),
		itemFields,
		hasCode,
	);
	const stockSource = param('stockSource', 'accumulation');
	const plan = { items: catalog, search: searchFields };
	const accumulation =
		stockSource === 'accumulation' ? accumulationPlan(model, param, catalog) : undefined;
	const stock = accumulation
		? stockLookup(ctx, model, { ...plan, stock: accumulation.stock }, accumulation.warehouses)
		: stockSource === 'accounting'
			? accountingLookup(ctx, model, param, catalog)
			: undefined;
	if (stock === undefined && stockSource !== 'none') {
		throw invalid('Stock Source must be accumulation, accounting or none.');
	}
	const accounting = stockSource === 'accounting';
	const typeName = stock ? itemTypeFieldOf(param, accounting, itemFields) : undefined;
	const typeField = typeName !== undefined && itemFields.has(typeName) ? typeName : undefined;
	const priceSource = param('priceSource', 'sliceLast');
	const prices =
		priceSource === 'sliceLast'
			? priceLookup(ctx, model, { ...plan, ...pricePlan(model, param, catalog) })
			: undefined;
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

	const filter = itemFilter(itemFields, query, searchFields, {
		ignoreDiacritics: param('ignoreDiacritics', true) === true,
		toolMode: ctx.toolMode,
	}) as string;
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
	const priceRows = prices ? await prices(keys) : undefined;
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
		if (priceRows)
			Object.assign(item, priceFields(priceRows.get(keys[i])), { currency, pricesIncludeVat });
		return item;
	});
	const result = {
		query,
		found: items.length,
		more,
		items,
		...(priceRows ? { currency, priceLabels: PRICE_LABELS } : {}),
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
