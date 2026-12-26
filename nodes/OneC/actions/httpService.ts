import type { IDataObject } from 'n8n-workflow';
import { MAX_LITERAL_LENGTH } from '../../shared/constants';
import { hsRequest } from '../../shared/odata/client';
import { invalid, isRow, oneCError, parseJson } from '../../shared/odata/errors';
import { assertCleanText } from '../../shared/odata/literals';
import type { ActionRunner } from '../../shared/types';
import { unanswered } from './record';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const FORMATS = ['auto', 'json', 'text', 'binary'];

// Section 7.5 path and query-name rules.
const SEGMENT = /^[\p{L}\p{N}_\-.~]+$/u;
const MAX_SEGMENTS = 16;
const MAX_PATH_CHARS = 512;
const QUERY_NAME = /^[A-Za-z0-9_\-.]{1,64}$/;

const PATH_RULE =
	'Enter the path after /hs/ without a leading slash, for example myservice/orders: at most 16 segments and 512 characters, each made of letters, digits, _, -, . and ~, and never . or ..';

// Auto reads only these as text, so Excel, ZIP and other files keep their bytes.
const TEXT_TYPE = /^(?:$|text\/|application\/(?:[\w.-]+\+)?xml$)/;
const ATTACHMENT = /^\s*attachment\b/i;

// TextDecoder strips a UTF-8 BOM.
const utf8 = new TextDecoder('utf-8');

function servicePath(raw: unknown): string {
	const path = typeof raw === 'string' ? raw.trim() : '';
	const segments = path.split('/');
	if (
		path === '' ||
		path.length > MAX_PATH_CHARS ||
		segments.length > MAX_SEGMENTS ||
		segments.some((segment) => !SEGMENT.test(segment) || segment === '.' || segment === '..')
	) {
		throw invalid(PATH_RULE);
	}
	return segments.map(encodeURIComponent).join('/');
}

function queryPairs(raw: unknown): Array<[string, string]> {
	const rows: unknown = (raw as IDataObject | undefined)?.parameters ?? [];
	if (!Array.isArray(rows)) throw invalid('Query parameters must be rows of a name and a value.');
	return rows.map((row: IDataObject): [string, string] => {
		const { name, value } = row ?? {};
		if (typeof name !== 'string' || !QUERY_NAME.test(name)) {
			throw invalid(
				'A query parameter name uses only letters, digits, _, - and ., at most 64 characters.',
			);
		}
		if (!['string', 'number', 'boolean'].includes(typeof value)) {
			throw invalid('A query parameter value must be text, a number or a boolean.');
		}
		const text = String(value);
		assertCleanText(text, MAX_LITERAL_LENGTH);
		return [name, text];
	});
}

function requestBody(raw: unknown): unknown {
	if (typeof raw !== 'string') return raw ?? undefined;
	if (raw.trim() === '') return undefined;
	const body = parseJson(raw);
	if (body === undefined) throw invalid('The body is not valid JSON.');
	return body;
}

function fileName(disposition: string | undefined, mimeType: string): string {
	const given = /filename\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(disposition ?? '');
	const name = (given?.[1] ?? given?.[2] ?? '').replace(/[^A-Za-z0-9._-]/g, '');
	if (/^[A-Za-z0-9]/.test(name)) return name;
	const subtype = mimeType
		.split('/')[1]
		?.split('+')[0]
		.replace(/[^a-z0-9]/g, '');
	return `response.${mimeType === 'application/octet-stream' || !subtype ? 'bin' : subtype}`;
}

export const runHttpService: ActionRunner = async (ctx, operation) => {
	if (operation !== 'call') throw invalid('Unknown HTTP Service operation.');
	const { fn, itemIndex } = ctx;
	const method = fn.getNodeParameter('method', itemIndex, 'GET');
	if (typeof method !== 'string' || !METHODS.includes(method)) {
		throw invalid('The method must be GET, POST, PUT, PATCH or DELETE.');
	}
	const path = servicePath(fn.getNodeParameter('path', itemIndex));
	const query = queryPairs(fn.getNodeParameter('queryParameters', itemIndex, {}));
	const body =
		method === 'GET' ? undefined : requestBody(fn.getNodeParameter('body', itemIndex, ''));
	const format = fn.getNodeParameter('responseFormat', itemIndex, 'auto');
	if (typeof format !== 'string' || !FORMATS.includes(format)) {
		throw invalid('The response format must be auto, json, text or binary.');
	}
	const property = fn.getNodeParameter('binaryPropertyName', itemIndex, 'data');
	if (typeof property !== 'string' || property.trim() === '') {
		throw invalid('Enter the output field for the file.');
	}

	const response = await hsRequest(ctx.client, { method, path, query, body }).catch(
		(error: unknown) => {
			if (method === 'GET') throw error;
			return unanswered(error, 'Check in 1C before you run it again.');
		},
	);

	const type = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
	const kind =
		format !== 'auto'
			? format
			: ATTACHMENT.test(response.headers['content-disposition'] ?? '')
				? 'binary'
				: type.includes('json')
					? 'json'
					: TEXT_TYPE.test(type)
						? 'text'
						: 'binary';
	if (kind === 'binary') {
		const mimeType = type || 'application/octet-stream';
		const name = fileName(response.headers['content-disposition'], mimeType);
		const file = await fn.helpers.prepareBinaryData(response.body, name, mimeType);
		return [{ json: {}, binary: { [property]: file } }];
	}
	const text = utf8.decode(response.body);
	const parsed = format === 'text' ? undefined : parseJson(text);
	// 1C sends no content type unless the handler sets one, so Auto also reads JSON that comes as text.
	const jsonAsText = format === 'auto' && typeof parsed === 'object' && parsed !== null;
	if (kind === 'text' && !jsonAsText) return [{ json: { data: text } }];
	if (text.trim() === '') return [{ json: {} }];
	if (parsed === undefined) throw oneCError('BAD_RESPONSE');
	const json = isRow(parsed) ? parsed : { data: parsed };
	// Not cleaned like OData rows: a service's JSON stays as sent, and parseJson already dropped the I12 keys.
	return [{ json: json as IDataObject }];
};
