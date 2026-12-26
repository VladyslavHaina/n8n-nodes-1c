import { createHash, timingSafeEqual } from 'crypto';
import {
	COOKIE_NAME,
	EXCHANGE_FILE_LIMIT,
	EXCHANGE_MAX_FILE_BYTES,
	EXCHANGE_MAX_SESSION_BYTES,
	EXCHANGE_MAX_TOTAL_BYTES,
	EXCHANGE_MIN_PASSWORD,
	LOGIN_FAILURES_MAP_MAX,
	LOGIN_FAILURES_MAX,
	LOGIN_KNOWN_MAX,
	LOGIN_LOCK_MS,
	LOGIN_NAMES_PER_ADDRESS,
	MAX_SESSIONS,
	SESSION_IDLE_MS,
	SUPPORTED_VERSIONS,
} from '../constants';
import { httpsAddress, isPrivateCaller } from '../credentials';
import type { ExchangeConfig, ExchangeRequest, ExchangeResponse, ExchangeResult } from '../types';

export type { ExchangeRequest, ExchangeResponse, ExchangeResult } from '../types';

const TEXT = 'text/plain; charset=utf-8';
const XML = 'application/xml; charset=utf-8';
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const FILE_NAME = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_\-.]+)*\.[A-Za-z0-9]{1,10}$/;
const CATALOG_MODES = ['checkauth', 'init', 'file', 'import', 'deactivate', 'complete'];
const SALE_MODES = [
	'checkauth',
	'init',
	'query',
	'success',
	'file',
	'import',
	'deactivate',
	'complete',
];

export interface ExchangeFile {
	parts: Buffer[];
	bytes: number;
}

export interface ExchangeSession {
	id: string;
	sessid: string;
	type: 'catalog' | 'sale';
	ip: string;
	credentialHash: string;
	lastSeen: number;
	files: Map<string, ExchangeFile>;
	bytes: number;
}

export interface LoginFailures {
	count: number;
	first: number;
}

export class ExchangeState {
	readonly sessions = new Map<string, ExchangeSession>();
	readonly failures = new Map<string, LoginFailures>();
	/** Failure keys that logged in, oldest first. */
	readonly loggedIn = new Set<string>();
}

export function clientAddress(ip: string): string {
	return ip.replace(/^::ffff:/i, '');
}

/** The login-failure key: the IPv4 address, or the /64 prefix of an IPv6 address. */
export function failureKey(ip: string): string {
	const address = clientAddress(ip);
	if (!address.includes(':')) return address;
	return ipv6Prefix64(address.split('%')[0]) ?? address;
}

/** 10.2 step 3: the 403 answer for plain HTTP from outside, or for a client address that is not an IP. */
export function transportCheck(
	scheme: string,
	ip: string,
	headers: object,
	webhookUrl?: string,
): ExchangeResponse | undefined {
	if (scheme !== 'https' && !isPrivateCaller(ip, headers, webhookUrl)) {
		const address = httpsAddress(webhookUrl);
		return text(
			403,
			`failure\nHTTPS is required${address && `: use ${address}`} (behind a TLS proxy, send X-Forwarded-Proto and set N8N_PROXY_HOPS)`,
		);
	}
	if (!isIpAddress(ip)) {
		return text(
			403,
			'failure\nThe client address is not an IP address (check N8N_PROXY_HOPS and the X-Forwarded-For header the proxy sends)',
		);
	}
	return undefined;
}

// node:net may not be imported in a verified node; the URL parser checks an IPv6 address as strictly as net.isIP.
function isIpAddress(ip: string): boolean {
	if (IPV4.test(ip)) return true;
	const address = ip.split('%')[0];
	if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(':')) return false;
	try {
		new URL(`http://[${address}]`);
		return true;
	} catch {
		return false;
	}
}

export function couldNotRead(fileName: string): ExchangeResponse {
	return text(200, `failure\nCould not read ${fileName}`);
}

export function handle(
	state: ExchangeState,
	cfg: ExchangeConfig,
	req: ExchangeRequest,
	random: (n: number) => Buffer,
): ExchangeResult {
	const warnings: string[] = [];
	sweep(state, req.now, warnings);
	const result = dispatch(state, cfg, req, random, warnings);
	return warnings.length > 0 ? { ...result, warnings } : result;
}

function dispatch(
	state: ExchangeState,
	cfg: ExchangeConfig,
	req: ExchangeRequest,
	random: (n: number) => Buffer,
	warnings: string[],
): ExchangeResult {
	const ip = clientAddress(req.ip);
	if (!cfg.user || !cfg.password) {
		return answer('failure\nThe exchange is not configured in n8n', 503);
	}
	// Only the address limits wrong logins, so a botnet's guesses are stopped by the password's length alone.
	if (cfg.password.length < EXCHANGE_MIN_PASSWORD) {
		return answer(
			`failure\nThe exchange password in n8n has fewer than ${EXCHANGE_MIN_PASSWORD} characters`,
			503,
		);
	}

	const type =
		req.query.type === 'catalog' || req.query.type === 'sale' ? req.query.type : undefined;
	const mode = req.query.mode ?? '';
	const modes = type === 'catalog' ? CATALOG_MODES : SALE_MODES;
	if (!type || !modes.includes(mode) || req.method !== (mode === 'file' ? 'POST' : 'GET')) {
		return answer('failure\nUnsupported request');
	}

	const login = req.authorization === undefined ? undefined : basicLogin(req.authorization);
	const address = failureKey(ip);
	const key = `${address} ${login ? sha256(login.user).toString('hex') : ''}`;
	const credentialHash = sha256(`${cfg.user}\0${cfg.password}`).toString('hex');
	const session =
		mode === 'checkauth' ? undefined : findSession(state, req.cookie, type, ip, credentialHash);
	// A locked key gets no comparison and a request without a login skips the lock.
	// A live session goes on unless its login is wrong.
	if (!session && req.authorization !== undefined && lockedOut(state, address, key)) {
		return answer('failure\nToo many failed logins', 429);
	}
	if (req.authorization !== undefined && !credentialsMatch(cfg, login)) {
		if (session && lockedOut(state, address, key)) {
			return answer('failure\nToo many failed logins', 429);
		}
		recordFailure(state, key, req.now);
		if (state.failures.get(key)?.count === LOGIN_FAILURES_MAX) {
			warnings.push(
				`${LOGIN_FAILURES_MAX} wrong exchange logins from ${address}: locked for a while.`,
			);
		}
		return wrongLogin();
	}
	if (mode === 'checkauth') {
		// No Authorization header is a challenge, not a failed login.
		if (req.authorization === undefined) return wrongLogin();
		remember(state, key);
		const opened = openSession(state, type, ip, credentialHash, req.now, random, warnings);
		const timestamp = Math.floor(req.now / 1000);
		return answer(
			['success', COOKIE_NAME, opened.id, `sessid=${opened.sessid}`, `timestamp=${timestamp}`].join(
				'\n',
			),
		);
	}

	if (!session) return answer('failure\nSession expired; start the exchange again');
	session.lastSeen = req.now;

	if (mode === 'init') return answer(initLines(session, req.query.version));
	if (mode === 'query') {
		return { response: { status: 200, body: emptyOrders(req.now), contentType: XML } };
	}
	if (mode === 'success') return answer('success');
	if (mode === 'deactivate' || mode === 'complete') {
		endSession(state, session, warnings);
		return answer('success');
	}
	if (type === 'sale') {
		return answer(
			'failure\nThis node does not accept orders from 1C; turn off order upload in the exchange settings',
		);
	}
	return mode === 'file'
		? upload(state, session, req.query.filename, req.body)
		: importFile(session, req.query.filename);
}

function upload(
	state: ExchangeState,
	session: ExchangeSession,
	name: string | undefined,
	body: Buffer | undefined,
): ExchangeResult {
	if (!isValidFileName(name)) return answer('failure\nInvalid file name');
	// 1C treats any answer but success to an upload as fatal, so pictures and attachments are discarded.
	if (!/\.xml$/i.test(name)) return answer('success');
	if (body === undefined) {
		return { ...answer('failure\nCould not read the upload'), needsBody: true };
	}
	const file = session.files.get(name);
	if (!file && body[0] === 0x50 && body[1] === 0x4b) {
		return answer('failure\nZip is not supported; turn off zip compression');
	}
	let totalBytes = 0;
	for (const other of state.sessions.values()) totalBytes += other.bytes;
	if (
		body.length > EXCHANGE_FILE_LIMIT ||
		(file?.bytes ?? 0) + body.length > EXCHANGE_MAX_FILE_BYTES ||
		session.bytes + body.length > EXCHANGE_MAX_SESSION_BYTES ||
		totalBytes + body.length > EXCHANGE_MAX_TOTAL_BYTES
	) {
		if (file) dropFile(session, name, file);
		return answer('failure\nFile too large');
	}
	const target = file ?? { parts: [], bytes: 0 };
	target.parts.push(body);
	target.bytes += body.length;
	session.bytes += body.length;
	session.files.set(name, target);
	return answer('success');
}

function importFile(session: ExchangeSession, name: string | undefined): ExchangeResult {
	if (typeof name !== 'string' || !/\.xml$/i.test(name)) return answer('success');
	const file = session.files.get(name);
	if (!file) return answer('failure\nUnknown file');
	dropFile(session, name, file);
	return {
		response: text(200, 'success'),
		imported: { fileName: name, xml: Buffer.concat(file.parts, file.bytes) },
	};
}

function isValidFileName(name: string | undefined): name is string {
	if (typeof name !== 'string' || name.length > 200 || !FILE_NAME.test(name)) return false;
	const segments = name.split('/');
	return segments.length <= 5 && segments.every((segment) => segment !== '.' && segment !== '..');
}

function dropFile(session: ExchangeSession, name: string, file: ExchangeFile): void {
	session.files.delete(name);
	session.bytes -= file.bytes;
}

function initLines(session: ExchangeSession, version: string | undefined): string {
	const lines = ['zip=no', `file_limit=${EXCHANGE_FILE_LIMIT}`];
	if (version !== undefined) {
		lines.push(
			`sessid=${session.sessid}`,
			`version=${SUPPORTED_VERSIONS.includes(version) ? version : '2.08'}`,
		);
	}
	return lines.join('\n');
}

function emptyOrders(now: number): string {
	const generatedAt = new Date(now).toISOString().slice(0, 19);
	return (
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		`<КоммерческаяИнформация ВерсияСхемы="2.05" ДатаФормирования="${generatedAt}"></КоммерческаяИнформация>`
	);
}

function basicLogin(authorization: string): { user: string; password: string } | undefined {
	const match = /^Basic\s+(\S+)$/i.exec(authorization.trim());
	const decoded = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
	const colon = decoded.indexOf(':');
	if (colon < 0) return undefined;
	return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

function credentialsMatch(
	cfg: ExchangeConfig,
	login: { user: string; password: string } | undefined,
): boolean {
	const { user, password } = login ?? { user: '', password: '' };
	// Both comparisons always run, so the timing does not tell which part was wrong.
	const userMatches = timingSafeEqual(sha256(user), sha256(cfg.user));
	const passwordMatches = timingSafeEqual(sha256(password), sha256(cfg.password));
	return userMatches && passwordMatches;
}

function sha256(value: string): Buffer {
	return createHash('sha256').update(value, 'utf8').digest();
}

/** True when this key is locked, or is new and never logged in while its address holds too many names. */
function lockedOut(state: ExchangeState, address: string, key: string): boolean {
	const failures = state.failures.get(key);
	if (failures) return failures.count >= LOGIN_FAILURES_MAX;
	if (state.loggedIn.has(key)) return false;
	let names = 0;
	for (const other of state.failures.keys()) {
		if (other.startsWith(`${address} `)) names += 1;
	}
	return names >= LOGIN_NAMES_PER_ADDRESS;
}

function remember(state: ExchangeState, key: string): void {
	state.loggedIn.delete(key);
	state.loggedIn.add(key);
	if (state.loggedIn.size > LOGIN_KNOWN_MAX) {
		const [oldest] = state.loggedIn;
		state.loggedIn.delete(oldest);
	}
}

function oldestUnlocked(state: ExchangeState): string | undefined {
	for (const [key, failures] of state.failures) {
		if (failures.count < LOGIN_FAILURES_MAX) return key;
	}
	return undefined;
}

function recordFailure(state: ExchangeState, key: string, now: number): void {
	const failures = state.failures.get(key);
	if (failures) {
		failures.count += 1;
		return;
	}
	if (state.failures.size >= LOGIN_FAILURES_MAP_MAX) {
		// An unlocked key goes first. A map full of locked keys drops its oldest, so a flood cannot lock out 1C.
		const [oldest] = state.failures.keys();
		state.failures.delete(oldestUnlocked(state) ?? oldest);
	}
	state.failures.set(key, { count: 1, first: now });
}

function openSession(
	state: ExchangeState,
	type: 'catalog' | 'sale',
	ip: string,
	credentialHash: string,
	now: number,
	random: (n: number) => Buffer,
	warnings: string[],
): ExchangeSession {
	if (state.sessions.size >= MAX_SESSIONS) {
		const oldestIdle = [...state.sessions.values()].reduce((a, b) =>
			b.lastSeen < a.lastSeen ? b : a,
		);
		endSession(state, oldestIdle, warnings);
	}
	const session: ExchangeSession = {
		id: random(32).toString('hex'),
		sessid: random(16).toString('hex'),
		type,
		ip,
		credentialHash,
		lastSeen: now,
		files: new Map(),
		bytes: 0,
	};
	state.sessions.set(session.id, session);
	return session;
}

function findSession(
	state: ExchangeState,
	cookie: string | undefined,
	type: 'catalog' | 'sale',
	ip: string,
	credentialHash: string,
): ExchangeSession | undefined {
	for (const pair of (cookie ?? '').split(';')) {
		const eq = pair.indexOf('=');
		if (eq < 0 || pair.slice(0, eq).trim() !== COOKIE_NAME) continue;
		const session = state.sessions.get(pair.slice(eq + 1).trim());
		return session?.type === type && session.ip === ip && session.credentialHash === credentialHash
			? session
			: undefined;
	}
	return undefined;
}

function sweep(state: ExchangeState, now: number, warnings: string[]): void {
	for (const [key, failures] of state.failures) {
		if (now - failures.first >= LOGIN_LOCK_MS) state.failures.delete(key);
	}
	for (const session of state.sessions.values()) {
		if (now - session.lastSeen >= SESSION_IDLE_MS) endSession(state, session, warnings);
	}
}

function endSession(state: ExchangeState, session: ExchangeSession, warnings: string[]): void {
	state.sessions.delete(session.id);
	if (session.files.size > 0) {
		warnings.push(
			`1C uploaded ${session.files.size} file(s) but never asked to import them. In the 1C exchange node settings, turn off 'export files without waiting for import confirmation' (ВыгружатьФайлыБезОжиданияПодтвержденияИмпортаСервером).`,
		);
	}
}

function ipv6Prefix64(address: string): string | undefined {
	const halves = address.split('::');
	if (halves.length > 2) return undefined;
	const head = halves[0] === '' ? [] : halves[0].split(':');
	const tail = halves.length === 1 || halves[1] === '' ? [] : halves[1].split(':');
	const zeros = 8 - head.length - tail.length;
	if (halves.length === 1 ? zeros !== 0 : zeros < 1) return undefined;
	const groups = [...head, ...new Array<string>(zeros).fill('0'), ...tail];
	if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
	return `${groups
		.slice(0, 4)
		.map((group) => parseInt(group, 16).toString(16))
		.join(':')}::/64`;
}

function text(status: number, body: string): ExchangeResponse {
	return { status, body, contentType: TEXT };
}

function answer(body: string, status = 200): ExchangeResult {
	return { response: text(status, body) };
}

function wrongLogin(): ExchangeResult {
	return {
		response: {
			...text(401, 'failure\nWrong login or password'),
			headers: { 'WWW-Authenticate': 'Basic realm="1C exchange"' },
		},
	};
}
