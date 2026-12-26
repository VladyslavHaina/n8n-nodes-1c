import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { runMetadata } from '../../nodes/OneC/actions/metadata';
import { OneCConnectorTrigger } from '../../nodes/OneCConnectorTrigger/OneCConnectorTrigger.node';
import type { Reply } from '../../nodes/shared/connector';
import { Connector, frame, roleKey, roleOf, unframe } from '../../nodes/shared/connector';
import { normalizeCredentials } from '../../nodes/shared/credentials';
import { hsRequest } from '../../nodes/shared/odata/client';
import { OneCError } from '../../nodes/shared/odata/errors';
import { nowLocal } from '../../nodes/shared/odata/literals';
import { createActionContext } from '../helpers/action-context.cjs';
import { pressTest } from '../helpers/credential-test.cjs';
import { createExecuteContext, createWebhookContext } from '../helpers/fake-context.cjs';
import type { Work } from '../mock/one-c-connector.cjs';
import { startOneC } from '../mock/one-c-connector.cjs';

const KEY = 'k'.repeat(64);
const NONE = Buffer.alloc(0);
const TIMEOUT = { timeout: 30_000 };

const live = () => new AbortController().signal;
const word = (reply: Reply) => reply.headers['x-1c-connector'];
const call = (id: string, more = {}) => {
	return { id, method: 'POST', path: '/hs/x', headers: {}, timeout: 2, ...more };
};

test('a body with line feeds and zeros survives the frame', () => {
	const body = Buffer.from([10, 0, 255, 10]);
	assert.deepEqual(unframe(frame({ a: 'я\n' }, body)), { head: { a: 'я\n' }, body });
});

test('each side knows only its own secret, in any case of letters', () => {
	assert.equal(roleOf(`Bearer ${roleKey('n8n', KEY)}`, KEY), 'n8n');
	assert.equal(roleOf(`Bearer ${roleKey('1c', KEY).toUpperCase()}`, KEY), '1c');
	for (const wrong of [undefined, '', 'Bearer ', `Bearer ${KEY}`]) {
		assert.equal(roleOf(wrong, KEY), undefined);
	}
});

test('parts are joined, a repeated part and a second answer change nothing', async () => {
	const c = new Connector();
	const first = await c.n8n(call('a', { part: 1, parts: 2 }), Buffer.from('ab'), live());
	assert.equal(word(first), 'part');
	const asked = c.n8n(call('a', { part: 2, parts: 2 }), Buffer.from('cd'), live());
	const work = unframe((await c['1c']({ poll: 'p', wait: 1 }, NONE, live())).body);
	assert.equal(work?.body.toString(), 'abcd');
	for (const [part, text] of [
		[1, 'x'],
		[1, 'x'],
		[2, 'y'],
		[2, 'z'],
	] as const) {
		const head = { poll: 'p', id: 'a', status: 200, part, parts: 2 };
		await c['1c'](head, Buffer.from(text), live());
	}
	assert.equal((await asked).body.toString(), 'xy');
	assert.equal((c as unknown as { bytes: number }).bytes, 0);
});

test('a body of which a part got lost never reaches 1C', async () => {
	const c = new Connector();
	const send = async (id: string, part: number, more = {}) =>
		word(await c.n8n(call(id, { part, parts: 3, ...more }), Buffer.from('ab'), live()));
	// n8n was restarted after the first part, or another process took it.
	assert.equal(await send('a', 2), 'lost');
	assert.equal(await send('a', 3), 'lost');
	// The second part went to another process.
	assert.equal(await send('b', 1), 'part');
	assert.equal(await send('b', 3), 'lost');
	// The last part came cut.
	assert.equal(await send('c', 1, { size: 7 }), 'part');
	assert.equal(await send('c', 2, { size: 7 }), 'part');
	assert.equal(await send('c', 3, { size: 7 }), 'lost');
	assert.equal(word(await c['1c']({ poll: 'p', wait: 0.05 }, NONE, live())), 'none');
	const { bytes, calls } = c as unknown as { bytes: number; calls: Map<string, unknown> };
	assert.deepEqual([bytes, calls.size], [0, 0]);
});

test('an answer of which a part got lost is not taken for the whole', async () => {
	const c = new Connector();
	const asked = c.n8n(call('a'), NONE, live());
	await c['1c']({ poll: 'p', wait: 1 }, NONE, live());
	for (const part of [1, 3]) {
		const head = { poll: 'p', id: 'a', status: 200, part, parts: 3 };
		await c['1c'](head, Buffer.from('x'), live());
	}
	assert.equal(word(await asked), 'lost');
});

test('work goes out once, and again only to the loop that says it never got it', async () => {
	const c = new Connector();
	const asked = c.n8n(call('a'), NONE, live());
	const poll = async (head: object) => word(await c['1c']({ wait: 0.05, ...head }, NONE, live()));
	assert.equal(await poll({ poll: 'p', last: '' }), 'call');
	assert.equal(await poll({ poll: 'q', last: '' }), 'none');
	assert.equal(await poll({ poll: 'p', last: 'a' }), 'none');
	assert.equal(await poll({ poll: 'p' }), 'none');
	assert.equal(await poll({ poll: 'p', last: 'the one before' }), 'call');
	await c['1c']({ poll: 'p', last: 'a', id: 'a', status: 200 }, NONE, live());
	assert.equal((await asked).status, 200);
	assert.equal(word(await c.n8n({ id: 'a', again: true }, NONE, live())), 'lost');
});

test('the same message of n8n twice is one request', async () => {
	const c = new Connector();
	const both = [c.n8n(call('a'), NONE, live()), c.n8n(call('a'), NONE, live())];
	assert.equal(word(await c['1c']({ poll: 'p', wait: 0.05 }, NONE, live())), 'call');
	assert.equal(word(await c['1c']({ poll: 'q', wait: 0.05 }, NONE, live())), 'none');
	await c['1c']({ poll: 'p', id: 'a', status: 200 }, NONE, live());
	assert.equal((await Promise.race(both)).status, 200);
	await Promise.all(both);
});

test('the newest call of 1C gets the work, a dead one does not lose it', async () => {
	const c = new Connector();
	const dead = new AbortController();
	const old = c['1c']({ poll: 'old', wait: 1 }, NONE, live());
	const fresh = c['1c']({ poll: 'new', wait: 1 }, NONE, dead.signal);
	dead.abort();
	await fresh;
	const asked = c.n8n(call('a'), NONE, live());
	assert.equal(word(await old), 'call');
	await c['1c']({ poll: 'old', id: 'a', status: 204 }, NONE, live());
	await asked;
});

test('a cancelled request leaves the queue', async () => {
	const c = new Connector();
	const gone = new AbortController();
	const asked = c.n8n(call('a'), NONE, gone.signal);
	gone.abort();
	await asked;
	assert.equal(word(await c['1c']({ poll: 'p', wait: 0.1 }, NONE, live())), 'none');
});

test('a request that n8n gave up does not go out again after 1C missed it', async () => {
	const c = new Connector();
	const poll = async (head: object) => word(await c['1c']({ wait: 0.05, ...head }, NONE, live()));
	const gone = new AbortController();
	const asked = c.n8n(call('a', { timeout: 60 }), Buffer.from('a write'), gone.signal);
	assert.equal(await poll({ poll: 'p', last: '' }), 'call');
	gone.abort();
	assert.equal(word(await asked), 'unanswered');
	assert.equal(await poll({ poll: 'p', last: '' }), 'none');
	const { bytes, calls } = c as unknown as { bytes: number; calls: Map<string, unknown> };
	assert.deepEqual([bytes, calls.size], [0, 0]);
});

test('1C at work on a request that n8n gave up is busy, not away', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const c = new Connector();
	const gone = new AbortController();
	const asked = c.n8n(call('a', { timeout: 120 }), NONE, gone.signal);
	assert.equal(word(await c['1c']({ poll: 'p', wait: 1 }, NONE, live())), 'call');
	gone.abort();
	await asked;
	const online = () => (c as unknown as { online(): boolean }).online();
	t.mock.timers.tick(60_000);
	assert.equal(online(), true);
	// 1C has finished it. From now on only its calls count.
	await c['1c']({ poll: 'p', last: 'a', id: 'a', status: 200 }, NONE, live());
	t.mock.timers.tick(21_000);
	assert.equal(online(), false);
});

test('what n8n waits for no more never goes to 1C, and leaves the memory', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const c = new Connector();
	const poll = async (head: object) => word(await c['1c']({ wait: 0.05, ...head }, NONE, live()));
	const gone = new AbortController();
	const asked = c.n8n(call('a', { timeout: 60 }), Buffer.from('a login'), gone.signal);
	assert.equal(await poll({ poll: 'p', last: '' }), 'call');
	gone.abort();
	await asked;
	t.mock.timers.tick(61_000);
	// It got lost on the way to 1C, but by now nobody waits for it.
	assert.equal(await poll({ poll: 'p', last: 'the one before' }), 'none');
	t.mock.timers.tick(30_000);
	await poll({ poll: 'p' });
	const { bytes, calls } = c as unknown as { bytes: number; calls: Map<string, unknown> };
	assert.deepEqual([bytes, calls.size], [0, 0]);

	const waiting = new AbortController();
	const late = c.n8n(call('b', { timeout: 60 }), NONE, waiting.signal);
	t.mock.timers.tick(61_000);
	assert.equal(await poll({ poll: 'q' }), 'none');
	waiting.abort();
	assert.equal(word(await late), 'busy');
});

test('no answer, a second base, an answer above the limit', async () => {
	const c = new Connector();
	const silent = c.n8n(call('a', { timeout: 1 }), NONE, live());
	await c['1c']({ poll: 'p', base: 'one', wait: 1 }, NONE, live());
	assert.equal(word(await silent), 'unanswered');
	const other = await c['1c']({ poll: 'r', base: 'two', wait: 1 }, NONE, live());
	assert.deepEqual([other.status, word(other)], [409, 'other-base']);
	const big = c.n8n(call('b', { maxBytes: 3 }), NONE, live());
	await c['1c']({ poll: 'p', base: 'one', wait: 1 }, NONE, live());
	await c['1c']({ poll: 'p', base: 'one', id: 'b', status: 200 }, Buffer.from('four'), live());
	assert.equal(word(await big), 'too-large');
});

test('a refusal of 1C keeps its word and its reason, any other word is a failure', async () => {
	for (const [code, expected] of [
		['no-web', 'no-web'],
		['refused', 'refused'],
		[undefined, 'failed'],
		['key', 'failed'],
	]) {
		const c = new Connector();
		const asked = c.n8n(call('a'), NONE, live());
		await c['1c']({ poll: 'p', wait: 1 }, NONE, live());
		await c['1c']({ poll: 'p', id: 'a', error: 'нет сервера', code }, NONE, live());
		const reply = await asked;
		assert.deepEqual([reply.status, word(reply)], [503, expected]);
		assert.match(reply.body.toString(), /нет сервера/);
	}
});

test('the fifty-first waiting request is refused', async () => {
	const c = new Connector();
	const gone = new AbortController();
	const all = Array.from({ length: 50 }, (_, i) => c.n8n(call(String(i)), NONE, gone.signal));
	assert.equal(word(await c.n8n(call('x'), NONE, live())), 'full');
	gone.abort();
	await Promise.all(all);
});

test('the check of the form tells when a loop last asked and changes nothing', async () => {
	const c = new Connector();
	const check = async (base = 'one') => {
		const reply = await c['1c']({ poll: '', wait: 0, base }, NONE, live());
		return [reply.status, reply.headers['x-1c-seen']];
	};
	assert.deepEqual(await check(), [204, undefined]);
	const offline = await c.n8n(call('a', { timeout: 0.1 }), NONE, live());
	assert.equal(word(offline), 'offline', 'a check is no sign of a working loop');
	const held = c['1c']({ poll: 'p', base: 'one', wait: 0.2 }, NONE, live());
	assert.deepEqual(await check(), [204, '0']);
	assert.deepEqual(await check('two'), [409, undefined]);
	await held;
	assert.deepEqual(await check(), [204, '0']);
});

interface SiteOptions {
	key?: string;
	/** What Express makes of the caller. */
	ip?: string;
	protocol?: string;
	mode?: 'webhook' | 'manual';
	webhookUrl?: string;
}

let sites = 0;

/** A local server that hands each request to the webhook of the trigger, as n8n does. */
async function startSite(t: TestContext, opts: SiteOptions = {}) {
	const trigger = new OneCConnectorTrigger();
	const id = `connector-${++sites}`;
	const logs: unknown[] = [];
	const results: unknown[] = [];
	const serve = async (req: IncomingMessage, res: http.ServerResponse) => {
		Object.assign(req, { ip: opts.ip ?? '::ffff:127.0.0.1', protocol: opts.protocol ?? 'http' });
		const fn = createWebhookContext({
			req,
			res,
			nodeType: 'oneCConnectorTrigger',
			mode: opts.mode,
			credentials: { oneCConnectorApi: { secret: opts.key ?? KEY } },
			workflow: { id, name: 'Connector', active: true },
			webhookUrl: opts.webhookUrl,
		});
		results.push(await trigger.webhook.call(fn));
		logs.push(...fn.logs);
	};
	const server = http.createServer((req, res) => {
		serve(req, res).catch((error: unknown) => res.writeHead(500).end(String(error)));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/x/1c-connector`;
	return { url, logs, results };
}

async function post(
	url: string,
	body: Buffer,
	{ key = KEY, as = '1c' as 'n8n' | '1c', headers = {} } = {},
) {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${roleKey(as, key)}`,
			'Content-Type': 'application/octet-stream',
			...headers,
		},
		body: Uint8Array.from(body),
	});
	return {
		status: response.status,
		word: response.headers.get('x-1c-connector'),
		body: Buffer.from(await response.arrayBuffer()),
	};
}

const CREDENTIAL = { connection: 'connector', connectorSecret: KEY, username: 'n8n' };

function node(url: string, toolMode = false) {
	const raw = { ...CREDENTIAL, baseUrl: url, password: 'secret', access: 'readWrite' };
	const fn = createExecuteContext({ credentials: { oneCODataApi: raw } });
	return { fn, creds: normalizeCredentials(raw), toolMode };
}

const failure = async (attempt: Promise<unknown>): Promise<OneCError> => {
	const error: unknown = await attempt.then(
		() => assert.fail('the request did not fail'),
		(e: unknown) => e,
	);
	assert.ok(error instanceof OneCError, String(error));
	return error;
};

test('the webhook refuses http from outside or behind a proxy, a short key and a strange body', async (t) => {
	const ask = frame({ poll: 'p', wait: 0 });
	const refused = async (opts: SiteOptions, headers = {}, body = ask, key = KEY) => {
		const answer = await post((await startSite(t, opts)).url, body, { headers, key });
		return [answer.status, answer.word];
	};
	const outside = { ip: '203.0.113.7' };
	assert.deepEqual(await refused(outside), [403, 'https']);
	assert.deepEqual(await refused({ ...outside, protocol: 'https' }), [204, 'ok']);
	assert.deepEqual(await refused({ ip: '192.168.1.20' }), [204, 'ok']);
	assert.deepEqual(await refused({}, { 'X-Forwarded-For': '10.0.0.1' }), [403, 'https']);
	assert.deepEqual(await refused({}, { Forwarded: 'for=10.0.0.1' }), [403, 'https']);
	assert.deepEqual(await refused({ mode: 'manual' }), [404, 'test-address']);
	assert.deepEqual(await refused({ key: 'short' }, {}, ask, 'short'), [503, 'short-key']);
	assert.deepEqual(await refused({}, {}, ask, 'x'.repeat(64)), [403, 'key']);
	assert.deepEqual(await refused({}, { 'Content-Encoding': 'gzip' }, gzipSync(ask)), [
		400,
		'message',
	]);
	assert.deepEqual(await refused({}, {}, Buffer.alloc(3_000_000, 65)), [413, 'message-too-large']);
});

test('http is refused when n8n itself is public, and both sides hear its address', async (t) => {
	const webhookUrl = 'https://n8n.example.md/webhook/x/1c-connector';
	const { url } = await startSite(t, { ip: '172.18.0.2', webhookUrl });
	const answer = await post(url, frame({ poll: 'p', wait: 0 }));
	assert.deepEqual([answer.status, answer.word], [403, 'https']);
	assert.equal(JSON.parse(answer.body.toString()).message, webhookUrl);
	const { code, message } = await failure(hsRequest(node(url), { method: 'GET', path: 'x' }));
	assert.equal(code, 'AUTH_FAILED');
	assert.equal(
		message,
		`The 1C Connector accepts plain http only inside your own network. Use its https address: ${webhookUrl}`,
	);
	const noHttps = await startSite(t, { webhookUrl: 'http://n8n.example.md/webhook/x' });
	const unknown = await failure(hsRequest(node(noHttps.url), { method: 'GET', path: 'x' }));
	assert.match(unknown.message, /Use its https address\.$/);
});

test('the key of 1C cannot hand over a request', async (t) => {
	const { url } = await startSite(t);
	const sent = await post(url, frame(call('a')), { as: '1c' });
	assert.deepEqual([sent.status, sent.word], [204, 'ok']);
	const work = await post(url, frame({ poll: 'p', last: '', wait: 0.1 }), { as: '1c' });
	assert.equal(work.word, 'none');
});

test(
	'the node reads and writes through the connector, in parts, without a trace',
	TIMEOUT,
	async (t) => {
		const site = await startSite(t);
		const seen: Array<Record<string, unknown>> = [];
		const twice: Work = (head, body) => {
			seen.push(head);
			return Buffer.concat([body, body]);
		};
		t.after(startOneC(site.url, KEY, twice));
		const ctx = node(site.url);
		const body = Buffer.alloc(2_500_000, 'я');
		const answer = await hsRequest(ctx, {
			method: 'POST',
			path: 'shop/orders',
			query: [['a', 'б']],
			body,
		});
		assert.equal(answer.status, 200);
		assert.ok(answer.body.equals(Buffer.concat([body, body])));
		assert.equal(seen.length, 1);
		assert.deepEqual([seen[0].method, seen[0].path], ['POST', '/hs/shop/orders?a=%D0%B1']);
		const { Authorization } = seen[0].headers as Record<string, string>;
		assert.equal(Authorization, `Basic ${Buffer.from('n8n:secret').toString('base64')}`);

		assert.deepEqual([...site.logs, ...ctx.fn.logs], []);
		// Without workflowData n8n starts no execution.
		assert.ok(site.results.length > 5);
		for (const result of site.results) assert.deepEqual(result, { noWebhookResponse: true });
		for (const { headers, body: sent } of ctx.fn.requests) {
			assert.ok(!JSON.stringify(headers).includes(KEY));
			assert.ok(!sent?.includes(KEY));
		}
	},
);

test('an AI agent does not learn how 1C is connected', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const refusal = { error: 'Put the user Анна into the credential', code: 'refused' };
	t.after(startOneC(site.url, KEY, () => refusal));
	const request = { method: 'GET', path: 'shop/orders' };
	const person = await failure(hsRequest(node(site.url), request));
	assert.deepEqual(
		[person.code, person.message, person.httpStatus],
		['AUTH_FAILED', 'Put the user Анна into the credential', undefined],
	);
	const agent = await failure(hsRequest(node(site.url, true), request));
	assert.equal(agent.message, '1C rejected the user name or password.');
});

test('Check Connection works through a connector without a web server', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const work: Work = ({ path }) => {
		const info = String(path).endsWith('/info');
		const json = { version: '1.2.0', time: nowLocal('Europe/Chisinau'), capabilities: {} };
		return info ? Buffer.from(JSON.stringify(json)) : { error: 'no web server', code: 'no-web' };
	};
	t.after(startOneC(site.url, KEY, work));
	const raw = { ...CREDENTIAL, baseUrl: site.url, password: '', timeZone: 'Europe/Chisinau' };
	const { ctx } = createActionContext({ credentials: { oneCODataApi: raw } });
	const [{ json }] = await runMetadata(ctx, 'checkConnection');
	assert.equal(json.connection, 'connector');
	const [problem, ...others] = json.problems as string[];
	assert.match(problem, /^Records, registers and products do not work\. This 1C has no web server/);
	assert.deepEqual(others, []);
});

test('Test of the credential asks the extension, and says what is wrong', TIMEOUT, async (t) => {
	const site = await startSite(t);
	const paths: unknown[] = [];
	let answer: ReturnType<Work> = Buffer.from('{"version":"1.2.0"}');
	const work: Work = ({ path }) => {
		paths.push(path);
		return answer;
	};
	t.after(startOneC(site.url, KEY, work));
	const press = async (more = {}) =>
		(await pressTest({ ...CREDENTIAL, baseUrl: site.url, password: '', ...more })).shown;
	assert.equal(await press(), 'Connection successful!');
	assert.deepEqual(paths, ['/hs/n8n-polidataverse/v1/info']);
	answer = { status: 401, headers: {} };
	assert.match(await press(), /^1C rejected the user name or password\. Check both\./);
	answer = { status: 404, headers: {} };
	assert.match(
		await press(),
		/^Nothing answers.*let the web server of 1C serve extension services/,
	);
	answer = { error: 'x', code: 'refused' };
	assert.match(await press(), /^1C did not answer.*another 1C user is chosen there/);
	assert.match(
		await press({ connectorSecret: 'x'.repeat(64) }),
		/^Refused\. With the 1C Connector: the connection key is wrong/,
	);
});

test('the extension checks every certificate and runs no code from outside', () => {
	const root = join(__dirname, '../../../extension/src');
	const modules = readdirSync(root, { recursive: true, encoding: 'utf8' })
		.filter((name) => name.endsWith('.bsl'))
		.map((name) => readFileSync(join(root, name), 'utf8'));
	const secure = modules.flatMap((text) => text.match(/ЗащищенноеСоединениеOpenSSL.*/g) ?? []);
	assert.ok(secure.length > 0);
	// Without the list of authorities 1C accepts any certificate.
	for (const line of secure) assert.match(line, /Новый СертификатыУдостоверяющихЦентровОС/);
	for (const text of modules) assert.doesNotMatch(text, /(?<![.\p{L}])Выполнить\(/u);
});
