import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { MAX_LIMIT, MAX_TOTAL_ROWS } from '../../shared/constants';
import { invalid, isRow, OneCError, oneCError, PUBLISH_HINT } from '../../shared/odata/errors';
import { andAll, buildFilter, checkRawFilter } from '../../shared/odata/filter';
import { linkOfName } from '../../shared/odata/names';
import { fetchList, tooManyRows } from '../../shared/odata/paging';
import { assertName } from '../../shared/odata/url';
import { limitOf } from '../../shared/toolMode';
import type { ActionContext, FilterRow, OneCErrorCode } from '../../shared/types';

export type Row = Record<string, unknown>;

/** A parameter of this item. From version 2 of the node the less used ones are in the Options list. */
export function param(ctx: ActionContext, name: string, fallback?: unknown): unknown {
	const options = ctx.fn.getNodeParameter('options', ctx.itemIndex, {});
	if (isRow(options) && options[name] !== undefined) return options[name];
	return ctx.fn.getNodeParameter(name, ctx.itemIndex, fallback);
}

/** The simpler form of the node. Version 1 keeps its fields and its results. */
export function isSimple(ctx: ActionContext): boolean {
	return ctx.fn.getNode().typeVersion >= 2;
}

export function textOf(value: unknown): string {
	return value === undefined || value === null ? '' : String(value).trim();
}

export function readText(ctx: ActionContext, name: string, label: string): string {
	const value = param(ctx, name, '');
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value !== 'string') throw invalid(`${label} must be text.`);
	return value;
}

export function readNames(
	ctx: ActionContext,
	name: string,
	label: string,
	fallback: string[] = [],
): string[] {
	const value = param(ctx, name, fallback);
	if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
		throw invalid(`${label} must be a list of names.`);
	}
	for (const item of value) assertName(item);
	return value;
}

// n8n stores an empty fixedCollection, or one set by an expression, as {}; other shapes are refused, never dropped.
export function readRows(ctx: ActionContext, name: string, key: string, label: string): Row[] {
	const value = param(ctx, name, {});
	const rows = isRow(value) ? (value[key] ?? []) : undefined;
	if (!Array.isArray(rows) || !rows.every(isRow)) throw invalid(`${label} must be a list of rows.`);
	return rows;
}

/** The rows of a table as the document has them. A 1C server can give those of a changed document in any order. */
export function inOrder(lines: unknown[]): unknown[] {
	const numberOf = (line: unknown) => Number(isRow(line) ? line.LineNumber : 0);
	return [...lines].sort((a, b) => numberOf(a) - numberOf(b));
}

export function chunks<T>(list: T[], size: number): T[][] {
	return Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
		list.slice(i * size, (i + 1) * size),
	);
}

export function notInMetadata(name: string, where: string): OneCError {
	return oneCError('NAME_NOT_FOUND', {
		message: `${where}: ${name} is not in the 1C metadata of this object. ${PUBLISH_HINT}`,
	});
}

/** The chosen fields, each a field of the object or the name of a link, such as Контрагент_Name. */
export function chosenFields(ctx: ActionContext, types: Map<string, string>): string[] {
	const fields = readNames(ctx, 'fields', 'Fields');
	for (const name of fields) {
		if (!types.has(name) && linkOfName(name, types) === undefined) {
			throw notInMetadata(name, 'Fields');
		}
	}
	return fields;
}

/** The rows of the filter: those that version 3 has resolved, else what the form has of them. */
export function filterRows(ctx: ActionContext, name: string, label: string): FilterRow[] {
	const resolved = param(ctx, 'resolvedFilters', null) as FilterRow[] | null;
	if (resolved !== null) return resolved;
	// An expression can give rows with more than that, and the other keys of a FilterRow are the node's own.
	return readRows(ctx, name, 'conditions', label).map(({ field, operator, value }) => {
		return { field, operator, value } as FilterRow;
	});
}

/** Filters, Combine and the raw filter as one $filter. */
export function filterOf(
	ctx: ActionContext,
	types: Map<string, string>,
	...more: Array<string | undefined>
): string | undefined {
	const combine = param(ctx, 'combine', 'and') as 'and' | 'or';
	const { toolMode, timeZone } = ctx;
	return andAll([
		buildFilter(filterRows(ctx, 'filters', 'Filters'), { fields: types }, combine, {
			toolMode,
			timeZone,
		}),
		checkRawFilter(param(ctx, 'rawFilter', ''), toolMode),
		...more,
	]);
}

/** The chosen sort rules. The keys at the end make the order unique, so pages neither repeat nor skip rows. */
export function orderOf(ctx: ActionContext, types: Map<string, string>, keys: string[]): string {
	// From version 3: checked, with the slashes of OData.
	const resolved = param(ctx, 'resolvedSort', null) as Row[] | null;
	const rules = resolved ?? readRows(ctx, 'orderBy', 'rules', 'Sort');
	const order = rules.map(({ field, direction }) => {
		if (resolved === null) {
			assertName(field);
			if (!types.has(field)) throw notInMetadata(field, 'Sort');
		}
		if (direction !== 'asc' && direction !== 'desc') {
			throw invalid('Sort directions are asc and desc.');
		}
		return `${String(field)} ${direction}`;
	});
	const used = new Set(rules.map((rule) => rule.field));
	return [...order, ...keys.filter((key) => !used.has(key)).map((key) => `${key} asc`)].join(',');
}

interface Limits {
	max: number;
	returnAll: boolean;
	skip: number;
}

export function limitsOf(ctx: ActionContext, fallback = 50): Limits {
	const returnAll =
		!ctx.toolMode && ctx.fn.getNodeParameter('returnAll', ctx.itemIndex, false) === true;
	const limit = ctx.fn.getNodeParameter('limit', ctx.itemIndex, ctx.toolMode ? '' : fallback);
	const skip = Number(ctx.toolMode ? 0 : param(ctx, 'skip', 0));
	if (!Number.isInteger(skip) || skip < 0)
		throw invalid('Skip must be a whole number of 0 or more.');
	return {
		returnAll,
		max: returnAll ? MAX_TOTAL_ROWS : limitOf(ctx.toolMode, limit, MAX_LIMIT),
		skip,
	};
}

export { tooManyRows };

/** Whether the list may leave out the records that the user may not read. An AI tool always reads lists that way. */
export function onlyAllowed(ctx: ActionContext): boolean {
	return param(ctx, 'allowedOnly', false) === true;
}

/** 1C refuses a whole list when a role lets the user read only some of its records; the refusal then says what helps. */
export async function orSayPartly<T>(ctx: ActionContext, read: Promise<T>): Promise<T> {
	return await read.catch((error: unknown) => {
		const denied = error instanceof OneCError && error.code === 'ACCESS_DENIED';
		if (denied && !ctx.toolMode && !onlyAllowed(ctx)) {
			error.message = `The 1C user has no right to this data, or only to some of its records. ${
				isSimple(ctx)
					? 'To read those, add the option Only Records the User May Read.'
					: 'To read those, add a filter that matches only them.'
			}`;
		}
		throw error;
	});
}

/** Reads a list. As an AI tool one row more than the limit is read, so that the model learns when it was cut. */
export async function readList(
	ctx: ActionContext,
	path: string,
	query: { select: string; filter?: string; orderBy: string; keys?: string[] },
	limits: Limits,
	toJson: (row: Row) => Row,
): Promise<INodeExecutionData[]> {
	const pairs: Array<[string, string]> = [['$select', query.select]];
	if (query.filter !== undefined) pairs.push(['$filter', query.filter]);
	pairs.push(['$orderby', query.orderBy]);
	if (ctx.toolMode || onlyAllowed(ctx)) pairs.push(['allowedOnly', 'true']);
	const { max, returnAll, skip } = limits;
	const over = returnAll || ctx.toolMode ? 1 : 0;
	const { keys = ['Ref_Key'] } = query;
	const read = fetchList(ctx.client, path, pairs, keys, max + over, skip);
	const rows = await orSayPartly(ctx, read);
	if (returnAll && rows.length > max) throw tooManyRows();
	return cut(
		rows.map((row) => ({ json: toJson(row) as IDataObject })),
		max,
	);
}

/** At most `max` items; the last one says when the list was cut. */
export function cut(items: INodeExecutionData[], max: number): INodeExecutionData[] {
	const kept = items.slice(0, max);
	if (items.length > max) kept[max - 1].json.truncated = true;
	return kept;
}

/** What 1C answers when it cannot give the names: an older platform, an object without them, an address too long. */
const NAMES_REFUSED = new Set<OneCErrorCode>([
	'NAME_NOT_FOUND',
	'BAD_QUERY',
	'NOT_SUPPORTED',
	'REQUEST_TOO_LARGE',
]);

/** Names are part of the simpler form. An AI agent gets only the names that are chosen as fields. */
export function namesWanted(ctx: ActionContext): boolean {
	return isSimple(ctx) && !ctx.toolMode && param(ctx, 'names', true) === true;
}

/** Runs `read` with names; if 1C cannot give them, runs it again without. */
export async function namesIfPossible<T>(
	wanted: boolean,
	read: (names: boolean) => Promise<T>,
): Promise<T> {
	if (!wanted) return await read(false);
	return await read(true).catch(async (error: unknown) => {
		const refused = error instanceof OneCError && NAMES_REFUSED.has(error.code);
		if (!refused) throw error;
		// The same error again is about something else in the request, and is the one to report.
		return await read(false);
	});
}
