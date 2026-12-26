import type { IDataObject, IHttpRequestMethods, IHttpRequestOptions } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';
import {
	BUSY_FIRST_DELAY_MS,
	LOCKED_DELAYS_MS,
	HS_MAX_RESPONSE_BYTES,
	MAX_BYTES_DATA,
	MAX_BYTES_METADATA,
	MAX_BYTES_TOOL,
	MAX_PARALLEL_PER_CREDENTIAL,
	RETRY_AFTER_MAX_MS,
	RETRY_DELAYS_MS,
	RETRY_MAX_ATTEMPTS,
	TIMEOUT_DATA_MS,
	TIMEOUT_METADATA_MS,
	TIMEOUT_TOOL_MS,
	TIMEOUT_VIRTUAL_MS,
	TOOL_RETRY_MAX_ATTEMPTS,
} from '../constants';
import { throughConnector } from '../connector';
import type { ClientContext, ODataRequest, ODataResponse, RequestKind } from '../types';
import {
	isHtmlPage,
	mapConnectorError,
	mapHttpError,
	mapNetworkError,
	MESSAGES,
	OneCError,
	oneCError,
	parseJson,
} from './errors';

const TIMEOUT_MS: Record<RequestKind, number> = {
	data: TIMEOUT_DATA_MS,
	virtualTable: TIMEOUT_VIRTUAL_MS,
	metadata: TIMEOUT_METADATA_MS,
	action: TIMEOUT_DATA_MS,
	hs: TIMEOUT_DATA_MS,
};

const MAX_BYTES: Record<RequestKind, number> = {
	data: MAX_BYTES_DATA,
	virtualTable: MAX_BYTES_DATA,
	metadata: MAX_BYTES_METADATA,
	action: MAX_BYTES_DATA,
	hs: HS_MAX_RESPONSE_BYTES,
};

// 1C runs these actions on GET too, so only POST may reach them (I5).
const ACTION_SEGMENTS = new Set(['post', 'unpost', 'start', 'executetask']);

const HS_METHODS: IHttpRequestMethods[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const HTML_AFTER_WRITE =
	'1C answered with a web page instead of data, so it is not known whether the change was saved. Check the record in 1C before you try again.';

// IIS request filtering answers a longer query string with its plain 404 page (404.15).
const IIS_MAX_QUERY_STRING = 2048;

const QUERY_TOO_LONG =
	'The query is longer than IIS accepts by default (maxQueryString, 2048 bytes), so the 1C web server answered 404. Use fewer search words or fields, or raise maxQueryString in the IIS request filtering.';

const TOOL_QUERY_TOO_LONG = 'The search is too long. Search again with fewer words.';

// TextDecoder strips a UTF-8 BOM; 1C sends UTF-8 whatever its charset header says.
const utf8 = new TextDecoder('utf-8');

interface RawResponse {
	status: number;
	body: Buffer;
	headers: Record<string, string>;
}

interface SendOptions {
	timeout?: number;
	/** 1C refuses a call for want of a free session before any code of it runs, so even a write may be repeated then. */
	repeatBusy?: boolean;
	once?: boolean;
}

type Attempt = { response: RawResponse } | { error: OneCError; retryAfterMs?: number };

interface Slots {
	active: number;
	waiting: Array<() => void>;
}

const slotsByCredential = new Map<string, Slots>();

const written = new WeakSet<ClientContext>();

export function cancelSignalOf({ fn }: ClientContext): AbortSignal | undefined {
	return 'getExecutionCancelSignal' in fn ? fn.getExecutionCancelSignal() : undefined;
}

/** Whether anything but a GET was sent with this context, so that its work must not simply run again. */
export function mayHaveWritten(ctx: ClientContext): boolean {
	return written.has(ctx);
}

async function acquire(
	key: string,
	signal: AbortSignal | undefined,
	deadline: AbortSignal | undefined,
): Promise<void> {
	let slots = slotsByCredential.get(key);
	if (!slots) {
		slots = { active: 0, waiting: [] };
		slotsByCredential.set(key, slots);
	}
	if (slots.active < MAX_PARALLEL_PER_CREDENTIAL) {
		slots.active++;
		return;
	}
	const waiting = slots.waiting;
	await new Promise<void>((resolve, reject) => {
		const stop = () => {
			signal?.removeEventListener('abort', onAbort);
			deadline?.removeEventListener('abort', onDeadline);
		};
		const leave = (error: OneCError) => {
			stop();
			const index = waiting.indexOf(grant);
			if (index >= 0) waiting.splice(index, 1);
			reject(error);
		};
		const onAbort = () => leave(oneCError('CANCELLED'));
		// An AI agent gets BUSY instead of waiting behind every other call for a free slot.
		const onDeadline = () => leave(oneCError('BUSY'));
		const grant = () => {
			stop();
			resolve();
		};
		waiting.push(grant);
		signal?.addEventListener('abort', onAbort, { once: true });
		deadline?.addEventListener('abort', onDeadline, { once: true });
	});
}

// A freed slot passes straight to the first waiter, so `active` counts only requests in flight.
function release(key: string): void {
	const slots = slotsByCredential.get(key);
	if (!slots) return;
	const next = slots.waiting.shift();
	if (next) {
		next();
		return;
	}
	slots.active--;
	if (slots.active === 0) slotsByCredential.delete(key);
}

function queryString(pairs: Array<[string, string]>): string {
	if (pairs.length === 0) return '';
	return '?' + pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
}

function plainHeaders(raw: unknown): Record<string, string> {
	const headers: Record<string, string> = {};
	if (typeof raw !== 'object' || raw === null) return headers;
	for (const [name, value] of Object.entries(raw)) {
		const key = name.toLowerCase();
		// The 1C session cookie must never reach an output (I10).
		if (value === undefined || value === null || key === 'set-cookie') continue;
		headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
	}
	return headers;
}

function toRawResponse(raw: unknown): RawResponse {
	const response = (raw ?? {}) as { body?: unknown; headers?: unknown; statusCode?: unknown };
	return {
		status: typeof response.statusCode === 'number' ? response.statusCode : 0,
		body: Buffer.isBuffer(response.body) ? response.body : Buffer.alloc(0),
		headers: plainHeaders(response.headers),
	};
}

export function retryAfterMs(value: string | undefined): number | undefined {
	if (value === undefined || !/^\s*\d+\s*$/.test(value)) return undefined;
	return Math.min(Number(value) * 1000, RETRY_AFTER_MAX_MS);
}

async function attemptOnce(
	ctx: ClientContext,
	options: IHttpRequestOptions,
	kind: RequestKind,
	signal: AbortSignal | undefined,
	deadline: AbortSignal | undefined,
): Promise<Attempt> {
	if (signal?.aborted) return { error: oneCError('CANCELLED') };
	const key = ctx.creds.cacheKey;
	await acquire(key, signal, deadline);
	// n8n's helper replaces options.abortSignal with this.getExecutionCancelSignal().
	const self = deadline
		? Object.create(ctx.fn, { getExecutionCancelSignal: { value: () => options.abortSignal } })
		: ctx.fn;
	let raw: unknown;
	try {
		const request = async (one: IHttpRequestOptions): Promise<unknown> =>
			await ctx.fn.helpers.httpRequestWithAuthentication.call(self, 'oneCODataApi', one);
		raw = await (ctx.creds.connectorKey === undefined
			? request(options)
			: throughConnector(request, options));
	} catch (error) {
		const timedOut = deadline?.aborted && !signal?.aborted;
		return { error: timedOut ? oneCError('TIMEOUT') : mapNetworkError(error, kind) };
	} finally {
		release(key);
	}
	const response = toRawResponse(raw);
	if (ctx.creds.connectorKey !== undefined) {
		const said = utf8.decode(response.body.subarray(0, 2000));
		const error = mapConnectorError(response.headers, said, kind);
		// How 1C is connected is for the person who set it up: an AI agent gets only the kind of the error.
		if (error && ctx.toolMode) error.message = MESSAGES[error.code];
		if (error) return { error };
	}
	if (response.status >= 200 && response.status < 300) return { response };
	const text = utf8.decode(response.body);
	return {
		error: mapHttpError(response.status, text, response.headers, kind, options.method ?? 'GET'),
		retryAfterMs: retryAfterMs(response.headers['retry-after']),
	};
}

async function send(
	ctx: ClientContext,
	method: IHttpRequestMethods,
	url: string,
	kind: RequestKind,
	headers: IDataObject,
	body: unknown,
	{ timeout = TIMEOUT_MS[kind], repeatBusy = false, once = false }: SendOptions = {},
): Promise<RawResponse> {
	const signal = cancelSignalOf(ctx);
	const toolCaps = ctx.toolMode && kind !== 'metadata';
	const options: IHttpRequestOptions = {
		method,
		url,
		headers,
		json: false,
		encoding: 'arraybuffer',
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		disableFollowRedirect: true,
		timeout: toolCaps ? TIMEOUT_TOOL_MS : timeout,
		maxResponseBodyBytes: toolCaps ? MAX_BYTES_TOOL : MAX_BYTES[kind],
	};
	if (body !== undefined && method !== 'GET') {
		const file = Buffer.isBuffer(body);
		options.body = file ? body : Buffer.from(JSON.stringify(body), 'utf8');
		headers['Content-Type'] = file ? 'application/octet-stream' : 'application/json; charset=utf-8';
	}
	// axios's timeout limits each wait for the next bytes, so a tool needs a deadline for the whole request.
	const deadline = toolCaps ? AbortSignal.timeout(TIMEOUT_TOOL_MS) : undefined;
	const abortSignal =
		signal && deadline ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
	if (abortSignal) options.abortSignal = abortSignal;

	// Only OData reads are repeated (I11), and writes that 1C took back because of a lock or a deadlock; an HTTP
	// service may change data even on GET.
	const attempts = ctx.toolMode ? TOOL_RETRY_MAX_ATTEMPTS : RETRY_MAX_ATTEMPTS;
	const repeats = method === 'GET' && kind !== 'hs';
	if (method !== 'GET') written.add(ctx);
	for (let attempt = 1; ; attempt++) {
		const result = await attemptOnce(ctx, options, kind, signal, deadline);
		if ('response' in result) return result.response;
		// 1C frees its only session within about 0.1 s, so a busy 1C gets one early repeat more.
		const busy = result.error.code === 'BUSY' && (repeats || repeatBusy);
		const locked = result.error.code === 'CONFLICT' && !once && kind !== 'hs';
		const delays = busy
			? [BUSY_FIRST_DELAY_MS, ...RETRY_DELAYS_MS]
			: locked
				? LOCKED_DELAYS_MS
				: RETRY_DELAYS_MS;
		const maxAttempts = locked ? delays.length + 1 : busy ? attempts + 1 : repeats ? attempts : 1;
		if (!result.error.retryable || attempt >= maxAttempts) throw result.error;
		// Two requests that 1C refused at the same moment must not come back at the same moment.
		const delay =
			result.retryAfterMs ?? delays[Math.min(attempt, delays.length) - 1] * (1 + Math.random());
		// An abort ends the wait early: a cancel then gives CANCELLED, a passed deadline 1C's last error.
		await sleep(delay, abortSignal).catch(() => undefined);
		if (deadline?.aborted && !signal?.aborted) throw result.error;
	}
}

export async function odataRequest(ctx: ClientContext, req: ODataRequest): Promise<ODataResponse> {
	const lastSegment = req.path.split('/').filter(Boolean).pop() ?? '';
	const name = decodeURIComponent(lastSegment).split('(')[0].toLowerCase();
	if (ACTION_SEGMENTS.has(name) && req.method !== 'POST') {
		throw oneCError('INTERNAL', { message: 'A 1C action can only be called with POST.' });
	}
	if (req.method !== 'GET' && ctx.creds.access !== 'readWrite') throw oneCError('READ_ONLY');

	const metadata = req.kind === 'metadata';
	const query: Array<[string, string]> = [...(req.query ?? [])];
	if (!metadata) query.push(['$format', 'json']);
	const headers: IDataObject = { Accept: metadata ? 'application/xml' : 'application/json' };
	if (req.ifMatch !== undefined) headers['If-Match'] = req.ifMatch;
	const qs = queryString(query);
	const url = ctx.creds.odataRoot + req.path + qs;
	const res = await send(ctx, req.method, url, req.kind, headers, req.body, {
		once: req.once,
	}).catch((error: unknown) => {
		if (!(error instanceof OneCError)) throw error;
		// IIS counts the query as sent, and axios sends it as WHATWG URL writes it: each ' as %27.
		const tooLong = new URL(url).search.length - 1 > IIS_MAX_QUERY_STRING;
		const iis = error.code === 'NOT_PUBLISHED' && tooLong;
		// Apache says 414 itself; the model only needs to know what to do.
		if (iis || (error.httpStatus === 414 && ctx.toolMode)) {
			throw oneCError('REQUEST_TOO_LARGE', {
				message: ctx.toolMode ? TOOL_QUERY_TOO_LONG : QUERY_TOO_LONG,
				httpStatus: error.httpStatus,
			});
		}
		throw error;
	});

	const text = utf8.decode(res.body);
	if (isHtmlPage(text)) {
		throw oneCError('UNEXPECTED_HTML', req.method === 'GET' ? {} : { message: HTML_AFTER_WRITE });
	}
	const isJson =
		(res.headers['content-type'] ?? '').toLowerCase().includes('json') || /^\s*[{[]/.test(text);
	if (!isJson || text.trim() === '') return { status: res.status, text, headers: res.headers };
	const json = parseJson(text);
	if (json === undefined) throw oneCError('BAD_RESPONSE');
	return { status: res.status, json, headers: res.headers };
}

export async function hsRequest(
	ctx: ClientContext,
	req: {
		method: string;
		path: string;
		query?: Array<[string, string]>;
		body?: unknown;
	} & SendOptions,
): Promise<{ status: number; body: Buffer; headers: Record<string, string> }> {
	const method = HS_METHODS.find((allowed) => allowed === req.method);
	if (method === undefined) {
		throw oneCError('INTERNAL', { message: 'This HTTP method is not supported.' });
	}
	const url = ctx.creds.hsRoot + req.path + queryString(req.query ?? []);
	return await send(ctx, method, url, 'hs', {}, req.body, req);
}
