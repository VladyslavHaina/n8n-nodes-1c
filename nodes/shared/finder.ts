import { MAX_LIMIT, MAX_OR_VALUES } from './constants';
import type { ListedObject, ObjectInfo } from './describe';
import { describeList, labelOf, objectInfo, titleOf } from './describe';
import { odataRequest } from './odata/client';
import { isRow, OneCError } from './odata/errors';
import { NUMERIC_TYPES } from './odata/literals';
import type { SetKind } from './odata/metadata';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	navigationTargetSet,
	objectSets,
	registerRecordSet,
	setKind,
	valueLists,
} from './odata/metadata';
import { fetchRows } from './odata/paging';
import { entityPath } from './odata/url';
import { isPrivate, words } from './toolMode';
import type { ClientContext, ODataModel } from './types';

export interface StockPlan {
	kind: 'register';
	set: string;
	title: string;
	items: string;
	item: string;
	quantity: string;
	minus: string[];
	warehouse?: string;
	warehouses?: string;
	company?: string;
	companies?: string;
}

export interface AccountPlan {
	kind: 'accounts';
	set: string;
	title: string;
	items: string;
	quantity: string;
	accounts: string[];
	/** The key of the goods analytic, which then comes first; versions 1 and 2 name the field itself, ExtDimension1. */
	analytic: string;
	company?: string;
	companies?: string;
}

export interface PricePlan {
	set: string;
	title: string;
	items: string;
	item: string;
	price: string;
	type?: string;
	types?: string;
	/** row.<link> of the price itself, or type.<link> of its price type. */
	currency?: string;
	vat?: string;
	valid?: string;
	pack?: string;
	dated: boolean;
}

export interface Option {
	name: string;
	value: string;
}

export interface ServiceMark {
	field: string;
	values: Array<string | boolean>;
}

/** Best first; `taken` only when exactly one fits. */
export interface Choice<P> {
	plans: P[];
	taken?: P;
	/** Registers that could be meant too, by their titles, and that OData does not show. Only the extension knows them. */
	unpublished: string[];
}

export interface Findings {
	/** The catalog of products, when there is no doubt. */
	items?: string;
	/** What can be the catalog of products, best first. */
	catalogs: Option[];
	stock: Choice<StockPlan | AccountPlan>;
	prices: Choice<PricePlan>;
	services: ServiceMark[];
	companies: Option[];
	priceTypes: Option[];
	currency?: string;
}

type Row = Record<string, unknown>;

interface Scored<P> {
	plan: P;
	points: number;
	/** Nothing speaks against it. Any other plan is only offered. */
	sure: boolean;
}

interface Link {
	name: string;
	to?: string;
}

interface Table {
	links: Link[];
	/** Links of several kinds. */
	mixed: string[];
	numbers: string[];
	flags: string[];
	dated: boolean;
}

// The points of a plan that is taken without a question.
const ENOUGH = 5;
// A price register that nobody wrote to for so long before the newest price is one the firm has left.
const LEFT_AFTER_MS = 90 * 24 * 60 * 60_000;
const SAMPLE = 50;
const MOST_KINDS = 20;
const LISTED = /^[\p{L}\p{N}_]+$/u;
const MAX_CHART_ROWS = 5000;
const SHOWN_ACCOUNTS = 4;
/** In doubt, so many catalogs are looked for in accounting. */
const MOST_CATALOGS = 3;

// Beginnings of words in Russian, English and Romanian, without diacritics: preț is pret, й is и. A name only adds
// points to what the structure of the base allows.
const stems = (text: string) => text.split(' ');
const GOODS = stems(
	'номенклатур товар тмц запас product item good merchand inventor nomencl produs marf articol',
);
const QUANTITY = stems(
	'количеств налич остат quantit qty count stock onhand hand cantit stoc bucat',
);
const MONEY = stems('сумм стоимост amount sum cost value total valoare suma');
// Goods that are promised, on the way, given away or only planned are not on the shelf.
const NOT_FREE = stems(
	'резерв заказ поступ расход отгруз отгруж передач передан комисс получ потребност обеспеч ожида перемещ пути transit reserv order expect ship incom outgo demand deman comand comenz transfer consign livrar rezerv astept',
);
const TO_SHIP = stems('отгрузк резерв ship reserv livrar rezerv');
const WAREHOUSE = stems(
	'склад структур structur магазин хранен warehouse stor location depozit magazin gestiun',
);
const COMPANY = stems('организац предприят фирм compan organi firm entit societ intreprind');
const PARTNER = stems(
	'контрагент партнер покупател клиент counterpart contragent partner partener customer client cumparator contract договор соглашен agreement',
);
const PRICE = stems('цен прайс тариф price tariff rate pret tarif');
const KIND = stems('вид тип категор колонк kind type level list categor tip fel nivel');
const CURRENCY = stems('валют currenc valut moned');
const VAT = stems('ндс vat tva');
const VALID = stems('актуальн действ valid actual');
const PACK = stems('упаков единиц unit pack measure unitat ambalaj');
const SERVICE = stems(
	'услуг работ набор сертификат операц servic work job kit set bundle gift certificat lucrar',
);
const ARTICLE = stems('артикул article articol sku partn vendorc каталожн');
const ANALYTIC = stems('субконто subconto ext analit analyt');
const SERVICE_FLAG = /^ (?:это |is |este )?(?:услуга|service|serviciu)$/;

const NO_LINK = new Set(['Recorder', 'Account', 'Ref']);
const NO_AMOUNT = new Set(['LineNumber', 'SurrogateKey']);

function has(name: string, list: string[]): boolean {
	const text = words(name);
	return list.some((stem) => text.includes(` ${stem}`));
}

const short = (set: string) => set.slice(set.indexOf('_') + 1).replace(/^_+/, '');
const fits = ({ name, to }: Link, list: string[]) =>
	has(name, list) || (to !== undefined && has(short(to), list));
const shortest = (names: string[]) => [...names].sort((a, b) => a.length - b.length)[0];

function setsOf(model: ODataModel, kind: SetKind): string[] {
	return objectSets(model).filter((set) => setKind(set) === kind);
}

/** The columns of a register or of one of its virtual tables; undefined when it has no such table. */
function tableOf(model: ODataModel, register: string, name?: string): Table | undefined {
	const records = registerRecordSet(model, register);
	const found = name === undefined ? undefined : findFunction(model, register, name);
	if (name !== undefined && found === undefined) return undefined;
	const fields = found
		? functionFields(model, found.fn)
		: entityTypeOf(model, records).properties.filter(({ type }) => !type.startsWith('Collection('));
	const names = new Set(fields.map((field) => field.name));
	const linkOf = (link: string): Link => {
		// 1C leaves a link out of the metadata of some tables; a catalog of the same name is then the one.
		const twin = `Catalog_${link}`;
		const to = navigationTargetSet(model, records, link);
		return { name: link, to: to ?? (model.entitySets.has(twin) ? twin : undefined) };
	};
	return {
		links: fields
			.filter(({ name: field, type }) => type === 'Edm.Guid' && field.endsWith('_Key'))
			.map(({ name: field }) => field.slice(0, -'_Key'.length))
			.filter((link) => !NO_LINK.has(link))
			.map(linkOf),
		mixed: [...names].filter(
			(field) =>
				names.has(`${field}_Type`) && field !== 'Recorder' && !field.startsWith('ExtDimension'),
		),
		numbers: fields
			.filter(({ name: field, type }) => NUMERIC_TYPES.has(type) && !NO_AMOUNT.has(field))
			.map((field) => field.name),
		flags: fields
			.filter(({ name: field, type }) => type === 'Edm.Boolean' && field !== 'Active')
			.map((field) => field.name),
		dated: names.has('Period'),
	};
}

const sum = (points: Array<[boolean, number]>) =>
	points.reduce((total, [counts, value]) => total + (counts ? value : 0), 0);

/** Every register that could hold the stock, once for each of its links that could be the product. */
function stockPlans(model: ODataModel): Array<Scored<StockPlan>> {
	return setsOf(model, 'accumulationRegister').flatMap((set) => {
		const table = isPrivate(short(set)) ? undefined : tableOf(model, set, 'Balance');
		const amounts = table?.numbers.filter((name) => name.endsWith('Balance')) ?? [];
		const usable = amounts.filter(
			(name) => !has(name, NOT_FREE) && !has(name, MONEY) && !isPrivate(name),
		);
		const quantity = shortest(usable.filter((name) => has(name, QUANTITY))) ?? usable[0];
		if (table === undefined || quantity === undefined) return [];
		const warehouse = table.links.find((link) => fits(link, WAREHOUSE));
		const company = table.links.find((link) => fits(link, COMPANY));
		// A balance for each order, contract or customer holds promised goods.
		const tied =
			table.links.some(
				(link) =>
					fits(link, PARTNER) ||
					has(link.name, NOT_FREE) ||
					(link.to !== undefined && setKind(link.to) === 'document'),
			) || table.mixed.some((name) => !has(name, WAREHOUSE));
		const promised = has(short(set), NOT_FREE);
		const counted = has(quantity, QUANTITY);
		const points = sum([
			[counted, 3],
			[amounts.length === 1, 1],
			[warehouse !== undefined || table.mixed.some((name) => has(name, WAREHOUSE)), 2],
			[has(short(set), [...WAREHOUSE, ...QUANTITY]), 2],
			[amounts.some((name) => has(name, MONEY)), -2],
			[tied, -3],
			[promised, -3],
		]);
		const toShip = amounts.filter((name) => has(name, TO_SHIP) && !has(name, MONEY));
		return table.links.flatMap((item) => {
			if (item === warehouse || item === company || !isCatalog(item.to)) return [];
			const plan: StockPlan = {
				kind: 'register',
				set,
				title: '',
				items: item.to,
				item: item.name,
				quantity,
				minus: toShip.slice(0, amounts.length <= 3 ? 1 : 0),
				...(warehouse ? { warehouse: warehouse.name, warehouses: warehouse.to } : {}),
				...(company ? { company: company.name, companies: company.to } : {}),
			};
			return [{ plan, points, sure: counted && !tied && !promised }];
		});
	});
}

function isCatalog(set: string | undefined): set is string {
	return set !== undefined && setKind(set) === 'catalog';
}

function pricePlans(model: ODataModel): Array<Scored<PricePlan>> {
	return setsOf(model, 'informationRegister').flatMap((set) => {
		const table = isPrivate(short(set))
			? undefined
			: (tableOf(model, set, 'SliceLast') ?? tableOf(model, set));
		const amounts = table?.numbers.filter((name) => !isPrivate(name)) ?? [];
		const price = shortest(amounts.filter((name) => has(name, PRICE))) ?? amounts[0];
		if (table === undefined || price === undefined) return [];
		const isType = (name: string) => has(name, PRICE) && has(name, KIND);
		const type = table.links.find(({ name, to }) => isType(name) || (to && isType(short(to))));
		// Prices of suppliers and competitors, and purchase prices, are never offered.
		if (type && (isPrivate(type.name) || (type.to && isPrivate(short(type.to))))) return [];
		const currency = table.links.find((link) => fits(link, CURRENCY));
		const typeFields = type?.to ? entityTypeOf(model, type.to).properties : [];
		const ofType = typeFields.find(
			(field) => field.type === 'Edm.Guid' && has(field.name, CURRENCY),
		);
		const vat = typeFields.find((field) => field.type === 'Edm.Boolean' && has(field.name, VAT));
		// The price of one customer is not the price for everybody.
		const partner =
			has(short(set), PARTNER) ||
			table.links.some((link) => fits(link, PARTNER)) ||
			table.mixed.some((name) => has(name, PARTNER));
		const named = has(short(set), PRICE);
		const points = sum([
			[named, 3],
			[has(price, PRICE), 2],
			[type !== undefined, 2],
			[partner, -3],
		]);
		const valid = table.flags.find((name) => has(name, VALID));
		const pack =
			table.links.find((link) => fits(link, PACK))?.name ??
			table.mixed.find((name) => has(name, PACK));
		return table.links.flatMap((item) => {
			if (item === type || item === currency || !isCatalog(item.to)) return [];
			const plan: PricePlan = {
				set,
				title: '',
				items: item.to,
				item: item.name,
				price,
				...(type ? { type: type.name, types: type.to } : {}),
				...(currency
					? { currency: `row.${currency.name}` }
					: ofType
						? { currency: `type.${ofType.name.slice(0, -'_Key'.length)}` }
						: {}),
				...(vat ? { vat: vat.name } : {}),
				...(valid ? { valid } : {}),
				...(pack ? { pack } : {}),
				dated: table.dated,
			};
			return [{ plan, points, sure: !partner && (named || has(price, PRICE)) }];
		});
	});
}

/** How many links of the base point to each catalog. */
function linkCounts(model: ODataModel): Map<string, number> {
	const setOfType = new Map([...model.entitySets].map(([set, type]) => [type, set]));
	const counts = new Map<string, number>();
	for (const type of model.entitySets.values()) {
		for (const { relationship, toRole } of model.entityTypes.get(type)?.navigation ?? []) {
			const set = setOfType.get(model.associationEnds.get(relationship)?.get(toRole) ?? '');
			if (set !== undefined) counts.set(set, (counts.get(set) ?? 0) + 1);
		}
	}
	return counts;
}

/** The catalogs that can be the products: by name, stock, prices, and how much of the base links to them. */
function goods(
	model: ODataModel,
	stock: Array<Scored<StockPlan>>,
	prices: Array<Scored<PricePlan>>,
): Array<Scored<string>> {
	const inStock = new Set(stock.map(({ plan }) => plan.items));
	const priced = prices.filter(({ points }) => points > 0);
	const inPrices = new Set((priced.length > 0 ? priced : prices).map(({ plan }) => plan.items));
	const wordsOf = (set: string) => words(short(set)).replace(' demo ', ' ').trim().split(' ');
	const counts = linkCounts(model);
	const sets = setsOf(model, 'catalog').filter(
		(set) =>
			(inStock.has(set) || inPrices.has(set) || has(wordsOf(set)[0], GOODS)) &&
			!has(short(set), [...CURRENCY, ...COMPANY, ...WAREHOUSE]),
	);
	const most = Math.max(1, ...sets.map((set) => counts.get(set) ?? 0));
	return best(
		sets.map((set) => {
			const [word, ...more] = wordsOf(set);
			const named = has(word, GOODS);
			const points = sum([
				[inStock.has(set), 2],
				[inPrices.has(set), 2],
				[named, 2],
				[named && more.length === 0, 1],
			]);
			return { plan: set, sure: named, points: points + (2 * (counts.get(set) ?? 0)) / most };
		}),
	);
}

function best<P>(plans: Array<Scored<P>>): Array<Scored<P>> {
	return [...plans].sort((a, b) => b.points - a.points);
}

type Titles = Map<string, ListedObject> | undefined;

/** The date of the newest row; '' when its rows have none, undefined for a register without rows. */
async function newest(
	ctx: ClientContext,
	model: ODataModel,
	register: string,
): Promise<string | undefined> {
	const set = registerRecordSet(model, register);
	const type = entityTypeOf(model, set);
	const dated = type.properties.some(({ name }) => name === 'Period');
	const [row] = await readable(
		ctx,
		set,
		dated
			? [
					['$select', 'Period'],
					['$orderby', 'Period desc'],
				]
			: [['$select', type.keys[0]]],
		1,
	);
	return row && String(row.Period ?? '');
}

/** What this user may not read is as good as not there. Any other failure says nothing about the base. */
async function readable(
	ctx: ClientContext,
	set: string,
	query: Array<[string, string]>,
	max: number,
): Promise<Row[]> {
	const allowed: Array<[string, string]> = [...query, ['allowedOnly', 'true']];
	return await fetchRows(ctx, entityPath(set), allowed, max).catch((error: unknown) => {
		if (error instanceof OneCError && error.code === 'ACCESS_DENIED') return [];
		throw error;
	});
}

/**
 * The one register that fits. With a choice the data decides: a register that is empty, or that the firm has left for a
 * newer one, is not in use. Two that are in use are a question.
 */
async function theOne<P extends { set: string }>(
	ctx: ClientContext,
	model: ODataModel,
	plans: Array<Scored<P>>,
	titles: Titles,
	{ others = false, newestWins = false },
): Promise<P | undefined> {
	const isOn = (set: string) =>
		titles === undefined || (titles.has(set) && titles.get(set)?.off !== true);
	const fit = plans.filter((one) => isFit(one) && isOn(one.plan.set));
	if (fit.length === 0 || (plans.length === 1 && !others)) return fit[0]?.plan;
	const used: Array<{ plan: P; last: string }> = [];
	for (const { plan } of fit) {
		const last = await newest(ctx, model, plan.set);
		if (last !== undefined) used.push({ plan, last });
	}
	const [first, second] = used.sort((a, b) => b.last.localeCompare(a.last));
	const left =
		second !== undefined && Date.parse(first.last) - Date.parse(second.last) > LEFT_AFTER_MS;
	return used.length === 1 || (newestWins && left) ? first.plan : undefined;
}

const isFit = ({ sure, points }: Scored<unknown>) => sure && points >= ENOUGH;

/** What the lists show of a catalog: its records without folders and those marked for deletion. */
export async function recordOptions(
	ctx: ClientContext,
	model: ODataModel,
	set: string,
): Promise<Option[]> {
	const fields = new Set(entityTypeOf(model, set).properties.map(({ name }) => name));
	const filter = [
		'DeletionMark eq false',
		...(fields.has('IsFolder') ? ['IsFolder eq false'] : []),
	].join(' and ');
	const rows = await readable(
		ctx,
		set,
		[
			['$select', 'Ref_Key,Description'],
			['$filter', filter],
			['$orderby', 'Description asc,Ref_Key asc'],
		],
		MAX_LIMIT,
	);
	return rows.map((row) => ({
		name: String(row.Description || row.Ref_Key),
		value: String(row.Ref_Key).toLowerCase(),
	}));
}

interface Account {
	key: string;
	parent: string;
	name: string;
	/** The analytic that holds the products. */
	analytic: string;
	/** Also kept by warehouse, and not shipped, in transit or given to others. */
	inPlace: boolean;
}

/** The accounts of a chart that keep the products, read from the kinds of analytics of each account. */
async function goodsAccounts(
	ctx: ClientContext,
	model: ODataModel,
	chart: string,
	items: string,
): Promise<Account[]> {
	if (!entityTypeOf(model, chart).properties.some(({ name }) => name === 'ExtDimensionTypes')) {
		return [];
	}
	const rows = await readable(
		ctx,
		chart,
		[
			['$select', 'Ref_Key,Code,Description,Parent_Key,Type,OffBalance,ExtDimensionTypes'],
			['$orderby', 'Code asc,Ref_Key asc'],
		],
		MAX_CHART_ROWS,
	);
	const analytics = (row: Row): string[] =>
		(Array.isArray(row.ExtDimensionTypes) ? row.ExtDimensionTypes.filter(isRow) : [])
			.filter((one) => one.TurnoversOnly !== true)
			.map((one) => String(one.ExtDimensionType_Key));
	const used = new Set(rows.flatMap(analytics));
	const types = new Map<string, string[]>();
	// $metadata does not say which chart of characteristics holds the kinds of analytics.
	const charts = setsOf(model, 'chartOfCharacteristicTypes');
	for (const set of charts.sort((a, b) => Number(has(b, ANALYTIC)) - Number(has(a, ANALYTIC)))) {
		const kinds = await readable(ctx, set, [['$select', 'Ref_Key,ValueType']], MAX_CHART_ROWS);
		for (const { Ref_Key, ValueType } of kinds) {
			const names = isRow(ValueType) ? ValueType.Types : undefined;
			if (used.has(String(Ref_Key))) {
				types.set(String(Ref_Key), Array.isArray(names) ? names.map(String) : []);
			}
		}
		if (types.size > 0) break;
	}
	const isPlace = (type: string) =>
		type.startsWith('CatalogRef.') && has(type.slice('CatalogRef.'.length), WAREHOUSE);
	return rows.flatMap((row) => {
		const own = analytics(row);
		const analytic = own.find((key) =>
			types.get(key)?.includes(items.replace('Catalog_', 'CatalogRef.')),
		);
		if (row.Type === 'Passive' || analytic === undefined) return [];
		const name = String(row.Description);
		return [
			{
				key: String(row.Ref_Key).toLowerCase(),
				parent: String(row.Parent_Key).toLowerCase(),
				name: `${String(row.Code).trim()} ${name}`,
				analytic,
				inPlace:
					row.OffBalance !== true &&
					!has(name, NOT_FREE) &&
					own.some((key) => types.get(key)?.some(isPlace)),
			},
		];
	});
}

/** Stock kept in accounting: all accounts with products in a warehouse together, and each account alone. */
async function accountPlans(
	ctx: ClientContext,
	model: ODataModel,
	items: string,
	titleOfSet: (set: string) => string,
): Promise<Array<Scored<AccountPlan>>> {
	const plans: Array<Scored<AccountPlan>> = [];
	const registers = setsOf(model, 'accountingRegister');
	for (const set of registers) {
		const table = tableOf(model, set, 'Balance');
		const quantity = shortest(
			(table?.numbers ?? []).filter(
				(name) => has(name, QUANTITY) && /(?<!Splitted)BalanceDr$/.test(name),
			),
		);
		const named = `ChartOfAccounts_${short(set)}`;
		const chart =
			navigationTargetSet(model, registerRecordSet(model, set), 'Account') ??
			(model.entitySets.has(named) ? named : undefined);
		if (table === undefined || quantity === undefined || chart === undefined) continue;
		const company = table.links.find((link) => fits(link, COMPANY));
		const accounts = await goodsAccounts(ctx, model, chart, items);
		const planOf = (some: Account[], label: string, sure: boolean): Scored<AccountPlan> => ({
			points: 0,
			sure,
			plan: {
				kind: 'accounts',
				set,
				title: `${some.length > 1 ? 'Accounts' : 'Account'} ${label}${registers.length > 1 ? `, ${titleOfSet(set)}` : ''}`,
				items,
				quantity,
				accounts: some.map(({ key }) => key),
				analytic: some[0].analytic,
				...(company ? { company: company.name, companies: company.to } : {}),
			},
		});
		const inPlace = accounts.filter((account) => account.inPlace);
		// 1C counts one analytic at a time, so accounts with different ones do not go together.
		const together = inPlace.filter(({ analytic }) => analytic === inPlace[0].analytic);
		if (together.length > 1) {
			const names = together.slice(0, SHOWN_ACCOUNTS).map(({ name }) => name);
			const more = together.length - names.length;
			const label = names.join(', ') + (more > 0 ? ` and ${more} more` : '');
			plans.push(planOf(together, label, together.length === inPlace.length));
		}
		for (const account of accounts) {
			// Nothing is posted to an account that only heads others.
			const own = [account];
			for (const one of own) own.push(...accounts.filter(({ parent }) => parent === one.key));
			const some = own.filter(({ analytic }) => analytic === account.analytic);
			plans.push(planOf(some, account.name, account.inPlace && inPlace.length === 1));
		}
	}
	return plans;
}

/** The text fields that find a product: what 1C itself searches by, and its article. */
export function productSearch(ctx: ClientContext, info: ObjectInfo): string[] {
	const texts = info.fields.filter(({ type, mixed, values }) => {
		return type === 'Edm.String' && !mixed && values === undefined;
	});
	const articles = texts
		.map(({ field }) => field)
		.filter((name) => has(name, ARTICLE) && !(ctx.toolMode && isPrivate(name)));
	const standard = ['Description', 'Code'].filter((name) =>
		texts.some(({ field }) => field === name),
	);
	// The search for a code of its own takes one of the conditions that 1C accepts at once.
	return [...new Set([...standard, ...info.search, ...articles])].slice(0, MAX_OR_VALUES - 1);
}

/** The field that holds the article, or SKU, of a product; for an AI agent never that of the supplier. */
export function articleOf(fields: Iterable<string>, toolMode: boolean): string | undefined {
	return [...fields].find((name) => has(name, ARTICLE) && !(toolMode && isPrivate(name)));
}

/** What tells a service from goods: a yes/no field of that name, or a list of values with some kinds of service. */
async function serviceMarks(
	ctx: ClientContext,
	model: ODataModel,
	info: ObjectInfo,
): Promise<ServiceMark[]> {
	const flags = info.fields
		.filter(({ name, type }) => type === 'Edm.Boolean' && SERVICE_FLAG.test(words(name)))
		.map(({ field }): ServiceMark => ({ field, values: [true] }));
	const lists = info.described
		? info.fields.flatMap(({ field, values }) =>
				values ? [{ field, values: values.map(({ value }) => value) }] : [],
			)
		: await sampledLists(ctx, model, info);
	return [
		...flags,
		...lists
			.filter(({ values }) => values.some(isService) && !values.every(isService))
			// The shortest list is about the products themselves; longer ones are for the tax receipt.
			.sort((a, b) => a.values.length - b.values.length)
			.map(({ field, values }) => ({ field, values: values.filter(isService) })),
	];
}

const isService = (value: string) => has(value, SERVICE);

/**
 * Without the extension 1C does not say which list a field takes, so the values of some products are looked up. Where
 * $metadata does not have the list either, products with other values than those are looked for.
 */
async function sampledLists(
	ctx: ClientContext,
	model: ODataModel,
	info: ObjectInfo,
): Promise<Array<{ field: string; values: string[] }>> {
	const kinds = info.fields
		.filter(({ name, type, mixed }) => type === 'Edm.String' && !mixed && has(name, KIND))
		.map(({ field }) => field);
	if (kinds.length === 0) return [];
	const folders = info.fields.some(({ field }) => field === 'IsFolder');
	const products = async (fields: string[], others: string[] = []) =>
		await readable(
			ctx,
			info.set,
			[
				['$select', fields.join(',')],
				[
					'$filter',
					[folders ? 'IsFolder eq false' : 'DeletionMark eq false', ...others].join(' and '),
				],
				['$orderby', 'Ref_Key asc'],
			],
			SAMPLE,
		);
	const valuesIn = (rows: Row[], field: string) =>
		new Set(rows.map((row) => String(row[field] ?? '')).filter(Boolean));
	const rows = await products(kinds);
	const found: Array<{ field: string; values: string[] }> = [];
	for (const field of kinds) {
		const seen = valuesIn(rows, field);
		if (seen.size === 0) continue;
		const lists = valueLists(model).filter((list) =>
			[...seen].every((value) => list.includes(value)),
		);
		// The values of a list are names, and few. Anything else is a text, such as a code.
		const isList = () => seen.size <= MOST_KINDS && [...seen].every((one) => LISTED.test(one));
		for (let known = 0; lists.length === 0 && seen.size > known && isList(); ) {
			known = seen.size;
			const others = [...seen].map((value) => `${field} ne '${value}'`);
			const rest = await products([field], others).catch((error: unknown) => {
				// 1C compares no text of unlimited length, and such a field is no list either.
				if (error instanceof OneCError && error.code === 'BAD_QUERY') return [];
				throw error;
			});
			for (const value of valuesIn(rest, field)) seen.add(value);
		}
		if (lists.length > 0) found.push({ field, values: [...new Set(lists.flat())] });
		else if (isList()) found.push({ field, values: [...seen] });
	}
	return found;
}

/** The currency of the whole base, when exactly one constant names one. */
async function baseCurrency(ctx: ClientContext, model: ODataModel): Promise<string | undefined> {
	const constants = setsOf(model, 'constant').filter((set) => {
		const to = navigationTargetSet(model, set, 'Value');
		return to !== undefined && has(short(to), CURRENCY);
	});
	if (constants.length !== 1) return undefined;
	const [set] = constants;
	// 1C serves a constant only whole, without any option of a query.
	const { json } = await odataRequest(ctx, { method: 'GET', path: entityPath(set), kind: 'data' });
	const [row] = isRow(json) && Array.isArray(json.value) ? json.value.filter(isRow) : [];
	const currencies = navigationTargetSet(model, set, 'Value') as string;
	const all = await recordOptions(ctx, model, currencies);
	return all.find(({ value }) => value === String(row?.Value_Key).toLowerCase())?.name;
}

/** The records of all these catalogs, each catalog once. */
async function optionsOf(
	ctx: ClientContext,
	model: ODataModel,
	sets: Array<string | undefined>,
): Promise<Option[]> {
	const options: Option[] = [];
	for (const set of new Set(sets)) {
		if (set !== undefined) options.push(...(await recordOptions(ctx, model, set)));
	}
	return options;
}

/** The plans for these catalogs, named for people. In doubt about the catalog, each says which one it is for. */
function titled<P extends StockPlan | PricePlan>(
	all: Array<Scored<P>>,
	catalogs: string[],
	inDoubt: boolean,
	titleOfSet: (set: string) => string,
): Array<Scored<P>> {
	return catalogs.flatMap((catalog) => {
		const own = best(all.filter(({ plan }) => plan.items === catalog));
		return own.map((scored) => {
			const { set, item } = scored.plan;
			const twice = own.filter(({ plan }) => plan.set === set).length > 1;
			const about = [...(inDoubt ? [titleOfSet(catalog)] : []), ...(twice ? [titleOf(item)] : [])];
			const title = titleOfSet(set) + (about.length > 0 ? ` (${about.join(', ')})` : '');
			return { ...scored, plan: { ...scored.plan, title } };
		});
	});
}

/** A register with an amount to ship is offered with it taken off, and without. */
function withShipping(plan: StockPlan): StockPlan[] {
	const amount = (name: string) => titleOf(name.replace(/Balance$/, ''));
	const title = `${plan.title}: ${amount(plan.quantity)}`;
	const whole = { ...plan, title, minus: [] };
	if (plan.minus.length === 0) return [whole];
	return [{ ...plan, title: `${title} − ${plan.minus.map(amount).join(' − ')}` }, whole];
}

/**
 * Finds where this 1C keeps its products, stock and prices, from its $metadata; data is read only to tell registers in
 * use from others. Where two answers fit, nothing is taken. `chosen` is what the node holds already, so that the
 * questions that follow from it are asked.
 */
export async function findProducts(
	ctx: ClientContext,
	model: ODataModel,
	chosen: { stock?: StockPlan | AccountPlan; prices?: PricePlan } = {},
): Promise<Findings> {
	const titles = await describeList(ctx, model);
	const titleOfSet = (set: string) => labelOf(set, titles?.get(set)?.title);
	/** Registers with such a name that people use in 1C and OData does not show. */
	const unpublished = (kind: SetKind, isMeant: (name: string) => boolean): string[] =>
		[...(titles?.values() ?? [])]
			.filter(
				({ name, off }) =>
					setKind(name) === kind &&
					!off &&
					!model.entitySets.has(name) &&
					has(short(name), GOODS) &&
					isMeant(short(name)) &&
					!isPrivate(short(name)),
			)
			.map(({ name }) => titleOfSet(name));

	const allStock = stockPlans(model);
	const allPrices = pricePlans(model);
	const catalogs = goods(model, allStock, allPrices);
	const [first, second] = catalogs;
	const isSure = first?.sure && (second === undefined || first.points - second.points >= 1);
	const items = isSure ? first.plan : undefined;
	const offered = isSure ? [first.plan] : catalogs.map(({ plan }) => plan);
	const registers = titled(allStock, offered, !isSure, titleOfSet);
	const prices = titled(allPrices, offered, !isSure, titleOfSet);
	const accounts: Array<Scored<AccountPlan>> = [];
	for (const set of offered.slice(0, MOST_CATALOGS)) {
		for (const scored of await accountPlans(ctx, model, set, titleOfSet)) {
			const title = scored.plan.title + (isSure ? '' : ` (${titleOfSet(set)})`);
			accounts.push({ ...scored, plan: { ...scored.plan, title } });
		}
	}

	const stock: Choice<StockPlan | AccountPlan> = {
		plans: [
			...registers.flatMap(({ plan }) => withShipping(plan)),
			...accounts.map(({ plan }) => plan),
		],
		unpublished: unpublished(
			'accumulationRegister',
			(name) => has(name, [...WAREHOUSE, ...QUANTITY]) && !has(name, NOT_FREE),
		),
	};
	const price: Choice<PricePlan> = {
		plans: prices.map(({ plan }) => plan),
		unpublished: unpublished(
			'informationRegister',
			(name) => has(name, PRICE) && !has(name, PARTNER),
		),
	};
	if (isSure && stock.unpublished.length === 0) {
		const others = accounts.length > 0;
		const register = await theOne(ctx, model, registers, titles, { others });
		// Accounting is the stock only where no register of its own could be.
		const ledgers = registers.some(isFit) ? [] : accounts.filter(({ sure }) => sure);
		stock.taken = register
			? withShipping(register)[0]
			: ledgers.length === 1
				? ledgers[0].plan
				: undefined;
	}
	if (isSure && price.unpublished.length === 0) {
		price.taken = await theOne(ctx, model, prices, titles, { newestWins: true });
	}

	const stockNow = chosen.stock ?? stock.taken;
	const priceNow = chosen.prices ?? price.taken;
	const priced = priceNow ? [priceNow] : price.plans;
	const catalog = items ?? stockNow?.items ?? priceNow?.items;
	const info = catalog === undefined ? undefined : await objectInfo(ctx, model, catalog);
	const companies = (stockNow ? [stockNow] : stock.plans).map((plan) => plan.companies);
	const types = priced.map((plan) => plan.types);
	return {
		items,
		catalogs: catalogs.map(({ plan }) => ({ name: titleOfSet(plan), value: plan })),
		stock,
		prices: price,
		services: info ? await serviceMarks(ctx, model, info) : [],
		companies: await optionsOf(ctx, model, companies),
		priceTypes: (await optionsOf(ctx, model, types)).filter(({ name }) => !isPrivate(name)),
		currency: priced.every((plan) => plan.currency) ? undefined : await baseCurrency(ctx, model),
	};
}
