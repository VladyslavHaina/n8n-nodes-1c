import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import type { ExtensionAnswer } from '../../shared/extension';
import { extensionCall, extensionRequest } from '../../shared/extension';
import { invalid, isRow, oneCError } from '../../shared/odata/errors';
import { guidLiteral } from '../../shared/odata/literals';
import { assertName } from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner } from '../../shared/types';
import { param, readText, textOf } from './common';

const MAX_PRINTED = 100;

export function keyOf(value: unknown): string {
	return guidLiteral(value as string).slice(5, -1);
}

function fileField(ctx: ActionContext): string {
	const field = textOf(param(ctx, 'binaryPropertyName', 'data'));
	if (field === '') throw invalid('Enter the name of the field for the file.');
	return field;
}

/** The answer of the extension as an item with a file. */
export async function toFile(
	ctx: ActionContext,
	{ body, headers }: ExtensionAnswer,
): Promise<INodeExecutionData> {
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(headers['content-disposition'] ?? '')?.[1];
	let name = 'file';
	try {
		if (encoded !== undefined) name = decodeURIComponent(encoded);
	} catch {
		// A name that is not encoded as it should be is no reason to lose the file.
	}
	const type = (headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim();
	const file = await ctx.fn.helpers.prepareBinaryData(body, name, type);
	return { json: { name, size: body.length }, binary: { [fileField(ctx)]: file } };
}

function owner(ctx: ActionContext): string {
	const set = param(ctx, 'entitySet', '');
	assertName(set);
	return set;
}

/** A spreadsheet's cells as items with the column letters of Excel. */
export function cellItems(cells: unknown, toolMode: boolean): INodeExecutionData[] {
	if (!Array.isArray(cells)) throw oneCError('BAD_RESPONSE');
	return cells.map((row: unknown) => {
		if (!Array.isArray(row)) throw oneCError('BAD_RESPONSE');
		const filled = row.flatMap((text: unknown, i) => (text === '' ? [] : [[letters(i), text]]));
		const json = cleanRecord(Object.fromEntries(filled) as Record<string, unknown>, { toolMode });
		return { json: json as IDataObject };
	});
}

function letters(index: number): string {
	const last = String.fromCharCode(65 + (index % 26));
	return index < 26 ? last : letters(Math.floor(index / 26) - 1) + last;
}

/** Print forms of 1C: the list for an object, or the form itself as a file or as cells. */
export const runPrintForm: ActionRunner = async (ctx, operation) => {
	const type = owner(ctx);
	if (operation === 'getMany') {
		const answer = await extensionRequest(ctx.client, 'GET', 'printforms', {
			query: [['type', type]],
		});
		if (!Array.isArray(answer.printForms)) throw oneCError('BAD_RESPONSE');
		return answer.printForms.filter(isRow).map((json) => ({ json: json as IDataObject }));
	}
	if (operation !== 'print') {
		throw oneCError('INVALID_INPUT', { message: 'Unknown print form operation.' });
	}
	const given = param(ctx, 'printKeys', '');
	const ids = (Array.isArray(given) ? given : textOf(given).split(/[\s,;]+/))
		.filter(Boolean)
		.map(keyOf);
	if (ids.length === 0 || ids.length > MAX_PRINTED) {
		throw invalid(`Enter 1 to ${MAX_PRINTED} keys of the records to print.`);
	}
	const form = readText(ctx, 'printForm', 'Print Form').trim();
	if (form === '') throw invalid('Choose the print form.');
	const format = param(ctx, 'printFormat', 'pdf');
	const call = { body: { type, form, ids, format } };
	if (format === 'cells') {
		const answer = await extensionRequest(ctx.client, 'POST', 'print', call);
		return cellItems(answer.cells, ctx.toolMode);
	}
	return [await toFile(ctx, await extensionCall(ctx.client, 'POST', 'print', call))];
};

/** Files attached to the records of 1C. */
export const runFile: ActionRunner = async (ctx, operation) => {
	const type = owner(ctx);
	const id = keyOf(ctx.fn.getNodeParameter('key', ctx.itemIndex, ''));
	const query: Array<[string, string]> = [
		['type', type],
		['id', id],
	];
	switch (operation) {
		case 'getMany': {
			const { files } = await extensionRequest(ctx.client, 'GET', 'files', { query });
			if (!Array.isArray(files)) throw oneCError('BAD_RESPONSE');
			return files.filter(isRow).map((json) => ({ json: json as IDataObject }));
		}
		case 'download':
			return [await toFile(ctx, await extensionCall(ctx.client, 'GET', 'file', { query }))];
		case 'upload': {
			const field = fileField(ctx);
			const binary = ctx.fn.helpers.assertBinaryData(ctx.itemIndex, field);
			const body = await ctx.fn.helpers.getBinaryDataBuffer(ctx.itemIndex, field);
			const name = textOf(param(ctx, 'fileName', '')) || binary.fileName || 'file';
			const json = await extensionRequest(ctx.client, 'POST', 'file', {
				query: [...query, ['name', name]],
				body,
			});
			return [{ json: json as IDataObject }];
		}
		default:
			throw oneCError('INVALID_INPUT', { message: 'Unknown file operation.' });
	}
};
