import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { TOOL_MIN_SEARCH_LENGTH } from '../../shared/constants';
import { extensionCall, extensionRequest, rowsOf } from '../../shared/extension';
import { invalid, isRow, oneCError } from '../../shared/odata/errors';
import { localTime, periodArg, periodTime } from '../../shared/odata/literals';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner } from '../../shared/types';
import type { Row } from './common';
import { cut, limitsOf, param, readRows, readText, textOf, tooManyRows } from './common';
import { cellItems, toFile } from './file';

function periodOf(ctx: ActionContext, name: string, bound: 'start' | 'end'): string | null {
	const value = textOf(periodTime(param(ctx, name, ''), ctx.timeZone));
	return value === '' ? null : periodArg(value, bound).slice("datetime'".length, -1);
}

/** The rows of a list whose values an AI agent may fill, so an empty one must not match everything. */
function givenRows(ctx: ActionContext, name: string, key: string, label: string): Row[] {
	const rows = readRows(ctx, name, key, label);
	for (const row of rows) {
		const { length } = textOf(row.value);
		const part = row.operator === 'contains' || row.operator === 'startsWith';
		if (ctx.toolMode && length < (part ? TOOL_MIN_SEARCH_LENGTH : 1)) {
			throw invalid(`A longer value is required for ${textOf(row.field ?? row.name)}.`);
		}
	}
	return rows;
}

async function run(ctx: ActionContext, name: string): Promise<INodeExecutionData[]> {
	const format = param(ctx, 'reportFormat', 'rows');
	// Cells have no column names, so nothing can keep private ones from an AI agent.
	if (ctx.toolMode && format !== 'rows') {
		throw oneCError('TOOL_REFUSED', { message: 'An AI agent gets reports only as rows.' });
	}
	const file = format === 'pdf' || format === 'xlsx';
	const { max, returnAll } = limitsOf(ctx);
	const body = {
		name,
		variant: textOf(param(ctx, 'reportVariant', '')) || null,
		format,
		periodStart: periodOf(ctx, 'reportStart', 'start'),
		periodEnd: periodOf(ctx, 'reportEnd', 'end'),
		parameters: givenRows(ctx, 'reportParameters', 'parameters', 'Report Parameters').map(
			(row) => ({
				name: textOf(row.name),
				value: textOf(localTime(row.value, ctx.timeZone)),
			}),
		),
		filters: givenRows(ctx, 'reportFilters', 'conditions', 'Report Filters').map((row) => ({
			field: textOf(row.field),
			operator: row.operator,
			value: textOf(localTime(row.value, ctx.timeZone)),
		})),
		limit: max,
	};
	if (file) return [await toFile(ctx, await extensionCall(ctx.client, 'POST', 'report', { body }))];
	const answer = await extensionRequest(ctx.client, 'POST', 'report', { body });
	if (returnAll && answer.truncated === true) throw tooManyRows();
	if (format === 'cells') return cut(cellItems(answer.cells, ctx.toolMode), max);
	const items = rowsOf(answer, ctx.toolMode).map((row) => ({
		json: cleanRecord(row, { toolMode: ctx.toolMode }) as IDataObject,
	}));
	if (answer.truncated === true && items.length > 0) items[items.length - 1].json.truncated = true;
	return items;
}

export const runReport: ActionRunner = async (ctx, operation) => {
	if (operation === 'getMany') {
		const { reports } = await extensionRequest(ctx.client, 'GET', 'reports');
		if (!Array.isArray(reports)) throw oneCError('BAD_RESPONSE');
		return reports.filter(isRow).map((json) => ({ json: json as IDataObject }));
	}
	const name = readText(ctx, 'report', 'Report').trim();
	if (name === '') throw invalid('Choose the report.');
	if (operation === 'describe') {
		const json = await extensionRequest(ctx.client, 'GET', 'report', { query: [['name', name]] });
		return [{ json: json as IDataObject }];
	}
	if (operation === 'run') return await run(ctx, name);
	throw oneCError('INVALID_INPUT', { message: 'Unknown report operation.' });
};
