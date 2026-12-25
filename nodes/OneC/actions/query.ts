import type { IDataObject } from 'n8n-workflow';
import { TOOL_MIN_SEARCH_LENGTH } from '../../shared/constants';
import { extensionRequest, rowsOf } from '../../shared/extension';
import { invalid, isRow, oneCError } from '../../shared/odata/errors';
import {
	booleanLiteral,
	localTime,
	normalizeDateTime,
	numberLiteral,
} from '../../shared/odata/literals';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner } from '../../shared/types';
import type { Row } from './common';
import { guidOf } from './values';
import { cut, limitsOf, readRows, readText, textOf, tooManyRows } from './common';

const LIKE = '(?<![\\p{L}\\p{N}_])(?:ПОДОБНО|LIKE)(?![\\p{L}\\p{N}_])';
const PARAMETER_NAME = /^[\p{L}_][\p{L}\p{N}_]{0,79}$/u;

/** Whether the query has a condition ПОДОБНО (LIKE) at all, or one with this parameter in its pattern. */
function hasLike(text: string, name?: string): boolean {
	const pattern = '(?:[\\s+(]|"[^"]*"|&[\\p{L}\\p{N}_]+)*';
	const parameter = name === undefined ? '' : `${pattern}&${name}(?![\\p{L}\\p{N}_])`;
	return new RegExp(LIKE + parameter, 'iu').test(text);
}

/** `query` is the text of the query when the value may come from an AI model. */
function valueFor(ctx: ActionContext, type: string, value: unknown, name: string, query?: string) {
	switch (type) {
		case 'text':
			if (typeof value === 'object' && value !== null) throw invalid('Expected text.');
			// An empty text from an AI model would match everything in a condition such as ПОДОБНО.
			if (ctx.toolMode && textOf(value) === '') throw invalid('A value is required.');
			// So would its wildcards, and a letter or two would match most of it.
			if (query !== undefined && hasLike(query) && /[%_[]/.test(textOf(value))) {
				throw invalid(
					'The value may not have %, _ or [ in it. Leave them out. Those of a pattern belong in the query: ПОДОБНО "%" + &Name + "%".',
				);
			}
			if (
				query !== undefined &&
				hasLike(query, name) &&
				textOf(value).length < TOOL_MIN_SEARCH_LENGTH
			) {
				throw invalid(`The value needs at least ${TOOL_MIN_SEARCH_LENGTH} characters.`);
			}
			return String(value ?? '');
		case 'number':
			return Number(numberLiteral(value as number | string));
		case 'boolean':
			return booleanLiteral(value as boolean | string) === 'true';
		case 'date':
			return normalizeDateTime(localTime(value, ctx.timeZone) as string);
		default:
			return guidOf(value);
	}
}

/** The parameters of the query text, written there as &Name. */
function parameters(ctx: ActionContext, text: string): Row[] {
	// A value typed in the node is the author's; only an expression may carry text from the model.
	const stored: unknown = ctx.fn.getNode().parameters.queryParameters;
	const raw: unknown[] = isRow(stored) && Array.isArray(stored.parameters) ? stored.parameters : [];
	return readRows(ctx, 'queryParameters', 'parameters', 'Query Parameters').map((row, i) => {
		const typed = raw[i];
		const source = isRow(typed) ? typed.value : undefined;
		const fixed = typeof source === 'string' && !source.startsWith('=');
		const name = textOf(row.name).replace(/^&/, '');
		if (!PARAMETER_NAME.test(name)) {
			throw invalid(
				`Query parameter ${JSON.stringify(name)}: use the name from the query, without &.`,
			);
		}
		const kind = textOf(row.type) || 'text';
		const type = kind === 'record' ? textOf(row.object) : kind;
		if (type === '')
			throw invalid(`Query parameter ${name}: choose the object the key belongs to.`);
		// A list, for conditions such as Ссылка В (&Список).
		const convert = (value: unknown) => {
			try {
				return valueFor(ctx, type, value, name, ctx.toolMode && !fixed ? text : undefined);
			} catch (error) {
				throw invalid(`Query parameter ${name}: ${(error as Error).message}`);
			}
		};
		return {
			name,
			type,
			value: Array.isArray(row.value) ? row.value.map(convert) : convert(row.value),
		};
	});
}

export const runQuery: ActionRunner = async (ctx, operation) => {
	if (operation !== 'run')
		throw oneCError('INVALID_INPUT', { message: 'Unknown query operation.' });
	const text = readText(ctx, 'queryText', 'Query').trim();
	if (text === '') throw invalid('Enter the query.');
	const { max, returnAll } = limitsOf(ctx);
	const answer = await extensionRequest(ctx.client, 'POST', 'query', {
		body: { text, parameters: parameters(ctx, text), limit: max },
	});
	if (returnAll && answer.truncated === true) throw tooManyRows();
	const items = rowsOf(answer, ctx.toolMode).map((row) => ({
		json: cleanRecord(row, { toolMode: ctx.toolMode }) as IDataObject,
	}));
	if (answer.truncated === true && items.length > 0) items[items.length - 1].json.truncated = true;
	return cut(items, max);
};
