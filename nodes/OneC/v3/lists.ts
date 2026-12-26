import type {
	FieldType,
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodePropertyOptions,
	ResourceMapperField,
	ResourceMapperFields,
} from 'n8n-workflow';
import { MAX_OR_VALUES, MIN_SEARCH_LENGTH } from '../../shared/constants';
import type { AddedField, FieldInfo, ListedObject, ObjectInfo } from '../../shared/describe';
import { ADDED_TABLES, describeList, labelOf, objectInfo, titleOf } from '../../shared/describe';
import { extensionRequest, requireExtension } from '../../shared/extension';
import type { AccountPlan, Choice, PricePlan, StockPlan } from '../../shared/finder';
import { findProducts, recordOptions } from '../../shared/finder';
import { isRow } from '../../shared/odata/errors';
import { isGuid, NUMERIC_TYPES } from '../../shared/odata/literals';
import {
	entityTypeOf,
	findFunction,
	functionFields,
	getModel,
	OBJECT_KINDS,
	objectSets,
	READABLE_KINDS,
	setKind,
	TABLES,
} from '../../shared/odata/metadata';
import { fetchRows } from '../../shared/odata/paging';
import { NO_CHOICE } from '../../shared/odata/path';
import { entityPath, searchFilter } from '../../shared/odata/url';
import type { ClientContext, ODataModel } from '../../shared/types';
import { isWritableField } from '../actions/record';
import { isWritable, totalsDimensions, totalsGroups } from '../actions/register';
import { askOneC, fromExtension } from '../loadOptions';
import { ALL_COMPANIES, ALL_WAREHOUSES, isPlace, planOf, storedSettings } from './product';
import { automaticView, TOTALS } from './registers';

type Entry = INodePropertyOptions & { name: string; value: string };

interface Ranked extends Entry {
	/** The lower, the nearer to the top of the list. */
	rank: number;
}

const PAGE = 100;
// 1C's own convention for what a program no longer uses.
const OLD = /^(?:Удалить|Delete)(?=[\p{Lu}_])/u;
const OURS = /^[A-Za-z]+_n8n_/;
const BOTTOM = 9;

/** What the form holds now; '' for an expression, which cannot be read here. */
function current(fn: ILoadOptionsFunctions, name: string): string {
	const given = fn.getCurrentNodeParameter(name) as unknown;
	const value = isRow(given) ? given.value : given;
	return typeof value === 'string' && !value.startsWith('=') ? value : '';
}

interface Base {
	model?: ODataModel;
	listed?: Map<string, ListedObject>;
}

/** What 1C has. Without OData, as through a connector without a web server, the extension still names its objects. */
async function baseOf(client: ClientContext): Promise<Base> {
	let failure: unknown;
	const model = await getModel(client).catch((error: unknown) => {
		failure = error;
		return undefined;
	});
	const listed = await describeList(client, model ?? client.fn);
	if (model === undefined && listed === undefined) throw failure;
	return { model, listed };
}

async function publishedBase(client: ClientContext) {
	const model = await getModel(client);
	return { model, listed: await describeList(client, model) };
}

/** The objects that OData shows; with `all`, also those that only the extension reaches. */
function setsOf({ model, listed }: Base, all = false): string[] {
	const published = model ? objectSets(model) : [];
	const others = all || model === undefined ? [...(listed?.keys() ?? [])] : [];
	return [...new Set([...published, ...others])].filter(
		(set) => setKind(set) !== 'unknown' && !OURS.test(set),
	);
}

const nameIn = (set: string) => set.slice(set.indexOf('_') + 1);

function objectEntries({ listed }: Base, sets: string[]): Ranked[] {
	return sets.map((set) => {
		const about = listed?.get(set);
		const rank = OLD.test(nameIn(set))
			? 3
			: about?.off || (listed && !about)
				? 2
				: about?.technical
					? 1
					: 0;
		return { name: `${labelOf(set, about?.title)} (${set})`, value: set, rank };
	});
}

/** Two objects or fields can have one title. Then each shows its technical name too. */
function distinct<T>(entries: T[], read: (entry: T) => [string, string]): Map<T, string> {
	const times = new Map<string, number>();
	for (const [title] of entries.map(read)) times.set(title, (times.get(title) ?? 0) + 1);
	return new Map(
		entries.map((entry) => {
			const [title, name] = read(entry);
			return [entry, (times.get(title) ?? 0) > 1 ? `${title} (${name})` : title];
		}),
	);
}

/** In the order of the lists. */
function sorted(entries: Ranked[]): Entry[] {
	const names = distinct(entries, ({ name, value }) => [name, value]);
	return [...entries]
		.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
		.map((entry) => ({ name: names.get(entry) as string, value: entry.value }));
}

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** One page of the entries that have every word of the filter in their title or name. */
function pageOf(entries: Ranked[], filter = '', token = '0'): INodeListSearchResult {
	const words = plain(filter).split(/\s+/).filter(Boolean);
	const found = sorted(entries).filter(({ name, value }) => {
		const text = plain(`${name} ${value}`);
		return words.every((word) => text.includes(word));
	});
	return cut(found.slice(Number(token)), Number(token));
}

function cut(entries: Entry[], from: number): INodeListSearchResult {
	const next = entries.length > PAGE ? { paginationToken: String(from + PAGE) } : {};
	return { results: entries.slice(0, PAGE), ...next };
}

async function recordsOf(
	fn: ILoadOptionsFunctions,
	parameter: string,
	filter = '',
	token = '0',
): Promise<INodeListSearchResult> {
	const set = current(fn, parameter);
	if (set === '') return { results: [] };
	return await askOneC(fn, async (client) => {
		const info = await objectInfo(client, await getModel(client), set);
		const has = (name: string) => info.fields.some(({ field }) => field === name);
		const shown = ['Number', 'Date', 'Description', 'Code', 'DeletionMark'].filter(has);
		const search = info.search.slice(0, MAX_OR_VALUES);
		const query: Array<[string, string]> = [
			['$select', ['Ref_Key', ...shown].join(',')],
			[
				'$orderby',
				`${has('Date') ? 'Date desc,' : has('Description') ? 'Description asc,' : ''}Ref_Key asc`,
			],
			['allowedOnly', 'true'],
		];
		// Until enough is typed the list stays as it is.
		if (filter.trim().length >= MIN_SEARCH_LENGTH && search.length > 0) {
			const opts = { ignoreDiacritics: true, toolMode: false };
			query.push(['$filter', searchFilter(filter, search, opts)]);
		}
		const rows = await fetchRows(client, entityPath(set), query, PAGE + 1, Number(token));
		const entries = rows.map((row) => {
			const parts = [row.Number, row.Date, row.Description, row.Code].map((part, i) =>
				String(part ?? '')
					.trim()
					.slice(0, i === 1 ? 10 : undefined),
			);
			if (row.DeletionMark === true) parts.push('marked for deletion');
			return { name: parts.filter(Boolean).join(' · '), value: String(row.Ref_Key) };
		});
		return cut(entries, Number(token));
	});
}

const isLink = ({ field, type, mixed }: FieldInfo) =>
	mixed || (type === 'Edm.Guid' && field.endsWith('_Key') && field !== 'Ref_Key');
const isText = ({ type, mixed, values }: FieldInfo) => type === 'Edm.String' && !mixed && !values;

// The extension does not describe them, and people do ask for them.
const USUAL = new Set(['Posted', 'DeletionMark', 'IsFolder']);
const isLast = ({ name, field, off }: FieldInfo) => (off && !USUAL.has(field)) || OLD.test(name);

/** The fields by the names that a filter takes: without _Key, and with a dot for those of a table or a link. */
function fieldEntries(fields: FieldInfo[], rank: number, before?: FieldInfo | Table): Ranked[] {
	return fields
		.filter(({ field }) => !NO_CHOICE.has(field) && field !== 'LineNumber')
		.map((field) => ({
			name: before ? `${before.label} › ${field.label}` : field.label,
			value: before ? `${before.name}.${field.name}` : field.name,
			rank: isLast(field) || before?.off ? BOTTOM : rank,
		}));
}

type Table = ObjectInfo['tables'][number];

/** The fields, those of tables, and those of the records that the links point to. */
async function withLinked(
	client: ClientContext,
	model: ODataModel,
	fields: FieldInfo[],
	tables: Table[] = [],
): Promise<Ranked[]> {
	const linked = await Promise.all(
		fields.map(async (link) => {
			const [kind, ...others] = isLink(link) ? (link.kinds ?? []) : [];
			if (kind === undefined || others.length > 0 || !model.entitySets.has(kind)) return [];
			return fieldEntries((await objectInfo(client, model, kind)).fields, 2, link);
		}),
	);
	return [
		...fieldEntries(fields, 0),
		...tables.flatMap((table) => fieldEntries(table.fields, 1, table)),
		...linked.flat(),
	];
}

/** The fields that can be returned. The data version is of use here, and of no use in a filter. */
function readableEntries(fields: FieldInfo[]): Ranked[] {
	const version = fields.filter(({ field: name }) => name === 'DataVersion');
	return [
		...fieldEntries(fields, 0),
		...version.map(({ label, name }) => ({ name: label, value: name, rank: BOTTOM })),
	];
}

const VIEWS: Record<string, string> = {
	balance: 'Balance',
	turnovers: 'Turnovers',
	balanceAndTurnovers: 'Balance and Turnovers',
	sliceLast: 'Latest Values',
	sliceFirst: 'Earliest Values',
	entries: 'Entries',
	records: 'All Rows',
};
/** The virtual table behind a view; none for All Rows, and when the register has no such table. */
const tableOf = (model: ODataModel, register: string, view: string) =>
	TABLES[view] === undefined ? undefined : findFunction(model, register, TABLES[view]);

const viewOf = (fn: ILoadOptionsFunctions, model: ODataModel, register: string) =>
	current(fn, 'view') || automaticView(model, register);

/** The fields of a view of a register, under the titles of its own fields. */
async function viewFields(
	client: ClientContext,
	model: ODataModel,
	register: string,
	view: string,
): Promise<FieldInfo[]> {
	const { fields } = await objectInfo(client, model, register);
	const found = tableOf(model, register, view);
	if (!found) return fields;
	const columns = functionFields(model, found.fn);
	const names = new Set(columns.map(({ name }) => name));
	return columns
		.filter(({ name }) => !(name.endsWith('_Type') && names.has(name.slice(0, -'_Type'.length))))
		.map(({ name: field, type }) => {
			const name = field.replace(/_Key$/, '');
			const own = fields.find((one) => one.name === name);
			// An amount has one column for its balance, one for its receipts and so on.
			const [amount] = fields
				.filter((one) => /^[A-Z]/.test(field.slice(one.name.length)) && field.startsWith(one.name))
				.sort((a, b) => b.name.length - a.name.length);
			const rest = amount && titleOf(field.slice(amount.name.length)).toLowerCase();
			return {
				...own,
				name,
				field,
				type,
				label: own?.label ?? (amount ? `${amount.label} ${rest}` : titleOf(name)),
				mixed: names.has(`${field}_Type`),
				required: false,
				// One column for each length of time, of which only the Period is usual.
				off: own?.off ?? /.Period$/.test(name),
			};
		});
}

/** The fields of a view of totals that `choose` gives, and none for any other view. */
function ofTotals(
	model: ODataModel,
	register: string,
	view: string,
	choose: typeof totalsDimensions,
): string[] {
	const found = TOTALS.has(view) ? tableOf(model, register, view) : undefined;
	return found ? choose(model, register, found.fn) : [];
}

/** A list of the extension, which must be there. */
async function described<T>(client: ClientContext, known: T | undefined): Promise<T> {
	// It says what to install or update.
	if (known === undefined) await requireExtension(client, '1.2.0');
	return known as T;
}

/** Only the extension knows whether the 1C user may write to a register. */
const mayWrite = ({ listed }: Base, model: ODataModel, set: string) =>
	isWritable(model, set) && (listed === undefined || listed.get(set)?.update === true);

async function registerList(
	fn: ILoadOptionsFunctions,
	keep: (base: Base, model: ODataModel, set: string) => boolean,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	return await askOneC(fn, async (client) => {
		const base = await publishedBase(client);
		const { model } = base;
		const sets = setsOf(base).filter(
			(set) => READABLE_KINDS.has(setKind(set)) && keep(base, model, set),
		);
		return pageOf(objectEntries(base, sets), filter, token);
	});
}

type Search = (
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
) => Promise<INodeListSearchResult>;
type Options = (this: ILoadOptionsFunctions) => Promise<INodePropertyOptions[]>;
type Mapping = (this: ILoadOptionsFunctions) => Promise<ResourceMapperFields>;

const searchObjects: Search = async function (filter, token) {
	const operation = current(this, 'operation');
	const byExtension = operation === 'print' || current(this, 'resource') === 'file';
	const creates = operation === 'create' || operation === 'createOrUpdate';
	return await askOneC(this, async (client) => {
		const base = await baseOf(client);
		const { listed } = base;
		const sets = setsOf(base, byExtension && listed !== undefined).filter(
			(set) => OBJECT_KINDS.has(setKind(set)) && !(creates && listed && !listed.get(set)?.create),
		);
		return pageOf(objectEntries(base, sets), filter, token);
	});
};

/** What 1C itself offers under Create Based On for the chosen object. */
const searchSources: Search = async function (filter, token) {
	const set = current(this, 'object');
	if (set === '') return { results: [] };
	return await askOneC(this, async (client) => {
		const base = await publishedBase(client);
		const info = await objectInfo(client, base.model, set);
		const { basedOn } = await described(client, info.described ? info : undefined);
		return pageOf(objectEntries(base, basedOn), filter, token);
	});
};

const searchFields: Search = async function (filter, token) {
	const set = current(this, 'object');
	if (set === '') return { results: [] };
	// Only a sort rule has a direction. Records cannot be sorted by the rows of their tables.
	const sorts = this.getCurrentNodeParameter('&direction') !== undefined;
	return await askOneC(this, async (client) => {
		const model = await getModel(client);
		const { fields, tables } = await objectInfo(client, model, set);
		// 1C publishes no rows of its own tables, such as the kinds of analytics of an account.
		const filtered = tables.filter(({ name }) => model.entitySets.has(`${set}_${name}`));
		const entries = await withLinked(client, model, fields, sorts ? [] : filtered);
		return pageOf(entries, filter, token);
	});
};

const searchRegisterFields: Search = async function (filter, token) {
	const register = current(this, 'register');
	if (register === '') return { results: [] };
	const sorts = this.getCurrentNodeParameter('&direction') !== undefined;
	return await askOneC(this, async (client) => {
		const model = await getModel(client);
		const view = viewOf(this, model, register);
		const fields = await viewFields(client, model, register, view);
		if (sorts) return pageOf(fieldEntries(fields, 0), filter, token);
		// 1C can test only what a total is grouped by, and the account.
		const groups = new Set([...ofTotals(model, register, view, totalsDimensions), 'Account']);
		const tested = TOTALS.has(view) ? fields.filter(({ name }) => groups.has(name)) : fields;
		return pageOf(await withLinked(client, model, tested), filter, token);
	});
};

const reportEntries = (rows: unknown, before = ''): Ranked[] =>
	(Array.isArray(rows) ? rows.filter(isRow) : []).map((row) => {
		const name = String(row.name);
		const title = String(row.title || name);
		// A report that a partner added is known by its key only.
		const label = title === name || isGuid(name) ? title : `${title} (${name})`;
		return { name: label, value: before + name, rank: 0 };
	});

const searchReports: Search = async function (filter, token) {
	return await askOneC(this, async (client) => {
		const { reports } = await extensionRequest(client, 'GET', 'reports');
		return pageOf(reportEntries(reports), filter, token);
	});
};

const searchReportFields: Search = async function (filter, token) {
	const report = current(this, 'report');
	if (report === '') return { results: [] };
	return await askOneC(this, async (client) => {
		const query: Array<[string, string]> = [['name', report]];
		const { filterFields, parameters } = await extensionRequest(client, 'GET', 'report', { query });
		const fields = reportEntries(filterFields);
		const own = new Set(fields.map(({ value }) => value));
		const more = reportEntries(parameters).filter(({ value }) => !own.has(value));
		return pageOf([...fields, ...more], filter, token);
	});
};

const searchDescribable: Search = async function (filter, token) {
	return await askOneC(this, async (client) => {
		const base = await baseOf(client);
		// Without the extension there are no reports to describe.
		const answer = await extensionRequest(client, 'GET', 'reports').catch(() => undefined);
		const entries = [
			...objectEntries(base, setsOf(base, true)),
			...reportEntries(answer?.reports, 'Report_'),
		];
		return pageOf(entries, filter, token);
	});
};

export const listSearch = {
	searchObjects,
	searchRecords: async function (filter, token) {
		return await recordsOf(this, 'object', filter, token);
	} as Search,
	searchSources,
	searchSourceRecords: async function (filter, token) {
		// A copy is made of a record of the same object.
		const from = current(this, 'startFrom') === 'record' ? 'sourceObject' : 'object';
		return await recordsOf(this, from, filter, token);
	} as Search,
	searchFields,
	searchRegisters: async function (filter, token) {
		return await registerList(this, () => true, filter, token);
	} as Search,
	searchWritableRegisters: async function (filter, token) {
		return await registerList(this, mayWrite, filter, token);
	} as Search,
	searchRegisterFields,
	searchReports,
	searchReportFields,
	searchDescribable,
};

/**
 * While an expression in the node has no data, n8n does not load a list again after another object is chosen, and the
 * old error stays on the screen.
 */
async function orReopen(list: Promise<INodePropertyOptions[]>): Promise<INodePropertyOptions[]> {
	return await list.catch((error: Error) => {
		error.message = `${error.message.replace(/\.?$/, '.')} If you have just chosen another object or credential, close this node and open it again.`;
		throw error;
	});
}

/** A list from the chosen object; empty until one is chosen. */
async function fromObject(
	fn: ILoadOptionsFunctions,
	entries: (info: ObjectInfo) => Ranked[],
): Promise<INodePropertyOptions[]> {
	const set = current(fn, 'object');
	if (set === '') return [];
	return await orReopen(
		askOneC(fn, async (client) =>
			sorted(entries(await objectInfo(client, await getModel(client), set))),
		),
	);
}

async function fromRegister(
	fn: ILoadOptionsFunctions,
	entries: (model: ODataModel, register: string, fields: FieldInfo[]) => Ranked[],
): Promise<INodePropertyOptions[]> {
	const register = current(fn, 'register');
	if (register === '') return [];
	const list = askOneC(fn, async (client) => {
		const model = await getModel(client);
		const view = viewOf(fn, model, register);
		return sorted(entries(model, register, await viewFields(client, model, register, view)));
	});
	return await orReopen(list);
}

/** The first entry is what an empty field means, so it stays when the rest of the list cannot load. */
async function after(
	first: INodePropertyOptions,
	rest: Promise<INodePropertyOptions[]>,
): Promise<INodePropertyOptions[]> {
	return [first, ...(await rest.catch(() => []))];
}

const textEntries = (fields: FieldInfo[]): Ranked[] =>
	fields
		.filter((field) => isText(field) && !NO_CHOICE.has(field.field))
		.map((one) => ({ name: one.label, value: one.field, rank: isLast(one) ? BOTTOM : 0 }));

/** The stock and prices that the node holds, as far as this 1C still has them. */
function storedPlans(fn: ILoadOptionsFunctions, model: ODataModel) {
	const stored = storedSettings(fn.getCurrentNodeParameter('settings'));
	const read = <P extends { set: string; items: string }>(entry: unknown): P | undefined => {
		const plan = planOf<P>(entry);
		if (!isPlace(plan)) return undefined;
		const { set, items, companies, types } = plan as Partial<StockPlan & PricePlan>;
		const there = [set, items, companies, types].every((one) => !one || model.entitySets.has(one));
		return there ? plan : undefined;
	};
	const stock = read<StockPlan | AccountPlan>(stored.stock);
	const prices = read<PricePlan>(stored.prices);
	return {
		stock,
		prices,
		/** The entry that shows none is chosen, so nothing more is to ask about it. */
		without: (id: 'stock' | 'prices') =>
			stored[id] !== undefined && !isPlace(planOf<StockPlan>(stored[id])),
	};
}

const getObjects: Options = async function () {
	const byExtension = current(this, 'operation') === 'runCommand';
	return await askOneC(this, async (client) => {
		const base = await baseOf(client);
		const sets = setsOf(base, byExtension).filter((set) => OBJECT_KINDS.has(setKind(set)));
		return sorted(objectEntries(base, sets));
	});
};

const getProductFields: Options = async function () {
	return await askOneC(this, async (client) => {
		const model = await getModel(client);
		const { stock, prices } = storedPlans(this, model);
		const items = stock?.items ?? prices?.items ?? (await findProducts(client, model)).items;
		if (items === undefined) return [];
		return sorted(textEntries((await objectInfo(client, model, items)).fields));
	});
};

const getWarehouses: Options = async function () {
	const warehouses = askOneC(this, async (client) => {
		const model = await getModel(client);
		const stock = storedPlans(this, model).stock ?? (await findProducts(client, model)).stock.taken;
		const set = stock?.kind === 'register' ? stock.warehouses : undefined;
		return set ? await recordOptions(client, model, set) : [];
	});
	return await after({ name: 'All Warehouses', value: ALL_WAREHOUSES }, warehouses);
};

const getRegisterTables: Options = async function () {
	const register = current(this, 'register');
	if (register === '') return [];
	const views = askOneC(this, async (client) => {
		const model = await getModel(client);
		entityTypeOf(model, register);
		const automatic = automaticView(model, register);
		return [
			{ name: 'Automatic', value: '', description: `Here: ${VIEWS[automatic]}` },
			...Object.entries(VIEWS)
				.filter(([view]) => view === 'records' || tableOf(model, register, view))
				.map(([value, name]) => ({ name, value })),
		];
	});
	return await orReopen(views);
};

const getUnpublished: Options = async function () {
	return await askOneC(this, async (client) => {
		const base = await baseOf(client);
		await described(client, base.listed);
		const hidden = setsOf(base, true).filter((set) => !base.model?.entitySets.has(set));
		const description = 'Without technical and switched-off ones';
		return [
			{ name: 'All Catalogs', value: '*Catalog', description },
			{ name: 'All Documents', value: '*Document', description },
			{ name: 'All Registers', value: '*Register', description },
			...sorted(objectEntries(base, hidden)),
		];
	});
};

export const loadOptions = {
	getObjects,
	getReadableFields: async function () {
		return await fromObject(this, ({ fields }) => readableEntries(fields));
	} as Options,
	getStringFields: async function () {
		return await fromObject(this, ({ fields }) => textEntries(fields));
	} as Options,
	getTables: async function () {
		const tables = await fromObject(this, (info) =>
			info.tables.map(({ name, label, off }) => ({ name: label, value: name, rank: off ? 1 : 0 })),
		);
		return tables.length > 0 ? [{ name: 'All Tables', value: '*' }, ...tables] : [];
	} as Options,
	getPrintForms: async function () {
		const type = current(this, 'object');
		if (type === '') return [];
		return await orReopen(fromExtension(this, 'printforms', 'printForms', [['type', type]]));
	} as Options,
	getLanguages: async function () {
		const languages = askOneC(this, async (client) => {
			const query: Array<[string, string]> = [['type', current(this, 'object')]];
			const answer = await extensionRequest(client, 'GET', 'printforms', { query });
			return (answer.languages as Array<{ code: string; title: string }>).map(
				({ code, title }) => ({ name: title, value: code }),
			);
		});
		return await after({ name: 'As in 1C', value: '' }, languages);
	} as Options,
	getProductFields,
	getWarehouses,
	getRegisterTables,
	getDimensions: async function () {
		return await fromRegister(this, (model, register, fields) => {
			const view = viewOf(this, model, register);
			const groups = ofTotals(model, register, view, totalsGroups);
			return fieldEntries(
				fields.filter(({ name }) => groups.includes(name)),
				0,
			);
		});
	} as Options,
	getReadableRegisterFields: async function () {
		return await fromRegister(this, (_model, _register, fields) => readableEntries(fields));
	} as Options,
	getReportSettings: async function () {
		const report = current(this, 'report');
		const variants = fromExtension(this, 'report', 'variants', [['name', report]]);
		return await after(
			{ name: 'Standard', value: '', description: 'As 1C opens the report' },
			report === '' ? Promise.resolve([]) : variants,
		);
	} as Options,
	getCommands: async function () {
		return await fromExtension(this, 'commands', 'commands');
	} as Options,
	getUnpublished,
};

/** The form opens with so many fields of the record, and so many columns of its first table. */
const FORM_FIELDS = 8;
const FORM_COLUMNS = 4;
const FILLED_BY_1C = new Set(['Number', 'Code']);
// Contacts and added fields have entries of their own, and 1C itself keeps the translations.
const LIBRARY_TABLES = new Set([...ADDED_TABLES, 'Представления', 'Presentations']);

/**
 * n8n shows the last notice it got also in place of the fields that Map Automatically hides, and an empty one does not
 * replace it. So a form with fields has one that is true there.
 */
const AUTOMATIC = 'Name the input fields as Map Each Column Manually shows them.';

/** n8n takes away a form whose list failed without a word, so what went wrong stands in its place. */
async function mapped(
	fn: ILoadOptionsFunctions,
	work: (client: ClientContext, model: ODataModel) => Promise<ResourceMapperFields>,
): Promise<ResourceMapperFields> {
	return await askOneC(fn, async (client) => await work(client, await getModel(client))).catch(
		(error: Error) => ({
			fields: [],
			emptyFieldsNotice: `${error.message.replace(/\.?$/, '.')} Close this window and open the node again.`,
		}),
	);
}

/**
 * After a list that failed n8n opens all fields of the next one, and it would save each switch as No. With this default
 * it saves nothing for them.
 */
function untouched(
	fn: ILoadOptionsFunctions,
	parameter: string,
	fields: ResourceMapperField[],
): ResourceMapperField[] {
	const form = fn.getCurrentNodeParameter(parameter) as unknown;
	const opensAll =
		isRow(form) && isRow(form.value) && !(Array.isArray(form.schema) && form.schema.length > 0);
	if (!opensAll) return fields;
	return fields.map((one) => (one.type === 'boolean' ? { ...one, defaultValue: null } : one));
}

function formType({ type, mixed, values }: FieldInfo): FieldType {
	if (values && !mixed) return 'options';
	if (NUMERIC_TYPES.has(type)) return 'number';
	if (type === 'Edm.DateTime') return 'dateTime';
	return type === 'Edm.Boolean' ? 'boolean' : 'string';
}

const field = (
	id: string,
	displayName: string,
	more: Partial<ResourceMapperField> = {},
): ResourceMapperField => ({
	id,
	displayName,
	required: false,
	defaultMatch: false,
	canBeUsedToMatch: false,
	display: true,
	...more,
});

function formLabel(one: FieldInfo): string {
	// Only 1C knows by which records a link of many kinds can be named.
	const named = isLink(one) && (one.kinds !== undefined || !one.mixed);
	return `${one.label}${named ? ' (name or code)' : ''}${one.required ? ' *' : ''}`;
}

function formField(one: FieldInfo, more: Partial<ResourceMapperField>): ResourceMapperField {
	const type = formType(one);
	return field(one.name, formLabel(one), {
		type,
		...(type === 'options'
			? { options: one.values?.map(({ value, title }) => ({ name: title, value })) }
			: {}),
		// 1C cannot compare a text of unlimited length.
		canBeUsedToMatch: type !== 'boolean' && one.length !== 0,
		...more,
	});
}

/** n8n saves an open switch as No, although nobody touched it, and a Yes in 1C would be lost. */
const isSwitch = ({ type }: FieldInfo) => type === 'Edm.Boolean';

/** The fields that the form opens with: those 1C requires, then the first ones. */
function opened(fields: FieldInfo[], max: number): Set<FieldInfo> {
	const usual = fields.filter(
		(one) => !isLast(one) && !isSwitch(one) && !FILLED_BY_1C.has(one.field),
	);
	const required = usual.filter((one) => one.required);
	const others = usual.filter((one) => !one.required);
	return new Set([...required, ...others.slice(0, Math.max(0, max - required.length))]);
}

const ADDED_TYPES: Record<string, FieldType> = {
	number: 'number',
	boolean: 'boolean',
	date: 'dateTime',
	dateTime: 'dateTime',
};

const addedField = ({ key, title, contact, types }: AddedField) =>
	field(`added:${key}`, `${contact ? 'Contact' : 'Added'}: ${title}`, {
		type: ADDED_TYPES[types?.[0] ?? ''] ?? 'string',
		removed: true,
	});

// 1C itself links a task to its process, and a process to the task that it came from.
const SET_BY_PROCESS = new Set(['BusinessProcess', 'RoutePoint', 'HeadTask']);

const getRecordColumns: Mapping = async function () {
	const set = current(this, 'object');
	if (set === '') return { fields: [], emptyFieldsNotice: 'Choose the object first.' };
	const operation = current(this, 'operation');
	const from = operation === 'create' ? current(this, 'startFrom') : '';
	// An update changes what the builder adds, and a copy or a base brings its own values.
	const isOpen = operation !== 'update' && from !== 'record' && from !== 'copy';
	return await mapped(this, async (client, model) => {
		const info = await objectInfo(client, model, set);
		const kind = setKind(set);
		const process = kind === 'task' || kind === 'businessProcess';
		const header = info.fields.filter(
			({ name, field: own }) =>
				isWritableField(kind, own) && own !== 'IsFolder' && !(process && SET_BY_PROCESS.has(name)),
		);
		const shown = opened(header, isOpen ? FORM_FIELDS : 0);
		const ofHeader = header.map((one) => ({
			entry: formField(one, { removed: !isOpen || !shown.has(one) }),
			last: isLast(one),
		}));
		const tables = info.tables.filter(({ name }) => !LIBRARY_TABLES.has(name));
		const first = tables.find(({ off }) => !off);
		const ofTables = tables.flatMap((table) => {
			const columns = table.fields.filter(
				({ field: name }) => !['Ref_Key', 'LineNumber'].includes(name),
			);
			const open = table === first && isOpen ? opened(columns, FORM_COLUMNS) : new Set();
			return columns.map((one) => ({
				// Without a type n8n does not check a column, so it may hold a list.
				entry: field(`${table.name}.${one.name}`, `${table.label} › ${formLabel(one)}`, {
					removed: !open.has(one),
				}),
				last: table.off || isLast(one),
			}));
		});
		const byTitle = [...ofHeader].sort((a, b) =>
			a.entry.displayName.localeCompare(b.entry.displayName),
		);
		const entries = (list: typeof ofHeader, removed: boolean, last = false) =>
			list
				.filter((one) => one.entry.removed === removed && one.last === last)
				.map((one) => one.entry);
		const sourceId = field('sourceId', 'Source ID', {
			type: 'string',
			canBeUsedToMatch: true,
			removed: true,
		});
		const fields = [
			...entries(ofHeader, false),
			...entries(ofTables, false),
			...(operation === 'createOrUpdate' ? [sourceId] : []),
			...entries(byTitle, true),
			...info.added.map(addedField),
			...entries(ofTables, true),
			...entries(byTitle, true, true),
			...entries(ofTables, true, true),
		];
		const names = distinct(fields, ({ displayName, id }) => [displayName, id]);
		return {
			fields: untouched(
				this,
				'columns',
				fields.map((one) => ({ ...one, displayName: names.get(one) as string })),
			),
			emptyFieldsNotice:
				fields.length === 0 ? 'This object has no fields that can be written.' : AUTOMATIC,
		};
	});
};

const YES_NO = [
	{ name: 'Yes', value: true },
	{ name: 'No', value: false },
];

async function rowFields(
	fn: ILoadOptionsFunctions,
	onlyKeys: boolean,
): Promise<ResourceMapperFields> {
	const register = current(fn, 'register');
	if (register === '') return { fields: [], emptyFieldsNotice: 'Choose the register first.' };
	return await mapped(fn, async (client, model) => {
		const info = await objectInfo(client, model, register);
		if (!isWritable(model, register) || !info.update) {
			const reason = isWritable(model, register)
				? 'The 1C user may not write to this register.'
				: 'This register gets its rows from documents, so it cannot be written to. Create the document that fills it.';
			return { fields: [], emptyFieldsNotice: reason };
		}
		const { keys } = entityTypeOf(model, register);
		const isKey = ({ field: name }: FieldInfo) => keys.includes(name);
		const others = info.fields.filter((one) => !isKey(one));
		const fields = [...info.fields.filter(isKey), ...(onlyKeys ? [] : others)].map((one) =>
			formField(one, {
				displayName: formLabel({ ...one, required: false }),
				required: isKey(one),
				removed: !isKey(one) && (isLast(one) || isSwitch(one)),
				canBeUsedToMatch: false,
				// A key must be there, so it is a choice: that one can stand open without a value.
				...(isKey(one) && isSwitch(one) ? { type: 'options', options: YES_NO } : {}),
			}),
		);
		return {
			fields: untouched(fn, onlyKeys ? 'rowKeys' : 'rowColumns', fields),
			emptyFieldsNotice: AUTOMATIC,
		};
	});
}

const NOTHING =
	'Then choose Refresh Setting List above, so that nothing more is asked about it. Is a register missing here? Publish it with System: Publish Objects, then refresh.';

/** One entry for each place where 1C can keep the stock or the prices, and one to show none. */
function planField(
	id: string,
	displayName: string,
	{ plans, taken, unpublished }: Choice<{ title: string; items: string }>,
	catalogs: Array<{ name: string; value: string }>,
	items: string | undefined,
): ResourceMapperField {
	const hidden = unpublished.length > 0 ? ` Not published yet: ${unpublished.join(', ')}.` : '';
	const none = { name: `Do Not Show ${displayName}`, value: 'none' };
	// The answer still needs the catalog, so the entry that shows nothing holds it.
	const nothing = catalogs
		.filter(({ value }) => items === undefined || value === items)
		.map(({ name, value }) => ({
			name: items === undefined ? `${none.name} (${name})` : none.name,
			value: JSON.stringify({ items: value }),
		}));
	const entries = nothing.length > 0 ? nothing : [none];
	return field(id, displayName, {
		type: 'options',
		required: true,
		options: [
			...plans.map((plan) => ({ name: plan.title, value: JSON.stringify(plan) })),
			...entries.map((entry) => ({ ...entry, description: NOTHING + hidden })),
		],
		...(taken ? { defaultValue: JSON.stringify(taken) } : {}),
	});
}

/** Found in This 1C: what the finder is sure of is filled in, and each open question is a red field. */
const getProductSettings: Mapping = async function () {
	return await mapped(this, async (client, model) => {
		const stored = storedPlans(this, model);
		const found = await findProducts(client, model, stored);
		const { items, catalogs, companies, priceTypes, currency, services } = found;
		const stock = stored.stock ?? found.stock.taken;
		const prices = stored.prices ?? found.prices.taken;
		const stocks = stored.without('stock') ? [] : stock ? [stock] : found.stock.plans;
		const priced = stored.without('prices') ? [] : prices ? [prices] : found.prices.plans;
		const fields = [planField('stock', 'Stock', found.stock, catalogs, items)];
		if (companies.length > 1 && stocks.some((plan) => plan.company)) {
			const all = { name: 'All Companies Together', value: ALL_COMPANIES };
			fields.push(
				field('company', 'Company', {
					type: 'options',
					required: true,
					options: [all, ...companies],
				}),
			);
		}
		fields.push(planField('prices', 'Prices', found.prices, catalogs, items));
		if (priced.some((plan) => plan.type)) {
			const name = priceTypes.length > 0 ? 'Price Type' : 'Price Type (Not Published)';
			fields.push(
				field('priceType', name, {
					type: 'options',
					required: true,
					options: priceTypes,
					...(priceTypes.length === 1 ? { defaultValue: priceTypes[0].value } : {}),
				}),
			);
		}
		if (priced.some((plan) => !plan.currency)) {
			const name = currency ? 'Currency' : 'Currency (Type, e.g. MDL)';
			fields.push(
				field('currency', name, {
					type: 'string',
					required: prices !== undefined,
					...(currency ? { defaultValue: currency } : {}),
				}),
			);
		}
		if (services.length > 0 && stocks.length > 0) {
			const options = services.map((mark) => {
				const values = mark.values
					.filter((value) => value !== true)
					.map((value) => titleOf(String(value)));
				return {
					name: [titleOf(mark.field), values.join(', ')].filter(Boolean).join(': '),
					value: JSON.stringify(mark),
				};
			});
			fields.push(
				field('service', 'Services Marked By', {
					type: 'options',
					required: true,
					options: [...options, { name: 'No Field', value: 'none' }],
					defaultValue: options[0].value,
				}),
			);
		}
		return { fields };
	});
};

export const resourceMapping = {
	getRecordColumns,
	getProductSettings,
	getRowColumns: async function () {
		return await rowFields(this, false);
	} as Mapping,
	getRowKeys: async function () {
		return await rowFields(this, true);
	} as Mapping,
};
