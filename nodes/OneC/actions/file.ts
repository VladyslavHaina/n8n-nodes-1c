import { createHash } from 'crypto';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import type { ExtensionAnswer } from '../../shared/extension';
import { extensionCall, extensionRequest } from '../../shared/extension';
import { invalid, isRow, oneCError } from '../../shared/odata/errors';
import { assertName } from '../../shared/odata/url';
import { cleanRecord } from '../../shared/output';
import type { ActionContext, ActionRunner } from '../../shared/types';
import { uuidFromKey } from '../../shared/uuid';
import { param, readText, textOf } from './common';
import { unanswered } from './record';
import { guidOf } from './values';

const MAX_PRINTED = 100;
const UPLOAD_AGAIN =
	'Look at the files of the record before you run it again: only version 1.1.0 or later of the extension in 1C does not attach the same file twice.';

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
	// The extension names every file; without a name this is the page of a proxy, not a document of 1C.
	if (headers['content-disposition'] === undefined) throw oneCError('BAD_RESPONSE');
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(headers['content-disposition'])?.[1];
	let name = 'file';
	try {
		if (encoded !== undefined) name = decodeURIComponent(encoded);
	} catch {
		// A name that is not encoded as it should be is no reason to lose the file.
	}
	// A later step may write this name to a disk.
	name = name.replace(/[\\/\p{Cc}]/gu, '-').replace(/^\.+/, '') || 'file';
	const type = (headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim();
	const file = await ctx.fn.helpers.prepareBinaryData(body, name, type);
	return { json: { name, size: body.length }, binary: { [fileField(ctx)]: file } };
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
	const type = param(ctx, 'entitySet', '');
	assertName(type);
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
	// From version 3, which may also give a number, a code or a name.
	const ids =
		(param(ctx, 'printIds', null) as string[] | null) ??
		(Array.isArray(given) ? given : textOf(given).split(/[\s,;]+/)).filter(Boolean).map(guidOf);
	if (ids.length === 0 || ids.length > MAX_PRINTED) {
		throw invalid(`Enter 1 to ${MAX_PRINTED} keys of the records to print.`);
	}
	const form = readText(ctx, 'printForm', 'Print Form').trim();
	if (form === '') throw invalid('Choose the print form.');
	const format = param(ctx, 'printFormat', 'pdf');
	const language = textOf(param(ctx, 'language', ''));
	const stamp = param(ctx, 'stamp', false) === true;
	const body = { type, form, ids, format };
	const call = {
		body: { ...body, ...(language === '' ? {} : { language }), ...(stamp ? { stamp } : {}) },
	};
	if (format === 'cells') {
		const answer = await extensionRequest(ctx.client, 'POST', 'print', call);
		return cellItems(answer.cells, ctx.toolMode);
	}
	return [await toFile(ctx, await extensionCall(ctx.client, 'POST', 'print', call))];
};

/** Files attached to the records of 1C. */
export const runFile: ActionRunner = async (ctx, operation) => {
	const { fn, client, itemIndex } = ctx;
	const read = (name: string): unknown => fn.getNodeParameter(name, itemIndex, '');
	const recordId = param(ctx, 'recordId', null) as string | null;
	const queryFor = (type: unknown, key: unknown): Array<[string, string]> => {
		assertName(type);
		return [
			['type', type],
			['id', recordId ?? guidOf(key)],
		];
	};
	switch (operation) {
		case 'getMany': {
			const query = queryFor(read('entitySet'), read('key'));
			const { files } = await extensionRequest(client, 'GET', 'files', { query });
			if (!Array.isArray(files)) throw oneCError('BAD_RESPONSE');
			return files.filter(isRow).map((json) => ({ json: json as IDataObject }));
		}
		case 'download': {
			const query = queryFor(read('fileObject'), read('fileKey'));
			return [await toFile(ctx, await extensionCall(client, 'GET', 'file', { query }))];
		}
		case 'upload': {
			const query = queryFor(read('entitySet'), read('key'));
			const field = fileField(ctx);
			const binary = fn.helpers.assertBinaryData(itemIndex, field);
			const body = await fn.helpers.getBinaryDataBuffer(itemIndex, field);
			const name = textOf(read('fileName')) || binary.fileName || 'file';
			// The same file for the same record has the same key, so 1C can tell a second upload from a new file.
			const content = createHash('sha256').update(body).digest('hex');
			const key = uuidFromKey([...query.map(([, value]) => value), name, content].join('\n'));
			const json = await extensionRequest(client, 'POST', 'file', {
				query: [...query, ['name', name], ['key', key]],
				body,
			}).catch((error: unknown) => unanswered(error, UPLOAD_AGAIN));
			return [{ json: json as IDataObject }];
		}
		default:
			throw oneCError('INVALID_INPUT', { message: 'Unknown file operation.' });
	}
};
