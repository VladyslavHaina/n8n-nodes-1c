// Strict mock of a 1C:Enterprise 8.3 web publication (design section 12): the standard OData interface of
// `/trade` and the empty `/empty`, test HTTP services under `/trade/hs/`, and a `/sink` for end-to-end runs.
// It is the independent oracle for our builders, so it imports nothing from nodes/ or credentials/.

// Nothing from nodes/ brings in the Node types here, so a config outside the repo root still finds them.
/// <reference types="node" />

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { edmx, escapeXml } from './odata-edmx.cjs';
import type { CompiledFilter } from './odata-filter.cjs';
import {
	compileFilter,
	FilterError,
	isGuid,
	isValidDateTime,
	parseLiteral,
} from './odata-filter.cjs';
import type {
	MockFunction,
	MockModel,
	MockProperty,
	MockRegister,
	MockSet,
	MockType,
	Row,
} from './odata-model.cjs';
import {
	completeRow,
	EMPTY_DATE,
	EMPTY_GUID,
	EMPTY_MODEL,
	IDS,
	MODEL,
	rowTypeOf,
	seedData,
} from './odata-model.cjs';

export { IDS };

export const TRADE_BASE = '/trade';
export const EMPTY_BASE = '/empty';

export interface MockUser {
	user: string;
	password: string;
	readOnly: boolean;
}

export const MOCK_USERS: readonly MockUser[] = [
	{ user: 'n8n', password: 'secret', readOnly: false },
	{ user: 'Интеграция', password: 'пароль', readOnly: false },
	{ user: 'reader', password: 'secret', readOnly: true },
];

export type ConditionStyle = 'query' | 'path' | 'pathDoubled' | 'any';

export interface MockSettings {
	/** The only form of virtual-table parameters accepted (default 'query'); 'any' accepts all three. */
	conditionStyle?: ConditionStyle;
	/** Virtual tables take their parameters but apply none of them, Period and Dimensions included, as a 1C base does that ignores the form they come in. */
	ignoreParameters?: boolean;
	/** 'ignore' (default, as live 1C did) or 'enforce' (412 on a stale If-Match, as the documentation says). */
	ifMatch?: 'ignore' | 'enforce';
	/** Answers the next `times` (default 1) requests with this status, body (text, or JSON for objects) and headers. */
	failNext?: {
		status: number;
		body?: unknown;
		times?: number;
		headers?: Record<string, string>;
	} | null;
	slowMs?: number;
	/** Sends each answer one byte every dripMs ms after its headers, as a slow proxy can; $metadata comes at once. */
	dripMs?: number;
	/** Requests in flight beyond this number are refused as the Training version refuses a second session. */
	poolSize?: number;
	/** 302 for every request to the same path and query on the origin `to`. */
	redirect?: { to: string } | null;
	/** 302 to a Cloudflare Access login page for every request. */
	cfAccessRedirect?: boolean;
	/** 200 with an HTML page for every request. */
	htmlOk?: boolean;
	/** A raw query string longer than this many bytes gets a plain HTML 404, as from IIS request filtering (404.15). */
	maxQueryString?: number;
	/** Writes (POST, PATCH, actions) are applied, then the socket is destroyed before the answer. */
	commitThenDrop?: boolean;
	/** POST stores a new object under a Ref_Key of its own and ignores the one in the body. */
	ownRefKey?: boolean;
	/** Refuses X____Presentation, as an older 1C that does not know it. */
	noNames?: boolean;
	/** Every answer body is padded to at least this many bytes ($metadata with filler types, others with spaces). */
	oversizeBytes?: number;
	/** JSON answers start with a UTF-8 BOM. */
	bomJson?: boolean;
	/** Declares this charset in Content-Type while the body stays UTF-8. */
	charsetHeader?: string;
	/** Adds `"__proto__": {"polluted": true}` to every JSON object. */
	pollutionKeys?: boolean;
}

export interface MockODataOptions extends MockSettings {
	/** Serve HTTPS with this key and certificate. */
	https?: { key: string | Buffer; cert: string | Buffer };
	/** Default 127.0.0.1. */
	host?: string;
	/** Default 0 (a random free port). */
	port?: number;
}

export interface RequestLog {
	method: string;
	/** Path and query as received, still percent-encoded. */
	url: string;
	/** Decoded path. */
	path: string;
	/** Decoded query string without '?' (a '+' stays '+'). */
	query: string;
	/** Decoded query parameters in the order received. */
	params: Array<[string, string]>;
	/** Request headers with lower-case names, without Authorization. */
	headers: Record<string, string>;
	hasAuth: boolean;
	body: string;
	/** The answer status; 0 while pending or when the socket was dropped. */
	status: number;
}

export interface MockState {
	/** Stored rows by entity set: objects, `_RecordType` sets and independent registers. */
	rows: Map<string, Row[]>;
	/** JSON bodies POSTed to /sink (or /sink/...), with the path they came to. */
	sink: Array<{ path: string; body: unknown }>;
	inFlight: number;
	maxInFlight: number;
	settings: MockSettings;
}

export interface MockOData {
	/** The origin, such as http://127.0.0.1:41234; publications are `${url}/trade` and `${url}/empty`. */
	url: string;
	close(): Promise<void>;
	log: RequestLog[];
	state: MockState;
	/** Merges settings; `null` clears failNext and redirect. */
	set(settings: MockSettings): void;
	/** Stores a row without a request: empty values filled, Ref_Key, DataVersion, Code or Number assigned. */
	addRow(set: string, fields?: Row): Row;
}

const MAX_OR = 10;
const IIS_SEGMENT_MAX = 260;
const DESCRIPTION_MAX = 100;
const BIG_BYTES = 33 * 1024 * 1024;
const JSON_TYPE = 'application/json;odata=minimalmetadata;charset=utf-8';
const XML_TYPE = 'application/xml;charset=utf-8';
const TEXT_TYPE = 'text/plain;charset=utf-8';
const HTML_TYPE = 'text/html;charset=utf-8';
// The 1C platform's own answers: JSON and plain text start with a byte order mark.
const BOM = '\uFEFF';
const PLATFORM_JSON_TYPE = 'application/json; charset=utf-8';
const PLATFORM_TEXT_TYPE = 'text/plain; charset=UTF-8';
const SESSION_LIMIT = {
	'#exception': '{http://v8.1c.ru/8.1/data/core}Exception',
	exception: {
		clsid: 'a01f465c-ed70-442e-ada5-847668d7a41c',
		descr:
			'Достигнуто ограничение учебной версии\nДостигнуто предельное количество подключений к ИБ',
	},
};
const NO_RIGHT = 'Нарушение прав доступа!';
const NO_SERVICE_RIGHT = 'Недостаточно прав для использования ресурса с данным HTTP методом';
const METHOD_NOT_ALLOWED = 'Использованный HTTP метод запрещен в данном контексте';
const SETUP_FAILURE =
	'{ОбщийМодуль.НастройкаБазы.Модуль(35)}: Ошибка при вызове метода контекста (Записать)';
const NOT_FOUND_PAGE =
	'<html><head><title>404 Not Found</title></head><body><h1>Not Found</h1></body></html>';
const BAD_URL_PAGE =
	'<html><head><title>Bad Request</title></head><body><h2>Bad Request - Invalid URL</h2></body></html>';
const LOGIN_PAGE =
	'<!DOCTYPE html><html><head><title>Sign in</title></head><body><form>Sign in</form></body></html>';
const ATOM_NS =
	'xmlns="http://www.w3.org/2005/Atom" xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices" ' +
	'xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"';
const KNOWN_OPTIONS = new Set([
	'$format',
	'$select',
	'$filter',
	'$orderby',
	'$top',
	'$skip',
	'$expand',
	'$inlinecount',
]);
const READ_ONLY_FIELDS = new Set([
	'Ref_Key',
	'DataVersion',
	'Predefined',
	'PredefinedDataName',
	'Posted',
]);
// The comment line after the header holds bytes over 0x7F, as in real PDFs, so a text decode would change them.
export const PDF = Buffer.from(
	'%PDF-1.4\n%\xE2\xE3\xCF\xD3\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
		'3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
	'latin1',
);

class ODataError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

function fail(status: number, code: string, message: string): ODataError {
	return new ODataError(status, code, message);
}

function unknownParameter(name: string): ODataError {
	return fail(501, '0', `Параметр ${name} не поддерживается`);
}

interface Ctx {
	req: http.IncomingMessage;
	res: http.ServerResponse;
	entry: RequestLog;
	method: string;
	rawQuery: string;
	params: Array<[string, string]>;
	body: Buffer;
	json: boolean;
	root: string;
	user?: MockUser;
}

interface Options {
	select?: string;
	filter?: string;
	orderby?: string;
	top?: number;
	skip?: number;
	expand?: string;
	inlinecount: boolean;
	/** Parameters without `$` (function arguments), allowedOnly excluded. */
	args: Map<string, string>;
}

function decodeParams(raw: string): Array<[string, string]> {
	return raw
		.split('&')
		.filter((part) => part !== '')
		.map((part): [string, string] => {
			const eq = part.indexOf('=');
			const name = eq < 0 ? part : part.slice(0, eq);
			return [decodeURIComponent(name), eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1))];
		});
}

function authenticate(header: string | undefined): MockUser | undefined {
	const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '');
	if (!match) return undefined;
	const text = Buffer.from(match[1], 'base64').toString('utf8');
	const colon = text.indexOf(':');
	if (colon < 0) return undefined;
	const user = text.slice(0, colon);
	const password = text.slice(colon + 1);
	return MOCK_USERS.find((u) => u.user === user && u.password === password);
}

/** `Name` or `Name(args)`; the arguments are everything inside the outer parentheses. */
function splitCall(segment: string): { name: string; args?: string } {
	const match = /^([^()]+)(?:\((.*)\))?$/s.exec(segment);
	if (!match) throw fail(400, '14', `Bad URL segment: ${segment}`);
	return { name: match[1], args: match[2] };
}

/** `Name=value,Name=value` as in the path form of function calls; a comma starts a new argument only before `Name=`. */
function splitArgs(text: string): Map<string, string> {
	const args = new Map<string, string>();
	if (text.trim() === '') return args;
	const starts = [...text.matchAll(/(?:^|,)([\p{L}_][\p{L}\p{N}_]*)=/gu)];
	if (starts.length === 0 || starts[0].index !== 0)
		throw fail(400, '14', `Bad function arguments: ${text}`);
	starts.forEach((match, i) => {
		const valueStart = (match.index ?? 0) + match[0].length;
		const valueEnd = i + 1 < starts.length ? (starts[i + 1].index ?? text.length) : text.length;
		args.set(match[1], text.slice(valueStart, valueEnd));
	});
	return args;
}

/** Undoes OData quote doubling; undefined when some quote is not doubled. */
function undoubleQuotes(text: string): string | undefined {
	let out = '';
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] !== "'") {
			out += text[i];
		} else if (text[i + 1] === "'") {
			out += "'";
			i += 1;
		} else {
			return undefined;
		}
	}
	return out;
}

function fieldTypes(props: MockProperty[]): Map<string, string> {
	return new Map(props.map((p) => [p.name, p.type]));
}

function compareValues(a: unknown, b: unknown): number {
	if (a === b) return 0;
	if (a === undefined || a === null) return -1;
	if (b === undefined || b === null) return 1;
	const x = typeof a === 'string' ? a.toLowerCase() : (a as number);
	const y = typeof b === 'string' ? b.toLowerCase() : (b as number);
	return x < y ? -1 : x > y ? 1 : 0;
}

function coerceValue(prop: MockProperty, value: unknown): unknown {
	const wrong = () =>
		fail(
			400,
			'1',
			`Cannot convert '${String(value)}' to ${prop.type} for the property ${prop.name}`,
		);
	if (typeof value === 'object' && value !== null) {
		throw fail(500, '-1', `The value of ${prop.name} has a wrong structure`);
	}
	switch (prop.type) {
		case 'Edm.String':
			return value === null ? '' : String(value);
		case 'Edm.Guid':
			if (value === null) return EMPTY_GUID;
			if (typeof value === 'string' && isGuid(value)) return value.toLowerCase();
			throw wrong();
		case 'Edm.Boolean':
			if (value === true || value === 'true') return true;
			if (value === false || value === 'false') return false;
			throw wrong();
		case 'Edm.DateTime':
			if (value === null) return EMPTY_DATE;
			if (typeof value === 'string' && isValidDateTime(value)) return value;
			throw wrong();
		default: {
			const text = typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim());
			const number = text ? Number(value) : value;
			// Live 1C stores 0 for a string it cannot read as a number, with HTTP 200.
			if (typeof number !== 'number' || !Number.isFinite(number)) return 0;
			if (prop.scale === undefined) return number;
			// It also rounds a number to its field's decimal places and cuts it to 15 digits, with HTTP 200.
			const max = 10 ** (15 - prop.scale) - 10 ** -prop.scale;
			const rounded = Math.round(number * 10 ** prop.scale) / 10 ** prop.scale;
			return Math.max(-max, Math.min(max, rounded));
		}
	}
}

/** What $select asks for: properties, texts of fields (X____Presentation) and parts of tables (Table/...). */
interface Selection {
	props: MockProperty[];
	texts: string[];
	tables: Map<string, Selection>;
}

const PRESENTATION = '____Presentation';

function toJson(row: Row, selection: Selection, textOf: (row: Row, name: string) => unknown): Row {
	const out: Row = {};
	for (const prop of selection.props) {
		const value = row[prop.name];
		if (value === undefined) continue;
		const rowType = rowTypeOf(prop);
		if (rowType) {
			const lineProps = MODEL.types.get(rowType)?.properties ?? [];
			const lines = selection.tables.get(prop.name) ?? {
				props: lineProps,
				texts: [],
				tables: new Map(),
			};
			out[prop.name] = (value as Row[]).map((line) => toJson(line, lines, textOf));
		} else {
			out[prop.name] = prop.type === 'Edm.Int64' ? String(value) : value;
		}
	}
	for (const name of selection.texts) out[name + PRESENTATION] = textOf(row, name);
	return out;
}

function pollute(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(pollute);
	if (typeof value !== 'object' || value === null) return value;
	const out: Row = {};
	Object.defineProperty(out, '__proto__', {
		value: { polluted: true },
		enumerable: true,
		writable: true,
		configurable: true,
	});
	for (const [key, inner] of Object.entries(value)) out[key] = pollute(inner);
	return out;
}

function atomProperties(row: Row, props: MockProperty[]): string {
	return props
		.filter((p) => row[p.name] !== undefined)
		.map((p) => {
			const value = row[p.name];
			const typeAttr = p.type === 'Edm.String' ? '' : ` m:type="${escapeXml(p.type)}"`;
			const rowType = rowTypeOf(p);
			const inner = rowType
				? (value as Row[])
						.map(
							(line) =>
								`<d:element>${atomProperties(line, MODEL.types.get(rowType)?.properties ?? [])}</d:element>`,
						)
						.join('')
				: escapeXml(String(value));
			return `<d:${p.name}${typeAttr}>${inner}</d:${p.name}>`;
		})
		.join('');
}

function atomEntry(
	root: string,
	id: string,
	typeName: string,
	properties: string,
	document: boolean,
): string {
	const ns = document ? ` ${ATOM_NS} xml:base="${escapeXml(root)}"` : '';
	return (
		`<entry${ns}><id>${escapeXml(root + id)}</id>` +
		`<category term="StandardODATA.${escapeXml(typeName)}" scheme="http://schemas.microsoft.com/ado/2007/08/dataservices/scheme"/>` +
		`<title/><updated>${new Date().toISOString()}</updated><author/>` +
		`<content type="application/xml"><m:properties>${properties}</m:properties></content></entry>`
	);
}

/** Current naive local time of the 1C server, which is in Chisinau. */
function nowLocal(): string {
	const parts = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Europe/Chisinau',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(new Date());
	const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
	return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

function sign(record: Row): number {
	return record.RecordType === 'Expense' ? -1 : 1;
}

function aggregate(
	rows: Row[],
	dims: string[],
	outputs: Array<[string, (row: Row) => number]>,
): Row[] {
	const groups = new Map<string, Row>();
	for (const row of rows) {
		const key = JSON.stringify(dims.map((d) => row[d]));
		let group = groups.get(key);
		if (!group) {
			group = Object.fromEntries(dims.map((d) => [d, row[d]]));
			for (const [name] of outputs) group[name] = 0;
			groups.set(key, group);
		}
		for (const [name, value] of outputs) group[name] = (group[name] as number) + value(row);
	}
	return [...groups.values()].filter((group) => outputs.some(([name]) => group[name] !== 0));
}

class MockServer {
	readonly log: RequestLog[] = [];
	readonly state: MockState;
	private version = 0;

	constructor(
		settings: MockSettings,
		private readonly secure: boolean,
	) {
		this.state = {
			rows: new Map(),
			sink: [],
			inFlight: 0,
			maxInFlight: 0,
			settings: { ...settings },
		};
		for (const [set, rows] of Object.entries(seedData())) {
			for (const fields of rows) this.addRow(set, fields);
		}
	}

	set(settings: MockSettings): void {
		Object.assign(this.state.settings, settings);
	}

	addRow(setName: string, fields: Row = {}): Row {
		const set = MODEL.sets.get(setName);
		if (!set || set.kind === 'tabular' || set.kind === 'recordSet') {
			throw new Error(
				`addRow: ${setName} does not store rows (use the parent object or the _RecordType set)`,
			);
		}
		const row =
			set.kind === 'records'
				? completeRow(MODEL, setName, { Active: true, ...fields })
				: this.newObject(set, fields);
		this.stored(setName).push(row);
		return row;
	}

	async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const rawUrl = req.url ?? '/';
		const q = rawUrl.indexOf('?');
		const rawPath = q < 0 ? rawUrl : rawUrl.slice(0, q);
		const rawQuery = q < 0 ? '' : rawUrl.slice(q + 1);
		let segments: string[];
		let params: Array<[string, string]>;
		let query: string;
		try {
			segments = rawPath.split('/').slice(1).map(decodeURIComponent);
			params = decodeParams(rawQuery);
			query = decodeURIComponent(rawQuery);
		} catch {
			res.writeHead(400, { 'Content-Type': HTML_TYPE });
			res.end(BAD_URL_PAGE);
			return;
		}
		if (segments[0] === 'sink') return this.sink(req, res, segments, body);

		const headers: Record<string, string> = {};
		for (const [name, value] of Object.entries(req.headers)) {
			if (name !== 'authorization' && value !== undefined)
				headers[name] = Array.isArray(value) ? value.join(', ') : value;
		}
		const entry: RequestLog = {
			method: req.method ?? 'GET',
			url: rawUrl,
			path: `/${segments.join('/')}`,
			query,
			params,
			headers,
			hasAuth: req.headers.authorization !== undefined,
			body: body.toString('utf8'),
			status: 0,
		};
		this.log.push(entry);
		const state = this.state;
		state.inFlight += 1;
		state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
		res.once('close', () => {
			state.inFlight -= 1;
		});
		const ctx: Ctx = {
			req,
			res,
			entry,
			method: entry.method,
			rawQuery,
			params,
			body,
			json: false,
			root: '',
		};
		const settings = state.settings;

		if (settings.maxQueryString !== undefined && rawQuery.length > settings.maxQueryString)
			return this.send(ctx, 404, NOT_FOUND_PAGE, { 'Content-Type': HTML_TYPE });
		if (settings.poolSize !== undefined && state.inFlight > settings.poolSize) {
			return this.send(ctx, 400, BOM + JSON.stringify(SESSION_LIMIT), {
				'Content-Type': PLATFORM_JSON_TYPE,
			});
		}
		if (settings.slowMs) await new Promise((resolve) => setTimeout(resolve, settings.slowMs));
		if (this.injected(ctx)) return;

		const user = authenticate(req.headers.authorization);
		if (!user)
			return this.send(ctx, 401, '', {
				'WWW-Authenticate': 'Basic realm="1C:Enterprise 8.3"',
				'Content-Type': TEXT_TYPE,
			});
		ctx.user = user;

		const [first, second, third] = segments;
		if (first === 'trade' && second === 'hs')
			return this.httpService(ctx, segments.slice(2).join('/'));
		const isPublication =
			(first === 'trade' || first === 'empty') && second === 'odata' && third === 'standard.odata';
		if (!isPublication) return this.send(ctx, 404, NOT_FOUND_PAGE, { 'Content-Type': HTML_TYPE });
		// IIS breaks on these even percent-encoded: a + gives its 404 page; ? and \ change the path.
		if (segments.some((s) => /[+?\\]/.test(s)))
			return this.send(ctx, 404, NOT_FOUND_PAGE, { 'Content-Type': HTML_TYPE });
		if (segments.some((s) => s.length > IIS_SEGMENT_MAX))
			return this.send(ctx, 400, BAD_URL_PAGE, { 'Content-Type': HTML_TYPE });

		const format = params.find(([name]) => name === '$format')?.[1];
		ctx.json =
			format !== undefined
				? /^(application\/)?json/i.test(format)
				: /application\/json/i.test(String(req.headers.accept ?? ''));
		ctx.root = `${this.secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}/${first}/odata/standard.odata/`;
		try {
			this.odata(ctx, first === 'trade' ? MODEL : EMPTY_MODEL, segments.slice(3));
		} catch (error) {
			if (error instanceof ODataError)
				return this.error(ctx, error.status, error.code, error.message);
			if (error instanceof FilterError) return this.error(ctx, 400, error.code, error.message);
			throw error;
		}
	}

	private injected(ctx: Ctx): boolean {
		const settings = this.state.settings;
		const failNext = settings.failNext;
		if (failNext) {
			const times = (failNext.times ?? 1) - 1;
			settings.failNext = times > 0 ? { ...failNext, times } : null;
			const text = failNext.body === undefined || typeof failNext.body === 'string';
			const body =
				failNext.body === undefined
					? ''
					: text
						? String(failNext.body)
						: JSON.stringify(failNext.body);
			this.send(ctx, failNext.status, body, {
				'Content-Type': text ? TEXT_TYPE : JSON_TYPE,
				...failNext.headers,
			});
		} else if (settings.redirect) {
			this.send(ctx, 302, '', {
				Location: new URL(ctx.entry.url, settings.redirect.to).toString(),
			});
		} else if (settings.cfAccessRedirect) {
			const login =
				'https://team.cloudflareaccess.com/cdn-cgi/access/login/1c.example.md?kid=4f1c2d3e';
			this.send(ctx, 302, '', {
				Location: `${login}&redirect_url=${encodeURIComponent(ctx.entry.url)}`,
			});
		} else if (settings.htmlOk) {
			this.send(ctx, 200, LOGIN_PAGE, { 'Content-Type': HTML_TYPE });
		} else {
			return false;
		}
		return true;
	}

	private odata(ctx: Ctx, model: MockModel, rest: string[]): void {
		if (ctx.user?.readOnly && ctx.method !== 'GET') throw fail(500, '-1', NO_RIGHT);
		if (ctx.rawQuery.includes('+'))
			throw fail(500, '-1', "The operation is not allowed in the 'WHERE' clause");
		const options = this.options(ctx.params);
		const parts = rest.length > 0 && rest[rest.length - 1] === '' ? rest.slice(0, -1) : rest;
		if (parts.length === 0) {
			if (ctx.method !== 'GET') throw fail(405, '19', METHOD_NOT_ALLOWED);
			const names = [...model.sets.keys()];
			if (ctx.json)
				return this.json(ctx, 200, {
					'odata.metadata': `${ctx.root}$metadata`,
					value: names.map((name) => ({ name, url: name })),
				});
			const collections = names.map(
				(n) =>
					`<collection href="${escapeXml(n)}"><atom:title>${escapeXml(n)}</atom:title></collection>`,
			);
			const service =
				`<?xml version="1.0" encoding="UTF-8"?><service xmlns="http://www.w3.org/2007/app" xmlns:atom="http://www.w3.org/2005/Atom" ` +
				`xml:base="${escapeXml(ctx.root)}"><workspace><atom:title>Default</atom:title>${collections.join('')}</workspace></service>`;
			return this.send(ctx, 200, service, {
				'Content-Type': 'application/atomsvc+xml;charset=utf-8',
			});
		}
		if (parts.length === 1 && parts[0] === '$metadata') {
			if (ctx.method !== 'GET') throw fail(405, '19', METHOD_NOT_ALLOWED);
			return this.send(ctx, 200, edmx(model, this.state.settings.oversizeBytes ?? 0), {
				'Content-Type': XML_TYPE,
			});
		}
		if (parts.length > 2) throw fail(400, '6', `Invalid URL: ${parts.join('/')}`);
		const { name, args } = splitCall(parts[0]);
		const set = model.sets.get(name);
		const type = model.types.get(name);
		if (!set || !type) throw fail(404, '8', `The entity set ${name} is not found`);
		if (args !== undefined) {
			if (set.kind === 'records' && set.register === set.name && parts.length === 1)
				return this.registerRow(ctx, set, type, args);
			if (type.keys.length !== 1 || type.keys[0] !== 'Ref_Key') {
				throw fail(400, '0', 'The mock reads entities only by a single Ref_Key; use $filter');
			}
			const literal = parseLiteral(args.replace(/^Ref_Key=/, ''));
			if (literal.kind !== 'guid') throw fail(400, '14', `Bad key: ${args}`);
			const key = String(literal.value);
			if (parts.length === 2) return this.action(ctx, set, key, parts[1], options);
			return this.entity(ctx, set, type, key, options);
		}
		if (parts.length === 2) return this.virtualTable(ctx, set, parts[1], options);
		this.known(options);
		if (ctx.method === 'POST') return this.create(ctx, set, type);
		if (ctx.method !== 'GET') throw fail(405, '19', METHOD_NOT_ALLOWED);
		return this.sendRows(
			ctx,
			set.name,
			type,
			this.rowsOf(set),
			options,
			`${ctx.root}$metadata#${set.name}`,
		);
	}

	/** 1C refuses a parameter that the addressed resource does not declare. */
	private known(options: Options, names: string[] = []): void {
		const extra = [...options.args.keys()].find((name) => !names.includes(name));
		if (extra !== undefined) throw unknownParameter(extra);
	}

	private options(params: Array<[string, string]>): Options {
		const options: Options = { inlinecount: false, args: new Map() };
		const seen = new Set<string>();
		for (const [name, value] of params) {
			// 1C uses the first of an option given twice.
			if (seen.has(name)) continue;
			seen.add(name);
			if (name === 'allowedOnly') {
				if (value !== 'true' && value !== 'false')
					throw fail(400, '14', `Bad ${name} value: ${value}`);
			} else if (!name.startsWith('$')) {
				options.args.set(name, value);
			} else if (!KNOWN_OPTIONS.has(name)) {
				throw unknownParameter(name);
			} else if (name === '$top' || name === '$skip') {
				if (!/^\d+$/.test(value)) throw fail(400, '14', `Bad ${name} value: ${value}`);
				options[name === '$top' ? 'top' : 'skip'] = Number(value);
			} else if (name === '$inlinecount') {
				if (value !== 'allpages' && value !== 'none')
					throw fail(400, '14', `Bad $inlinecount value: ${value}`);
				options.inlinecount = value === 'allpages';
			} else if (
				name === '$select' ||
				name === '$filter' ||
				name === '$orderby' ||
				name === '$expand'
			) {
				options[name.slice(1) as 'select' | 'filter' | 'orderby' | 'expand'] = value;
			}
		}
		return options;
	}

	private compile(text: string, fields: Map<string, string>): CompiledFilter {
		const filter = compileFilter(text, fields);
		if (filter.longestOr > MAX_OR) {
			throw fail(
				500,
				'-1',
				`The condition has ${filter.longestOr} alternatives in one OR chain; the query nesting is too deep`,
			);
		}
		return filter;
	}

	private sendRows(
		ctx: Ctx,
		title: string,
		type: MockType,
		rows: Row[],
		options: Options,
		context: string,
	): void {
		const fields = fieldTypes(type.properties);
		let list = rows;
		const unlimited = (name: string) => type.properties.some((p) => p.name === name && p.unlimited);
		if (options.filter !== undefined) {
			const filter = this.compile(options.filter, fields);
			const compared = [...filter.compared].find(unlimited);
			if (compared !== undefined) {
				const reason =
					'Неверные параметры в операции сравнения. Нельзя сравнивать поля\n неограниченной длины и поля несовместимых типов.';
				throw fail(
					500,
					'-1',
					`{(3, 31)}: ${reason}\n( sourceAlias.${compared} )  <<?>>=  ( &fc_param0 )`,
				);
			}
			list = list.filter((row) => filter.test(row));
		}
		if (options.orderby !== undefined) {
			const keys = options.orderby.split(',').map((part) => {
				const match = /^\s*([\p{L}_][\p{L}\p{N}_]*)(?:\s+(asc|desc))?\s*$/u.exec(part);
				if (!match) throw fail(400, '14', `Bad $orderby: ${options.orderby}`);
				const fieldType = fields.get(match[1]);
				if (fieldType === undefined || fieldType.startsWith('Collection('))
					throw fail(400, '6', `The property ${match[1]} is not found`);
				if (unlimited(match[1])) {
					throw fail(
						500,
						'-1',
						`{(1, 97)}: Недопустимое поле для упорядочивания "${match[1]}"\nORDER BY <<?>>sourceAlias.${match[1]} AUTOORDER`,
					);
				}
				return { name: match[1], desc: match[2] === 'desc' };
			});
			list = [...list].sort((a, b) => {
				for (const key of keys) {
					const c = compareValues(a[key.name], b[key.name]);
					if (c !== 0) return key.desc ? -c : c;
				}
				return 0;
			});
		}
		const count = list.length;
		const skip = options.skip ?? 0;
		list = list.slice(skip, options.top === undefined ? undefined : skip + options.top);
		const selection = this.selection(type, options.select);
		const { props } = selection;
		if (ctx.json) {
			const body: Row = { 'odata.metadata': context };
			if (options.inlinecount) body['odata.count'] = String(count);
			body.value = list.map((row) => toJson(row, selection, (r, name) => this.textOf(r, name)));
			return this.json(ctx, 200, body);
		}
		const entries = list.map((row, i) => {
			const id =
				typeof row.Ref_Key === 'string' ? `${title}(guid'${row.Ref_Key}')` : `${title}(${i})`;
			return atomEntry(ctx.root, id, type.name, atomProperties(row, props), false);
		});
		const countXml = options.inlinecount ? `<m:count>${count}</m:count>` : '';
		const feed =
			`<?xml version="1.0" encoding="UTF-8"?><feed ${ATOM_NS} xml:base="${escapeXml(ctx.root)}">` +
			`<id>${escapeXml(ctx.root + title)}</id><title type="text">${escapeXml(title)}</title>` +
			`<updated>${new Date().toISOString()}</updated>${countXml}${entries.join('')}</feed>`;
		return this.send(ctx, 200, feed, {
			'Content-Type': 'application/atom+xml;type=feed;charset=utf-8',
		});
	}

	// `*` is every field and table, `**` every field but the tables; both mix with names (`**,Товары`). As measured on
	// 1C 8.3.27, `X____Presentation` is the text of a field, `*____Presentation` of all, and `Table/...` selects columns.
	private selection(type: MockType, select: string | undefined): Selection {
		const text = (select ?? '').trim();
		const tables = new Map<string, Selection>();
		if (text === '') return { props: type.properties, texts: [], tables };
		const chosen = new Set<MockProperty>();
		const texts = new Set<string>();
		const columns = new Map<string, string[]>();
		const plain = type.properties.filter((p) => !rowTypeOf(p));
		// The text of a link is asked for without _Key.
		const bases = plain
			.filter((p) => p.name !== 'Ref_Key' && !p.name.endsWith('_Type'))
			.map((p) => p.name.replace(/_Key$/, ''));
		for (const raw of text.split(',')) {
			const name = raw.trim();
			const slash = name.indexOf('/');
			const prop = type.properties.find(
				(p) => p.name === (slash < 0 ? name : name.slice(0, slash)),
			);
			if (name === '*' || name === '**') {
				for (const p of name === '*' ? type.properties : plain) chosen.add(p);
			} else if (name.endsWith(PRESENTATION) && slash < 0) {
				const base = name.slice(0, -PRESENTATION.length);
				if (this.state.settings.noNames || (base !== '*' && !bases.includes(base)))
					throw fail(400, '6', `Сегмент пути ${name} не найден!`);
				for (const field of base === '*' ? bases : [base]) texts.add(field);
			} else if (!prop) {
				throw fail(400, '6', `The property ${name} is not found`);
			} else {
				chosen.add(prop);
				if (slash >= 0)
					columns.set(prop.name, [...(columns.get(prop.name) ?? []), name.slice(slash + 1)]);
			}
		}
		for (const [table, names] of columns) {
			const rowType = MODEL.types.get(
				rowTypeOf(type.properties.find((p) => p.name === table)!) ?? '',
			);
			if (!rowType) throw fail(400, '6', `The property ${table} is not a table`);
			tables.set(table, this.selection(rowType, names.join(',')));
		}
		return { props: [...chosen], texts: [...texts], tables };
	}

	/** What 1C shows for a field: the name of a linked record, or the value as text. */
	private textOf(row: Row, name: string): unknown {
		const key = row[`${name}_Key`] ?? (row[`${name}_Type`] === undefined ? undefined : row[name]);
		if (key === undefined) return String(row[name] ?? '');
		if (key === EMPTY_GUID || key === '') return '';
		for (const rows of this.state.rows.values()) {
			const linked = rows.find((r) => r.Ref_Key === key);
			if (linked) return linked.Description ?? `${String(linked.Number)} (${String(linked.Date)})`;
		}
		return `<Объект не найден> (${String(key)})`;
	}

	private sendEntity(
		ctx: Ctx,
		set: MockSet,
		type: MockType,
		row: Row,
		options: Options,
		status = 200,
		headers: Record<string, string> = {},
	): void {
		const selection = this.selection(type, options.select);
		const { props } = selection;
		if (ctx.json) {
			const fields = toJson(row, selection, (r, name) => this.textOf(r, name));
			// Only a list gives each table row the Ref_Key of its object.
			for (const lines of Object.values(fields)) {
				if (Array.isArray(lines)) for (const line of lines as Row[]) delete line.Ref_Key;
			}
			const body = { 'odata.metadata': `${ctx.root}$metadata#${set.name}/@Element`, ...fields };
			return this.json(ctx, status, body, headers);
		}
		const entry = atomEntry(
			ctx.root,
			`${set.name}(guid'${String(row.Ref_Key)}')`,
			type.name,
			atomProperties(row, props),
			true,
		);
		return this.send(ctx, status, `<?xml version="1.0" encoding="UTF-8"?>${entry}`, {
			...headers,
			'Content-Type': 'application/atom+xml;type=entry;charset=utf-8',
		});
	}

	private stored(setName: string): Row[] {
		let rows = this.state.rows.get(setName);
		if (!rows) {
			rows = [];
			this.state.rows.set(setName, rows);
		}
		return rows;
	}

	private rowsOf(set: MockSet): Row[] {
		if (set.kind === 'tabular')
			return this.stored(set.parent ?? '').flatMap((row) => row[set.table ?? ''] as Row[]);
		if (set.kind !== 'recordSet') return this.stored(set.name);
		const register = MODEL.registers.get(set.register ?? '');
		const groups = new Map<string, Row>();
		for (const record of this.stored(register?.records ?? '')) {
			const key = `${String(record.Recorder)}|${String(record.Recorder_Type)}`;
			const group = groups.get(key) ?? {
				Recorder: record.Recorder,
				Recorder_Type: record.Recorder_Type,
				RecordSet: [],
			};
			// In a list the rows of a record set do not repeat its recorder.
			(group.RecordSet as Row[]).push({ ...record, Recorder: undefined, Recorder_Type: undefined });
			groups.set(key, group);
		}
		return [...groups.values()];
	}

	private nextVersion(): string {
		this.version += 1;
		const bytes = Buffer.alloc(8);
		bytes.writeUInt32BE(this.version, 4);
		return bytes.toString('base64');
	}

	private nextNumber(rows: Row[], field: string): number {
		const numbers = rows.map((row) => Number(/(\d+)$/.exec(String(row[field] ?? ''))?.[1] ?? 0));
		return Math.max(0, ...numbers) + 1;
	}

	private newObject(set: MockSet, fields: Row): Row {
		const row = completeRow(MODEL, set.name, {
			...fields,
			Ref_Key: fields.Ref_Key ?? randomUUID(),
		});
		row.DataVersion = this.nextVersion();
		const rows = this.stored(set.name);
		if (set.kind === 'document') {
			if (row.Number === '')
				row.Number = `ЗК00-${String(this.nextNumber(rows, 'Number')).padStart(6, '0')}`;
			// For addRow only: 1C dates nothing itself, and create() refuses a POST without Date.
			if (row.Date === EMPTY_DATE) row.Date = nowLocal();
		} else if (row.Code === '') {
			row.Code = String(this.nextNumber(rows, 'Code')).padStart(9, '0');
		}
		return row;
	}

	private jsonBody(ctx: Ctx): Row {
		const text = ctx.body.toString('utf8');
		if (!/json/i.test(String(ctx.req.headers['content-type'] ?? '')))
			throw fail(400, '2', 'The request body must be JSON');
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw fail(500, '-1', 'The JSON in the request body cannot be read');
		}
		if (typeof value !== 'object' || value === null || Array.isArray(value))
			throw fail(500, '-1', 'The request body must be a JSON object');
		return value as Row;
	}

	private coerce(type: MockType, body: Row, mode: 'create' | 'update'): Row {
		const out: Row = {};
		for (const [name, value] of Object.entries(body)) {
			const prop = type.properties.find((p) => p.name === name);
			// Unknown names are ignored silently, as 1C does.
			if (!prop || READ_ONLY_FIELDS.has(name) || (name === 'IsFolder' && mode === 'update'))
				continue;
			const rowType = rowTypeOf(prop);
			out[name] = rowType ? this.coerceTable(rowType, value) : coerceValue(prop, value);
		}
		if (typeof out.Description === 'string')
			out.Description = Array.from(out.Description).slice(0, DESCRIPTION_MAX).join('');
		return out;
	}

	private coerceTable(rowTypeName: string, value: unknown): Row[] {
		if (!Array.isArray(value)) throw fail(500, '-1', 'A tabular section must be a JSON array');
		const props = MODEL.types.get(rowTypeName)?.properties ?? [];
		return value.map((line: unknown, i) => {
			if (typeof line !== 'object' || line === null || Array.isArray(line))
				throw fail(500, '-1', 'A table row must be a JSON object');
			const given = (line as Row).LineNumber;
			if (given === undefined) throw fail(500, '-1', `Row ${i + 1} of the table has no LineNumber`);
			if (Number(given) !== i + 1) {
				throw fail(
					400,
					'4',
					`Table rows must be numbered 1 to n: row ${i + 1} has LineNumber ${String(given)}`,
				);
			}
			const out: Row = { LineNumber: i + 1 };
			for (const [name, inner] of Object.entries(line as Row)) {
				const prop = props.find((p) => p.name === name);
				if (prop && name !== 'Ref_Key' && name !== 'LineNumber')
					out[name] = coerceValue(prop, inner);
			}
			return out;
		});
	}

	private drop(ctx: Ctx): void {
		ctx.req.socket.destroy();
	}

	/** One row of an independent register, by all its keys: Register(Period=datetime'...',Валюта_Key=guid'...'). */
	private registerRow(ctx: Ctx, set: MockSet, type: MockType, args: string): void {
		const keys = new Map(
			[...splitArgs(args)].map(([name, text]) => [name, parseLiteral(text).value]),
		);
		const missing = type.keys.find((name) => !keys.has(name));
		if (missing !== undefined) throw fail(400, '14', `The key has no ${missing}`);
		const rows = this.stored(set.name);
		const index = rows.findIndex((row) =>
			type.keys.every((name) => compareValues(row[name], keys.get(name)) === 0),
		);
		if (index < 0) throw fail(404, '9', 'Экземпляр сущности не найден');
		if (ctx.method === 'DELETE') {
			rows.splice(index, 1);
			return this.send(ctx, 204, '', {});
		}
		if (ctx.method === 'PATCH') {
			rows[index] = { ...rows[index], ...this.coerce(type, this.jsonBody(ctx), 'update') };
		} else if (ctx.method !== 'GET') throw fail(405, '19', METHOD_NOT_ALLOWED);
		return this.sendEntity(ctx, set, type, rows[index], { inlinecount: false, args: new Map() });
	}

	private addRegisterRow(ctx: Ctx, set: MockSet, type: MockType): void {
		const row = completeRow(MODEL, set.name, this.coerce(type, this.jsonBody(ctx), 'create'));
		const rows = this.stored(set.name);
		if (rows.some((r) => type.keys.every((name) => compareValues(r[name], row[name]) === 0)))
			throw fail(400, '15', 'Запись с такими полями уже существует');
		rows.push(row);
		return this.sendEntity(ctx, set, type, row, { inlinecount: false, args: new Map() }, 201);
	}

	private create(ctx: Ctx, set: MockSet, type: MockType): void {
		if (set.kind === 'records' && set.register === set.name)
			return this.addRegisterRow(ctx, set, type);
		if (set.kind === 'tabular')
			throw fail(400, '13', 'Rows of a tabular section cannot be created directly');
		if (set.kind === 'recordSet' || set.kind === 'records')
			throw fail(400, '0', 'Register writes are not implemented in the mock');
		const body = this.jsonBody(ctx);
		const fields = this.coerce(type, body, 'create');
		if (set.kind === 'document' && (fields.Date ?? EMPTY_DATE) === EMPTY_DATE)
			throw fail(500, '-1', 'Значение поля "Дата" не может быть пустой датой');
		let key =
			body.Ref_Key === undefined
				? EMPTY_GUID
				: (coerceValue(
						{ name: 'Ref_Key', type: 'Edm.Guid', nullable: false },
						body.Ref_Key,
					) as string);
		if (key === EMPTY_GUID) key = randomUUID();
		if (this.state.settings.ownRefKey) key = randomUUID();
		const rows = this.stored(set.name);
		if (rows.some((r) => r.Ref_Key === key)) {
			const text = 'Ошибка при попытке вставки записи с неуникальным значением ссылки.';
			throw fail(500, '-1', `${text}\nтаблица Reference57.`);
		}
		const row = this.newObject(set, { ...fields, Ref_Key: key });
		rows.push(row);
		if (this.state.settings.commitThenDrop) return this.drop(ctx);
		const location = `${ctx.root}${encodeURIComponent(set.name)}(guid'${key}')`;
		return this.sendEntity(ctx, set, type, row, { inlinecount: false, args: new Map() }, 201, {
			Location: location,
		});
	}

	private entity(ctx: Ctx, set: MockSet, type: MockType, key: string, options: Options): void {
		this.known(options);
		if (options.expand !== undefined)
			throw fail(501, '0', '$expand is not supported for a single entity');
		const rows = this.stored(set.name);
		const index = rows.findIndex((r) => r.Ref_Key === key);
		if (index < 0) throw fail(404, '9', `The object ${set.name}(guid'${key}') is not found`);
		const row = rows[index];
		if (ctx.method === 'GET') return this.sendEntity(ctx, set, type, row, options);
		if (ctx.method !== 'PATCH') throw fail(405, '19', METHOD_NOT_ALLOWED);
		const ifMatch = ctx.req.headers['if-match'];
		if (
			this.state.settings.ifMatch === 'enforce' &&
			ifMatch !== undefined &&
			ifMatch !== row.DataVersion
		) {
			throw fail(412, '-1', 'The object was changed by another session');
		}
		const fields = this.coerce(type, this.jsonBody(ctx), 'update');
		// 1C writes other changes to a posted document and leaves its register records as they were.
		if (row.Posted === true && fields.DeletionMark === true)
			throw fail(500, '-1', 'Проведенный документ не может быть помечен на удаление!');
		const updated = completeRow(MODEL, set.name, { ...row, ...fields });
		updated.DataVersion = this.nextVersion();
		rows[index] = updated;
		if (this.state.settings.commitThenDrop) return this.drop(ctx);
		return this.sendEntity(ctx, set, type, updated, options);
	}

	private action(ctx: Ctx, set: MockSet, key: string, segment: string, options: Options): void {
		const { name, args } = splitCall(segment);
		const action = MODEL.functions.find(
			(f) => f.binding === set.name && f.name === name && f.sideEffecting,
		);
		if (!action) throw fail(400, '6', `The method ${name} is not found`);
		this.known(
			options,
			action.params.map((p) => p.name),
		);
		// 1C runs actions on GET too, so a read-only user must not reach them by any method.
		if (ctx.user?.readOnly) throw fail(500, '-1', NO_RIGHT);
		const operational =
			(args === undefined ? undefined : splitArgs(args).get('PostingModeOperational')) ??
			options.args.get('PostingModeOperational');
		if (operational !== undefined && operational !== 'true' && operational !== 'false') {
			throw fail(400, '1', `Cannot convert '${operational}' to Edm.Boolean`);
		}
		const row = this.stored(set.name).find((r) => r.Ref_Key === key);
		// Unlike a read of a missing key, an action on one gets no error body.
		if (!row) return this.send(ctx, 404, '', {});
		if (name === 'Post') {
			if (row.DeletionMark === true)
				throw fail(500, '-1', 'A document marked for deletion cannot be posted');
			this.checkStock(row);
		}
		row.Posted = name === 'Post';
		row.DataVersion = this.nextVersion();
		if (this.state.settings.commitThenDrop) return this.drop(ctx);
		return this.send(ctx, 200, '', {});
	}

	/** Posting refuses a line that needs more of a stock item than the document's warehouse holds. */
	private checkStock(doc: Row): void {
		const warehouse = doc.Склад_Key;
		if (typeof warehouse !== 'string' || warehouse === EMPTY_GUID || !Array.isArray(doc.Товары))
			return;
		const needed = new Map<string, number>();
		for (const line of doc.Товары as Row[]) {
			const itemKey = String(line.Номенклатура_Key);
			const item = this.stored('Catalog_Номенклатура').find((r) => r.Ref_Key === itemKey);
			if (item?.ВидНоменклатуры === 'Товар')
				needed.set(itemKey, (needed.get(itemKey) ?? 0) + Number(line.Количество));
		}
		const records = this.stored('AccumulationRegister_ТоварыНаСкладах_RecordType').filter(
			(r) => r.Active !== false,
		);
		for (const [itemKey, quantity] of needed) {
			const available = records
				.filter((r) => r.Номенклатура_Key === itemKey && r.Склад_Key === warehouse)
				.reduce((sum, r) => sum + sign(r) * Number(r.ВНаличии), 0);
			if (quantity > available) {
				const item = this.stored('Catalog_Номенклатура').find((r) => r.Ref_Key === itemKey);
				const handler =
					"Ошибка при выполнении обработчика - 'ОбработкаПроведения'\n{Документ.ЗаказКлиента.МодульОбъекта(5)}";
				const name = String(item?.Description);
				const reason = `Не хватает товара "${name}" на складе: в наличии ${available}, нужно ${quantity}`;
				throw fail(500, '-1', `${handler}: ${reason}`);
			}
		}
	}

	private functionArgs(
		fn: MockFunction,
		pathText: string | undefined,
		options: Options,
	): Map<string, string> {
		const style = this.state.settings.conditionStyle ?? 'query';
		const declared = new Map(fn.params.map((p) => [p.name, p.type]));
		const fromPath = pathText === undefined ? new Map<string, string>() : splitArgs(pathText);
		const fromQuery = [...options.args].filter(([name]) => declared.has(name));
		if (style === 'query' && fromPath.size > 0)
			throw fail(400, '14', 'Virtual-table parameters are expected in the query string');
		if ((style === 'path' || style === 'pathDoubled') && fromQuery.length > 0) {
			throw fail(400, '14', 'Virtual-table parameters are expected in the path');
		}
		const values = new Map<string, string>();
		const typed = (name: string, type: string, text: string): string => {
			if (type === 'Edm.String') return text;
			const literal = parseLiteral(text);
			const expected = type === 'Edm.DateTime' ? 'datetime' : 'boolean';
			if (literal.kind !== expected)
				throw fail(400, '14', `The parameter ${name} needs a ${expected} literal`);
			return String(literal.value);
		};
		for (const [name, raw] of fromQuery)
			values.set(name, typed(name, declared.get(name) ?? '', raw));
		for (const [name, raw] of fromPath) {
			const type = declared.get(name);
			// Unknown parameter names are ignored silently, as 1C does.
			if (type === undefined) continue;
			if (type !== 'Edm.String') {
				values.set(name, typed(name, type, raw));
				continue;
			}
			if (raw.length < 2 || !raw.startsWith("'") || !raw.endsWith("'"))
				throw fail(400, '14', `The parameter ${name} must be quoted`);
			const inner = raw.slice(1, -1);
			const undoubled = undoubleQuotes(inner);
			if (style === 'pathDoubled' && undoubled === undefined)
				throw fail(400, '14', `Quotes inside ${name} must be doubled`);
			values.set(name, style === 'path' ? inner : (undoubled ?? inner));
		}
		return values;
	}

	private conditionFields(register: MockRegister, fn: MockFunction): Map<string, string> {
		const all = fieldTypes(MODEL.types.get(fn.returnType ?? '')?.properties ?? []);
		if (register.kind === 'information') return all;
		const allowed = (name: string) =>
			register.dimensions.includes(name) ||
			name === 'Account_Key' ||
			name.startsWith('ExtDimension');
		return new Map([...all].filter(([name]) => allowed(name)));
	}

	private virtualTable(ctx: Ctx, set: MockSet, segment: string, options: Options): void {
		const { name, args } = splitCall(segment);
		const fn = MODEL.functions.find((f) => f.binding === set.name && f.name === name);
		const register = MODEL.registers.get(set.register ?? '');
		if (!fn || fn.sideEffecting || !register)
			throw fail(400, '6', `The method ${name} is not found`);
		if (ctx.method !== 'GET') throw fail(405, '19', METHOD_NOT_ALLOWED);
		this.known(
			options,
			fn.params.map((p) => p.name),
		);
		const resultType = MODEL.types.get(fn.returnType ?? '');
		if (!resultType) throw fail(500, '-1', `No result type for ${fn.name}`);
		if (name.startsWith('Slice') && !resultType.properties.some((p) => p.name === 'Period')) {
			const table = `${set.name.replace('_', '.')}.${name}`;
			throw fail(
				500,
				'-1',
				`{(1, 30)}: Таблица не найдена "${table}"\nSELECT sourceAlias.* FROM <<?>>${table}(&Period) AS sourceAlias`,
			);
		}
		const values = this.functionArgs(fn, args, options);
		if (this.state.settings.ignoreParameters) values.clear();
		const fields = this.conditionFields(register, fn);
		const condition = (argument: string): ((row: Row) => boolean) => {
			const text = values.get(argument);
			if (text === undefined || text.trim() === '') return () => true;
			const filter = this.compile(text, fields);
			return (row) => filter.test(row);
		};
		const accept = condition('Condition');
		const acceptAccount = condition('AccountCondition');
		const dims = (values.get('Dimensions') ?? '')
			.split(',')
			.map((d) => d.trim())
			.filter((d) => d !== '')
			.map((d) => {
				const field = register.dimensions.find((f) => f === `${d}_Key` || f === d);
				if (!field) throw fail(400, '10', `Недопустимое поле "${d}" в параметре 'Dimensions'`);
				return field;
			});
		// Without Dimensions, $select groups the totals by the dimensions it names.
		const selected = options.select?.split(',').map((name) => name.trim());
		const all = selected?.includes('*') || selected?.includes('**');
		// 1C then has only the chosen dimensions, and fails on the texts of the others. Turnovers have no Period.
		const missing = name.endsWith('Turnovers') ? 'Period' : dims.length > 0 ? 'Склад' : undefined;
		if (missing && selected?.includes(`*${PRESENTATION}`))
			throw fail(500, '-1', `{(1, 110)}: Поле не найдено "alias1.${missing}"`);
		// With $top and no $orderby 1C forgets to group, but not in an accounting register.
		const sorted = options.top === undefined || options.orderby !== undefined;
		const groups =
			selected && !all && (sorted || register.kind === 'accounting') ? selected : undefined;
		const grouped = register.dimensions.filter((d) => groups?.includes(d) ?? true);
		const rows = this.compute(
			register,
			fn,
			values,
			accept,
			acceptAccount,
			dims.length > 0 ? dims : grouped,
			groups,
		);
		return this.sendRows(
			ctx,
			fn.name,
			resultType,
			rows,
			options,
			`${ctx.root}$metadata#Collection(StandardODATA.${resultType.name})`,
		);
	}

	private compute(
		register: MockRegister,
		fn: MockFunction,
		values: Map<string, string>,
		condition: (row: Row) => boolean,
		accountCondition: (row: Row) => boolean,
		dims: string[],
		chosen?: string[],
	): Row[] {
		const records = this.stored(register.records).filter((r) => r.Active !== false);
		const period = values.get('Period');
		const start = values.get('StartPeriod');
		const end = values.get('EndPeriod');
		const at = (r: Row) => String(r.Period);
		const inRange = (r: Row) =>
			(start === undefined || at(r) >= start) && (end === undefined || at(r) <= end);
		const quantity = (res: string) => (r: Row) => Number(r[res]);
		const receipt = (res: string) => (r: Row) => (r.RecordType === 'Expense' ? 0 : Number(r[res]));
		const expense = (res: string) => (r: Row) => (r.RecordType === 'Expense' ? Number(r[res]) : 0);
		const signed = (res: string) => (r: Row) => sign(r) * Number(r[res]);

		if (register.kind === 'information') {
			const last = fn.name === 'SliceLast';
			const best = new Map<string, Row>();
			for (const r of records) {
				if (!condition(r) || (period !== undefined && (last ? at(r) > period : at(r) < period)))
					continue;
				const key = JSON.stringify(register.dimensions.map((d) => r[d]));
				const current = best.get(key);
				if (!current || (last ? at(r) >= at(current) : at(r) < at(current))) best.set(key, r);
			}
			return [...best.values()];
		}
		if (register.kind === 'accounting') {
			const turnovers = fn.name === 'Turnovers';
			const entries: Row[] = [];
			for (const r of records) {
				if (turnovers ? !inRange(r) : period !== undefined && at(r) >= period) continue;
				for (const side of ['Dr', 'Cr']) {
					const account = r[`Account${side}_Key`];
					if (typeof account !== 'string' || account === EMPTY_GUID) continue;
					const k = side === 'Dr' ? 1 : -1;
					entries.push({
						Account_Key: account,
						ExtDimension1: r[`ExtDimension${side}1`],
						ExtDimension1_Type: r[`ExtDimension${side}1_Type`],
						ExtDimension2: r[`ExtDimension${side}2`],
						ExtDimension2_Type: r[`ExtDimension${side}2_Type`],
						Сумма: k * Number(r.Сумма),
						Количество: k * Number(r[`Количество${side}`]),
					});
				}
			}
			const keys = [
				'Account_Key',
				'ExtDimension1',
				'ExtDimension1_Type',
				'ExtDimension2',
				'ExtDimension2_Type',
			].filter((key) => chosen?.includes(key) ?? true);
			const debit = (res: string) => (e: Row) => Math.max(Number(e[res]), 0);
			const credit = (res: string) => (e: Row) => Math.max(-Number(e[res]), 0);
			const groups = aggregate(
				entries.filter((e) => condition(e) && accountCondition(e)),
				keys,
				register.resources.flatMap(
					(res): Array<[string, (e: Row) => number]> => [
						[res, quantity(res)],
						[`${res}Dr`, debit(res)],
						[`${res}Cr`, credit(res)],
					],
				),
			);
			// A balance of zero gives no row, whatever its two sides were.
			const nonZero = (group: Row) => turnovers || register.resources.some((r) => group[r] !== 0);
			return groups.filter(nonZero).map((group) => {
				const out = Object.fromEntries(keys.map((k) => [k, group[k]]));
				for (const res of register.resources) {
					const balance = group[res] as number;
					// A turnover keeps both sides; a balance is the difference, on its debit or its credit side.
					Object.assign(
						out,
						turnovers
							? {
									BalancedAccount_Key: EMPTY_GUID,
									[`${res}Turnover`]: balance,
									[`${res}TurnoverDr`]: group[`${res}Dr`],
									[`${res}TurnoverCr`]: group[`${res}Cr`],
								}
							: {
									[`${res}Balance`]: balance,
									[`${res}BalanceDr`]: Math.max(balance, 0),
									[`${res}BalanceCr`]: Math.max(-balance, 0),
								},
					);
				}
				return out;
			});
		}
		const selected = records.filter(condition);
		const outputs = (pairs: Array<[string, (res: string) => (r: Row) => number]>) =>
			register.resources.flatMap((res) =>
				pairs.map(([suffix, f]): [string, (r: Row) => number] => [res + suffix, f(res)]),
			);
		if (fn.name === 'Balance') {
			return aggregate(
				selected.filter((r) => period === undefined || at(r) < period),
				dims,
				outputs([['Balance', signed]]),
			);
		}
		if (fn.name === 'Turnovers') {
			const pairs: Array<[string, (res: string) => (r: Row) => number]> =
				register.kind === 'turnovers'
					? [['Turnover', quantity]]
					: [
							['Turnover', signed],
							['Receipt', receipt],
							['Expense', expense],
						];
			return aggregate(selected.filter(inRange), dims, outputs(pairs));
		}
		const opening = (res: string) => (r: Row) =>
			start !== undefined && at(r) < start ? signed(res)(r) : 0;
		const within = (f: (res: string) => (r: Row) => number) => (res: string) => (r: Row) =>
			inRange(r) ? f(res)(r) : 0;
		const upToEnd = selected.filter((r) => end === undefined || at(r) <= end);
		return aggregate(
			upToEnd,
			dims,
			outputs([
				['OpeningBalance', opening],
				['Turnover', within(signed)],
				['Receipt', within(receipt)],
				['Expense', within(expense)],
				['ClosingBalance', signed],
			]),
		);
	}

	private httpService(ctx: Ctx, route: string): void {
		if (ctx.user?.readOnly && ctx.method !== 'GET')
			return this.send(ctx, 403, BOM + NO_SERVICE_RIGHT, { 'Content-Type': PLATFORM_TEXT_TYPE });
		// The set-up handler of the real base fails on every call after its first.
		if (route === 'setup/run' && ctx.method === 'POST')
			return this.send(ctx, 500, BOM + SETUP_FAILURE, { 'Content-Type': PLATFORM_TEXT_TYPE });
		if (route === 'test/echo') {
			const text = ctx.body.toString('utf8');
			let body: unknown = text === '' ? null : text;
			if (text !== '' && /json/i.test(String(ctx.req.headers['content-type'] ?? ''))) {
				try {
					body = JSON.parse(text);
				} catch {
					return this.send(ctx, 400, 'Invalid JSON', { 'Content-Type': TEXT_TYPE });
				}
			}
			const echo = {
				method: ctx.method,
				path: ctx.entry.path,
				query: Object.fromEntries(ctx.params),
				body,
			};
			return this.send(ctx, 200, JSON.stringify(echo), {
				'Content-Type': 'application/json;charset=utf-8',
			});
		}
		if (route === 'test/invoice.pdf' && ctx.method === 'GET') {
			return this.send(ctx, 200, PDF, {
				'Content-Type': 'application/pdf',
				'Content-Disposition': 'attachment; filename="invoice.pdf"',
			});
		}
		if (route === 'test/big' && ctx.method === 'GET') {
			return this.send(ctx, 200, Buffer.alloc(BIG_BYTES, 0x61), {
				'Content-Type': 'application/octet-stream',
			});
		}
		// A handler that sets only the body: real 1C then sends no Content-Type and no byte order mark.
		if (route === 'test/plain' && ctx.method === 'GET')
			return this.send(ctx, 200, '{"ok": true, "name": "Șurub «пример»"}', {});
		// 1C's own answers have no body: 405 for a path without a handler for the method, 404 for no such path.
		const known = ['test/invoice.pdf', 'test/big', 'test/plain', 'setup/run'].includes(route);
		return this.send(ctx, known ? 405 : 404, '', {});
	}

	private sink(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		segments: string[],
		body: Buffer,
	): void {
		const answer = (status: number, text: string) => {
			res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' });
			res.end(text);
		};
		if (req.method === 'GET') return answer(200, JSON.stringify(this.state.sink));
		if (req.method !== 'POST') return answer(405, '{"error":"GET or POST only"}');
		let value: unknown;
		try {
			value = JSON.parse(body.toString('utf8'));
		} catch {
			return answer(400, '{"error":"the body is not JSON"}');
		}
		this.state.sink.push({ path: `/${segments.join('/')}`, body: value });
		return answer(200, '{"ok":true}');
	}

	private send(
		ctx: Ctx,
		status: number,
		body: string | Buffer,
		headers: Record<string, string>,
	): void {
		const settings = this.state.settings;
		let data = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
		const pad = settings.oversizeBytes ?? 0;
		if (data.length < pad) data = Buffer.concat([data, Buffer.alloc(pad - data.length, 0x20)]);
		const out: Record<string, string> = { ...headers, 'Content-Length': String(data.length) };
		if (out['Content-Type'] && settings.charsetHeader) {
			out['Content-Type'] = out['Content-Type'].replace(
				/charset=utf-8/i,
				`charset=${settings.charsetHeader}`,
			);
		}
		ctx.entry.status = status;
		ctx.res.writeHead(status, out);
		if (settings.dripMs && !ctx.entry.path.endsWith('/$metadata')) {
			return this.drip(ctx.res, data, settings.dripMs);
		}
		ctx.res.end(data);
	}

	private drip(res: http.ServerResponse, data: Buffer, ms: number): void {
		let sent = 0;
		const timer = setInterval(() => {
			if (sent === data.length) {
				clearInterval(timer);
				res.end();
				return;
			}
			res.write(data.subarray(sent, sent + 1));
			sent++;
		}, ms);
		res.once('close', () => clearInterval(timer));
	}

	private json(
		ctx: Ctx,
		status: number,
		value: unknown,
		headers: Record<string, string> = {},
	): void {
		const settings = this.state.settings;
		const text = JSON.stringify(settings.pollutionKeys ? pollute(value) : value);
		this.send(ctx, status, (settings.bomJson ? '\uFEFF' : '') + text, {
			'Content-Type': JSON_TYPE,
			...headers,
		});
	}

	private error(ctx: Ctx, status: number, code: string, message: string): void {
		if (ctx.json)
			return this.json(ctx, status, {
				'odata.error': { code, message: { lang: 'en', value: message } },
			});
		const xml =
			'<?xml version="1.0" encoding="UTF-8"?><m:error xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">' +
			`<m:code>${escapeXml(code)}</m:code><m:message xml:lang="en">${escapeXml(message)}</m:message></m:error>`;
		return this.send(ctx, status, xml, { 'Content-Type': XML_TYPE });
	}
}

/** Starts the mock on a random loopback port unless told otherwise. */
export async function startMockOData(options: MockODataOptions = {}): Promise<MockOData> {
	const { https: tls, host = '127.0.0.1', port = 0, ...settings } = options;
	const mock = new MockServer(settings, tls !== undefined);
	const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
		mock.handle(req, res).catch((error: unknown) => {
			if (!res.headersSent) res.writeHead(500, { 'Content-Type': TEXT_TYPE });
			res.end(`Mock failure: ${String(error)}`);
		});
	};
	const server = tls
		? https.createServer({ key: tls.key, cert: tls.cert }, listener)
		: http.createServer(listener);
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, () => resolve());
	});
	const { port: actualPort } = server.address() as AddressInfo;
	const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
	return {
		url: `${tls ? 'https' : 'http'}://${shownHost}:${actualPort}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
		log: mock.log,
		state: mock.state,
		set: (s) => mock.set(s),
		addRow: (set, fields) => mock.addRow(set, fields),
	};
}
