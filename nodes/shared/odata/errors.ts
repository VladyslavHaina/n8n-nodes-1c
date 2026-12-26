import type { INode, JsonObject } from 'n8n-workflow';
import { ExpressionError, NodeApiError, NodeOperationError } from 'n8n-workflow';
import { CONNECTOR_HEADER } from '../connector';
import type { OneCErrorCode, RequestKind } from '../types';

export const MESSAGES: Record<OneCErrorCode, string> = {
	AUTH_FAILED: '1C rejected the user name or password.',
	ACCESS_DENIED: 'The 1C user has no right to this data.',
	NOT_FOUND: 'The record was not found in 1C.',
	NOT_PUBLISHED:
		'No OData service at this address. The web server has no 1C publication with this name: check it letter by letter, capital letters count.',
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
/** The same for version 3, which can do it itself. */
const PUBLISH_OBJECTS =
	'If it exists in 1C, publish it with System > Publish Objects (needs the 1C extension), or ask your 1C partner.';
export const NOTHING_PUBLISHED =
	'The connection works, but 1C shows no objects yet. Run System > Publish Objects (needs the 1C extension), or ask your 1C partner.';
export const PASSWORD_EXPIRED =
	'The password of the 1C user has expired or must be changed. Set a new one in 1C, then in the credential.';

export class OneCError extends Error {
	code: OneCErrorCode;
	httpStatus?: number;
	oneCCode?: string;
	oneCMessage?: string;
	/** The whole answer of an HTTP service. Never shown as it is. */
	body?: string;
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
	err.body = extra.body;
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

// A tag ends before the next <, so a body full of unclosed tags is still read in linear time.
const XML_TAGS = {
	code: /<(?:[\w.-]+:)?code\b[^<>]*>([^<]*)</,
	message: /<(?:[\w.-]+:)?message\b[^<>]*>([^<]*)</,
	descr: /<(?:[\w.-]+:)?descr\b[^<>]*>([^<]*)</,
};

function xmlText(xml: string, tag: keyof typeof XML_TAGS): string | undefined {
	const text = XML_TAGS[tag].exec(xml)?.[1];
	return text?.replace(/&(lt|gt|amp|quot|apos);/g, (_entity, name: string) => XML_ENTITIES[name]);
}

/** A text of the platform that ends in a colon only repeats the request; the reason is one level deeper. */
function platformText(outer: unknown, inner: unknown): string | undefined {
	return messageOf(textOf(outer)?.trimEnd().endsWith(':') ? (inner ?? outer) : outer);
}

/** `isPlatform`: the 1C platform refused the request before OData ran, with its own `exception` body. */
export function parseODataError(text: string | undefined): {
	oneCCode?: string;
	oneCMessage?: string;
	isOData: boolean;
	isPlatform?: true;
} {
	if (!text) return { isOData: false };
	const json = asRecord(parseJson(text));
	const error = asRecord(json?.['odata.error']);
	if (error) {
		const message = asRecord(error.message)?.value ?? error.message;
		return { oneCCode: codeOf(error.code), oneCMessage: messageOf(message), isOData: true };
	}
	if (json?.['#exception'] !== undefined) {
		const exception = asRecord(json.exception);
		const oneCMessage = platformText(exception?.descr, asRecord(exception?.inner)?.descr);
		return { oneCMessage, isOData: false, isPlatform: true };
	}
	const root = /<(?:[\w.-]+:)?(error|exception)[\s/>]/.exec(text);
	if (!root) return { isOData: false };
	const xml = text.slice(root.index);
	// 1C sends this form when the request has no Accept header or no User-Agent.
	if (root[1] === 'exception') {
		const inner = xml.slice(xml.search(/<(?:[\w.-]+:)?inner[\s>]/));
		const oneCMessage = platformText(xmlText(xml, 'descr'), xmlText(inner, 'descr'));
		return { oneCMessage, isOData: false, isPlatform: true };
	}
	return {
		oneCCode: codeOf(xmlText(xml, 'code')),
		oneCMessage: messageOf(xmlText(xml, 'message')),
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

export function isHtmlPage(text: string): boolean {
	return /^\s*<(?:!doctype|html)/i.test(text);
}

// 1C speaks the language of its server, whatever that of the 1C user: here the Russian, English and Romanian texts.
const NO_RIGHT = /Нарушение прав доступа|Access violation|Încălcarea? drept/;
const DUPLICATE_KEY =
	/неуникальным значением ссылки|nonunique reference value|valoarea non-unică a referinței/;
const CANNOT_COMPARE =
	/Нельзя сравнивать поля неограниченной длины|Cannot compare fields of unbounded length|Câmpurile cu lungime nelimitată și cele de tipuri incompatibile/;
const CANNOT_SORT =
	/Недопустимое поле для упорядочивания|Field may not be ordered|Aranjarea în acest câmp este interzisă/;
/** What 1C says to Contains, Starts With or Is Empty on a field that takes a value of a list. */
const CANNOT_LIKE =
	/(?:Неверные параметры|Invalid parameters|Parametri incorecți) "(?:ПОДОБНО|LIKE)"/;
// "deadlock detected", "was deadlocked on" and "lock request time out" are the words of the database behind a 1C server.
export const LOCKED = new RegExp(
	[
		'Конфликт блокировок|Не удалось заблокировать (?:запись|таблицу)|Ошибка блокировки объекта|ожидания предоставления блокировки',
		'несоответствия версии',
		"Lock conflict|(?:Cannot|Could not|Couldn't) lock (?:the )?(?:record|table)|Object lock error|Lock timeout|time for lock access",
		'Record version mismatch|version mismatch or lack of|deadlock detected|was deadlocked on|lock request time out',
		'Conflictul? blocărilor|Conflict de blocare|Eșec la blocarea|Blocarea tabelului|Eroare de blocare obiect',
		'prezentării blocării|necompatibilitatea versiunii',
	].join('|'),
	'i',
);
/** Both are true of the refused request alone, so a change in several steps must take them out of its error. */
export const NOTHING_SAVED = 'Nothing was saved.';
export const RUN_AGAIN = 'Run it again.';
export const LOCKED_MESSAGE = `Another user or job holds this record. ${NOTHING_SAVED} ${RUN_AGAIN}`;

/** What the 1C platform says when it lets nobody in, or ends a call, before or instead of OData and HTTP services. */
const PLATFORM_REFUSALS: Array<[RegExp, OneCErrorCode, string?]> = [
	[
		/предельное количество подключений|Infobase connections limitation reached|număr de conexiuni la BD/,
		'BUSY',
	],
	[
		/^(?:При используемой лицензии допустимы только пустые пароли|If the license is already in use, only empty|Cu licența utilizată sunt admise doar parole goale)/,
		'AUTH_FAILED',
		'1C refused the sign-in: this 1C licence allows only an empty password.',
	],
	[
		/^(?:Истек срок действия пароля|Your password has expired|Password expired|Termenul de valabilitate a parolei a expirat)/,
		'AUTH_FAILED',
		PASSWORD_EXPIRED,
	],
	[
		/^(?:Начало сеанса с информационной базой запрещено|Startup of infobase session is not allowed|Lansarea sesiunii cu baza informațională este interzisă|Ошибка разделенного доступа к|(?:Database|Infobase) shared access error|Eroarea? (?:a )?accesului separat la)/,
		'UNAVAILABLE',
		'1C is closed for other users right now, for example for an update or a backup. Try again when it is open.',
	],
	[
		/сеанс (?:работы |был )?завершен администратором|session was (?:ended|closed) by the administrator|^Custom object is lost on server|^Sesiunea .*a fost (?:finalizată|încheiată) de (?:către )?administrator/i,
		'UNAVAILABLE',
		'An administrator ended the 1C session of this call. Try again shortly.',
	],
	[
		/^(?:Информационная база не обнаружена|Infobase not found|Baza informațională n-a fost găsită)/,
		'NOT_PUBLISHED',
		'1C answered, but it cannot find the base of this publication. Ask your 1C partner to correct the path of the base in the publication.',
	],
];

const ODATA_OFF_MESSAGE =
	'1C answered, but OData is off at this address. Turn on the standard OData interface in the publication and restart the web server. If it is on, check that the address ends with the name of the publication.';
const CANNOT_COMPARE_MESSAGE =
	'1C cannot compare this field that way. For a text of unlimited length use Contains or Starts With. For a field that holds several types use cast() in a raw filter.';
const CANNOT_SORT_MESSAGE =
	'1C cannot sort by this field: it is a text of unlimited length. Sort by another field.';
const CANNOT_LIKE_MESSAGE =
	'This field takes one value of a list. Use Equals with one of its values.';
const ERROR_PAGE_MESSAGE =
	'A web page with an error came back instead of data. It is from the web server in front of 1C or from 1C itself. Check the publication address and the web server.';
// 1C words a plain HTTP refusal in the body of a platform exception too; these statuses mean what they say.
const PLAIN_STATUSES = [401, 403, 404, 405];

function httpErrorCode(
	status: number,
	parsed: ReturnType<typeof parseODataError>,
	text: string,
	location: string | undefined,
	kind: RequestKind,
	method: string,
): OneCErrorCode {
	const { oneCCode, oneCMessage = '', isOData } = parsed;
	if (status >= 300 && status < 400) {
		return isCloudflareAccess(location) ? 'ACCESS_TOKEN_REJECTED' : 'REDIRECT_BLOCKED';
	}
	// An HTTP service may answer with a page of its own; elsewhere such a page is no answer of OData.
	if (kind !== 'hs' && [400, 403, 500].includes(status) && isHtmlPage(text)) {
		return 'UNEXPECTED_HTML';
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
			// 1C answers an action on a key that is not there with an empty 404.
			return isOData || (kind === 'action' && text.trim() === '') ? 'NOT_FOUND' : 'NOT_PUBLISHED';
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
			if (oneCCode !== '-1') return 'SERVER_ERROR';
			if (NO_RIGHT.test(oneCMessage)) return 'ACCESS_DENIED';
			if (DUPLICATE_KEY.test(oneCMessage)) return 'ALREADY_EXISTS';
			// A read changes nothing, so 1C could not run it; a write it refused.
			return method === 'GET' ? 'BAD_QUERY' : 'REFUSED_BY_1C';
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

const NO_WEB_SERVER =
	'This 1C has no web server, so records and registers cannot be read or changed. Publish the base on a web server inside the firm; it needs no public address. Then enter its address in 1C, in Connection to n8n.';

const HS_NOT_PUBLISHED =
	'No HTTP service at this path. Check the path and that the service is published on the same 1C publication.';

/** The node's own message where the general one of the code says too little. */
function ownMessage(
	code: OneCErrorCode,
	status: number,
	body: string,
	said: string,
	kind: RequestKind,
	isPlatform: boolean,
): string | undefined {
	if (kind === 'hs') {
		// A handler's own 4xx is not about OData; its body stays in oneCMessage.
		const ownStatus = status >= 400 && status < 500 && ![401, 403, 406, 429].includes(status);
		if (!ownStatus) return undefined;
		return status === 404 && !body.trim()
			? HS_NOT_PUBLISHED
			: `The HTTP service answered ${status}.`;
	}
	if (code === 'UNEXPECTED_HTML') return ERROR_PAGE_MESSAGE;
	if (code === 'NOT_PUBLISHED' && isPlatform) return ODATA_OFF_MESSAGE;
	if (code !== 'BAD_QUERY') return undefined;
	if (CANNOT_COMPARE.test(said)) return CANNOT_COMPARE_MESSAGE;
	if (CANNOT_LIKE.test(said)) return CANNOT_LIKE_MESSAGE;
	return CANNOT_SORT.test(said) ? CANNOT_SORT_MESSAGE : undefined;
}

/** Header names in `headers` are lower case, as the client returns them. */
export function mapHttpError(
	status: number,
	text: string | undefined,
	headers: Record<string, string>,
	kind: RequestKind,
	method: string,
): OneCError {
	const body = text ?? '';
	const parsed = parseODataError(body);
	// An HTTP service answers in the words of its handler, not in OData's. What 1C refuses before one comes in plain
	// words, and the connector hands that over for an OData request too.
	const plain = kind === 'hs' || (status === 500 && !isHtmlPage(body));
	const ownText = plain && !parsed.isOData && !parsed.isPlatform;
	const oneCMessage = ownText ? messageOf(body) : parsed.oneCMessage;
	const said = oneCMessage ?? '';
	const failed = status === 500 && (ownText || parsed.oneCCode === '-1');
	const refusal =
		parsed.isPlatform || failed ? PLATFORM_REFUSALS.find(([words]) => words.test(said)) : undefined;
	// A handler of an HTTP service may have saved something before it met the lock.
	const locked = kind !== 'hs' && status === 500 && parsed.oneCCode === '-1' && LOCKED.test(said);
	let code: OneCErrorCode;
	let message: string | undefined;
	if (refusal) {
		[, code, message] = refusal;
	} else if (parsed.isPlatform && status === 402) {
		code = 'AUTH_FAILED';
		message = PASSWORD_EXPIRED;
	} else if (parsed.isPlatform && !PLAIN_STATUSES.includes(status)) {
		// Whatever else the platform refuses with, 1C is not serving now, so a read tries again.
		code = 'UNAVAILABLE';
	} else if (locked) {
		code = 'CONFLICT';
		message = LOCKED_MESSAGE;
	} else {
		code = httpErrorCode(status, parsed, body, headers.location, kind, method);
		message = ownMessage(code, status, body, said, kind, parsed.isPlatform === true);
	}
	const retryable =
		locked ||
		code === 'BUSY' ||
		code === 'RATE_LIMITED' ||
		(code === 'UNAVAILABLE' && !(status === 504 && isLongComputation(kind)));
	return oneCError(code, {
		message,
		httpStatus: status,
		oneCCode: parsed.oneCCode,
		oneCMessage,
		body: kind === 'hs' ? body : undefined,
		retryable,
	});
}

/**
 * What the 1C Connector itself says; undefined when the answer is 1C's own. No error has an httpStatus: a write reads
 * 503 as "not known whether 1C did it", which here only TIMEOUT and UNREACHABLE mean.
 */
export function mapConnectorError(
	headers: Record<string, string>,
	text: string,
	kind: RequestKind,
): OneCError | undefined {
	const said = messageOf(asRecord(parseJson(text))?.message);
	switch (headers[CONNECTOR_HEADER]) {
		case 'answer':
			return undefined;
		case undefined:
			return oneCError('NOT_PUBLISHED', {
				message:
					'No 1C Connector answers at this address. Publish its workflow and copy its Production URL into the credential.',
			});
		case 'offline': {
			const last = said ? `last called n8n at ${said}` : 'has not called n8n yet';
			return oneCError('BUSY', {
				message: `1C is not connected: it ${last}. The request did not reach 1C. Check Connection to n8n in 1C.`,
			});
		}
		case 'busy':
		case 'full':
			return oneCError('BUSY', {
				message:
					'1C is connected but busy with other requests, so this one did not reach it. Try again later.',
				retryable: true,
			});
		case 'unanswered':
			return oneCError('TIMEOUT', {
				message: '1C took the request but did not answer in time.',
				retryable: !isLongComputation(kind),
			});
		case 'lost':
			return oneCError('TIMEOUT', {
				message: 'n8n was restarted while 1C worked on the request.',
				retryable: true,
			});
		case 'failed':
			return oneCError('UNREACHABLE', {
				message: '1C is connected but could not run the request.',
				oneCMessage: said,
			});
		case 'no-web':
			return oneCError('NOT_SUPPORTED', { message: NO_WEB_SERVER });
		case 'refused':
			return oneCError('AUTH_FAILED', { message: said });
		case 'too-large':
			return oneCError('RESPONSE_TOO_LARGE');
		case 'key':
			return oneCError('AUTH_FAILED', {
				message: 'The 1C Connector refused the connection key. Copy it again from 1C.',
			});
		case 'https':
			return oneCError('AUTH_FAILED', {
				message: `The 1C Connector accepts plain http only inside your own network. Use its https address${said ? `: ${said}` : '.'}`,
			});
		default:
			return oneCError('BAD_RESPONSE', {
				message: `The 1C Connector refused the request (${headers[CONNECTOR_HEADER]}).`,
			});
	}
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
	// axios's words for a connection that broke inside the answer.
	const cut = code === 'ERR_BAD_RESPONSE' && message === 'stream has been aborted';
	if (cut || (code !== undefined && RETRYABLE_UNREACHABLE.has(code))) {
		return oneCError('UNREACHABLE', { retryable: true });
	}
	if (code !== undefined && TLS_CODE.test(code)) return oneCError('TLS_ERROR');
	if (code === 'ERR_RESPONSE_TOO_LARGE') {
		return kind === 'hs'
			? oneCError('RESPONSE_TOO_LARGE', {
					message:
						'The 1C answer is larger than this node accepts. Ask your 1C partner to make the HTTP service return less per call, for example in pages.',
				})
			: oneCError('RESPONSE_TOO_LARGE');
	}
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
	const node = fn.getNode();
	const message =
		node.typeVersion >= 3 ? e.message.replace(PUBLISH_HINT, PUBLISH_OBJECTS) : e.message;
	let description: string | undefined;
	if (!toolMode && known) {
		const code = known.oneCCode === undefined ? undefined : `1C error code ${known.oneCCode}`;
		description = [code, known.oneCMessage].filter(Boolean).join(': ') || undefined;
	} else if (!toolMode) {
		description = sanitize(String(asRecord(err)?.message ?? err)) || undefined;
	}
	// A fresh cause: the helper's error holds the request options and the Authorization header.
	const cause = new OneCError(e.code, message);
	if (OPERATION_CODES.has(e.code)) {
		return new NodeOperationError(node, cause, { itemIndex, description });
	}
	return new NodeApiError(node, cause as unknown as JsonObject, {
		message,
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
