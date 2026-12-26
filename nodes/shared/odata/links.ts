import {
	MAX_LIMIT,
	MAX_LITERAL_LENGTH,
	MAX_OR_VALUES,
	MAX_SEARCH_WORDS,
	MIN_SEARCH_LENGTH,
	TOOL_MAX_LITERAL_LENGTH,
} from '../constants';
import { describeObject } from '../describe';
import { isPrivate } from '../toolMode';
import type { ActionContext, FilterRow, ODataModel } from '../types';
import { uuidFromKey } from '../uuid';
import { invalid, isRow, OneCError, oneCError, parseJson } from './errors';
import { buildFilter } from './filter';
import { EMPTY_GUID, isGuid, stringLiteral } from './literals';
import { entityTypeOf, navigationTargetSet } from './metadata';
import { fetchRows } from './paging';
import { resolveFilters } from './path';
import { entityPath, likePattern } from './url';

type Row = Record<string, unknown>;

export interface Found {
	set: string;
	key: string;
}

export const PUBLISH_LINKED = 'Publish them with Publish Objects.';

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

/** A key, 1C link, number, code, name, {field: value} or {sourceId}. Exactly one record, not marked for deletion. */
export async function recordKey(
	ctx: ActionContext,
	set: string,
	value: unknown,
	label: string,
): Promise<string> {
	const { set: own = set, key, wanted } = meant(ctx, value, label);
	if (own !== set) throw invalid(`${label}: this is a record of ${own}, and ${set} is expected.`);
	return key ?? (await find(ctx, await ctx.model(), [set], undefined, wanted, label)).key;
}

/**
 * The key a link gets: a GUID as it is, a text as the exact code, number or name of the record it means, and an
 * object as the values of its fields, such as {"Артикул": "AB-1"}. Exactly one record must match.
 * `owner` is the entity set that holds the link, and `label` its place in the data for messages.
 */
export async function linkKey(
	ctx: ActionContext,
	model: ODataModel,
	owner: string,
	link: string,
	value: unknown,
	label: string,
): Promise<string> {
	if (value === null || value === undefined || value === '') return EMPTY_GUID;
	const target = navigationTargetSet(model, owner, link);
	const { set = target, key, wanted } = meant(ctx, value, label);
	if (target !== undefined && set !== target) throw wrongKind(label, set, [target]);
	if (key !== undefined) return key;
	if (set === undefined) {
		throw invalid(
			`${label}: give the key (Ref_Key) of the record, a GUID. The records it links to are not published for OData, so they cannot be found by name. ${PUBLISH_LINKED}`,
		);
	}
	// A folder can only be a parent, and only a folder can be one.
	return (await find(ctx, model, [set], link === 'Parent', wanted, label)).key;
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
): Promise<Found | undefined> {
	if (value === null || value === undefined || value === '' || value === EMPTY_GUID) {
		return undefined;
	}
	const only = kinds?.length === 1 ? kinds[0] : undefined;
	const { set = only, key, wanted } = meant(ctx, value, label);
	if (set !== undefined) {
		if (kinds && !kinds.includes(set)) throw wrongKind(label, set, kinds);
		if (key !== undefined) return { set, key };
		return await find(ctx, await ctx.model(), [set], false, wanted, label);
	}
	const model = await ctx.model();
	const asked = kinds?.filter((kind) => model.entitySets.has(kind)) ?? [];
	if (isRow(wanted) || asked.length === 0 || asked.length > MAX_NAMED) {
		const how = ' Give the kind too, as {"object": "Catalog_Name", "name": "..."}.';
		const which = kinds ? ` It takes ${kinds.join(', ')}.` : '';
		throw invalid(
			`${label} can link to several kinds of records.${ctx.toolMode ? '' : how + which}`,
		);
	}
	if (key === undefined) return await find(ctx, model, asked, false, wanted, label);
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

function cacheId(sets: string[], folder: boolean | undefined, value: unknown): string {
	return `${sets.join()}\n${folder}\n${JSON.stringify(value)}`;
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

function fieldsOf(model: ODataModel, set: string): Map<string, string> {
	return new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
}

/** The one record in `sets`. `folder` says whether it must be a folder; undefined takes both. */
async function find(
	ctx: ActionContext,
	model: ODataModel,
	sets: string[],
	folder: boolean | undefined,
	value: unknown,
	label: string,
): Promise<Found> {
	const id = cacheId(sets, folder, value);
	const known = cacheOf(ctx).get(id);
	if (known !== undefined) return known;
	const matches: Array<{ set: string; row: Row }> = [];
	for (const set of sets) {
		const rows = isRow(value)
			? await byFields(ctx, model, set, folder, value, label)
			: await byText(ctx, model, set, folder, value, label);
		matches.push(...rows.map((row) => ({ set, row })));
	}
	const [{ set, row } = { set: '', row: {} as Row }] = matches;
	if (matches.length !== 1 || typeof row.Ref_Key !== 'string') {
		throw await notOne(ctx, model, sets, folder, value, label, matches);
	}
	const record = { set, key: row.Ref_Key.toLowerCase() };
	remember(ctx, id, record);
	return record;
}

const SHOWN = ['Number', 'Date', 'Description', 'Code'];

/** The records that meet a condition, enough to tell one from more and to name them. */
async function matching(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	folder: boolean | undefined,
	condition: string,
): Promise<Row[]> {
	const query = lookup(fieldsOf(model, set), folder, condition, SHOWN);
	return await fetchRows(ctx.client, entityPath(set), query, MAX_NAMED + 1);
}

/** The query for records that meet the condition and can be linked to. */
function lookup(
	fields: Map<string, string>,
	folder: boolean | undefined,
	condition: string,
	more: string[],
	marked = false,
): Array<[string, string]> {
	const all = [condition];
	if (fields.has('DeletionMark') && !marked) all.push('DeletionMark eq false');
	if (fields.has('IsFolder') && folder !== undefined) all.push(`IsFolder eq ${folder}`);
	return [
		['$select', ['Ref_Key', ...more.filter((name) => fields.has(name))].join(',')],
		['$filter', all.map((one) => `(${one})`).join(' and ')],
		['$orderby', fields.has('Date') ? 'Date desc,Ref_Key asc' : 'Ref_Key asc'],
	];
}

async function byText(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	folder: boolean | undefined,
	value: unknown,
	label: string,
): Promise<Row[]> {
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw invalid(
			`${label}: give the key, the exact code or name, or an object with field values.`,
		);
	}
	const text = String(value).trim();
	if (text === '') throw invalid(`${label} is empty. Give a key, a number, a code or a name.`);
	const fields = fieldsOf(model, set);
	const literal = stringLiteral(text, ctx.toolMode ? TOOL_MAX_LITERAL_LENGTH : MAX_LITERAL_LENGTH);
	const ask = async (names: string[]): Promise<Row[]> => {
		const conditions = names.flatMap((name) => {
			if (fields.get(name) === 'Edm.String') return [`${name} eq ${literal}`];
			return /^\d{1,15}$/.test(text) ? [`${name} eq ${Number(text)}`] : [];
		});
		if (conditions.length === 0) return [];
		return await matching(ctx, model, set, folder, conditions.join(' or '));
	};
	const names = nameFields(fields);
	const rows = await ask(names);
	if (rows.length > 0) return rows;
	return await ask(await searchFields(ctx, model, set, fields, names));
}

/** What else 1C itself searches this object by, such as the article of a product. */
async function searchFields(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	fields: Map<string, string>,
	names: string[],
): Promise<string[]> {
	const search = (await describeObject(ctx.client, model, set))?.search ?? [];
	return search.filter(
		(name) =>
			fields.get(name) === 'Edm.String' &&
			!names.includes(name) &&
			!(ctx.toolMode && isPrivate(name)),
	);
}

// The errors of resolveFilters that begin with the name of the field.
const NAMED_FIELD = new Set(['INVALID_INPUT', 'NAME_NOT_FOUND']);

async function byFields(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	folder: boolean | undefined,
	value: Row,
	label: string,
): Promise<Row[]> {
	const fields = fieldsOf(model, set);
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
	const filter = buildFilter(rows.flatMap(wholeDay), { fields }, 'and', { toolMode, timeZone });
	return await matching(ctx, model, set, folder, filter as string);
}

/** A date without a time means that day: documents have a time. */
function wholeDay(row: FilterRow): FilterRow[] {
	if (row.type !== 'Edm.DateTime' || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.value))) return [row];
	return [
		{ ...row, operator: 'ge' },
		{ ...row, operator: 'le', value: `${String(row.value)}T23:59:59` },
	];
}

function named(row: Row): string {
	const [number, date, name, code] = SHOWN.map((field) => String(row[field] ?? '').trim());
	const parts = [number, date.slice(0, 10), name, code && code !== name ? `code ${code}` : ''];
	if (row.DeletionMark === true) parts.push('marked for deletion');
	return `${parts.filter(Boolean).join(', ')} (${String(row.Ref_Key)})`;
}

async function notOne(
	ctx: ActionContext,
	model: ODataModel,
	sets: string[],
	folder: boolean | undefined,
	value: unknown,
	label: string,
	matches: Array<{ set: string; row: Row }>,
): Promise<OneCError> {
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
	const fields = fieldsOf(model, sets[0]);
	if (matches.length > 0) {
		const list = matches
			.slice(0, MAX_NAMED)
			.map(({ set, row }) => named(row) + (sets.length > 1 ? ` in ${set}` : ''));
		const example = fields.has('Date')
			? '{"Number": "...", "Date": "..."}'
			: '{"Code": "...", "Description": "..."}';
		return invalid(
			`${label}: more than one record in ${where} matches ${shown}: ${list.join('; ')}. Give its key, or fields that only one has, such as ${example}.`,
		);
	}
	const by = isRow(value) ? '' : ` by ${fields.has('Number') ? 'number' : 'name or code'}`;
	const close =
		isRow(value) || sets.length > 1
			? []
			: await closest(ctx, sets[0], fields, folder, String(value)).catch(() => []);
	const near = close.length > 0 ? ` Close to it: ${close.map(named).join('; ')}.` : '';
	return invalid(
		`${label}: 1C has no record in ${where} for ${shown}${by}. Create it first, or give its key.${near}`,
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
		const query = lookup(fields, folder, condition, [...SHOWN, 'DeletionMark'], true);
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
	for (const { set, data } of records) collect(ctx, model, set, data, groups);
	for (const { set, folder, names, values } of groups.values()) {
		const fields = fieldsOf(model, set);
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
					remember(ctx, cacheId([set], folder, value), { set, key });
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
	const query = lookup(fields, folder, condition, names);
	return await fetchRows(ctx.client, entityPath(set), query, MAX_LIMIT);
}

/** The links in `data` given as a text, or as an object with one text field, by the object and fields to look in. */
function collect(
	ctx: ActionContext,
	model: ODataModel,
	owner: string,
	data: Record<string, unknown>,
	groups: Map<string, Wanted>,
): void {
	for (const [name, value] of Object.entries(data)) {
		if (Array.isArray(value)) {
			for (const row of value.filter(isRow)) collect(ctx, model, `${owner}_${name}`, row, groups);
			continue;
		}
		const link = name.replace(/_Key$/, '');
		const set = navigationTargetSet(model, owner, link);
		if (set === undefined) continue;
		const fields = fieldsOf(model, set);
		const [names, text] = isRow(value)
			? [Object.keys(value), Object.values(value)[0]]
			: [nameFields(fields), typeof value === 'number' ? String(value) : value];
		if (names.length === 0 || names.some((field) => fields.get(field) !== 'Edm.String')) continue;
		if (isRow(value) && names.length > 1) continue;
		if (typeof text !== 'string' || text === '' || text !== text.trim() || isGuid(text)) continue;
		if (/e1cib|^\{/.test(text)) continue;
		const folder = link === 'Parent';
		if (cacheOf(ctx).has(cacheId([set], folder, value))) continue;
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
