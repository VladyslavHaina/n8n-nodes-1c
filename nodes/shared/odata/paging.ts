import {
	MAX_LIMIT,
	MAX_LIST_BYTES,
	MAX_PAGE_SIZE,
	MAX_TOTAL_ROWS,
	PAGE_BYTES,
	PAGE_MS,
	PAGE_SIZE,
} from '../constants';
import type { ClientContext, ODataResponse } from '../types';
import { odataRequest } from './client';
import { invalid, isRow, OneCError, oneCError } from './errors';

type CancelSource = { getExecutionCancelSignal?: () => AbortSignal | undefined };
type Row = Record<string, unknown>;
type Query = Array<[string, string]>;

// How often fetchList looks for the records that moved while it read.
const MAX_PASSES = 5;
// Each of its pages also takes some rows on both sides, for records that moved since their place was read.
const OVERLAP = 100;

export function tooManyRows(count?: string): OneCError {
	return invalid(
		count === undefined
			? `More than ${MAX_TOTAL_ROWS} rows match. Add a filter.`
			: `${count} rows match, more than the ${MAX_TOTAL_ROWS} that this node reads at once. Add a filter.`,
	);
}

function rowsOf(response: ODataResponse): Row[] {
	const rows = (response.json as { value?: unknown } | undefined)?.value;
	if (!Array.isArray(rows) || !rows.every(isRow)) throw oneCError('BAD_RESPONSE');
	return rows;
}

/**
 * Reads a list page by page: `read(skip, wanted)` gives at most `wanted` rows from that place, and `end` when the
 * list has no more. A page is as large as 1C answers in good time, and half as large after an answer over the limit.
 */
function pageReader(ctx: ClientContext, path: string, query: Query, max: number) {
	let size = max <= MAX_LIMIT ? max : PAGE_SIZE;
	let total = 0;
	return async (skip: number, wanted: number): Promise<{ rows: Row[]; end: boolean }> => {
		for (;;) {
			if ((ctx.fn as CancelSource).getExecutionCancelSignal?.()?.aborted)
				throw oneCError('CANCELLED');
			const top = Math.min(size, wanted);
			const started = Date.now();
			const response = await odataRequest(ctx, {
				method: 'GET',
				path,
				query: [...query, ['$top', String(top)], ['$skip', String(skip)]],
				kind: 'data',
			}).catch((error: unknown) => {
				const tooLarge = error instanceof OneCError && error.code === 'RESPONSE_TOO_LARGE';
				if (!tooLarge || top === 1) throw error;
			});
			if (response === undefined) {
				size = Math.floor(top / 2);
				continue;
			}
			const rows = rowsOf(response);
			const bytes = Buffer.byteLength(JSON.stringify(rows));
			total += bytes;
			if (total > MAX_LIST_BYTES) {
				throw oneCError('RESPONSE_TOO_LARGE', {
					message: `The list is larger than ${MAX_LIST_BYTES / 1024 / 1024} MB, more than n8n can hold safely. Choose only the fields you need, or read the list in parts with a filter.`,
				});
			}
			const room = Math.min(PAGE_BYTES / bytes, PAGE_MS / (Date.now() - started + 1));
			size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(rows.length * room)));
			return { rows, end: rows.length < top };
		}
	};
}

/**
 * GETs an entity set page by page ($top, $skip) and returns at most `max` rows, after the first `skip`.
 * `query` must hold a $orderby that ends in a unique key, or pages can repeat or skip rows.
 * To detect "more than N rows", pass N + 1 and compare the length.
 */
export async function fetchRows(
	ctx: ClientContext,
	path: string,
	query: Query,
	max: number,
	skip = 0,
): Promise<Row[]> {
	const read = pageReader(ctx, path, query, max);
	const rows: Row[] = [];
	while (rows.length < max) {
		const page = await read(skip + rows.length, max - rows.length);
		rows.push(...page.rows);
		if (page.end) break;
	}
	return rows;
}

/**
 * The same, with each record once and none missing while people work in 1C. 1C answers every page as a query of its
 * own, so a record that is added, renamed or marked between two pages moves the others. `keys` are the key fields,
 * which `query` must select. The keys of the whole list come in one answer, and show which records are still missing.
 */
export async function fetchList(
	ctx: ClientContext,
	path: string,
	query: Query,
	keys: string[],
	max: number,
	skip = 0,
): Promise<Row[]> {
	const read = pageReader(ctx, path, query, max);
	const first = await read(skip, max);
	if (first.end || first.rows.length === max) return first.rows;

	const idOf = (row: Row): string => {
		if (keys.some((key) => row[key] === undefined)) throw oneCError('BAD_RESPONSE');
		return JSON.stringify(keys.map((key) => row[key]));
	};
	const found = new Map(first.rows.map((row) => [idOf(row), row]));
	const keyQuery: Query = [
		...query.filter(([name]) => name !== '$select'),
		['$select', keys.join(',')],
		['$top', String(max)],
		['$skip', String(skip)],
	];
	let overlap = Math.min(OVERLAP, Math.floor(first.rows.length / 4));
	let before: Set<string> | undefined;
	for (let pass = 0; pass < MAX_PASSES; pass++) {
		const response = await odataRequest(ctx, {
			method: 'GET',
			path,
			query: keyQuery,
			kind: 'data',
		});
		const list = rowsOf(response).map(idOf);
		if (list.length > MAX_TOTAL_ROWS) throw tooManyRows(await countOf(ctx, path, query));
		let last = list.length - 1;
		while (last >= 0 && found.has(list[last])) last--;
		for (let at = 0; at <= last; ) {
			if (found.has(list[at])) {
				at++;
				continue;
			}
			const from = Math.max(0, at - overlap);
			const { rows } = await read(skip + from, last + 1 + overlap - from);
			if (rows.length === 0) break;
			for (const row of rows) found.set(idOf(row), row);
			at = Math.max(at, from + rows.length);
			// A small page must still go forward.
			overlap = Math.min(OVERLAP, Math.floor(rows.length / 4));
		}
		// A record that is new since the pass before does not count as missing, or a busy list would never end.
		if (list.every((id) => found.has(id) || (before !== undefined && !before.has(id)))) {
			return list.filter((id) => found.has(id)).map((id) => found.get(id) as Row);
		}
		before = new Set(list);
	}
	throw oneCError('CONFLICT', {
		message:
			'The list kept changing in 1C while it was read, so some records would be missing. Run the node again, or read fewer records at a time with a filter.',
	});
}

/** How many records match, as text; undefined when 1C does not say. */
async function countOf(
	ctx: ClientContext,
	path: string,
	query: Query,
): Promise<string | undefined> {
	// 1C fails on a count of the records that the user may read.
	if (query.some(([name]) => name === 'allowedOnly')) return undefined;
	const response = await odataRequest(ctx, {
		method: 'GET',
		path: `${path}/$count`,
		query: query.filter(([name]) => name === '$filter'),
		kind: 'data',
	}).catch(() => undefined);
	return response?.text?.trim();
}
