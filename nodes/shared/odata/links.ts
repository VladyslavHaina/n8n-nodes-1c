import {
	MAX_LIMIT,
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_SEARCH_WORDS,
	MIN_SEARCH_LENGTH,
	TOOL_MAX_LITERAL_LENGTH,
} from '../constants';
import { objectInfo } from '../describe';
import { words } from '../toolMode';
import type { ActionContext, ODataModel } from '../types';
import { uuidFromKey } from '../uuid';
import { invalid, isRow, OneCError, oneCError, parseJson } from './errors';
import { buildFilter, wholeDay } from './filter';
import { EMPTY_GUID, isGuid, stringLiteral } from './literals';
import { fieldTypes, navigationTargetSet, setKind } from './metadata';
import { fetchRows } from './paging';
import { resolveFilters } from './path';
import { entityPath, likePattern } from './url';

type Row = Record<string, unknown>;

export interface Found {
	set: string;
	key: string;
}

/** The form of version 3. Versions 1 and 2 keep their results, and lack some of its operations. */
export function isForm(ctx: ActionContext): boolean {
	return ctx.fn.getNode().typeVersion >= 3;
}

/** What to do when the records of a link are not published for OData. */
export function publishLinked(ctx: ActionContext): string {
	return isForm(ctx)
		? 'Publish them with Publish Objects.'
		: 'Ask your 1C partner to add them to the standard OData interface content.';
}

/**
 * Where a link stands, the nearest place first: its table row, its record, the record as it is in 1C. The rows hold
 * links as 1C writes them: a key in X_Key, or in X with its kind in X_Type.
 */
export type Near = Array<{ set: string; row: () => Row | Promise<Row> }>;

/** The links around a record that may own it, by place. Each kind stands only in the nearest place that has it. */
type Owners = Found[][];

/** How to look for a record. */
interface How {
	label: string;
	/** Whether it must be a folder; undefined takes both. */
	folder?: boolean;
	/** One marked for deletion is taken too, and before any other. */
	marked?: boolean;
	near?: Near;
}

interface Match {
	set: string;
	row: Row;
	/** It belongs to another owner than the one given beside the link. */
	foreign: boolean;
}

// The records found in this execution. A failure is not kept: the record may be there when the next item asks.
const found = new WeakMap<object, Map<string, Found>>();
// The records that the current item creates.
const expected = new WeakMap<object, Set<string>>();

/** The most records that an error names, and the most kinds of a link that are asked. */
const MAX_NAMED = 5;

const KINDS: Record<string, string> = {
	Справочник: 'Catalog',
	Документ: 'Document',
	ПланВидовХарактеристик: 'ChartOfCharacteristicTypes',
	ПланСчетов: 'ChartOfAccounts',
	ПланВидовРасчета: 'ChartOfCalculationTypes',
	ПланОбмена: 'ExchangePlan',
	БизнесПроцесс: 'BusinessProcess',
	Задача: 'Task',
};
const LINK = /e1cib\/data\/(\p{L}+)\.([\p{L}\p{N}_]+)\?ref=([0-9a-f]{32})/iu;

/** The record of a link copied in 1C (e1cib/data/…?ref=…), with Russian or English kinds of objects. */
export function fromLink(text: string): Found | undefined {
	if (!/e1cib/i.test(text)) return undefined;
	let plain = text;
	try {
		// In the address of the web client the link is percent-encoded.
		plain = decodeURIComponent(text);
	} catch {
		// A % that encodes nothing.
	}
	const match = LINK.exec(plain);
	if (match === null) return undefined;
	const [, given, name] = match;
	const kind = KINDS[given] ?? given;
	if (!Object.values(KINDS).includes(kind)) return undefined;
	// 1C writes the parts of the key in another order.
	const ref = match[3].toLowerCase();
	const parts = [ref.slice(24), ref.slice(20, 24), ref.slice(16, 20), ref.slice(0, 4)];
	return { set: `${kind}_${name}`, key: [...parts, ref.slice(4, 16)].join('-') };
}

interface Meant {
	set?: string;
	key?: string;
	/** What to look for when the value has no key. */
	wanted?: unknown;
}

/** What a value says without asking 1C: the key, and the kind of the record if it names one. */
function meant(ctx: ActionContext, value: unknown, label: string): Meant {
	if (typeof value === 'string' && isGuid(value)) return { key: value.trim().toLowerCase() };
	const link = typeof value === 'string' ? fromLink(value) : undefined;
	if (link !== undefined) return link;
	// A text field of the node holds an object as JSON.
	const parsed = typeof value === 'string' && /^\s*\{/.test(value) ? parseJson(value) : value;
	if (!isRow(parsed)) return { wanted: value };
	if (ctx.toolMode) {
		throw oneCError('TOOL_REFUSED', {
			message: `${label}: an AI agent can give a key, a number, a code or a name, not an object.`,
		});
	}
	const { object, ...rest } = parsed;
	if (typeof object !== 'string') return { wanted: parsed };
	const named = 'name' in rest && Object.keys(rest).length === 1 ? rest.name : rest;
	return { set: object, ...meant(ctx, named, label) };
}

/**
 * A key, 1C link, number, code, name, {field: value} or {sourceId}. Exactly one record, and one marked for deletion only
 * with `marked`.
 */
export async function recordKey(
	ctx: ActionContext,
	set: string,
	value: unknown,
	label: string,
	marked = false,
): Promise<string> {
	const { set: own = set, key, wanted } = meant(ctx, value, label);
	if (own !== set) throw invalid(`${label}: this is a record of ${own}, and ${set} is expected.`);
	if (key === EMPTY_GUID) {
		throw invalid(`${label} is empty. Give a key, a number, a code or a name.`);
	}
	return key ?? (await find(ctx, await ctx.model(), [set], wanted, { label, marked })).key;
}

/**
 * The key a link gets: a GUID as it is, a text as the exact code, number or name of the record it means, and an
 * object as the values of its fields, such as {"Артикул": "AB-1"}. Exactly one record must match, and a contract or
 * another record with an owner only counts if it belongs to an owner given in `near`.
 * `owner` is the entity set that holds the link, and `label` its place in the data for messages.
 */
export async function linkKey(
	ctx: ActionContext,
	model: ODataModel,
	owner: string,
	link: string,
	value: unknown,
	label: string,
	near: Near = [],
): Promise<string> {
	if (value === null || value === undefined || value === '') return EMPTY_GUID;
	const target = navigationTargetSet(model, owner, link) ?? sideTarget(model, owner, link);
	const { set = target, key, wanted } = meant(ctx, value, label);
	if (target !== undefined && set !== target) throw wrongKind(label, set, [target]);
	if (key !== undefined) return key;
	if (set === undefined) {
		throw invalid(
			`${label}: give the key (Ref_Key) of the record, a GUID. The records it links to are not published for OData, so they cannot be found by name. ${publishLinked(ctx)}`,
		);
	}
	// A folder can only be a parent, and only a folder can be one.
	return (await find(ctx, model, [set], wanted, { label, folder: link === 'Parent', near })).key;
}

/** Totals of an accounting register have the field Currency, and 1C describes only the links CurrencyDr and CurrencyCr. */
function sideTarget(model: ODataModel, set: string, link: string): string | undefined {
	if (setKind(set) !== 'accountingRegister') return undefined;
	return navigationTargetSet(model, set, `${link.replace(/Balanced$/, '')}Dr`);
}

/**
 * A link that may take several kinds; undefined for an empty value. Without `kinds` 1C does not say which, and the value
 * needs `object`.
 */
export async function linkedRecord(
	ctx: ActionContext,
	kinds: string[] | undefined,
	value: unknown,
	label: string,
	near: Near = [],
): Promise<Found | undefined> {
	if (value === null || value === undefined || value === '' || value === EMPTY_GUID) {
		return undefined;
	}
	const how = { label, folder: false, near };
	const only = kinds?.length === 1 ? kinds[0] : undefined;
	const { set = only, key, wanted } = meant(ctx, value, label);
	if (set !== undefined) {
		if (kinds && !kinds.includes(set)) throw wrongKind(label, set, kinds);
		if (key !== undefined) return { set, key };
		return await find(ctx, await ctx.model(), [set], wanted, how);
	}
	const model = await ctx.model();
	const asked = kinds?.filter((kind) => model.entitySets.has(kind)) ?? [];
	if (isRow(wanted) || asked.length === 0 || asked.length > MAX_NAMED) {
		const example = ' Give the kind too, as {"object": "Catalog_Name", "name": "..."}.';
		const which = kinds ? ` It takes ${kinds.join(', ')}.` : '';
		throw invalid(
			`${label} can link to several kinds of records.${ctx.toolMode ? '' : example + which}`,
		);
	}
	if (key === undefined) return await find(ctx, model, asked, wanted, how);
	for (const kind of asked) if (await exists(ctx, kind, key)) return { set: kind, key };
	throw invalid(`${label}: no record in ${asked.join(', ')} has this key.`);
}

function wrongKind(label: string, set: string | undefined, kinds: string[]): OneCError {
	return invalid(`${label}: cannot link to ${set}. It takes ${kinds.join(', ')}.`);
}

function cacheOf(ctx: ActionContext): Map<string, Found> {
	const cache = found.get(ctx.root) ?? new Map<string, Found>();
	found.set(ctx.root, cache);
	return cache;
}

function cacheId(
	sets: string[],
	{ folder, marked = false }: Pick<How, 'folder' | 'marked'>,
	value: unknown,
	owners: Owners[] = [],
): string {
	const keys = owners.flat(2).map(({ key }) => key);
	return [sets.join(), folder, marked, keys.join(), JSON.stringify(value)].join('\n');
}

function remember(ctx: ActionContext, id: string, record: Found) {
	// A record that only this item creates is not there for the next item if 1C refuses this one.
	if (!expected.get(ctx.root)?.has(record.key)) cacheOf(ctx).set(id, record);
}

/** Tells which records the current item creates in the same transaction as the links to them. */
export function expectRecords(ctx: ActionContext, keys: string[]): void {
	expected.set(ctx.root, new Set(keys));
}

async function exists(ctx: ActionContext, set: string, key: string): Promise<boolean> {
	const query: Array<[string, string]> = [
		['$select', 'Ref_Key'],
		['$filter', `Ref_Key eq guid'${key}'`],
		['$orderby', 'Ref_Key asc'],
	];
	return (await fetchRows(ctx.client, entityPath(set), query, 1)).length > 0;
}

/** The key of the record that this node created, or creates in the same transaction, with that source ID. */
async function createdKey(
	ctx: ActionContext,
	set: string,
	sourceId: unknown,
	label: string,
): Promise<string> {
	const id = typeof sourceId === 'number' ? String(sourceId) : sourceId;
	if (typeof id !== 'string' || id.trim() === '') {
		throw invalid(`${label}: sourceId is empty. Give the one the record was created with.`);
	}
	const key = uuidFromKey(`${set}\n${id}`);
	if (expected.get(ctx.root)?.has(key) || (await exists(ctx, set, key))) return key;
	throw invalid(
		`${label}: no record of ${set} was created with the sourceId ${JSON.stringify(id)}.`,
	);
}

const kindOf = (type: unknown) => String(type ?? '').replace('StandardODATA.', '');

/** Whether the records of `set` belong to an owner, as a contract does to its client. Only catalogs have that. */
function isOwned(model: ODataModel, set: string): boolean {
	if (setKind(set) !== 'catalog' || !model.entitySets.has(set)) return false;
	const fields = fieldTypes(model, set);
	return fields.has('Owner_Key') || fields.has('Owner_Type');
}

const MAX_OWNERS = 5;

/** How many owners stand above a record of `set`. A link is looked up after those that may be its owner. */
export function ownerDepth(model: ODataModel, set: string): number {
	let depth = 0;
	for (let at = set; isOwned(model, at) && depth < MAX_OWNERS; depth++) {
		const owner = navigationTargetSet(model, at, 'Owner');
		// An owner of several kinds may be any other link.
		if (owner === undefined) return MAX_OWNERS;
		at = owner;
	}
	return depth;
}

async function ownersNear(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	near: Near,
): Promise<Owners> {
	if (near.length === 0 || !isOwned(model, set)) return [];
	const { fields } = await objectInfo(ctx.client, model, set);
	const kinds = fields.find(({ name }) => name === 'Owner')?.kinds;
	const places: Owners = [];
	const seen = new Set<string>();
	for (const place of near) {
		if (kinds?.every((kind) => seen.has(kind))) break;
		const row = await place.row();
		const here = Object.entries(row).flatMap(([name, value]): Found[] => {
			if (typeof value !== 'string' || !isGuid(value) || value === EMPTY_GUID) return [];
			const link = name.replace(/_Key$/, '');
			const kind =
				name === 'Ref_Key'
					? place.set
					: (navigationTargetSet(model, place.set, link) ?? kindOf(row[`${name}_Type`]));
			const fits = !seen.has(kind) && (kinds?.includes(kind) ?? true);
			return fits && model.entitySets.has(kind) ? [{ set: kind, key: value.toLowerCase() }] : [];
		});
		if (here.length > 0) places.push(here);
		for (const one of here) seen.add(one.set);
	}
	return places;
}

function ownerOf(model: ODataModel, set: string, row: Row): Found {
	return {
		set: navigationTargetSet(model, set, 'Owner') ?? kindOf(row.Owner_Type),
		key: String(row.Owner_Key ?? row.Owner ?? EMPTY_GUID).toLowerCase(),
	};
}

/**
 * Whether a record belongs to another owner than the one around the link. An owner of a kind that is not around proves
 * nothing: a size can belong to the category of the item, and a bank account to our own firm.
 */
function isForeign(model: ODataModel, set: string, row: Row, owners: Owners): boolean {
	const owner = ownerOf(model, set, row);
	const around = owners.flat().filter((one) => one.set === owner.set);
	return (
		owner.key !== EMPTY_GUID && around.length > 0 && around.every(({ key }) => key !== owner.key)
	);
}

/** The one record in `sets`. */
async function find(
	ctx: ActionContext,
	model: ODataModel,
	sets: string[],
	value: unknown,
	how: How,
): Promise<Found> {
	const saysOwner =
		isRow(value) && Object.keys(value).some((name) => /^Owner(?:_Key)?(?:\.|$)/.test(name));
	const near = saysOwner ? [] : (how.near ?? []);
	const owners: Owners[] = [];
	for (const set of sets) owners.push(await ownersNear(ctx, model, set, near));
	const id = cacheId(sets, how, value, owners);
	const known = cacheOf(ctx).get(id);
	if (known !== undefined) return known;
	const matches = await look(ctx, model, sets, value, how, owners);
	const own = matches.filter(({ foreign }) => !foreign);
	const marked = how.marked ? own.filter(({ row }) => row.DeletionMark === true) : [];
	const [match, ...others] = marked.length > 0 ? marked : own;
	if (match === undefined || others.length > 0 || typeof match.row.Ref_Key !== 'string') {
		throw await notOne(ctx, model, sets, value, how, owners, own.length > 0 ? own : matches);
	}
	const record = { set: match.set, key: match.row.Ref_Key.toLowerCase() };
	remember(ctx, id, record);
	return record;
}

async function look(
	ctx: ActionContext,
	model: ODataModel,
	sets: string[],
	value: unknown,
	how: How,
	owners: Owners[],
): Promise<Match[]> {
	const matches: Match[] = [];
	for (const [i, set] of sets.entries()) {
		const rows = isRow(value)
			? await byFields(ctx, model, set, value, how, owners[i])
			: await byText(ctx, model, set, value, how, owners[i]);
		for (const row of rows) {
			matches.push({ set, row, foreign: isForeign(model, set, row, owners[i]) });
		}
	}
	return matches;
}

const SHOWN = ['Number', 'Date', 'Description', 'Code'];
const OWNER = ['Owner_Key', 'Owner', 'Owner_Type'];

/**
 * The records that meet a condition, enough to tell one from more and to name them: those of an owner around, the
 * nearest first, else those that are not foreign, else those of others.
 */
async function matching(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	condition: string,
	how: How,
	owners: Owners,
): Promise<Row[]> {
	const fields = fieldTypes(model, set);
	const read = async (test: string) => {
		const query = lookup(fields, how, test, isOwned(model, set) ? [...SHOWN, ...OWNER] : SHOWN);
		return await fetchRows(ctx.client, entityPath(set), query, MAX_NAMED + 1);
	};
	for (const place of owners) {
		const tests = place.map((one) =>
			fields.has('Owner_Key')
				? `Owner_Key eq guid'${one.key}'`
				: `Owner eq cast(guid'${one.key}','${one.set}')`,
		);
		const own: Row[] = [];
		for (let at = 0; at < tests.length; at += MAX_OR_VALUES) {
			const some = tests.slice(at, at + MAX_OR_VALUES).join(' or ');
			own.push(...(await read(`(${condition}) and (${some})`)));
		}
		if (own.length > 0) return own;
	}
	if (owners.length > 0) {
		// Asked for alone: every item can have a size of its own that is called M.
		const kinds = new Set(owners.flat().map((one) => one.set));
		const free = fields.has('Owner_Key')
			? `Owner_Key eq guid'${EMPTY_GUID}'`
			: [...kinds].map((kind) => `not isof(Owner,'${kind}')`).join(' and ');
		const rows = await read(`(${condition}) and (${free})`);
		if (rows.length > 0) return rows;
	}
	return await read(condition);
}

/** The query for records that meet the condition and can be linked to; with `marked`, also for those that cannot. */
function lookup(
	fields: Map<string, string>,
	{ folder, marked = false }: Pick<How, 'folder' | 'marked'>,
	condition: string,
	more: string[],
): Array<[string, string]> {
	const all = [condition];
	if (fields.has('DeletionMark') && !marked) all.push('DeletionMark eq false');
	if (fields.has('IsFolder') && folder !== undefined) all.push(`IsFolder eq ${folder}`);
	const shown = marked ? [...more, 'DeletionMark'] : more;
	return [
		['$select', ['Ref_Key', ...shown.filter((name) => fields.has(name))].join(',')],
		['$filter', all.map((one) => `(${one})`).join(' and ')],
		['$orderby', fields.has('Date') ? 'Date desc,Ref_Key asc' : 'Ref_Key asc'],
	];
}

async function byText(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	value: unknown,
	how: How,
	owners: Owners,
): Promise<Row[]> {
	const { label } = how;
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw invalid(
			`${label}: give the key, the exact code or name, or an object with field values.`,
		);
	}
	const text = String(value).trim();
	if (text === '') throw invalid(`${label} is empty. Give a key, a number, a code or a name.`);
	const fields = fieldTypes(model, set);
	const literal = stringLiteral(text, ctx.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH);
	const ask = async (names: string[]): Promise<Row[]> => {
		const conditions = names.flatMap((name) => {
			if (fields.get(name) === 'Edm.String') return [`${name} eq ${literal}`];
			return /^\d{1,15}$/.test(text) ? [`${name} eq ${Number(text)}`] : [];
		});
		if (conditions.length === 0) return [];
		return await matching(ctx, model, set, conditions.join(' or '), how, owners);
	};
	const names = await textFields(ctx, model, set);
	const rows = await ask(names);
	if (rows.length > 0) return rows;
	// What else 1C itself searches this object by, such as the article of a product.
	const { search } = await objectInfo(ctx.client, model, set);
	return await ask(search.filter((name) => !names.includes(name)));
}

/**
 * The fields to look for a text in first. Version 3 takes what 1C itself searches by at once: the fiscal code of one
 * client may be the name of another, and then neither is clear.
 */
async function textFields(ctx: ActionContext, model: ODataModel, set: string): Promise<string[]> {
	const names = nameFields(fieldTypes(model, set));
	if (!isForm(ctx)) return names;
	const { search } = await objectInfo(ctx.client, model, set);
	return [...new Set([...names, ...search])];
}

// The errors of resolveFilters that begin with the name of the field.
const NAMED_FIELD = new Set(['INVALID_INPUT', 'NAME_NOT_FOUND']);

async function byFields(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	value: Row,
	how: How,
	owners: Owners,
): Promise<Row[]> {
	const { label } = how;
	const fields = fieldTypes(model, set);
	if ('sourceId' in value && !fields.has('sourceId')) {
		return [{ Ref_Key: await createdKey(ctx, set, value.sourceId, label) }];
	}
	const given = Object.entries(value);
	if (given.length === 0) {
		throw invalid(`${label}: the object that describes the record is empty.`);
	}
	const empty = given.find(([, wanted]) => (wanted ?? '') === '');
	if (empty !== undefined) {
		throw invalid(`${label}: ${empty[0]} is empty, so it does not say which record is meant.`);
	}
	const conditions = given.map(([field, wanted]) => ({ field, operator: 'eq', value: wanted }));
	const { rows, onTables } = await resolveFilters(ctx, model, set, fields, conditions).catch(
		(error: unknown) => {
			if (error instanceof OneCError && NAMED_FIELD.has(error.code)) {
				error.message = `${label}: ${error.message}`;
			}
			throw error;
		},
	);
	if (onTables) {
		throw invalid(`${label}: only fields of the record itself can say which one is meant.`);
	}
	const { toolMode, timeZone } = ctx;
	const days = rows.map((row) => wholeDay(row, timeZone));
	const filter = buildFilter(days, { fields }, 'and', { toolMode, timeZone });
	return await matching(ctx, model, set, filter as string, how, owners);
}

function named(row: Row): string {
	const [number, date, name, code] = SHOWN.map((field) => String(row[field] ?? '').trim());
	const parts = [number, date.slice(0, 10), name, code && code !== name ? `code ${code}` : ''];
	if (row.DeletionMark === true) parts.push('marked for deletion');
	return `${parts.filter(Boolean).join(', ')} (${String(row.Ref_Key)})`;
}

/** A record on its key, as errors name it. One that this node is about to create is not in 1C yet. */
async function nameOf(ctx: ActionContext, model: ODataModel, { set, key }: Found): Promise<string> {
	const query = lookup(fieldTypes(model, set), { marked: true }, `Ref_Key eq guid'${key}'`, SHOWN);
	const [row] = await fetchRows(ctx.client, entityPath(set), query, 1).catch(() => []);
	return row === undefined ? 'the new record' : named(row);
}

async function belongsToAnother(
	ctx: ActionContext,
	model: ODataModel,
	matches: Match[],
	owners: Owners[],
	start: string,
): Promise<OneCError> {
	const theirs = matches.map(({ set, row }) => ownerOf(model, set, row));
	const kinds = new Set(theirs.map(({ set }) => set));
	const ours = owners.flat(2).filter(({ set }) => kinds.has(set));
	const names = async (records: Found[]) => {
		const list: string[] = [];
		for (const one of records.slice(0, MAX_NAMED)) list.push(await nameOf(ctx, model, one));
		return [...new Set(list)].join('; ');
	};
	return invalid(
		`${start} belongs to ${await names(theirs)}, not to ${await names(ours)}. Create it for the right owner first, or give its key to take it all the same.`,
	);
}

// The numbers that a firm knows a record by outside 1C.
const KNOWN_BY =
	/ (?:артикул|article|articol|sku|фискальн|fiscal|idno|idnp|(?:инн|tin|ean)(?= |$))/;

function fieldExample(fields: Map<string, string>, searched: string[], text: string): string {
	const known = [...fields.keys()].find(
		(name) =>
			fields.get(name) === 'Edm.String' && !searched.includes(name) && KNOWN_BY.test(words(name)),
	);
	const name = known !== undefined && /\d/.test(text) ? known : 'Field name';
	return JSON.stringify({ [name]: text.slice(0, 60) });
}

async function notOne(
	ctx: ActionContext,
	model: ODataModel,
	sets: string[],
	value: unknown,
	how: How,
	owners: Owners[],
	matches: Match[],
): Promise<OneCError> {
	const { label } = how;
	const where = sets.join(', ');
	// An AI agent learns nothing about records it did not ask for.
	if (ctx.toolMode) {
		return invalid(
			matches.length === 0
				? `${label}: 1C has no record in ${where} for this value.`
				: `${label}: more than one record in ${where} matches this value. Give its key.`,
		);
	}
	const shown = JSON.stringify(value).slice(0, 120);
	const listed = (records: Match[]) =>
		records
			.slice(0, MAX_NAMED)
			.map(({ set, row }) => named(row) + (sets.length > 1 ? ` in ${set}` : ''))
			.join('; ');
	const fields = fieldTypes(model, sets[0]);
	if (matches.some(({ foreign }) => foreign)) {
		return await belongsToAnother(ctx, model, matches, owners, `${label}: ${shown} in ${where}`);
	}
	if (matches.length > 0) {
		const example = fields.has('Date')
			? '{"Number": "...", "Date": "..."}'
			: `{"${isOwned(model, sets[0]) ? 'Owner' : 'Code'}": "...", "Description": "..."}`;
		return invalid(
			`${label}: more than one record in ${where} matches ${shown}: ${listed(matches)}. Give its key, or fields that only one has, such as ${example}.`,
		);
	}
	const marked = await look(ctx, model, sets, value, { ...how, marked: true }, owners).catch(
		() => [],
	);
	if (marked.length > 0) {
		return invalid(
			`${label}: the only match in ${where} for ${shown} is marked for deletion: ${listed(marked)}. Clear the mark, or give another record.`,
		);
	}
	if (isRow(value)) {
		return invalid(
			`${label}: 1C has no record in ${where} for ${shown}. Create it first, or give its key.`,
		);
	}
	const by = fields.has('Number') ? 'number' : 'name or code';
	const { search } = await objectInfo(ctx.client, model, sets[0]);
	const example = fieldExample(fields, search, String(value).trim());
	const close =
		sets.length > 1
			? []
			: await closest(ctx, sets[0], fields, how.folder, String(value)).catch(() => []);
	const near = close.length > 0 ? ` Close to it: ${close.map(named).join('; ')}.` : '';
	return invalid(
		`${label}: 1C has no record in ${where} for ${shown} by ${by}. Create it first, give its key, or say which field has this value, such as ${example}.${near}`,
	);
}

/** Records with all the words of the text, or else with any; of a number people often know only the end. */
async function closest(
	ctx: ActionContext,
	set: string,
	fields: Map<string, string>,
	folder: boolean | undefined,
	text: string,
): Promise<Row[]> {
	const words = text
		.replace(/[%_^[\]]/g, ' ')
		.split(/\s+/)
		.filter(Boolean);
	const test = (word: string): string[] => {
		const patterns = nameFields(fields).flatMap((name) => {
			if (fields.get(name) !== 'Edm.String') return [];
			if (name === 'Number') return [`like(Number, ${stringLiteral(`%${word}`)})`];
			if (word.length < MIN_SEARCH_LENGTH) return [];
			const pattern = likePattern(word, { mode: 'contains', ignoreDiacritics: true });
			return [`like(${name}, ${stringLiteral(pattern)})`];
		});
		return patterns.length > 0 ? [`(${patterns.join(' or ')})`] : [];
	};
	// Short words, such as SRL or ООО, are in too many names.
	const telling = words.filter((word) => word.length > 3);
	const all = words.flatMap(test).slice(0, MAX_SEARCH_WORDS).join(' and ');
	const any = (telling.length > 0 ? telling : words).flatMap(test).slice(0, MAX_SEARCH_WORDS);
	for (const condition of new Set([all, any.join(' or ')])) {
		if (condition === '') return [];
		const query = lookup(fields, { folder, marked: true }, condition, SHOWN);
		const rows = await fetchRows(ctx.client, entityPath(set), query, MAX_NAMED);
		if (rows.length > 0) return rows;
	}
	return [];
}

interface Wanted {
	set: string;
	folder: boolean;
	names: string[];
	/** Each value once, as it was given and as the text to find. */
	values: Map<string, { value: unknown; text: string }>;
}

/**
 * Finds the links of many records with one request for about ten of them, so that linkKey knows them already. What is
 * not found exactly once stays with linkKey, which says what is wrong. `set` is the object that `data` is for.
 */
export async function findLinks(
	ctx: ActionContext,
	model: ODataModel,
	records: Array<{ set: string; data: Record<string, unknown> }>,
): Promise<void> {
	const groups = new Map<string, Wanted>();
	for (const { set, data } of records) await collect(ctx, model, set, data, groups);
	for (const { set, folder, names, values } of groups.values()) {
		const fields = fieldTypes(model, set);
		const all = [...values.values()];
		const size = Math.floor(MAX_OR_VALUES / names.length);
		// linkKey asks for a single one just as well.
		for (let at = 0; at < all.length && all.length > 1; at += size) {
			const some = all.slice(at, at + size);
			const rows = await findTexts(ctx, set, fields, folder, names, some).catch(() => []);
			const matches = some.map(({ text }) =>
				rows.filter((row) => names.some((name) => sameText(row[name], text))),
			);
			// 1C can find a text equal that is not equal here, such as е and ё. Then linkKey asks for each.
			const clear = rows.every((row) => matches.some((match) => match.includes(row)));
			if (!clear || rows.length === MAX_LIMIT) continue;
			some.forEach(({ value }, i) => {
				const [row, ...others] = matches[i];
				if (typeof row?.Ref_Key === 'string' && others.length === 0) {
					const key = row.Ref_Key.toLowerCase();
					remember(ctx, cacheId([set], { folder }, value), { set, key });
				}
			});
		}
	}
}

function sameText(stored: unknown, text: string): boolean {
	return typeof stored === 'string' && stored.trim().toLowerCase() === text.toLowerCase();
}

async function findTexts(
	ctx: ActionContext,
	set: string,
	fields: Map<string, string>,
	folder: boolean,
	names: string[],
	wanted: Array<{ text: string }>,
): Promise<Array<Record<string, unknown>>> {
	const condition = wanted
		.flatMap(({ text }) => {
			const literal = stringLiteral(text, MAX_LITERAL_LENGTH);
			return names.map((name) => `${name} eq ${literal}`);
		})
		.join(' or ');
	const query = lookup(fields, { folder }, condition, names);
	return await fetchRows(ctx.client, entityPath(set), query, MAX_LIMIT);
}

/** The links in `data` given as a text, or as an object with one text field, by the object and fields to look in. */
async function collect(
	ctx: ActionContext,
	model: ODataModel,
	owner: string,
	data: Record<string, unknown>,
	groups: Map<string, Wanted>,
): Promise<void> {
	for (const [name, value] of Object.entries(data)) {
		if (Array.isArray(value)) {
			for (const row of value.filter(isRow)) {
				await collect(ctx, model, `${owner}_${name}`, row, groups);
			}
			continue;
		}
		const link = name.replace(/_Key$/, '');
		const set = navigationTargetSet(model, owner, link);
		// Which record of an owner is meant depends on the data around it, so linkKey looks it up.
		if (set === undefined || isOwned(model, set)) continue;
		const fields = fieldTypes(model, set);
		const [names, text] = isRow(value)
			? [Object.keys(value), Object.values(value)[0]]
			: [await textFields(ctx, model, set), typeof value === 'number' ? String(value) : value];
		if (names.length === 0 || names.some((field) => fields.get(field) !== 'Edm.String')) continue;
		if (isRow(value) && names.length > 1) continue;
		if (typeof text !== 'string' || text === '' || text !== text.trim() || isGuid(text)) continue;
		if (/e1cib|^\{/.test(text)) continue;
		const folder = link === 'Parent';
		if (cacheOf(ctx).has(cacheId([set], { folder }, value))) continue;
		const id = `${set}\n${folder}\n${names.join()}`;
		const group = groups.get(id) ?? { set, folder, names, values: new Map() };
		groups.set(id, group);
		group.values.set(JSON.stringify(value), { value, text });
	}
}

/** What a record is called by. */
function nameFields(fields: Map<string, string>): string[] {
	return ['Code', 'Number', 'Description'].filter((name) => fields.has(name));
}
