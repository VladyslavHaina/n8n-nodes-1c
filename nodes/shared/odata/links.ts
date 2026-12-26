import { MAX_LIMIT, MAX_LITERAL_LENGTH, MAX_OR_VALUES } from '../constants';
import type { ActionContext, FilterRow, ODataModel } from '../types';
import { uuidFromKey } from '../uuid';
import { invalid, isRow } from './errors';
import { buildFilter } from './filter';
import { EMPTY_GUID, isGuid, stringLiteral } from './literals';
import { entityTypeOf, navigationTargetSet } from './metadata';
import { fetchRows } from './paging';
import { entityPath } from './url';

// The keys found in this execution. A failure is not kept: the record may be there when the next item asks.
const found = new WeakMap<object, Map<string, string>>();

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
	if (typeof value === 'string' && isGuid(value)) return value.trim().toLowerCase();
	const set = navigationTargetSet(model, owner, link);
	if (set === undefined) {
		throw invalid(
			`${label}: give the key (Ref_Key) of the record, a GUID. 1C does not say where it links to.`,
		);
	}
	const folder = link === 'Parent';
	const known = cacheOf(ctx).get(cacheId(ctx, set, folder, value));
	if (known !== undefined) return known;
	const key = await findKey(ctx, model, set, folder, value, label);
	remember(ctx, set, folder, value, key);
	return key;
}

function cacheOf(ctx: ActionContext): Map<string, string> {
	const cache = found.get(ctx.fn) ?? new Map<string, string>();
	found.set(ctx.fn, cache);
	return cache;
}

function cacheId(ctx: ActionContext, set: string, folder: boolean, value: unknown): string {
	return `${ctx.creds.cacheKey}\n${set}\n${folder}\n${JSON.stringify(value)}`;
}

const expected = new WeakMap<object, Set<string>>();

function remember(ctx: ActionContext, set: string, folder: boolean, value: unknown, key: string) {
	// A record that only this item creates is not there for the next item if 1C refuses this one.
	if (!expected.get(ctx.fn)?.has(key)) cacheOf(ctx).set(cacheId(ctx, set, folder, value), key);
}

/** Tells which records the current item creates in the same transaction as the links to them. */
export function expectRecords(ctx: ActionContext, keys: string[]): void {
	expected.set(ctx.fn, new Set(keys));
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
	if (expected.get(ctx.fn)?.has(key)) return key;
	const query: Array<[string, string]> = [
		['$select', 'Ref_Key'],
		['$filter', `Ref_Key eq guid'${key}'`],
		['$orderby', 'Ref_Key asc'],
	];
	const rows = await fetchRows(ctx.client, entityPath(set), query, 1);
	if (rows.length === 0) {
		throw invalid(
			`${label}: no record of ${set} was created with the sourceId ${JSON.stringify(id)}.`,
		);
	}
	return key;
}

async function findKey(
	ctx: ActionContext,
	model: ODataModel,
	set: string,
	folder: boolean,
	value: unknown,
	label: string,
): Promise<string> {
	const fields = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
	const shown = JSON.stringify(value).slice(0, 120);
	if (isRow(value) && 'sourceId' in value && !fields.has('sourceId')) {
		return await createdKey(ctx, set, value.sourceId, label);
	}
	const conditions = isRow(value)
		? byFields(ctx, fields, value, label)
		: byText(fields, value, label);
	const query = lookup(fields, folder, conditions);
	const rows = await fetchRows(ctx.client, entityPath(set), query, 2);
	if (rows.length !== 1 || typeof rows[0].Ref_Key !== 'string') {
		throw invalid(
			rows.length === 0
				? `${label}: 1C has no record in ${set} for ${shown}${isRow(value) ? '' : ' by name or code'}. Create it first, or give its key.`
				: `${label}: more than one record in ${set} matches ${shown}. Give its key, or fields that only one has.`,
		);
	}
	return rows[0].Ref_Key.toLowerCase();
}

/** The query for records that meet the conditions and can be linked to. */
function lookup(
	fields: Map<string, string>,
	folder: boolean,
	conditions: string[],
	more: string[] = [],
): Array<[string, string]> {
	const all = [...conditions];
	if (fields.has('DeletionMark')) all.push('DeletionMark eq false');
	// A folder can only be a parent, and only a folder can be one.
	if (fields.has('IsFolder')) all.push(`IsFolder eq ${folder}`);
	return [
		['$select', ['Ref_Key', ...more].join(',')],
		['$filter', all.map((condition) => `(${condition})`).join(' and ')],
		['$orderby', 'Ref_Key asc'],
	];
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
		const fields = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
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
					remember(ctx, set, folder, value, row.Ref_Key.toLowerCase());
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
	const query = lookup(fields, folder, [condition], names);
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
		const fields = new Map(entityTypeOf(model, set).properties.map((p) => [p.name, p.type]));
		const [names, text] = isRow(value)
			? [Object.keys(value), Object.values(value)[0]]
			: [textFields(fields), typeof value === 'number' ? String(value) : value];
		if (names.length === 0 || names.some((field) => fields.get(field) !== 'Edm.String')) continue;
		if (isRow(value) && names.length > 1) continue;
		if (typeof text !== 'string' || text === '' || text !== text.trim() || isGuid(text)) continue;
		const folder = link === 'Parent';
		if (cacheOf(ctx).has(cacheId(ctx, set, folder, value))) continue;
		const id = `${set}\n${folder}\n${names.join()}`;
		const group = groups.get(id) ?? { set, folder, names, values: new Map() };
		groups.set(id, group);
		group.values.set(JSON.stringify(value), { value, text });
	}
}

function textFields(fields: Map<string, string>): string[] {
	return ['Code', 'Number', 'Description'].filter((name) => fields.get(name) === 'Edm.String');
}

function byText(fields: Map<string, string>, value: unknown, label: string): string[] {
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw invalid(
			`${label}: give the key, the exact code or name, or an object with field values.`,
		);
	}
	const literal = stringLiteral(String(value).trim(), MAX_LITERAL_LENGTH);
	const names = textFields(fields);
	if (names.length === 0) throw invalid(`${label}: give the key (Ref_Key) of the record, a GUID.`);
	return [names.map((name) => `${name} eq ${literal}`).join(' or ')];
}

function byFields(
	ctx: ActionContext,
	fields: Map<string, string>,
	value: Record<string, unknown>,
	label: string,
): string[] {
	const empty = Object.entries(value).find(([, wanted]) => (wanted ?? '') === '');
	if (empty !== undefined) {
		throw invalid(`${label}: ${empty[0]} is empty, so it does not say which record is meant.`);
	}
	const rows = Object.entries(value).map(
		([field, wanted]): FilterRow => ({ field, operator: 'eq', value: wanted }),
	);
	const filter = buildFilter(rows, { fields }, 'and', {
		toolMode: ctx.toolMode,
		timeZone: ctx.timeZone,
	});
	if (filter === undefined)
		throw invalid(`${label}: the object that describes the record is empty.`);
	return [filter];
}

export interface Found {
	set: string;
	key: string;
}

/** The record of a link copied in 1C (e1cib/data/…?ref=…), with Russian or English kinds of objects. */
export const fromLink: (text: string) => Found | undefined = () => {
	throw new Error('Not built yet');
};

/** A key, 1C link, number, code, name, {field: value} or {sourceId}. Exactly one record, not marked for deletion. */
export const recordKey: (
	ctx: ActionContext,
	set: string,
	value: unknown,
	label: string,
) => Promise<string> = async () => {
	throw new Error('Not built yet');
};

/**
 * A link that may take several kinds; undefined for an empty value. Without `kinds` 1C does not say which, and the value
 * needs `object`.
 */
export const linkedRecord: (
	ctx: ActionContext,
	kinds: string[] | undefined,
	value: unknown,
	label: string,
) => Promise<Found | undefined> = async () => {
	throw new Error('Not built yet');
};
