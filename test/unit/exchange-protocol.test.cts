import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import {
	clientAddress,
	couldNotRead,
	ExchangeState,
	failureKey,
	handle,
	transportCheck,
} from '../../nodes/shared/commerceml/protocol';
import type { ExchangeRequest, ExchangeResult } from '../../nodes/shared/commerceml/protocol';
import {
	COOKIE_NAME,
	EXCHANGE_FILE_LIMIT,
	EXCHANGE_MAX_FILE_BYTES,
	EXCHANGE_MAX_SESSION_BYTES,
	EXCHANGE_MAX_TOTAL_BYTES,
	LOGIN_FAILURES_MAP_MAX,
	LOGIN_FAILURES_MAX,
	LOGIN_KNOWN_MAX,
	LOGIN_LOCK_MS,
	LOGIN_NAMES_PER_ADDRESS,
	MAX_SESSIONS,
	SESSION_IDLE_MS,
} from '../../nodes/shared/constants';

const cfg = { user: 'site', password: 'long-secret-of-20-chars' };
const T0 = Date.UTC(2026, 10, 24, 9, 30, 0);
const IP = '192.0.2.10';
const TEXT = 'text/plain; charset=utf-8';
const SUCCESS = { status: 200, body: 'success', contentType: TEXT };
const EXPIRED = 'failure\nSession expired; start the exchange again';
const WRONG_LOGIN = {
	status: 401,
	body: 'failure\nWrong login or password',
	contentType: TEXT,
	headers: { 'WWW-Authenticate': 'Basic realm="1C exchange"' },
};

function basic(user: string, password: string): string {
	return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}
const GOOD = basic(cfg.user, cfg.password);
const BAD = basic(cfg.user, 'wrong');
const LOCKED = {
	response: { status: 429, body: 'failure\nToo many failed logins', contentType: TEXT },
};

/** The failure-map key of a login sent as this user from this address. */
function keyOf(ip: string, user = cfg.user): string {
	return `${failureKey(ip)} ${createHash('sha256').update(user, 'utf8').digest('hex')}`;
}

function neverImported(count: number): string {
	return `1C uploaded ${count} file(s) but never asked to import them. In the 1C exchange node settings, turn off 'export files without waiting for import confirmation' (ВыгружатьФайлыБезОжиданияПодтвержденияИмпортаСервером).`;
}

function call(
	state: ExchangeState,
	query: Record<string, string>,
	extra: Partial<ExchangeRequest> = {},
): ExchangeResult {
	const method = query.mode === 'file' ? 'POST' : 'GET';
	return handle(state, cfg, { method, query, ip: IP, now: T0, ...extra }, randomBytes);
}

/** Runs checkauth and returns the Cookie header 1C sends afterwards. */
function login(
	state: ExchangeState,
	type = 'catalog',
	extra: Partial<ExchangeRequest> = {},
): string {
	const { response } = call(state, { type, mode: 'checkauth' }, { authorization: GOOD, ...extra });
	assert.equal(response.status, 200);
	const [, name, id] = response.body.split('\n');
	return `${name}=${id}`;
}

function sessionOf(state: ExchangeState, cookie: string) {
	const session = state.sessions.get(cookie.split('=')[1]);
	assert.ok(session);
	return session;
}

function upload(state: ExchangeState, cookie: string, filename: string, body: Buffer): string {
	return call(state, { type: 'catalog', mode: 'file', filename }, { cookie, body }).response.body;
}

/** Fills the failure map with locked keys from other addresses, as a flood of failed logins does. */
function fillWithLocked(state: ExchangeState): void {
	for (let i = 0; i < LOGIN_FAILURES_MAP_MAX; i++) {
		state.failures.set(keyOf(`198.18.${i >> 8}.${i & 255}`), {
			count: LOGIN_FAILURES_MAX,
			first: T0,
		});
	}
}

test('clientAddress strips only a leading ::ffff:', () => {
	assert.equal(clientAddress('::ffff:203.0.113.7'), '203.0.113.7');
	assert.equal(clientAddress('203.0.113.7'), '203.0.113.7');
	assert.equal(clientAddress('2001:db8::ffff:1'), '2001:db8::ffff:1');
	assert.equal(clientAddress('::1'), '::1');
});

test('failureKey keeps an IPv4 address and keys IPv6 by its /64', () => {
	assert.equal(failureKey('203.0.113.7'), '203.0.113.7');
	assert.equal(failureKey('::ffff:203.0.113.7'), '203.0.113.7');
	assert.equal(failureKey('2001:db8:0:1::a'), '2001:db8:0:1::/64');
	assert.equal(failureKey('2001:0DB8:0000:0001:0:0:0:b'), '2001:db8:0:1::/64');
	assert.equal(failureKey('2001:db8:0:1:ffff:ffff:ffff:ffff'), '2001:db8:0:1::/64');
	assert.equal(failureKey('2001:db8:0:2::a'), '2001:db8:0:2::/64');
	assert.equal(failureKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
	assert.equal(failureKey('::1'), '0:0:0:0::/64');
});

test('transportCheck refuses plain http from outside and through a proxy', () => {
	const refused = {
		status: 403,
		body: 'failure\nHTTPS is required (behind a TLS proxy, send X-Forwarded-Proto and set N8N_PROXY_HOPS)',
		contentType: TEXT,
	};
	for (const ip of ['203.0.113.7', '127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) {
		const own = ip === '203.0.113.7' ? refused : undefined;
		assert.equal(transportCheck('https', ip, {}), undefined, ip);
		assert.deepEqual(transportCheck('http', ip, { host: 'n8n:5678' }), own, ip);
		assert.deepEqual(transportCheck('http', ip, { host: 'n8n:5678', via: '1.1 p' }), refused, ip);
	}
});

test('transportCheck refuses a client address that is not an IP', () => {
	const refused = {
		status: 403,
		body: 'failure\nThe client address is not an IP address (check N8N_PROXY_HOPS and the X-Forwarded-For header the proxy sends)',
		contentType: TEXT,
	};
	for (const ip of [
		'tok-A',
		'',
		'203.0.113.7, 198.51.100.1',
		'z'.repeat(15000),
		'127.1',
		'::1]/x',
	]) {
		assert.deepEqual(transportCheck('https', ip, {}), refused, ip.slice(0, 30));
	}
	for (const ip of ['2001:db8::1', '::ffff:203.0.113.7', 'fe80::1%eth0']) {
		assert.equal(transportCheck('https', ip, {}), undefined, ip);
	}
});

test('an empty configured user or password answers 503 and compares nothing', () => {
	for (const config of [
		{ user: '', password: 'long-secret-of-20-chars' },
		{ user: 'site', password: '' },
	]) {
		const state = new ExchangeState();
		const query = { type: 'catalog', mode: 'checkauth' };
		const result = handle(
			state,
			config,
			{ method: 'GET', query, authorization: BAD, ip: IP, now: T0 },
			randomBytes,
		);
		assert.deepEqual(result, {
			response: {
				status: 503,
				body: 'failure\nThe exchange is not configured in n8n',
				contentType: TEXT,
			},
		});
		assert.equal(state.failures.size, 0);
	}
});

test('a configured password under 20 characters answers 503 and compares nothing', () => {
	const state = new ExchangeState();
	const config = { user: 'site', password: 'x'.repeat(19) };
	const authorization = basic(config.user, config.password);
	const result = handle(
		state,
		config,
		{
			method: 'GET',
			query: { type: 'catalog', mode: 'checkauth' },
			authorization,
			ip: IP,
			now: T0,
		},
		randomBytes,
	);
	assert.deepEqual(result.response, {
		status: 503,
		body: 'failure\nThe exchange password in n8n has fewer than 20 characters',
		contentType: TEXT,
	});
	assert.equal(state.sessions.size, 0);
	assert.equal(state.failures.size, 0);
});

test('checkauth answers success, the cookie name and value, sessid and timestamp', () => {
	const state = new ExchangeState();
	const query = { type: 'catalog', mode: 'checkauth' };
	const fixed = (n: number) => Buffer.alloc(n, 0xab);
	const result = handle(
		state,
		cfg,
		{ method: 'GET', query, authorization: GOOD, ip: IP, now: T0 },
		fixed,
	);
	const id = 'ab'.repeat(32);
	assert.deepEqual(result, {
		response: {
			status: 200,
			body: `success\n${COOKIE_NAME}\n${id}\nsessid=${'ab'.repeat(16)}\ntimestamp=${T0 / 1000}`,
			contentType: TEXT,
		},
	});
	assert.equal(state.sessions.get(id)?.type, 'catalog');
	assert.equal(state.sessions.get(id)?.ip, IP);
});

test('Basic credentials are read as UTF-8 and split at the first colon', () => {
	const config = { user: 'сайт', password: 'пароль:длинный-и-случайный' };
	const query = { type: 'catalog', mode: 'checkauth' };
	const authorization = basic(config.user, config.password);
	const result = handle(
		new ExchangeState(),
		config,
		{ method: 'GET', query, authorization, ip: IP, now: T0 },
		randomBytes,
	);
	assert.equal(result.response.status, 200);
});

test('a wrong login answers 401 with a challenge and counts; a missing header is not counted', () => {
	const state = new ExchangeState();
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	const counted = () => [...state.failures.values()].reduce((sum, { count }) => sum + count, 0);
	for (const authorization of [BAD, basic('other', cfg.password), 'Bearer x', 'Basic !!!']) {
		assert.deepEqual(
			call(state, checkauth, { authorization }).response,
			WRONG_LOGIN,
			authorization,
		);
	}
	assert.equal(counted(), 4);
	assert.deepEqual(call(state, checkauth).response, WRONG_LOGIN);
	assert.equal(counted(), 4);
});

test('the 10th failure locks the address and user name until the lock time ends; a live session goes on', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	for (let i = 1; i <= LOGIN_FAILURES_MAX; i++) {
		assert.equal(call(state, checkauth, { authorization: BAD, now: T0 + i }).response.status, 401);
	}
	assert.deepEqual(call(state, checkauth, { authorization: GOOD, now: T0 + 20 }), LOCKED);
	const init = { type: 'catalog', mode: 'init' };
	assert.match(call(state, init, { cookie, now: T0 + 21 }).response.body, /^zip=no\n/);
	assert.match(
		call(state, init, { cookie, authorization: GOOD, now: T0 + 21 }).response.body,
		/^zip=no\n/,
	);
	assert.deepEqual(call(state, init, { cookie, authorization: BAD, now: T0 + 21 }), LOCKED);
	assert.equal(
		call(state, checkauth, { authorization: GOOD, ip: '192.0.2.11', now: T0 + 22 }).response.status,
		200,
	);
	assert.deepEqual(
		call(state, checkauth, { authorization: GOOD, now: T0 + 1 + LOGIN_LOCK_MS - 1 }),
		LOCKED,
	);
	assert.equal(
		call(state, checkauth, { authorization: GOOD, now: T0 + 1 + LOGIN_LOCK_MS }).response.status,
		200,
	);
	assert.equal(state.failures.size, 0);
});

test('many wrong logins from one address give one warning, without the name or the password', () => {
	const state = new ExchangeState();
	const warnings: string[] = [];
	for (let i = 0; i < LOGIN_FAILURES_MAX * 2; i++) {
		const result = call(state, { type: 'catalog', mode: 'checkauth' }, { authorization: BAD });
		warnings.push(...(result.warnings ?? []));
	}
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /^10 wrong exchange logins from \S+: locked for a while\.$/);
});

test('failures from one IPv6 /64 share one key and lock the whole /64', () => {
	const state = new ExchangeState();
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	for (let i = 1; i <= LOGIN_FAILURES_MAX; i++) {
		call(state, checkauth, { authorization: BAD, ip: `2001:db8:0:1::${i.toString(16)}` });
	}
	assert.deepEqual([...state.failures.keys()], [keyOf('2001:db8:0:1::a')]);
	assert.equal(
		call(state, checkauth, { authorization: GOOD, ip: '2001:db8:0:1:abcd::1' }).response.status,
		429,
	);
	assert.equal(
		call(state, checkauth, { authorization: GOOD, ip: '2001:db8:0:2::1' }).response.status,
		200,
	);
});

test(
	'the failure map stays under its cap and drops the oldest unlocked key first',
	{ timeout: 60000 },
	() => {
		const state = new ExchangeState();
		const checkauth = { type: 'catalog', mode: 'checkauth' };
		const ipOf = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
		for (let i = 0; i < LOGIN_FAILURES_MAX; i++) {
			call(state, checkauth, { authorization: BAD, ip: ipOf(0) });
		}
		for (let i = 1; i <= LOGIN_FAILURES_MAP_MAX; i++) {
			call(state, checkauth, { authorization: BAD, ip: ipOf(i) });
		}
		assert.deepEqual(call(state, checkauth, { authorization: GOOD, ip: ipOf(0) }), LOCKED);
		assert.equal(state.failures.size, LOGIN_FAILURES_MAP_MAX);
		assert.equal(state.failures.has(keyOf(ipOf(1))), false);
		assert.equal(state.failures.has(keyOf(ipOf(2))), true);
	},
);

test('a failure map full of locked keys drops its oldest for a new key, so 1C still logs in', () => {
	const state = new ExchangeState();
	fillWithLocked(state);
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	assert.equal(call(state, checkauth, { authorization: GOOD }).response.status, 200);
	assert.deepEqual(call(state, checkauth, { authorization: BAD }).response, WRONG_LOGIN);
	assert.equal(state.failures.has(keyOf('198.18.0.0')), false);
	assert.equal(state.failures.get(keyOf(IP))?.count, 1);
	assert.equal(state.failures.size, LOGIN_FAILURES_MAP_MAX);
});

test('wrong logins under another user name leave the exchange user unlocked', () => {
	const state = new ExchangeState();
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	for (let i = 0; i < LOGIN_FAILURES_MAX; i++) {
		call(state, checkauth, { authorization: basic('outsider', `guess-${i}`) });
		call(state, checkauth, { authorization: 'Bearer x' });
	}
	assert.deepEqual(call(state, checkauth, { authorization: basic('outsider', 'again') }), LOCKED);
	assert.deepEqual(call(state, checkauth, { authorization: 'Basic !!!' }), LOCKED);
	assert.equal(call(state, checkauth, { authorization: GOOD }).response.status, 200);
});

test('a key in a map full of locked keys logs in until its own failures lock it', () => {
	const state = new ExchangeState();
	login(state);
	fillWithLocked(state);
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	assert.equal(call(state, checkauth, { authorization: GOOD }).response.status, 200);
	assert.equal(
		call(state, checkauth, { authorization: GOOD, ip: '192.0.2.11' }).response.status,
		200,
	);
	for (let i = 0; i < LOGIN_FAILURES_MAX; i++) {
		assert.deepEqual(call(state, checkauth, { authorization: BAD }).response, WRONG_LOGIN);
	}
	assert.deepEqual(call(state, checkauth, { authorization: GOOD }), LOCKED);
	assert.equal(state.failures.size, LOGIN_FAILURES_MAP_MAX);
});

test('only the last LOGIN_KNOWN_MAX keys that logged in get past an address full of names', () => {
	const state = new ExchangeState();
	const ipOf = (i: number) => `10.0.${i >> 8}.${i & 255}`;
	for (let i = 0; i <= LOGIN_KNOWN_MAX; i++) login(state, 'catalog', { ip: ipOf(i) });
	// Logging in again makes ipOf(1) the newest, so the next new key drops ipOf(2).
	login(state, 'catalog', { ip: ipOf(1) });
	login(state, 'catalog', { ip: ipOf(LOGIN_KNOWN_MAX + 1) });
	for (const i of [0, 1, 2, 3, LOGIN_KNOWN_MAX + 1]) {
		for (let j = 0; j < LOGIN_NAMES_PER_ADDRESS; j++) {
			state.failures.set(keyOf(ipOf(i), `guess-${j}`), { count: 1, first: T0 });
		}
	}
	const status = (i: number) =>
		call(state, { type: 'catalog', mode: 'checkauth' }, { authorization: GOOD, ip: ipOf(i) })
			.response.status;
	assert.deepEqual([0, 1, 2, 3, LOGIN_KNOWN_MAX + 1].map(status), [429, 200, 429, 200, 200]);
});

test('an address holds at most LOGIN_NAMES_PER_ADDRESS user names; then new ones get 429', () => {
	const state = new ExchangeState();
	login(state);
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	const other = '192.0.2.11';
	for (const ip of [IP, other]) {
		for (let i = 0; i < LOGIN_NAMES_PER_ADDRESS; i++) {
			const authorization = basic(`guess-${i}`, 'x');
			assert.deepEqual(call(state, checkauth, { authorization, ip }).response, WRONG_LOGIN);
		}
	}
	assert.deepEqual(call(state, checkauth, { authorization: basic('guess-new', 'x') }), LOCKED);
	assert.deepEqual(call(state, checkauth, { authorization: 'Basic !!!' }), LOCKED);
	// The key that logged in from this address before still gets in; one that never did, does not.
	assert.equal(call(state, checkauth, { authorization: GOOD }).response.status, 200);
	assert.deepEqual(call(state, checkauth, { authorization: GOOD, ip: other }), LOCKED);
	assert.deepEqual(
		call(state, checkauth, { authorization: basic('guess-new', 'x'), ip: '192.0.2.12' }).response,
		WRONG_LOGIN,
	);
	assert.equal(state.failures.size, 2 * LOGIN_NAMES_PER_ADDRESS + 1);
});

test('a checkauth without Authorization gets the 401 challenge, even from a locked address', () => {
	const state = new ExchangeState();
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	for (let i = 0; i < LOGIN_NAMES_PER_ADDRESS; i++) {
		call(state, checkauth, { authorization: basic(`guess-${i}`, 'x') });
	}
	fillWithLocked(state);
	assert.deepEqual(call(state, checkauth).response, WRONG_LOGIN);
	assert.deepEqual(call(state, checkauth, { authorization: 'Bearer x' }), LOCKED);
});

test('init answers exactly two lines, and four when the query has version', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const { sessid } = sessionOf(state, cookie);
	const init = (query: Record<string, string>) =>
		call(state, { type: 'catalog', mode: 'init', ...query }, { cookie }).response;
	assert.deepEqual(init({}), {
		status: 200,
		body: 'zip=no\nfile_limit=8388608',
		contentType: TEXT,
	});
	assert.equal(init({ sessid: '' }).body, 'zip=no\nfile_limit=8388608');
	assert.equal(
		init({ version: '2.09' }).body,
		`zip=no\nfile_limit=8388608\nsessid=${sessid}\nversion=2.09`,
	);
	assert.equal(
		init({ version: '3.1' }).body,
		`zip=no\nfile_limit=8388608\nsessid=${sessid}\nversion=2.08`,
	);
});

test('later steps need the session cookie, from the same address and for the same type', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const init = { type: 'catalog', mode: 'init' };
	assert.deepEqual(call(state, init).response, { status: 200, body: EXPIRED, contentType: TEXT });
	assert.equal(call(state, init, { cookie: `${COOKIE_NAME}=0123` }).response.body, EXPIRED);
	assert.equal(call(state, init, { cookie, ip: '192.0.2.99' }).response.body, EXPIRED);
	assert.equal(call(state, { type: 'sale', mode: 'init' }, { cookie }).response.body, EXPIRED);
	assert.match(call(state, init, { cookie: `other=1; ${cookie}` }).response.body, /^zip=no\n/);
});

test('an Authorization header on a later step must be valid', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const init = { type: 'catalog', mode: 'init' };
	assert.deepEqual(call(state, init, { cookie, authorization: BAD }).response, WRONG_LOGIN);
	assert.equal(state.failures.get(keyOf(IP))?.count, 1);
	assert.match(call(state, init, { cookie, authorization: GOOD }).response.body, /^zip=no\n/);
});

test('a session is accepted only under the login it was opened with', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const init = { method: 'GET' as const, query: { type: 'catalog', mode: 'init' }, cookie, ip: IP };
	// A rotated password, another user, or the draft credential of the test URL.
	for (const other of [
		{ user: cfg.user, password: 'rotated-secret-of-20-chars' },
		{ user: 'shop', password: cfg.password },
	]) {
		const result = handle(state, other, { ...init, now: T0 + 1 }, randomBytes);
		assert.equal(result.response.body, EXPIRED, other.user);
	}
	assert.match(
		handle(state, cfg, { ...init, now: T0 + 2 }, randomBytes).response.body,
		/^zip=no\n/,
	);
});

test('an XML upload asks for its body only once every check has passed', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const sale = login(state, 'sale');
	const file = { type: 'catalog', mode: 'file', filename: 'import0_1.xml' };
	assert.deepEqual(call(state, file, { cookie }), {
		response: { status: 200, body: 'failure\nCould not read the upload', contentType: TEXT },
		needsBody: true,
	});
	assert.equal(sessionOf(state, cookie).files.size, 0);

	for (let i = 0; i < LOGIN_FAILURES_MAX; i++) {
		call(state, { type: 'catalog', mode: 'checkauth' }, { authorization: BAD, ip: '192.0.2.20' });
	}
	const answers = [
		call(state, file),
		call(state, file, { authorization: GOOD, ip: '192.0.2.20' }),
		call(state, file, { cookie, authorization: BAD }),
		call(state, file, { cookie, method: 'GET' }),
		call(state, { ...file, filename: '../x.xml' }, { cookie }),
		call(state, { ...file, filename: 'import_files/ab/cd.jpg' }, { cookie }),
		call(state, { ...file, type: 'sale' }, { cookie: sale }),
	];
	assert.deepEqual(
		answers.map(({ response, needsBody }) => [response.status, response.body, needsBody]),
		[
			[200, EXPIRED, undefined],
			[429, 'failure\nToo many failed logins', undefined],
			[401, 'failure\nWrong login or password', undefined],
			[200, 'failure\nUnsupported request', undefined],
			[200, 'failure\nInvalid file name', undefined],
			[200, 'success', undefined],
			[
				200,
				'failure\nThis node does not accept orders from 1C; turn off order upload in the exchange settings',
				undefined,
			],
		],
	);
});

test('file parts are joined in order and import hands the file over once', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const xml = Buffer.from(
		'<?xml version="1.0" encoding="UTF-8"?><КоммерческаяИнформация/>',
		'utf8',
	);
	// Byte cuts, one of them inside a two-byte Cyrillic letter.
	for (const part of [xml.subarray(0, 39), xml.subarray(39, 40), xml.subarray(40)]) {
		assert.equal(upload(state, cookie, 'import0_1.xml', part), 'success');
	}
	const imported = call(
		state,
		{ type: 'catalog', mode: 'import', filename: 'import0_1.xml' },
		{ cookie },
	);
	assert.deepEqual(imported, { response: SUCCESS, imported: { fileName: 'import0_1.xml', xml } });
	const again = call(
		state,
		{ type: 'catalog', mode: 'import', filename: 'import0_1.xml' },
		{ cookie },
	);
	assert.equal(again.response.body, 'failure\nUnknown file');
	assert.equal(sessionOf(state, cookie).bytes, 0);
});

test('a zip body on an .xml name is refused', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
	assert.equal(
		upload(state, cookie, 'import0_1.xml', zip),
		'failure\nZip is not supported; turn off zip compression',
	);
	assert.equal(sessionOf(state, cookie).files.size, 0);
});

test('file names must match the strict pattern; other extensions are accepted and discarded', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const body = Buffer.from('<x/>');
	const refused = [
		'../x.xml',
		'/abs.xml',
		'a\\b.xml',
		'a/../b.xml',
		'a/./b.xml',
		'C:/x.xml',
		'a/b/c/d/e/f.xml',
		`${'a'.repeat(197)}.xml`,
		'x',
		'',
	];
	for (const name of refused)
		assert.equal(upload(state, cookie, name, body), 'failure\nInvalid file name', name);
	// 10.4: every non-XML extension gets success and is not stored, x.exe included.
	for (const name of [
		'import_files/ab/cd.jpg',
		'import_files/ab/cd.bmp',
		'import_files/ab/spec.pdf',
		'x.exe',
	]) {
		assert.equal(upload(state, cookie, name, body), 'success', name);
	}
	assert.equal(sessionOf(state, cookie).files.size, 0);
	assert.equal(sessionOf(state, cookie).bytes, 0);
	assert.equal(upload(state, cookie, 'a/b/c/d/e.XML', body), 'success');
	assert.equal(upload(state, cookie, `${'a'.repeat(196)}.xml`, body), 'success');
	assert.equal(sessionOf(state, cookie).files.size, 2);
});

test('parts, files, sessions and all sessions together are capped', { timeout: 60000 }, () => {
	const state = new ExchangeState();
	const part = Buffer.alloc(EXCHANGE_FILE_LIMIT, 0x20);
	const one = Buffer.from(' ');
	const fill = (cookie: string, name: string) => {
		for (let i = 0; i < EXCHANGE_MAX_FILE_BYTES / EXCHANGE_FILE_LIMIT; i++) {
			assert.equal(upload(state, cookie, name, part), 'success');
		}
	};
	assert.equal(EXCHANGE_MAX_SESSION_BYTES, 2 * EXCHANGE_MAX_FILE_BYTES);
	assert.equal(EXCHANGE_MAX_TOTAL_BYTES, 2 * EXCHANGE_MAX_SESSION_BYTES);

	const a = login(state);
	assert.equal(
		upload(state, a, 'big.xml', Buffer.alloc(EXCHANGE_FILE_LIMIT + 1, 0x20)),
		'failure\nFile too large',
	);
	fill(a, 'a1.xml');
	assert.equal(upload(state, a, 'a1.xml', one), 'failure\nFile too large');
	assert.equal(sessionOf(state, a).files.has('a1.xml'), false);
	fill(a, 'a1.xml');
	fill(a, 'a2.xml');
	assert.equal(upload(state, a, 'a3.xml', one), 'failure\nFile too large');

	const b = login(state);
	fill(b, 'b1.xml');
	fill(b, 'b2.xml');
	const c = login(state);
	assert.equal(upload(state, c, 'c1.xml', one), 'failure\nFile too large');
});

test('import answers success for a non-XML name and failure for an unknown XML file', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const picture = call(
		state,
		{ type: 'catalog', mode: 'import', filename: 'import_files/ab/cd.jpg' },
		{ cookie },
	);
	assert.deepEqual(picture, { response: SUCCESS });
	const unknown = call(
		state,
		{ type: 'catalog', mode: 'import', filename: 'offers0_1.xml' },
		{ cookie },
	);
	assert.equal(unknown.response.body, 'failure\nUnknown file');
});

test('complete and deactivate end the session and warn about XML never imported', () => {
	for (const mode of ['complete', 'deactivate']) {
		const state = new ExchangeState();
		const cookie = login(state);
		upload(state, cookie, 'import0_1.xml', Buffer.from('<a/>'));
		upload(state, cookie, 'offers0_1.xml', Buffer.from('<b/>'));
		const result = call(state, { type: 'catalog', mode }, { cookie });
		assert.deepEqual(result, { response: SUCCESS, warnings: [neverImported(2)] }, mode);
		assert.equal(call(state, { type: 'catalog', mode: 'init' }, { cookie }).response.body, EXPIRED);
	}
	const state = new ExchangeState();
	const cookie = login(state);
	assert.deepEqual(call(state, { type: 'catalog', mode: 'complete' }, { cookie }), {
		response: SUCCESS,
	});
});

test('a session expires after SESSION_IDLE_MS idle, and its XML never imported gives one warning', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const init = { type: 'catalog', mode: 'init' };
	upload(state, cookie, 'import0_1.xml', Buffer.from('<a/>'));
	const lastSeen = T0 + SESSION_IDLE_MS - 1;
	assert.match(call(state, init, { cookie, now: lastSeen }).response.body, /^zip=no\n/);
	const result = call(state, init, { cookie, now: lastSeen + SESSION_IDLE_MS });
	assert.deepEqual(result, {
		response: { status: 200, body: EXPIRED, contentType: TEXT },
		warnings: [neverImported(1)],
	});
	assert.equal(state.sessions.size, 0);
});

test('a session beyond MAX_SESSIONS evicts the one idle longest', () => {
	const state = new ExchangeState();
	const cookies: string[] = [];
	for (let i = 0; i < MAX_SESSIONS; i++) cookies.push(login(state, 'catalog', { now: T0 + i }));
	const init = (cookie: string, now: number) =>
		call(state, { type: 'catalog', mode: 'init' }, { cookie, now }).response.body;
	upload(state, cookies[1], 'import0_1.xml', Buffer.from('<a/>'));
	cookies.forEach((cookie, i) => {
		if (i !== 1) init(cookie, T0 + 100 + i);
	});
	const result = call(
		state,
		{ type: 'catalog', mode: 'checkauth' },
		{ authorization: GOOD, now: T0 + 200 },
	);
	assert.equal(result.response.status, 200);
	assert.deepEqual(result.warnings, [neverImported(1)]);
	assert.equal(state.sessions.size, MAX_SESSIONS);
	assert.equal(init(cookies[1], T0 + 201), EXPIRED);
	assert.match(init(cookies[0], T0 + 202), /^zip=no\n/);
});

test('sale: init as catalog, query with no init answers an empty document from byte 0, orders refused', () => {
	const state = new ExchangeState();
	const cookie = login(state, 'sale');
	const query = call(state, { type: 'sale', mode: 'query' }, { cookie }).response;
	assert.deepEqual(query, {
		status: 200,
		body:
			'<?xml version="1.0" encoding="UTF-8"?>\n' +
			'<КоммерческаяИнформация ВерсияСхемы="2.05" ДатаФормирования="2026-11-24T09:30:00"></КоммерческаяИнформация>',
		contentType: 'application/xml; charset=utf-8',
	});
	assert.equal(Buffer.from(query.body, 'utf8').subarray(0, 5).toString('latin1'), '<?xml');
	assert.equal(call(state, { type: 'sale', mode: 'success' }, { cookie }).response.body, 'success');
	assert.equal(
		call(state, { type: 'sale', mode: 'init' }, { cookie }).response.body,
		'zip=no\nfile_limit=8388608',
	);

	const refusal =
		'failure\nThis node does not accept orders from 1C; turn off order upload in the exchange settings';
	const order = { cookie, body: Buffer.from('<?xml version="1.0"?><x/>') };
	assert.equal(
		call(state, { type: 'sale', mode: 'file', filename: 'orders-1_1.xml' }, order).response.body,
		refusal,
	);
	assert.equal(
		call(state, { type: 'sale', mode: 'import', filename: 'orders-1_1.xml' }, { cookie }).response
			.body,
		refusal,
	);
	assert.equal(sessionOf(state, cookie).bytes, 0);
});

test('other types, modes and methods answer Unsupported request', () => {
	const state = new ExchangeState();
	const cookie = login(state);
	const unsupported = { status: 200, body: 'failure\nUnsupported request', contentType: TEXT };
	const queries: Array<Record<string, string>> = [
		{ type: 'catalog', mode: 'query' },
		{ type: 'catalog', mode: 'info' },
		{ type: 'sale', mode: 'info' },
		{ type: 'listen' },
		{ type: 'get_catalog', mode: 'init' },
		{ mode: 'checkauth' },
		{},
	];
	for (const query of queries) {
		assert.deepEqual(
			call(state, query, { cookie, authorization: GOOD }).response,
			unsupported,
			JSON.stringify(query),
		);
	}
	const getFile = { type: 'catalog', mode: 'file', filename: 'a.xml' };
	assert.deepEqual(call(state, getFile, { cookie, method: 'GET' }).response, unsupported);
	assert.deepEqual(
		call(state, { type: 'catalog', mode: 'init' }, { cookie, method: 'POST' }).response,
		unsupported,
	);
});

test('couldNotRead names the file in a failure answer', () => {
	assert.deepEqual(couldNotRead('import0_1.xml'), {
		status: 200,
		body: 'failure\nCould not read import0_1.xml',
		contentType: TEXT,
	});
});

test('the user-name cap counts one failure-key address: not a longer IPv4, all of an IPv6 /64', () => {
	const checkauth = { type: 'catalog', mode: 'checkauth' };
	const guess = (state: ExchangeState, name: string, ip: string) =>
		call(state, checkauth, { authorization: basic(name, 'x'), ip });

	const v4 = new ExchangeState();
	for (let i = 0; i < LOGIN_NAMES_PER_ADDRESS; i++) guess(v4, `guess-${i}`, '192.0.2.10');
	assert.deepEqual(guess(v4, 'guess-new', '192.0.2.1').response, WRONG_LOGIN);

	const v6 = new ExchangeState();
	for (let i = 0; i < LOGIN_NAMES_PER_ADDRESS; i++) {
		guess(v6, `guess-${i}`, `2001:db8:1:2::${i + 1}`);
	}
	assert.deepEqual(guess(v6, 'guess-new', '2001:db8:1:2::ff'), LOCKED);
});
