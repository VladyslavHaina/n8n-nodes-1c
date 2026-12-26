import { sleep } from 'n8n-workflow';
import type { ClientContext, OneCErrorCode } from './types';
import { LOCKED_DELAYS_MS, TIMEOUT_VIRTUAL_MS } from './constants';
import { cancelSignalOf, hsRequest } from './odata/client';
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

/** The actions that only read, although their data goes in the body. Every other POST is a write. */
const READING_POSTS = new Set(['events', 'print', 'query', 'report']);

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
	if (method === 'POST' && !READING_POSTS.has(action) && ctx.creds.access !== 'readWrite') {
		throw oneCError('READ_ONLY');
	}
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
	return answerJson(await extensionCall(ctx, method, action, call));
}

export function answerJson({ body }: ExtensionAnswer): Record<string, unknown> {
	const json = parseJson(utf8.decode(body));
	if (!isRow(json)) throw oneCError('BAD_RESPONSE');
	return json;
}

/** Saves records in one 1C transaction. After "conflict" with "retry" 1C took all of it back, so it is sent again. */
export async function saveBatch(
	ctx: ClientContext,
	body: Record<string, unknown>,
	attempt = 0,
): Promise<Record<string, unknown>> {
	return await extensionRequest(ctx, 'POST', 'batch', { body }).catch(async (error: unknown) => {
		const locked = error instanceof OneCError && error.code === 'CONFLICT' && error.retryable;
		if (!locked || attempt === LOCKED_DELAYS_MS.length) throw error;
		// Two runs that met must not come back at the same moment. After a cancel the next call says CANCELLED.
		const pause = LOCKED_DELAYS_MS[attempt] * (1 + Math.random());
		await sleep(pause, cancelSignalOf(ctx)).catch(() => undefined);
		return await saveBatch(ctx, body, attempt + 1);
	});
}

const REMEMBER_MS = 10 * 60_000;
/** What info said; without a version 1C has no extension that this user may use. */
interface Installed {
	version?: string;
	safeMode?: boolean;
}
const installed = new Map<string, Installed & { until: number }>();
// 1C that does not answer now says nothing about the extension.
const NOT_NOW = new Set<OneCErrorCode>([
	'BUSY',
	'RATE_LIMITED',
	'UNAVAILABLE',
	'TIMEOUT',
	'UNREACHABLE',
	'CANCELLED',
]);
// Nor does a wrong password or key, or a connector whose workflow is not published.
const SAYS_NOTHING = new Set<OneCErrorCode>([...NOT_NOW, 'AUTH_FAILED', 'NOT_PUBLISHED']);

function known(ctx: ClientContext): Installed | undefined {
	const kept = installed.get(ctx.creds.cacheKey);
	return kept !== undefined && kept.until > Date.now() ? kept : undefined;
}

async function askInfo(ctx: ClientContext): Promise<Installed> {
	const remember = (found: Installed) => {
		installed.set(ctx.creds.cacheKey, { ...found, until: Date.now() + REMEMBER_MS });
		return found;
	};
	const info = await extensionRequest(ctx, 'GET', 'info').catch((error: unknown) => {
		if (error instanceof OneCError && !SAYS_NOTHING.has(error.code)) remember({});
		throw error;
	});
	return remember({ version: String(info.version), safeMode: info.safeMode !== false });
}

/**
 * The version of the extension when its batch action can do all that a write over OData does, else undefined. In Safe
 * mode it cannot: 1C then blocks the raised rights that posting code often needs.
 */
export async function batchVersion(ctx: ClientContext): Promise<string | undefined> {
	const info =
		known(ctx) ??
		(await askInfo(ctx).catch((error: unknown) => {
			if (error instanceof OneCError) return undefined;
			throw error;
		}));
	return info?.safeMode === false ? info.version : undefined;
}

/** Whether 1C said just now that Safe mode of the extension is on, which is why it cannot save and post in one step. */
export const inSafeMode = (ctx: ClientContext) => known(ctx)?.safeMode === true;

/** True when 1C let this call not even into the extension: it is gone, or the user has lost its role. */
export function extensionLost(ctx: ClientContext, error: unknown): boolean {
	const lost =
		error instanceof OneCError && (error.code === 'CONFIGURATION' || error.message === NO_ROLE);
	if (lost) installed.delete(ctx.creds.cacheKey);
	return lost;
}

/**
 * Refuses when 1C has no extension, or an older one than `version`. The answer of info is kept 10 minutes; a refusal asks
 * again, because somebody may just have updated the extension.
 */
export async function requireExtension(ctx: ClientContext, version: string): Promise<void> {
	const older = ({ version: has = '' }: Installed) =>
		has.localeCompare(version, 'en', { numeric: true }) < 0;
	const kept = known(ctx);
	if (kept && !older(kept)) return;
	const info = await askInfo(ctx);
	if (older(info)) {
		// What to install is not for an AI agent.
		if (ctx.toolMode) throw oneCError('CONFIGURATION');
		throw oneCError('CONFIGURATION', {
			message: `This needs version ${version} of the 1C extension, and 1C has ${info.version}. Update it: ${EXTENSION_DOCS}`,
		});
	}
}

const JOB_PAUSES_MS = [2000, 3000, 5000];
const JOB_LIMIT_MS = 60 * 60_000;
/** How many questions about a job may get no answer one after another. */
const JOB_MISSES = 5;
/** Each try to stop a job may reach another process of the web server. */
const STOP_TRIES = 10;

const isGone = (error: unknown) => error instanceof OneCError && error.code === 'NOT_FOUND';

/**
 * Runs a report as a job of 1C and asks for its result, up to one hour; a cancelled run cancels the job. In tool mode one
 * direct call. An extension before 1.2.0 ignores wait and answers when the report is ready.
 */
export async function reportCall(
	ctx: ClientContext,
	body: Record<string, unknown>,
): Promise<ExtensionAnswer> {
	const direct = async () => await extensionCall(ctx, 'POST', 'report', { body });
	if (ctx.toolMode) return await direct();
	const until = Date.now() + JOB_LIMIT_MS;
	let answer = await extensionCall(ctx, 'POST', 'report', { body, query: [['wait', '1']] });
	if (answer.status !== 202) return answer;
	const query: Array<[string, string]> = [['job', String(answerJson(answer).job)]];
	const signal = cancelSignalOf(ctx);
	const wait = async (): Promise<ExtensionAnswer> => {
		for (let asked = 0, misses = 0; answer.status === 202; asked++) {
			if (Date.now() > until) {
				throw oneCError('TIMEOUT', {
					message: 'The report was not ready after one hour, so it was stopped. Choose less data.',
				});
			}
			const pause = JOB_PAUSES_MS[Math.min(asked, JOB_PAUSES_MS.length - 1)];
			// After a cancel the next call says CANCELLED.
			await sleep(pause, signal).catch(() => undefined);
			const next = await extensionCall(ctx, 'GET', 'result', { query }).catch((error: unknown) => {
				// 1C keeps the result, so a lost answer can be asked for again.
				const lost = error instanceof OneCError && NOT_NOW.has(error.code);
				if (!lost || signal?.aborted || ++misses > JOB_MISSES) throw error;
				return undefined;
			});
			if (next === undefined) continue;
			answer = next;
			misses = 0;
		}
		return answer;
	};
	const stop = async () => {
		// The signal of a cancelled run would stop this call too.
		const fn = Object.create(ctx.fn, {
			getExecutionCancelSignal: { value: () => undefined },
		}) as ClientContext['fn'];
		const cancel: ExtensionCall = { query: [...query, ['cancel', '1']] };
		for (let tries = 0, gone = true; gone && tries < STOP_TRIES; tries++) {
			gone = await extensionCall({ ...ctx, fn }, 'GET', 'result', cancel).then(() => false, isGone);
		}
	};
	return await wait().catch(async (error: unknown) => {
		// In a file base only the web server process that started the job knows it, and 1C forgets every job when it is
		// restarted. A second job would be lost in the same way.
		if (isGone(error)) {
			await stop();
			return await direct();
		}
		if (error instanceof OneCError && NOT_NOW.has(error.code)) await stop();
		throw error;
	});
}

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
			retryable: locked || own.retry === true,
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
