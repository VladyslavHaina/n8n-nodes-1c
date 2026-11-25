import type { INode, JsonObject } from 'n8n-workflow';
import { ExpressionError, NodeApiError, NodeOperationError } from 'n8n-workflow';
import type { OneCErrorCode, RequestKind } from '../types';

export const MESSAGES: Record<OneCErrorCode, string> = {
	AUTH_FAILED: '1C rejected the user name or password.',
	ACCESS_DENIED: 'The 1C user has no right to this data.',
	NOT_FOUND: 'The record was not found in 1C.',
	NOT_PUBLISHED:
		'No OData service at this address. Check the publication address and that the standard OData interface is published.',
	NAME_NOT_FOUND: '1C does not know this object, field or function.',
	BAD_QUERY: '1C could not run this query.',
	INVALID_VALUE: '1C rejected a value in the request.',
	ALREADY_EXISTS: 'A record with this key already exists in 1C.',
	CONFLICT: 'The record changed in 1C since it was read.',
	REFUSED_BY_1C: '1C refused the operation.',
	NOT_SUPPORTED: '1C does not support this request.',
	BUSY: '1C is busy (no free session). Try again shortly.',
	RATE_LIMITED: '1C or its proxy received too many requests. Try again shortly.',
	UNAVAILABLE: '1C is unavailable right now. Try again shortly.',
	TIMEOUT: '1C did not answer in time.',
	UNREACHABLE: 'Could not connect to the 1C server. Check the address and the network.',
	TLS_ERROR: "The 1C server's TLS certificate is not trusted. Add its CA with NODE_EXTRA_CA_CERTS.",
	REDIRECT_BLOCKED:
		'1C answered with a redirect, which this node does not follow. Use the final https address.',
	ACCESS_TOKEN_REJECTED:
		'Cloudflare Access rejected the service token (wrong, expired or not in the policy). Renew it and update the credential.',
	BLOCKED_BY_N8N:
		"n8n's SSRF protection blocked the 1C address. Add it to N8N_SSRF_ALLOWED_IP_RANGES or N8N_SSRF_ALLOWED_HOSTNAMES.",
	REQUEST_TOO_LARGE: 'The request is too large for the 1C web server.',
	RESPONSE_TOO_LARGE:
		'The 1C answer is larger than this node accepts. Narrow it with a filter or fewer fields.',
	UNEXPECTED_HTML: '1C answered with a web page instead of data. Check the publication address.',
	BAD_RESPONSE: '1C sent an answer this node could not read.',
	SERVER_ERROR: '1C reported an internal error.',
	CANCELLED: 'The request was cancelled.',
	READ_ONLY: 'This credential is read-only. Set Access to Read and write to allow changes.',
	TOOL_REFUSED: 'This operation is not available to an AI agent.',
	INVALID_INPUT: 'A parameter value is not valid.',
	CONFIGURATION: 'The node or the 1C base is not set up for this operation.',
	INTERNAL: 'Internal error in the 1C node.',
};

export const PUBLISH_HINT =
	'If it exists in 1C, ask your 1C partner to add it to the standard OData interface content.';

export class OneCError extends Error {
	code: OneCErrorCode;
	httpStatus?: number;
	oneCCode?: string;
	oneCMessage?: string;
	retryable: boolean;

	constructor(code: OneCErrorCode, message: string = MESSAGES[code]) {
		super(message);
		this.name = 'OneCError';
		this.code = code;
		this.retryable = false;
	}
}

export function oneCError(code: OneCErrorCode, extra: Partial<OneCError> = {}): OneCError {
	const err = new OneCError(code, extra.message ?? MESSAGES[code]);
	err.httpStatus = extra.httpStatus;
	err.oneCCode = extra.oneCCode;
	err.oneCMessage = extra.oneCMessage;
	err.retryable = extra.retryable ?? false;
	return err;
}

export function invalid(message: string): OneCError {
	return oneCError('INVALID_INPUT', { message });
}

export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** JSON.parse that drops `__proto__`, `constructor` and `prototype` keys (I12); undefined when not JSON. */
export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text, (key, value: unknown) => (UNSAFE_KEYS.has(key) ? undefined : value));
	} catch {
		return undefined;
	}
}

export function isRow(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_ONEC_MESSAGE_CHARS = 300;

function sanitize(text: string): string {
	const clean = text
		.replace(/\p{Cc}/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	// The cut may split a surrogate pair; drop the lone half.
	return clean.slice(0, MAX_ONEC_MESSAGE_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}

type Loose = Record<string, unknown>;

function asRecord(value: unknown): Loose | undefined {
	return typeof value === 'object' && value !== null ? (value as Loose) : undefined;
}

function textOf(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function codeOf(value: unknown): string | undefined {
	const code = typeof value === 'number' ? String(value) : textOf(value)?.trim();
	return code || undefined;
}

function messageOf(value: unknown): string | undefined {
	const message = textOf(value);
	return message === undefined ? undefined : sanitize(message) || undefined;
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function parseODataError(text: string | undefined): {
	oneCCode?: string;
	oneCMessage?: string;
	isOData: boolean;
} {
	if (!text) return { isOData: false };
	const error = asRecord(asRecord(parseJson(text))?.['odata.error']);
	if (error) {
		const message = asRecord(error.message)?.value ?? error.message;
		return { oneCCode: codeOf(error.code), oneCMessage: messageOf(message), isOData: true };
	}
	const start = text.search(/<(?:[\w.-]+:)?error[\s/>]/);
	if (start < 0) return { isOData: false };
	const xml = text.slice(start);
	// A tag ends before the next <, so a body full of unclosed tags is still read in linear time.
	const code = /<(?:[\w.-]+:)?code\b[^<>]*>([^<]*)</.exec(xml)?.[1];
	const message = /<(?:[\w.-]+:)?message\b[^<>]*>([^<]*)</.exec(xml)?.[1];
	return {
		oneCCode: codeOf(code),
		oneCMessage: messageOf(
			message?.replace(/&(lt|gt|amp|quot|apos);/g, (_entity, name: string) => XML_ENTITIES[name]),
		),
		isOData: true,
	};
}

const BAD_REQUEST_CODES = new Map<string, OneCErrorCode>([
	['6', 'NAME_NOT_FOUND'],
	['8', 'NAME_NOT_FOUND'],
	['10', 'NAME_NOT_FOUND'],
	['11', 'NAME_NOT_FOUND'],
	['14', 'BAD_QUERY'],
	['1', 'INVALID_VALUE'],
	['4', 'INVALID_VALUE'],
	['5', 'INVALID_VALUE'],
	['7', 'INVALID_VALUE'],
	['16', 'INVALID_VALUE'],
	['15', 'ALREADY_EXISTS'],
	['0', 'NOT_SUPPORTED'],
	['13', 'NOT_SUPPORTED'],
	['17', 'NOT_SUPPORTED'],
	['19', 'NOT_SUPPORTED'],
	['21', 'NOT_SUPPORTED'],
]);

function isCloudflareAccess(location: string | undefined): boolean {
	const base = 'https://1c.invalid';
	if (!location || !URL.canParse(location, base)) return false;
	const target = new URL(location, base);
	return (
		target.hostname.endsWith('.cloudflareaccess.com') ||
		target.pathname.includes('/cdn-cgi/access/')
	);
}

function httpErrorCode(
	status: number,
	oneCCode: string | undefined,
	isOData: boolean,
	location: string | undefined,
): OneCErrorCode {
	if (status >= 300 && status < 400) {
		return isCloudflareAccess(location) ? 'ACCESS_TOKEN_REJECTED' : 'REDIRECT_BLOCKED';
	}
	switch (status) {
		case 400:
			return BAD_REQUEST_CODES.get(oneCCode ?? '') ?? 'BAD_QUERY';
		case 401:
			return oneCCode === '20' ? 'ACCESS_DENIED' : 'AUTH_FAILED';
		case 403:
			return 'ACCESS_DENIED';
		case 404:
			if (oneCCode === '6' || oneCCode === '8') return 'NAME_NOT_FOUND';
			return isOData ? 'NOT_FOUND' : 'NOT_PUBLISHED';
		case 405:
		case 501:
			return 'NOT_SUPPORTED';
		case 406:
			return 'BUSY';
		case 409:
		case 412:
			return 'CONFLICT';
		case 413:
		case 414:
		case 431:
			return 'REQUEST_TOO_LARGE';
		case 429:
			return 'RATE_LIMITED';
		case 500:
			return oneCCode === '-1' ? 'REFUSED_BY_1C' : 'SERVER_ERROR';
		case 502:
		case 503:
		case 504:
			return 'UNAVAILABLE';
		default:
			return status >= 400 && status < 500 ? 'BAD_QUERY' : 'SERVER_ERROR';
	}
}

// Repeating a computation that already ran past a proxy or our timeout only repeats the load on 1C.
function isLongComputation(kind: RequestKind): boolean {
	return kind === 'virtualTable' || kind === 'metadata';
}

const HS_NOT_PUBLISHED =
	'No HTTP service at this path. Check the path and that the service is published on the same 1C publication.';

/** Header names in `headers` are lower case, as the client returns them. */
export function mapHttpError(
	status: number,
	text: string | undefined,
	headers: Record<string, string>,
	kind: RequestKind,
): OneCError {
	const parsed = parseODataError(text);
	const code = httpErrorCode(status, parsed.oneCCode, parsed.isOData, headers.location);
	const retryable =
		code === 'BUSY' ||
		code === 'RATE_LIMITED' ||
		(code === 'UNAVAILABLE' && !(status === 504 && isLongComputation(kind)));
	const oneCMessage =
		kind === 'hs' && !parsed.isOData && text ? messageOf(text) : parsed.oneCMessage;
	// A handler's own 4xx is not about OData; its body stays in oneCMessage.
	const ownStatus = status >= 400 && status < 500 && ![401, 403, 406, 429].includes(status);
	const message =
		kind !== 'hs' || !ownStatus
			? undefined
			: status === 404 && !text?.trim()
				? HS_NOT_PUBLISHED
				: `The HTTP service answered ${status}.`;
	return oneCError(code, {
		message,
		httpStatus: status,
		oneCCode: parsed.oneCCode,
		oneCMessage,
		retryable,
	});
}

const RETRYABLE_UNREACHABLE = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'ECONNRESET',
	'EPIPE',
]);
const SSRF_ERRORS = new Set(['SsrfBlockedIpError', 'SsrfBlockedHostnameError']);
const TLS_CODE = /^(CERT_|ERR_TLS_|UNABLE_TO_)|SELF_SIGNED/;

/** `err` is what n8n's request helper throws: a NodeApiError with the original error in `cause`. */
export function mapNetworkError(err: unknown, kind: RequestKind): OneCError {
	const outer = asRecord(err);
	const cause = asRecord(outer?.cause);
	const code = textOf(cause?.code) ?? textOf(outer?.code);
	const message = textOf((cause ?? outer)?.message) ?? '';
	const names = [outer?.name, cause?.name, asRecord(cause?.cause)?.name];

	if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timeout/i.test(message)) {
		return oneCError('TIMEOUT', { retryable: !isLongComputation(kind) });
	}
	if (code === 'ERR_CANCELED') return oneCError('CANCELLED');
	if (names.some((name) => typeof name === 'string' && SSRF_ERRORS.has(name))) {
		return oneCError('BLOCKED_BY_N8N');
	}
	if (code !== undefined && RETRYABLE_UNREACHABLE.has(code)) {
		return oneCError('UNREACHABLE', { retryable: true });
	}
	if (code !== undefined && TLS_CODE.test(code)) return oneCError('TLS_ERROR');
	if (code === 'ERR_RESPONSE_TOO_LARGE') return oneCError('RESPONSE_TOO_LARGE');
	return oneCError('UNREACHABLE');
}

const OPERATION_CODES = new Set<OneCErrorCode>([
	'INVALID_INPUT',
	'CONFIGURATION',
	'READ_ONLY',
	'TOOL_REFUSED',
	'INTERNAL',
]);

export function toNodeError(
	fn: { getNode(): INode },
	err: unknown,
	itemIndex: number,
	toolMode: boolean,
): NodeApiError | NodeOperationError | ExpressionError {
	// n8n's own errors (parameters, expressions, credentials) never wrap a request, so they pass unchanged.
	if (err instanceof NodeOperationError || err instanceof ExpressionError) return err;
	const known = err instanceof OneCError ? err : undefined;
	const e = known ?? oneCError('INTERNAL');
	let description: string | undefined;
	if (!toolMode && known) {
		const code = known.oneCCode === undefined ? undefined : `1C error code ${known.oneCCode}`;
		description = [code, known.oneCMessage].filter(Boolean).join(': ') || undefined;
	} else if (!toolMode) {
		description = sanitize(String(asRecord(err)?.message ?? err)) || undefined;
	}
	// A fresh cause: the helper's error holds the request options and the Authorization header.
	const cause = new OneCError(e.code, e.message);
	const node = fn.getNode();
	if (OPERATION_CODES.has(e.code)) {
		return new NodeOperationError(node, cause, { itemIndex, description });
	}
	return new NodeApiError(node, cause as unknown as JsonObject, {
		message: e.message,
		description,
		httpCode: e.httpStatus === undefined ? e.code : String(e.httpStatus),
		itemIndex,
	});
}

// Their messages tell the operator how 1C is reached, which an agent could repeat to a chat user.
const OPERATOR_CODES = new Set<OneCErrorCode>([
	'AUTH_FAILED',
	'ACCESS_TOKEN_REJECTED',
	'BLOCKED_BY_N8N',
	'TLS_ERROR',
	'NOT_PUBLISHED',
	'UNEXPECTED_HTML',
	'REDIRECT_BLOCKED',
	'UNREACHABLE',
]);

export function toToolResult(err: unknown): { error: string; message: string } {
	const e = err instanceof OneCError ? err : oneCError('INTERNAL');
	return { error: e.code, message: OPERATOR_CODES.has(e.code) ? MESSAGES.UNAVAILABLE : e.message };
}
