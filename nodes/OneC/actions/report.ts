import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { extensionCall, extensionRequest, rowsOf } from '../../shared/extension';
import { invalid, isRow, oneCError } from '../../shared/odata/errors';
import { localTime, periodArg } from '../../shared/odata/literals';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner } from '../../shared/types';
import { cut, limitsOf, param, readRows, readText, textOf } from './common';
import { cellItems, toFile } from './file';

function periodOf(ctx: ActionContext, name: string, bound: 'start' | 'end'): string | null {
	const value = textOf(localTime(param(ctx, name, ''), ctx.timeZone));
	return value === '' ? null : periodArg(value, bound).slice("datetime'".length, -1);
}

/** Text as the value it looks like: the extension fits it to the type of the report's parameter. */
function typed(value: unknown): unknown {
	const text = textOf(value);
	if (/^(?:true|false)$/.test(text)) return text === 'true';
	return /^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

async function run(ctx: ActionContext, name: string): Promise<INodeExecutionData[]> {
	const format = param(ctx, 'reportFormat', 'rows');
	if (ctx.toolMode && format !== 'rows' && format !== 'cells') throw oneCError('TOOL_REFUSED');
	const file = format === 'pdf' || format === 'xlsx';
	const { max } = limitsOf(ctx);
	const body = {
		name,
		variant: textOf(param(ctx, 'reportVariant', '')) || null,
		format,
		periodStart: periodOf(ctx, 'reportStart', 'start'),
		periodEnd: periodOf(ctx, 'reportEnd', 'end'),
		parameters: readRows(ctx, 'reportParameters', 'parameters', 'Report Parameters').map((row) => ({
			name: textOf(row.name),
			value: typed(row.value),
		})),
		filters: readRows(ctx, 'reportFilters', 'conditions', 'Report Filters').map((row) => ({
			field: textOf(row.field),
			operator: row.operator,
			value: typed(row.value),
		})),
		limit: max,
	};
	if (file) return [await toFile(ctx, await extensionCall(ctx.client, 'POST', 'report', { body }))];
	const answer = await extensionRequest(ctx.client, 'POST', 'report', { body });
	if (format === 'cells') return cut(cellItems(answer.cells, ctx.toolMode), max);
	const items = rowsOf(answer).map((row) => ({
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
