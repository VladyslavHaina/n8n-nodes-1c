import { MAX_LITERAL_LENGTH } from '../constants';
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
	const cache = found.get(ctx.fn) ?? new Map<string, string>();
	found.set(ctx.fn, cache);
	const id = `${ctx.creds.cacheKey}\n${set}\n${link === 'Parent'}\n${JSON.stringify(value)}`;
	const known = cache.get(id);
	if (known !== undefined) return known;
	const key = await findKey(ctx, model, set, link === 'Parent', value, label);
	// A record that only this item creates is not there for the next item if 1C refuses this one.
	if (!expected.get(ctx.fn)?.has(key)) cache.set(id, key);
	return key;
}

const expected = new WeakMap<object, Set<string>>();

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
	if (fields.has('DeletionMark')) conditions.push('DeletionMark eq false');
	// A folder can only be a parent, and only a folder can be one.
	if (fields.has('IsFolder')) conditions.push(`IsFolder eq ${folder}`);
	const rows = await fetchRows(
		ctx.client,
		entityPath(set),
		[
			['$select', 'Ref_Key'],
			['$filter', conditions.map((condition) => `(${condition})`).join(' and ')],
			['$orderby', 'Ref_Key asc'],
		],
		2,
	);
	if (rows.length !== 1 || typeof rows[0].Ref_Key !== 'string') {
		throw invalid(
			rows.length === 0
				? `${label}: 1C has no record in ${set} for ${shown}. Create it first, or give its key.`
				: `${label}: more than one record in ${set} matches ${shown}. Give its key, or fields that only one has.`,
		);
	}
	return rows[0].Ref_Key.toLowerCase();
}

function byText(fields: Map<string, string>, value: unknown, label: string): string[] {
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw invalid(
			`${label}: give the key, the exact code or name, or an object with field values.`,
		);
	}
	const literal = stringLiteral(String(value).trim(), MAX_LITERAL_LENGTH);
	const names = ['Code', 'Number', 'Description'].filter(
		(name) => fields.get(name) === 'Edm.String',
	);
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
