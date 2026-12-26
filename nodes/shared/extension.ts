import { sleep } from 'n8n-workflow';
import type { ClientContext, OneCErrorCode } from './types';
import { TIMEOUT_VIRTUAL_MS } from './constants';
import { hsRequest } from './odata/client';
import { isRow, LOCKED, LOCKED_MESSAGE, OneCError, oneCError, parseJson } from './odata/errors';
import { isPrivate } from './toolMode';

/** The address of our 1C extension under /hs/ of the publication. The extension's source is in extension/. */
const ROOT = 'n8n-polidataverse/v1/';

export const EXTENSION_DOCS = 'https://github.com/VladyslavHaina/n8n-nodes-1c#the-1c-extension';

const NOT_INSTALLED = `This needs the Polidataverse extension in 1C, and 1C did not answer at its address. Install the extension, switch it on in the list of extensions, and let the publication serve extension services: ${EXTENSION_DOCS}`;
const NO_ROLE =
	'The 1C user may not use the extension. Give the user the role "Access to the n8n service" (n8n_Доступ). A user with full rights needs it too.';

// The error codes of the extension; its own messages are in English and say what to change.
const CODES: Record<string, OneCErrorCode> = {
	bad_request: 'INVALID_VALUE',
	bad_value: 'INVALID_VALUE',
	bad_query: 'BAD_QUERY',
	name_not_found: 'NAME_NOT_FOUND',
	not_found: 'NOT_FOUND',
	access_denied: 'ACCESS_DENIED',
	conflict: 'CONFLICT',
	refused: 'REFUSED_BY_1C',
	not_supported_here: 'NOT_SUPPORTED',
	unknown_action: 'NOT_SUPPORTED',
};

interface ExtensionCall {
	query?: Array<[string, string]>;
	/** Sent as JSON, or as it is when it is a file. */
	body?: Record<string, unknown> | Buffer;
}

export interface ExtensionAnswer {
	status: number;
	body: Buffer;
	headers: Record<string, string>;
}

const utf8 = new TextDecoder('utf-8');

/** Calls the extension and returns its answer, a file or JSON. */
export async function extensionCall(
	ctx: ClientContext,
	method: 'GET' | 'POST',
	action: string,
	call: ExtensionCall = {},
): Promise<ExtensionAnswer> {
	try {
		// A report or a big query answers only when it is ready.
		const timeout = TIMEOUT_VIRTUAL_MS;
		return await hsRequest(ctx, {
			method,
			path: ROOT + action,
			timeout,
			repeatBusy: true,
			...call,
		});
	} catch (error) {
		throw error instanceof OneCError ? explain(error, ctx.toolMode) : error;
	}
}

export async function extensionRequest(
	ctx: ClientContext,
	method: 'GET' | 'POST',
	action: string,
	call: ExtensionCall = {},
): Promise<Record<string, unknown>> {
	const { body } = await extensionCall(ctx, method, action, call);
	const json = parseJson(utf8.decode(body));
	if (!isRow(json)) throw oneCError('BAD_RESPONSE');
	return json;
}

// The pauses before a call that met the lock of another user is sent again.
const LOCKED_DELAYS_MS = [300, 1000, 2000];

/** Saves records in one 1C transaction. After "conflict" with "retry" 1C took all of it back, so it is sent again. */
export async function saveBatch(
	ctx: ClientContext,
	body: Record<string, unknown>,
	attempt = 0,
): Promise<Record<string, unknown>> {
	return await extensionRequest(ctx, 'POST', 'batch', { body }).catch(async (error: unknown) => {
		const locked = error instanceof OneCError && error.code === 'CONFLICT' && error.retryable;
		if (!locked || attempt === LOCKED_DELAYS_MS.length) throw error;
		const signal =
			'getExecutionCancelSignal' in ctx.fn ? ctx.fn.getExecutionCancelSignal() : undefined;
		// Two runs that met must not come back at the same moment. After a cancel the next call says CANCELLED.
		await sleep(LOCKED_DELAYS_MS[attempt] * (1 + Math.random()), signal).catch(() => undefined);
		return await saveBatch(ctx, body, attempt + 1);
	});
}

const REMEMBER_MS = 10 * 60_000;
const batchVersions = new Map<string, { version?: string; until: number }>();
// 1C that does not answer now says nothing about the extension.
const NOT_NOW = new Set<OneCErrorCode>([
	'BUSY',
	'RATE_LIMITED',
	'UNAVAILABLE',
	'TIMEOUT',
	'UNREACHABLE',
	'CANCELLED',
]);

/**
 * The version of the extension when its batch action can do all that a write over OData does, else undefined. In Safe
 * mode it cannot: 1C then blocks the raised rights that posting code often needs.
 */
export async function batchVersion(ctx: ClientContext): Promise<string | undefined> {
	const key = ctx.creds.cacheKey;
	const known = batchVersions.get(key);
	if (known !== undefined && known.until > Date.now()) return known.version;
	const info = await extensionRequest(ctx, 'GET', 'info').catch(
		(error: unknown): Record<string, unknown> | undefined => {
			if (error instanceof OneCError) return NOT_NOW.has(error.code) ? undefined : {};
			throw error;
		},
	);
	if (info === undefined) return undefined;
	const version = info.safeMode === false ? String(info.version) : undefined;
	batchVersions.set(key, { version, until: Date.now() + REMEMBER_MS });
	return version;
}

/** True when 1C let this call not even into the extension: it is gone, or the user has lost its role. */
export function extensionLost(ctx: ClientContext, error: unknown): boolean {
	const lost =
		error instanceof OneCError && (error.code === 'CONFIGURATION' || error.message === NO_ROLE);
	if (lost) batchVersions.delete(ctx.creds.cacheKey);
	return lost;
}

/**
 * Refuses when 1C has no extension, an older one than `version`, or one in Safe mode where `safeModeOff`. The answer of
 * info is kept 10 minutes.
 */
export const requireExtension: (
	ctx: ClientContext,
	version: string,
	safeModeOff?: boolean,
) => Promise<void> = async () => {
	throw new Error('Not built yet');
};

/**
 * Runs a report as a job of 1C and asks for its result, up to one hour; a cancelled run cancels the job. In tool mode one
 * direct call.
 */
export const reportCall: (
	ctx: ClientContext,
	body: Record<string, unknown>,
) => Promise<ExtensionAnswer> = async () => {
	throw new Error('Not built yet');
};

function explain(error: OneCError, toolMode: boolean): OneCError {
	const parsed = parseJson(error.body ?? '');
	const own = isRow(parsed) && isRow(parsed.error) ? parsed.error : undefined;
	if (own !== undefined && typeof own.message === 'string') {
		const messages = Array.isArray(own.messages) ? own.messages.filter(Boolean).join(' ') : '';
		const code = CODES[String(own.code)] ?? 'SERVER_ERROR';
		// 1C's own words can hold names, paths and links, so an AI agent gets only the kind of the error.
		if (toolMode) return oneCError(code, { httpStatus: error.httpStatus });
		// Version 1.0.0 of the extension does not tell a lock from a refusal.
		const locked = code === 'REFUSED_BY_1C' && LOCKED.test(messages);
		return oneCError(locked ? 'CONFLICT' : code, {
			message: locked ? LOCKED_MESSAGE : own.message,
			httpStatus: error.httpStatus,
			retryable: own.retry === true,
			oneCMessage: [messages, `Request ${String(own.requestId)} in 1C's event log.`]
				.filter(Boolean)
				.join(' '),
		});
	}
	// The general advice fits: fewer fields, a filter or a lower limit.
	if (error.code === 'RESPONSE_TOO_LARGE') return oneCError('RESPONSE_TOO_LARGE');
	if (toolMode && error.httpStatus === 404) return oneCError('NOT_PUBLISHED');
	if (toolMode && error.httpStatus === 403) return oneCError('ACCESS_DENIED');
	if (error.httpStatus === 404) return oneCError('CONFIGURATION', { message: NOT_INSTALLED });
	if (error.httpStatus === 403) {
		return oneCError('ACCESS_DENIED', { message: NO_ROLE, httpStatus: 403 });
	}
	return error;
}

/**
 * Rows of a query or a report: the extension sends column names once and each row as a list. For an AI agent a
 * column that looks like personal data or cost is refused, as a chosen field of that name is.
 */
export function rowsOf(
	answer: Record<string, unknown>,
	toolMode: boolean,
): Array<Record<string, unknown>> {
	const { columns, rows } = answer;
	if (!Array.isArray(columns) || !Array.isArray(rows)) throw oneCError('BAD_RESPONSE');
	const refused = toolMode ? columns.find((name) => isPrivate(String(name))) : undefined;
	if (refused !== undefined) {
		throw oneCError('TOOL_REFUSED', {
			message: `The result has the column ${String(refused)}, which looks like personal data or cost. An AI agent may not get it: leave it out of the query or the report.`,
		});
	}
	return rows.map((row: unknown) => {
		if (!Array.isArray(row)) throw oneCError('BAD_RESPONSE');
		return Object.fromEntries(
			columns.map((name, i): [string, unknown] => {
				const value: unknown = row[i];
				// A table inside a row, such as the goods of an order.
				return [String(name), isRow(value) ? rowsOf(value, toolMode) : value];
			}),
		);
	});
}
