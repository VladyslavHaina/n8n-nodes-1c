import type { IDataObject } from 'n8n-workflow';
import { MAX_OR_VALUES, PRODUCT_MAX_LIMIT, TOOL_MAX_NAME_LENGTH } from '../../shared/constants';
import { objectInfo } from '../../shared/describe';
import type { AccountPlan, Choice, PricePlan, ServiceMark, StockPlan } from '../../shared/finder';
import { articleOf, findProducts, productSearch, recordOptions } from '../../shared/finder';
import { odataRequest } from '../../shared/odata/client';
import { invalid, isRow, OneCError, oneCError, parseJson } from '../../shared/odata/errors';
import { guidLiteral, isGuid } from '../../shared/odata/literals';
import {
	fieldTypes,
	findFunction,
	functionFields,
	navigationTargetSet,
	registerRecordSet,
	typesOf,
} from '../../shared/odata/metadata';
import { fetchList, fetchRows, tooManyRows } from '../../shared/odata/paging';
import { entityPath, selectList } from '../../shared/odata/url';
import { cleanRecord, sanitizeText } from '../../shared/output';
import { capProductOutput, isPrivate } from '../../shared/toolMode';
import type { ActionContext, ODataModel } from '../../shared/types';
import type { Row } from '../actions/common';
import { chunks, limitsOf, param, textOf } from '../actions/common';
import type { PriceRow, ProductPlan } from '../actions/product';
import {
	guidsOf,
	itemFilter,
	NOT_TRACKED,
	priceLookup,
	searchFieldsOf,
	stockFields,
	stockLookup,
} from '../actions/product';
import type { Operation } from './form';

const FIELD = 'Found in This 1C';
export const ALL_COMPANIES = 'all';
export const ALL_WAREHOUSES = 'all';

// Up to so many products are asked for by their keys; for more, whole tables are read at once.
const BY_KEYS = 50;
const SHOWN = 5;

/** An entry of a list of Found in This 1C, stored as JSON. The entry that shows nothing has only the catalog. */
export function planOf<P>(entry: unknown): Partial<P> | undefined {
	const plan = typeof entry === 'string' ? parseJson(entry) : undefined;
	return isRow(plan) ? (plan as Partial<P>) : undefined;
}

export const isPlace = <P extends { set: string }>(plan: Partial<P> | undefined): plan is P =>
	typeof plan?.set === 'string';

/** The values that Found in This 1C holds in the node. */
export function storedSettings(settings: unknown): Record<string, unknown> {
	const value = isRow(settings) ? settings.value : undefined;
	const filled = Object.entries(isRow(value) ? value : {}).filter(
		([, one]) => one !== null && one !== '',
	);
	return Object.fromEntries(filled);
}

/** What the answer says about where its numbers come from. */
interface Source {
	stock?: string;
	warehouses?: string;
	company?: string;
	prices?: string;
	priceType?: string;
	currency?: string;
}

function checkNames(fields: Map<string, string>, names: Array<string | undefined>) {
	const gone = names.find((name) => name !== undefined && !fields.has(name));
	if (gone === undefined) return;
	throw oneCError('NAME_NOT_FOUND', {
		message: `Your 1C has changed: ${gone} is no longer there. Open the node, choose Refresh Setting List in the menu ⋯ beside ${FIELD}, and choose again.`,
	});
}

function fieldsOf(model: ODataModel, set: string): Map<string, string> {
	checkNames(model.entitySets, [set]);
	return fieldTypes(model, registerRecordSet(model, set));
}

const keyOf = (link: string | undefined) => link && `${link}_Key`;

/** Every stored name must still be in 1C: nothing is searched for anew without a word. */
function checkPlan(model: ODataModel, { items, stock, prices, service }: ProductPlan): void {
	checkNames(fieldsOf(model, items), [service?.field]);
	if (stock) {
		const records = fieldsOf(model, stock.set);
		const table = findFunction(model, stock.set, 'Balance');
		const fields = table ? typesOf(functionFields(model, table.fn)) : records;
		const own = stock.kind === 'register' ? [keyOf(stock.item), ...stock.minus] : [];
		const place = stock.kind === 'register' ? keyOf(stock.warehouse) : undefined;
		checkNames(fields, [stock.quantity, ...own, place, keyOf(stock.company)]);
	}
	if (prices) {
		const fields = fieldsOf(model, prices.set);
		const { item, price, type, types, currency = '', vat, valid, pack } = prices;
		const [where, link] = currency.split('.');
		const packField = pack && !fields.has(pack) ? keyOf(pack) : pack;
		const own = [keyOf(item), price, keyOf(type), valid, packField];
		checkNames(fields, where === 'row' ? [...own, keyOf(link)] : own);
		if (types) {
			checkNames(fieldsOf(model, types), where === 'type' ? [vat, keyOf(link)] : [vat]);
		}
	}
}

/** The plan as the node holds it. */
function storedPlan(settings: Record<string, unknown>): Partial<ProductPlan> {
	for (const [name, label] of [
		['stock', 'Stock'],
		['prices', 'Prices'],
	]) {
		if (settings[name] === undefined) throw invalid(`Choose ${label} in ${FIELD}.`);
	}
	const stock = planOf<StockPlan>(settings.stock);
	const prices = planOf<PricePlan>(settings.prices);
	if (stock?.items && prices?.items && stock.items !== prices.items) {
		throw invalid(
			`Stock and Prices in ${FIELD} are for different catalogs, ${stock.items} and ${prices.items}. Choose two for the same one.`,
		);
	}
	const service = planOf<ServiceMark>(settings.service);
	return {
		items: stock?.items ?? prices?.items,
		stock: isPlace<StockPlan | AccountPlan>(stock) ? stock : undefined,
		prices: isPlace(prices) ? prices : undefined,
		service: service?.field && service.values ? (service as ServiceMark) : undefined,
		company: textOf(settings.company) || undefined,
		priceType: textOf(settings.priceType) || undefined,
		currency: textOf(settings.currency) || undefined,
	};
}

const list = (names: string[]) =>
	names.slice(0, SHOWN).join(', ') + (names.length > SHOWN ? ' and more' : '');

function taken<P extends { title: string }>(
	what: string,
	{ plans, taken, unpublished }: Choice<P>,
): P {
	if (taken) return taken;
	const hidden =
		unpublished.length > 0
			? ` 1C also has ${list(unpublished)}, which n8n does not see yet: publish it with System: Publish Objects.`
			: '';
	throw invalid(
		plans.length > 0
			? `More than one place in 1C can hold the ${what}: ${list(plans.map(({ title }) => title))}. Open the node and choose one in ${FIELD}.${hidden}`
			: `1C shows no place that holds the ${what}.${hidden || ' Publish its register with System: Publish Objects,'} Then open the node and choose it in ${FIELD}, or choose not to show the ${what}.`,
	);
}

/** Finds the plan now, for a workflow that was not made in the editor. */
async function foundPlan(ctx: ActionContext, model: ODataModel): Promise<Partial<ProductPlan>> {
	if (ctx.toolMode) {
		throw oneCError('CONFIGURATION', {
			message: 'Open this node once, so that it can store which registers to use.',
		});
	}
	const found = await findProducts(ctx.client, model);
	const stock = taken('stock', found.stock);
	const prices = taken('prices', found.prices);
	const [service] = found.services;
	return { items: stock.items, stock, prices, service, currency: found.currency };
}

/** What was read of single records in this execution. */
const known = new WeakMap<object, Map<string, Row[]>>();

/** The chosen records, such as warehouses. One that is gone would silently give no stock or no price. */
async function chosenRecords(
	ctx: ActionContext,
	set: string,
	keys: string[],
	label: string,
	more: string[] = [],
): Promise<Row[]> {
	const cache = known.get(ctx.root) ?? new Map<string, Row[]>();
	known.set(ctx.root, cache);
	const id = [set, ...keys].join();
	const records = cache.get(id) ?? [];
	if (records.length > 0) return records;
	for (const group of chunks(keys, MAX_OR_VALUES)) {
		const filter = group.map((key) => `Ref_Key eq ${guidLiteral(key)}`).join(' or ');
		const query: Array<[string, string]> = [
			['$select', selectList(['Ref_Key', 'Description', ...more])],
			['$filter', filter],
			['$orderby', 'Description asc,Ref_Key asc'],
		];
		records.push(...(await fetchRows(ctx.client, entityPath(set), query, group.length)));
	}
	if (records.length < new Set(keys).size) {
		throw invalid(`${label}: the record that was chosen is no longer in ${set}. Choose again.`);
	}
	cache.set(id, records);
	return records;
}

/** The only record of a catalog when none is chosen; with several, the choice is a question for the builder. */
async function onlyOne(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	label: string,
	keep: (name: string) => boolean = () => true,
): Promise<string | undefined> {
	const options = (await recordOptions(ctx.client, model, set)).filter(({ name }) => keep(name));
	if (options.length > 1) {
		const names = ctx.toolMode ? '' : `: ${list(options.map(({ name }) => name))}`;
		throw invalid(
			`This 1C has more than one ${label}${names}. Open the node and choose one in ${FIELD}.`,
		);
	}
	return options[0]?.value;
}

const nameOf = (rows: Row[]) => rows.map((row) => textOf(row.Description)).join(', ');

/** The company and warehouses whose stock counts, and how the answer names them. */
async function stockScope(
	ctx: ActionContext,
	model: ODataModel,
	{ stock, company }: ProductPlan,
	warehouses: string[],
): Promise<{ company?: string; source: Source }> {
	if (stock === undefined) return { source: {} };
	const source: Source = { stock: stock.title, warehouses: 'all' };
	const places = stock.kind === 'register' ? stock.warehouses : undefined;
	if (warehouses.length > 0) {
		if (places === undefined) {
			throw invalid(
				'This stock is not kept by warehouse. Remove the option Warehouse Names or IDs.',
			);
		}
		source.warehouses = nameOf(await chosenRecords(ctx, places, warehouses, 'Warehouse'));
	}
	if (stock.company === undefined) {
		return { source: { ...source, company: 'not kept in this register' } };
	}
	if (company === undefined && stock.companies) {
		await onlyOne(ctx, model, stock.companies, 'company');
	}
	const key = company && isGuid(company) ? company.trim().toLowerCase() : undefined;
	source.company = 'all companies';
	if (key && stock.companies) {
		source.company = nameOf(await chosenRecords(ctx, stock.companies, [key], 'Company'));
	}
	return { company: key, source };
}

/** The price type, and what it says about its prices. */
async function priceScope(
	ctx: ActionContext,
	model: ODataModel,
	plan: ProductPlan,
): Promise<{ priceType?: string; currency?: string; vat?: boolean; source: Source }> {
	const { prices } = plan;
	if (prices === undefined) return { source: {} };
	const { type, types, vat } = prices;
	const [where, link] = (prices.currency ?? '').split('.');
	const source: Source = {
		prices: prices.title,
		...(where === 'row' ? { currency: 'from the price' } : {}),
		...(where === 'type' ? { currency: 'from the price type' } : {}),
		...(prices.currency === undefined && plan.currency ? { currency: 'set in the node' } : {}),
	};
	if (type === undefined) return { currency: plan.currency, source };
	const priceType =
		plan.priceType ??
		(types && (await onlyOne(ctx, model, types, 'price type', (name) => !isPrivate(name))));
	if (types === undefined || priceType === undefined) {
		throw invalid(
			`1C does not show the price types of ${prices.title}. Publish their catalog with System: Publish Objects, then open the node and choose one in ${FIELD}.`,
		);
	}
	const linked = where === 'type' ? [`${link}_Key`] : [];
	const more = vat ? [...linked, vat] : linked;
	const [row] = await chosenRecords(ctx, types, [priceType], 'Price Type', more);
	const currencies = where === 'type' ? navigationTargetSet(model, types, link) : undefined;
	const currency = textOf(row[`${link}_Key`]);
	return {
		priceType,
		currency:
			currencies && currency
				? nameOf(await chosenRecords(ctx, currencies, [currency], 'Currency'))
				: plan.currency,
		vat: vat ? row[vat] === true : undefined,
		source: { ...source, priceType: nameOf([row]) },
	};
}

/** The price of one piece; that of a pack only when 1C has no other. */
function priceOf(rows: PriceRow[] = [], vat: boolean | undefined): IDataObject {
	const single = rows.filter(({ pack }) => pack === undefined);
	const [first, ...others] = single.length > 0 ? single : rows;
	if (first === undefined) return { price: null };
	const isSame = (one: PriceRow) =>
		one.price === first.price && one.currency === first.currency && one.pack === first.pack;
	// Sizes or other variants of the product have prices of their own.
	if (!others.every(isSame)) return { price: null, priceVaries: true };
	return {
		price: first.price,
		...(first.currency ? { currency: first.currency } : {}),
		...(vat === undefined ? {} : { priceIncludesVat: vat }),
		...(first.pack ? { unit: first.pack } : {}),
	};
}

/** The products in one answer: 1C needs many times longer for pages. Those are only for an answer that is too large. */
async function readItems(
	ctx: ActionContext,
	set: string,
	query: Array<[string, string]>,
	max: number,
): Promise<Row[]> {
	const path = entityPath(set);
	const answer = await odataRequest(ctx.client, {
		method: 'GET',
		path,
		query: [...query, ['$top', String(max)]],
		kind: 'data',
	}).catch((error: unknown): undefined => {
		if (!(error instanceof OneCError) || error.code !== 'RESPONSE_TOO_LARGE') throw error;
	});
	if (answer === undefined) return await fetchList(ctx.client, path, query, ['Ref_Key'], max);
	const rows = isRow(answer.json) ? answer.json.value : undefined;
	if (!Array.isArray(rows) || !rows.every(isRow)) throw oneCError('BAD_RESPONSE');
	return rows;
}

export const getProducts: Operation = async (ctx) => {
	const { toolMode } = ctx;
	const model = await ctx.model();
	const query = textOf(param(ctx, 'searchText', '')).replace(/\s+/g, ' ');
	const { max: limit, returnAll } = limitsOf(ctx);
	const max = toolMode ? Math.min(limit, PRODUCT_MAX_LIMIT) : limit;
	const display = textOf(param(ctx, 'stockDisplay', ''));
	const threshold = Number(param(ctx, 'lowStockThreshold', 5));
	const warehouses = guidsOf(
		(param(ctx, 'warehouses', []) as unknown[]).filter((key) => key !== ALL_WAREHOUSES),
	);

	const settings = storedSettings(param(ctx, 'settings', {}));
	const chosen =
		Object.keys(settings).length > 0 ? storedPlan(settings) : await foundPlan(ctx, model);
	const { items } = chosen;
	if (items === undefined) {
		throw invalid(
			`Choose Stock or Prices in ${FIELD}. If there is none to choose, publish the catalog of products with System: Publish Objects.`,
		);
	}
	const plan: ProductPlan = { ...chosen, items, search: [] };
	checkPlan(model, plan);
	const types = fieldsOf(model, items);
	const wanted = param(ctx, 'searchFields', []) as unknown[];
	if (wanted.length > 0) {
		plan.search = searchFieldsOf(wanted, types, types.get('Code') === 'Edm.String');
	} else if (query !== '') {
		plan.search = productSearch(ctx.client, await objectInfo(ctx.client, model, items));
	}
	const stock = await stockScope(ctx, model, plan, warehouses);
	const price = await priceScope(ctx, model, plan);
	const { priceType, currency } = price;
	const lookups: ProductPlan = { ...plan, company: stock.company, priceType, currency };
	const quantitiesOf = plan.stock && stockLookup(ctx, model, lookups, warehouses);
	const pricesOf = plan.prices && priceLookup(ctx, model, lookups);

	const article = articleOf(types.keys(), toolMode);
	const shown = ['Description', 'Code', article ?? '', plan.service?.field ?? ''];
	const filter = itemFilter(types, query || undefined, plan.search, {
		ignoreDiacritics: true,
		toolMode,
	});
	const read = async (allowedOnly: boolean) =>
		await readItems(
			ctx,
			items,
			[
				['$select', selectList(['Ref_Key', ...shown.filter((name) => types.has(name))])],
				...(filter ? [['$filter', filter] as [string, string]] : []),
				['$orderby', types.has('Description') ? 'Description asc,Ref_Key asc' : 'Ref_Key asc'],
				...(allowedOnly ? [['allowedOnly', 'true'] as [string, string]] : []),
			],
			max + 1,
		);
	const warnings: string[] = [];
	const found = await read(toolMode).catch(async (error: unknown) => {
		if (toolMode || !(error instanceof OneCError) || error.code !== 'ACCESS_DENIED') throw error;
		warnings.push('1C shows this user only some of the products.');
		return await read(true);
	});
	const more = found.length > max;
	if (more && returnAll) throw tooManyRows();
	const rows = found.slice(0, max);
	const keys = rows.map((row) => textOf(row.Ref_Key).toLowerCase());
	const asked = keys.length > BY_KEYS ? undefined : keys;
	const [quantities, prices] =
		keys.length === 0 ? [] : await Promise.all([quantitiesOf?.(asked), pricesOf?.(asked)]);

	const products = rows.map((row, i): IDataObject => {
		const clean = cleanRecord(row, { toolMode: false, types });
		const product: IDataObject = { id: row.Ref_Key as string, name: textOf(clean.Description) };
		if (clean.Code !== undefined) product.code = clean.Code as string;
		if (article) product.article = clean[article] as string;
		if (quantities) {
			const total = quantities.get(keys[i]) ?? 0;
			const { service } = plan;
			const isService = service?.values.includes(row[service.field] as string) && total <= 0;
			const { quantity, ...inStock } = isService
				? { ...NOT_TRACKED, quantity: undefined }
				: stockFields(total, display || 'exact', threshold);
			Object.assign(product, inStock);
			// Without the option an agent learns only whether there is any.
			if (quantity !== undefined && (display !== '' || !toolMode)) product.quantity = quantity;
		}
		if (prices) Object.assign(product, priceOf(prices.get(keys[i]), price.vat));
		return product;
	});
	const source = { ...stock.source, ...price.source } as IDataObject;
	if (!toolMode) {
		const notes = { _source: source, ...(warnings.length > 0 ? { _warnings: warnings } : {}) };
		return products.map((json, i) => ({ json: i === 0 ? { ...json, ...notes } : json }));
	}
	const asOf = new Date().toISOString();
	const result = { found: products.length, more, items: products, asOf, source };
	// The one place where names of products, warehouses, companies, currencies and packs become safe for a model.
	const clean = JSON.parse(JSON.stringify(result), (_name, value: unknown) =>
		typeof value === 'string' ? sanitizeText(value, TOOL_MAX_NAME_LENGTH) : value,
	) as typeof result;
	return [{ json: capProductOutput({ query, ...clean }) }];
};
