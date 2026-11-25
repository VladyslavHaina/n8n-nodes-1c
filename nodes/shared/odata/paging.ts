import { PAGE_SIZE } from '../constants';
import type { ClientContext } from '../types';
import { odataRequest } from './client';
import { isRow, oneCError } from './errors';

type CancelSource = { getExecutionCancelSignal?: () => AbortSignal | undefined };

/**
 * GETs an entity set page by page ($top, $skip) and returns at most `max` rows, after the first `skip`.
 * `query` must hold a $orderby that ends in a unique key, or pages can repeat or skip rows.
 * To detect "more than N rows", pass N + 1 and compare the length.
 */
export async function fetchRows(
	ctx: ClientContext,
	path: string,
	query: Array<[string, string]>,
	max: number,
	skip = 0,
): Promise<Array<Record<string, unknown>>> {
	const rows: Array<Record<string, unknown>> = [];
	while (rows.length < max) {
		if ((ctx.fn as CancelSource).getExecutionCancelSignal?.()?.aborted)
			throw oneCError('CANCELLED');
		const top = Math.min(PAGE_SIZE, max - rows.length);
		const response = await odataRequest(ctx, {
			method: 'GET',
			path,
			query: [...query, ['$top', String(top)], ['$skip', String(skip + rows.length)]],
			kind: 'data',
		});
		const page = (response.json as { value?: unknown } | undefined)?.value;
		if (!Array.isArray(page) || !page.every(isRow)) throw oneCError('BAD_RESPONSE');
		rows.push(...page);
		if (page.length < top) break;
	}
	return rows;
}
